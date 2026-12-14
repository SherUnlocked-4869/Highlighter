//! Local JSON-RPC client for the Electron main process.
//!
//! The native GUI never writes the Highlighter data root. Mutations and actions
//! travel over a loopback HTTP bridge owned by the Electron process, which stays
//! the single writer. The protocol is intentionally small:
//!
//! ```text
//! POST /rpc            {"id":"1","method":"settings.update","params":{...}}
//!                       -> {"ok":true,"result":...}
//!                       -> {"ok":false,"error":{"code":"...","message":"..."}}
//! GET  /events?after=N  -> {"ok":true,"events":[...],"latest":N}
//! ```
//!
//! Requests run on detached worker threads so an AI call or a slow scan never
//! blocks the egui frame. The UI polls [`Bridge::take`] for completed requests
//! and [`Bridge::drain_events`] for main-process pushes.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use crate::cli::Options;

const CONNECT_TIMEOUT: Duration = Duration::from_millis(1500);
const RPC_READ_TIMEOUT: Duration = Duration::from_secs(180);
const POLL_READ_TIMEOUT: Duration = Duration::from_secs(10);
const POLL_INTERVAL: Duration = Duration::from_millis(1500);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Endpoint {
    pub url: String,
    pub token: String,
}

#[derive(Clone, Debug)]
pub struct BridgeEvent {
    pub kind: String,
    pub payload: Value,
}

#[derive(Clone, Debug)]
pub enum Reply {
    Ok(Value),
    Err(String),
}

impl Reply {
    pub fn error(&self) -> Option<&str> {
        match self {
            Reply::Err(message) => Some(message),
            Reply::Ok(_) => None,
        }
    }

    pub fn value(self) -> Option<Value> {
        match self {
            Reply::Ok(value) => Some(value),
            Reply::Err(_) => None,
        }
    }
}

struct Inner {
    endpoint: Option<Endpoint>,
    next_id: AtomicU64,
    pending: AtomicUsize,
    replies: Mutex<HashMap<u64, Reply>>,
    online: AtomicBool,
    revision: Mutex<Option<String>>,
    changed: AtomicBool,
    events: Mutex<Vec<BridgeEvent>>,
    event_after: AtomicU64,
    stop: AtomicBool,
    context: Mutex<Option<egui::Context>>,
}

impl Inner {
    fn wake(&self) {
        if let Ok(slot) = self.context.lock() {
            if let Some(context) = slot.as_ref() {
                context.request_repaint();
            }
        }
    }
}

/// Handle shared by the app and every page. Cloning is cheap; dropping it does
/// not stop the background poller (the app owns it for the process lifetime).
#[derive(Clone)]
pub struct Bridge {
    inner: Arc<Inner>,
}

impl Default for Bridge {
    fn default() -> Self {
        Self::offline()
    }
}

impl Bridge {
    pub fn offline() -> Self {
        Self {
            inner: Arc::new(Inner {
                endpoint: None,
                next_id: AtomicU64::new(1),
                pending: AtomicUsize::new(0),
                replies: Mutex::new(HashMap::new()),
                online: AtomicBool::new(false),
                revision: Mutex::new(None),
                changed: AtomicBool::new(false),
                events: Mutex::new(Vec::new()),
                event_after: AtomicU64::new(0),
                stop: AtomicBool::new(false),
                context: Mutex::new(None),
            }),
        }
    }

    /// Resolve the locator passed by the Electron host, then the environment
    /// variable, then the default `%APPDATA%` locations.
    pub fn discover(options: &Options) -> Self {
        let path = options
            .bridge
            .clone()
            .or_else(|| std::env::var_os("HIGHLIGHTER_GUI_BRIDGE").map(PathBuf::from))
            .or_else(discover_locator);
        let Some(path) = path else {
            return Self::offline();
        };
        match load_locator(&path) {
            Ok(endpoint) => Self::new(Some(endpoint)),
            Err(_) => Self::offline(),
        }
    }

    pub fn new(endpoint: Option<Endpoint>) -> Self {
        let Some(endpoint) = endpoint else {
            return Self::offline();
        };
        // Build the inner with the endpoint already in place; the poller only
        // reads it, so no interior mutability is needed.
        let bridge = Self {
            inner: Arc::new(Inner {
                endpoint: Some(endpoint.clone()),
                next_id: AtomicU64::new(1),
                pending: AtomicUsize::new(0),
                replies: Mutex::new(HashMap::new()),
                online: AtomicBool::new(true),
                revision: Mutex::new(None),
                changed: AtomicBool::new(false),
                events: Mutex::new(Vec::new()),
                event_after: AtomicU64::new(0),
                stop: AtomicBool::new(false),
                context: Mutex::new(None),
            }),
        };
        bridge.spawn_poller();
        bridge
    }

    pub fn endpoint(&self) -> Option<&Endpoint> {
        self.inner.endpoint.as_ref()
    }

    /// Let background workers wake the egui loop when a reply or an event
    /// arrives. Without this a window hidden to the tray would never process
    /// the `window.open` event that restores it.
    pub fn attach_context(&self, context: &egui::Context) {
        if let Ok(mut slot) = self.inner.context.lock() {
            *slot = Some(context.clone());
        }
    }

    fn wake(&self) {
        self.inner.wake();
    }

    pub fn endpoint_label(&self) -> Option<String> {
        self.endpoint().map(|endpoint| endpoint.url.clone())
    }

    pub fn online(&self) -> bool {
        self.inner.online.load(Ordering::Relaxed)
    }

    pub fn pending(&self) -> bool {
        self.inner.pending.load(Ordering::Relaxed) > 0
    }

    /// Queue one call. Returns the request id used with [`Bridge::take`].
    pub fn call(&self, method: &str, params: Value) -> u64 {
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let Some(endpoint) = self.inner.endpoint.clone() else {
            self.store(
                id,
                Reply::Err("未连接 Highlighter 主进程（只读模式）".to_owned()),
            );
            return id;
        };
        self.inner.pending.fetch_add(1, Ordering::Relaxed);
        let inner = Arc::clone(&self.inner);
        let method = method.to_owned();
        let spawned = std::thread::Builder::new()
            .name(format!("gui-rpc-{id}"))
            .spawn(move || {
                let result = rpc_call(&endpoint, &method, params);
                inner.online.store(result.is_ok(), Ordering::Relaxed);
                let reply = match result {
                    Ok(value) => Reply::Ok(value),
                    Err(message) => Reply::Err(message),
                };
                inner.pending.fetch_sub(1, Ordering::Relaxed);
                if let Ok(mut replies) = inner.replies.lock() {
                    replies.insert(id, reply);
                }
                inner.wake();
            });
        if spawned.is_err() {
            self.inner.pending.fetch_sub(1, Ordering::Relaxed);
            self.store(id, Reply::Err("无法创建桥请求线程".to_owned()));
        }
        id
    }

    fn store(&self, id: u64, reply: Reply) {
        self.inner.pending.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut replies) = self.inner.replies.lock() {
            replies.insert(id, reply);
        }
        self.wake();
        // The counts stay symmetric: take() decrements when the UI consumes it.
    }

    pub fn take(&self, id: u64) -> Option<Reply> {
        let reply = self
            .inner
            .replies
            .lock()
            .ok()
            .and_then(|mut replies| replies.remove(&id));
        if reply.is_some() {
            self.inner.pending.fetch_sub(1, Ordering::Relaxed);
        }
        reply
    }

    /// Consume the "data changed" flag set by the revision poller.
    pub fn take_changed(&self) -> bool {
        self.inner.changed.swap(false, Ordering::Relaxed)
    }

    pub fn revision(&self) -> Option<String> {
        self.inner
            .revision
            .lock()
            .ok()
            .and_then(|value| value.clone())
    }

    pub fn drain_events(&self) -> Vec<BridgeEvent> {
        self.inner
            .events
            .lock()
            .map(|mut events| std::mem::take(&mut *events))
            .unwrap_or_default()
    }

    fn spawn_poller(&self) {
        let Some(endpoint) = self.inner.endpoint.clone() else {
            return;
        };
        let inner = Arc::clone(&self.inner);
        let spawned = std::thread::Builder::new()
            .name("gui-bridge-poller".to_owned())
            .spawn(move || {
                while !inner.stop.load(Ordering::Relaxed) {
                    // Events are the command channel (open/hide/quit); revision is
                    // the data-change trigger. Both tolerate a missing server.
                    if let Ok(events) = http_json(
                        &endpoint,
                        "GET",
                        &format!(
                            "/events?after={}",
                            inner.event_after.load(Ordering::Relaxed)
                        ),
                        None,
                        POLL_READ_TIMEOUT,
                    ) {
                        inner.online.store(true, Ordering::Relaxed);
                        if let Some(list) = events.get("events").and_then(Value::as_array) {
                            if let Ok(mut queue) = inner.events.lock() {
                                for event in list {
                                    let seq = event.get("seq").and_then(Value::as_u64).unwrap_or(0);
                                    inner.event_after.fetch_max(seq, Ordering::Relaxed);
                                    let kind = event
                                        .get("type")
                                        .and_then(Value::as_str)
                                        .unwrap_or("event")
                                        .to_owned();
                                    let payload =
                                        event.get("payload").cloned().unwrap_or(Value::Null);
                                    queue.push(BridgeEvent { kind, payload });
                                }
                                if queue.len() > 64 {
                                    let drop = queue.len() - 64;
                                    queue.drain(0..drop);
                                }
                            }
                            if !list.is_empty() {
                                inner.wake();
                            }
                        }
                        let latest = events
                            .get("latest")
                            .and_then(Value::as_u64)
                            .unwrap_or_else(|| inner.event_after.load(Ordering::Relaxed));
                        inner.event_after.fetch_max(latest, Ordering::Relaxed);
                    } else {
                        inner.online.store(false, Ordering::Relaxed);
                    }
                    if let Ok(value) = http_json(
                        &endpoint,
                        "POST",
                        "/rpc",
                        Some(json!({ "method": "workspace.revision", "params": {} })),
                        POLL_READ_TIMEOUT,
                    ) {
                        inner.online.store(true, Ordering::Relaxed);
                        if let Some(revision) = value
                            .get("result")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                        {
                            let mut guard = inner.revision.lock().ok();
                            let changed = match guard.as_deref() {
                                Some(Some(previous)) => previous != &revision,
                                _ => true,
                            };
                            if let Some(slot) = guard.as_deref_mut() {
                                *slot = Some(revision);
                            }
                            if changed {
                                inner.changed.store(true, Ordering::Relaxed);
                                inner.wake();
                            }
                        }
                    } else {
                        inner.online.store(false, Ordering::Relaxed);
                    }
                    // Sleep in small slices so a quit request does not wait a full tick.
                    for _ in 0..POLL_INTERVAL.as_millis() / 100 {
                        if inner.stop.load(Ordering::Relaxed) {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(100));
                    }
                }
            });
        if spawned.is_err() {
            let _ = self.inner.online.compare_exchange(
                true,
                false,
                Ordering::Relaxed,
                Ordering::Relaxed,
            );
        }
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        // Only the last handle stops the poller. Cloned page handles do not.
        if Arc::strong_count(&self.inner) <= 1 {
            self.inner.stop.store(true, Ordering::Relaxed);
        }
    }
}

fn discover_locator() -> Option<PathBuf> {
    let appdata = std::env::var_os("APPDATA")?;
    let appdata = PathBuf::from(appdata);
    for folder in ["highlighter-snowshot", "Highlighter", "highlighter"] {
        let candidate = appdata.join(folder).join("gui-bridge.json");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

pub fn load_locator(path: &Path) -> Result<Endpoint, String> {
    let text = std::fs::read_to_string(path).map_err(|error| error.to_string())?;
    parse_locator(&text)
}

pub fn parse_locator(text: &str) -> Result<Endpoint, String> {
    let value: Value = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|error| format!("invalid bridge locator: {error}"))?;
    let url = value
        .get("url")
        .and_then(Value::as_str)
        .ok_or("bridge locator has no url")?
        .trim()
        .trim_end_matches('/')
        .to_owned();
    let token = value
        .get("token")
        .and_then(Value::as_str)
        .ok_or("bridge locator has no token")?
        .to_owned();
    if !url.starts_with("http://127.0.0.1:") && !url.starts_with("http://localhost:") {
        return Err("bridge url must be loopback".to_owned());
    }
    if !(16..=256).contains(&token.len()) {
        return Err("bridge token has an unexpected length".to_owned());
    }
    Ok(Endpoint { url, token })
}

fn split_url(url: &str) -> Result<(SocketAddr, String), String> {
    let rest = url
        .strip_prefix("http://")
        .ok_or("bridge url must start with http://")?;
    let (authority, base_path) = match rest.split_once('/') {
        Some((authority, path)) => (authority, format!("/{path}")),
        None => (rest, String::new()),
    };
    let authority = if authority.contains(':') {
        authority.to_owned()
    } else {
        format!("{authority}:80")
    };
    let mut addresses = authority
        .to_socket_addrs()
        .map_err(|error| format!("invalid bridge address: {error}"))?;
    let address = addresses.next().ok_or("bridge address did not resolve")?;
    Ok((address, base_path))
}

fn http_json(
    endpoint: &Endpoint,
    method: &str,
    path: &str,
    body: Option<Value>,
    read_timeout: Duration,
) -> Result<Value, String> {
    let (address, base_path) = split_url(&endpoint.url)?;
    let mut stream = TcpStream::connect_timeout(&address, CONNECT_TIMEOUT)
        .map_err(|error| format!("无法连接 Highlighter 主进程：{error}"))?;
    let _ = stream.set_read_timeout(Some(read_timeout));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let payload = body.map(|value| value.to_string()).unwrap_or_default();
    let request = format!(
        "{method} {base_path}{path} HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        endpoint.url.trim_start_matches("http://"),
        endpoint.token,
        payload.len()
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|error| format!("写入桥请求失败：{error}"))?;
    let mut response = Vec::new();
    stream
        .read_to_end(&mut response)
        .map_err(|error| format!("读取桥响应失败：{error}"))?;
    parse_http_response(&response)
}

fn parse_http_response(response: &[u8]) -> Result<Value, String> {
    let split = response
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or("桥响应缺少 HTTP 头")?;
    let head = String::from_utf8_lossy(&response[..split]);
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|value| value.parse::<u16>().ok())
        .ok_or("桥响应状态行无效")?;
    let body = &response[split + 4..];
    let document: Value =
        serde_json::from_slice(body).map_err(|error| format!("桥响应不是 JSON：{error}"))?;
    if status == 401 {
        return Err("Highlighter 主进程拒绝了桥令牌".to_owned());
    }
    if status != 200 {
        let message = document
            .get("error")
            .and_then(|error| error.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("桥请求失败");
        return Err(format!("{message}（HTTP {status}）"));
    }
    if document.get("ok").and_then(Value::as_bool) == Some(true) {
        return Ok(document.get("result").cloned().unwrap_or(Value::Null));
    }
    let message = document
        .get("error")
        .and_then(|error| error.get("message"))
        .and_then(Value::as_str)
        .unwrap_or("桥命令失败")
        .to_owned();
    Err(message)
}

fn rpc_call(endpoint: &Endpoint, method: &str, params: Value) -> Result<Value, String> {
    let body = json!({ "method": method, "params": params });
    // The worker owns the timeout; the poller has its own shorter one.
    http_json(endpoint, "POST", "/rpc", Some(body), RPC_READ_TIMEOUT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locator_requires_loopback_and_token() {
        let endpoint =
            parse_locator(r#"{"url":"http://127.0.0.1:1234","token":"0123456789abcdef"}"#).unwrap();
        assert_eq!(endpoint.url, "http://127.0.0.1:1234");
        assert!(
            parse_locator(r#"{"url":"http://example.com:1","token":"0123456789abcdef"}"#).is_err()
        );
        assert!(parse_locator(r#"{"url":"http://127.0.0.1:1","token":"short"}"#).is_err());
    }

    #[test]
    fn http_response_parses_success_and_error() {
        let ok = b"HTTP/1.1 200 OK\r\nContent-Length: 27\r\n\r\n{\"ok\":true,\"result\":{\"a\":1}}";
        assert_eq!(parse_http_response(ok).unwrap(), json!({ "a": 1 }));
        let failed = b"HTTP/1.1 200 OK\r\n\r\n{\"ok\":false,\"error\":{\"message\":\"nope\"}}";
        assert_eq!(parse_http_response(failed).unwrap_err(), "nope");
        let unauthorized = b"HTTP/1.1 401 Unauthorized\r\n\r\n{\"ok\":false}";
        assert!(parse_http_response(unauthorized).is_err());
    }

    #[test]
    fn offline_bridge_reports_an_error_reply() {
        let bridge = Bridge::offline();
        let id = bridge.call("ping", json!({}));
        assert!(matches!(bridge.take(id), Some(Reply::Err(_))));
        assert!(!bridge.pending());
    }
}
