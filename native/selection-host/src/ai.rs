//! WinHTTP transport for AI requests.
//!
//! The AI *semantics* stay on the JavaScript side: provider resolution, prompt and
//! message assembly, protocol adapters, SSE parsing and the openai SDK's error
//! model are all unchanged. What moves into this host is the network I/O:
//!
//!   * one WinHTTP session for the whole process, so connections (and their TLS
//!     sessions) are reused across toolbar rounds instead of relying on the
//!     SDK's 4-second free-socket window;
//!   * the response body is streamed back as raw byte chunks, which the main
//!     process feeds into the SDK through a custom `fetch`.
//!
//! The transport is intentionally fire-and-forget: `start` spawns a worker and
//! returns; frames are delivered through the callback (the host writes them to
//! the main process). Cancellation flips an atomic flag; because WinHTTP is
//! synchronous, a blocked call may take up to the receive timeout to notice, but
//! the main process aborts its own stream immediately.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use windows::core::PCWSTR;
use windows::Win32::Networking::WinHttp::{
    WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryDataAvailable,
    WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest, WinHttpSetTimeouts,
    WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_FLAG_SECURE, WINHTTP_QUERY_CONTENT_TYPE,
    WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
};

use crate::protocol::HostMessage;

fn ai_trace(message: &str) {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    if *ENABLED.get_or_init(|| std::env::var_os("HIGHLIGHTER_SELECTION_HOST_TRACE").is_some()) {
        eprintln!("ai: {message}");
    }
}

/// Connect/send/receive timeouts (ms). The receive timeout also bounds how long
/// a cancelled request can stay blocked before its worker notices the flag.
const RESOLVE_TIMEOUT_MS: i32 = 5_000;
const CONNECT_TIMEOUT_MS: i32 = 8_000;
const SEND_TIMEOUT_MS: i32 = 20_000;
const RECEIVE_TIMEOUT_MS: i32 = 30_000;
const READ_CHUNK_BYTES: usize = 64 * 1024;

/// One outbound AI request, already fully built by the main process.
#[derive(Debug, Clone)]
pub struct AiRequest {
    pub request_id: u64,
    pub url: String,
    pub method: String,
    pub headers: Vec<(String, String)>,
    /// Raw request body bytes (the main process sends the UTF-8 JSON body).
    pub body: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedUrl {
    pub host: String,
    pub port: u16,
    pub secure: bool,
    /// Path plus query string, starting with '/'.
    pub path: String,
}

/// Parses `scheme://host[:port]/path?query`. Only http/https are accepted; URLs
/// with userinfo are rejected (providers never embed credentials in the URL and
/// silently forwarding them would be a leak).
pub fn parse_url(raw: &str) -> Result<ParsedUrl, String> {
    let trimmed = raw.trim();
    let (scheme, rest) = trimmed.split_once("://").ok_or_else(|| "URL is missing a scheme".to_string())?;
    let secure = match scheme.to_ascii_lowercase().as_str() {
        "https" => true,
        "http" => false,
        other => return Err(format!("unsupported URL scheme: {other}")),
    };
    if rest.contains('@') {
        return Err("URL userinfo is not supported".to_string());
    }
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, "/"),
    };
    if authority.is_empty() {
        return Err("URL has no host".to_string());
    }
    let default_port = if secure { 443 } else { 80 };
    let (host, port) = if let Some(stripped) = authority.strip_prefix('[') {
        // IPv6 literal: [::1]:8080
        let (host, remainder) = stripped.split_once(']').ok_or_else(|| "malformed IPv6 host".to_string())?;
        let port = match remainder.strip_prefix(':') {
            Some(value) => value.parse::<u16>().map_err(|error| format!("invalid port: {error}"))?,
            None => default_port,
        };
        (host.to_string(), port)
    } else {
        match authority.rsplit_once(':') {
            Some((host, value)) if !value.is_empty() => {
                (host.to_string(), value.parse::<u16>().map_err(|error| format!("invalid port: {error}"))?)
            }
            _ => (authority.to_string(), default_port),
        }
    };
    if host.is_empty() {
        return Err("URL has no host".to_string());
    }
    Ok(ParsedUrl { host, port, secure, path: path.to_string() })
}

/// Lowercase hex encoding of a byte slice. The protocol forwards response bytes
/// as hex so a multi-byte UTF-8 character split across two chunks cannot be
/// corrupted; the main process decodes with a streaming TextDecoder.
pub fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

/// Serialises the headers the way WinHTTP expects them. Values are sent verbatim;
/// the main process already sanitised them (provider headers + auth).
pub fn header_block(headers: &[(String, String)]) -> String {
    let mut block = String::new();
    for (name, value) in headers {
        if name.is_empty() || name.contains(['\r', '\n']) || value.contains(['\r', '\n']) {
            continue;
        }
        block.push_str(name);
        block.push_str(": ");
        block.push_str(value);
        block.push_str("\r\n");
    }
    block
}

fn wide_null(value: &str) -> Vec<u16> {
    let mut wide: Vec<u16> = value.encode_utf16().collect();
    wide.push(0);
    wide
}

type InnerHandle = *mut core::ffi::c_void;

/// Shared WinHTTP session. `Send`/`Sync` are justified by the WinHTTP contract:
/// session and connection handles are designed to be shared between threads,
/// while each request handle is only ever touched by the worker that opened it.
pub struct AiTransport {
    session: InnerHandle,
    connections: Mutex<HashMap<String, InnerHandle>>,
    cancels: Mutex<HashMap<u64, Arc<AtomicBool>>>,
}

unsafe impl Send for AiTransport {}
unsafe impl Sync for AiTransport {}

impl AiTransport {
    pub fn new() -> Result<Arc<Self>, String> {
        let agent = wide_null("HighlighterSelectionHost/1.0");
        let session = unsafe {
            WinHttpOpen(
                PCWSTR(agent.as_ptr()),
                WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                PCWSTR::null(),
                PCWSTR::null(),
                0,
            )
        };
        if session.is_null() {
            return Err("WinHttpOpen failed".to_string());
        }
        let transport = Arc::new(AiTransport {
            session,
            connections: Mutex::new(HashMap::new()),
            cancels: Mutex::new(HashMap::new()),
        });
        unsafe {
            let _ = WinHttpSetTimeouts(
                session,
                RESOLVE_TIMEOUT_MS,
                CONNECT_TIMEOUT_MS,
                SEND_TIMEOUT_MS,
                RECEIVE_TIMEOUT_MS,
            );
        }
        Ok(transport)
    }

    fn connection(&self, host: &str, port: u16) -> Result<InnerHandle, String> {
        let key = format!("{host}:{port}");
        let mut connections = self.connections.lock().map_err(|_| "connection cache poisoned".to_string())?;
        if let Some(existing) = connections.get(&key) {
            return Ok(*existing);
        }
        let host_wide = wide_null(host);
        let handle = unsafe { WinHttpConnect(self.session, PCWSTR(host_wide.as_ptr()), port, 0) };
        if handle.is_null() {
            return Err(format!("WinHttpConnect failed for {key}"));
        }
        connections.insert(key, handle);
        Ok(handle)
    }

    pub fn cancel(&self, request_id: u64) {
        if let Ok(cancels) = self.cancels.lock() {
            if let Some(flag) = cancels.get(&request_id) {
                flag.store(true, Ordering::Relaxed);
            }
        }
    }

    /// Starts one request on its own worker thread. `emit` receives the frames
    /// (headers, hex chunks, done or error) in order.
    pub fn start(
        self: &Arc<Self>,
        request: AiRequest,
        emit: Arc<dyn Fn(HostMessage) + Send + Sync>,
    ) -> Result<(), String> {
        let parsed = parse_url(&request.url)?;
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut cancels = self.cancels.lock().map_err(|_| "cancel registry poisoned".to_string())?;
            cancels.insert(request.request_id, cancel.clone());
        }
        let transport = Arc::clone(self);
        let thread_emit = Arc::clone(&emit);
        std::thread::Builder::new()
            .name(format!("ai-request-{}", request.request_id))
            .spawn(move || {
                transport.run(&request, &parsed, cancel, thread_emit);
                if let Ok(mut cancels) = transport.cancels.lock() {
                    cancels.remove(&request.request_id);
                }
            })
            .map_err(|error| format!("failed to spawn AI worker: {error}"))?;
        Ok(())
    }

    fn run(&self, request: &AiRequest, parsed: &ParsedUrl, cancel: Arc<AtomicBool>, emit: Arc<dyn Fn(HostMessage) + Send + Sync>) {
        let request_id = request.request_id;
        macro_rules! fail {
            ($message:expr) => {{
                emit(HostMessage::AiError { request_id, message: $message });
                return;
            }};
        }

        ai_trace(&format!("request {request_id}: {} {}", request.method, parsed.path));
        ai_trace(&format!("request {request_id}: connecting to {}:{}", parsed.host, parsed.port));
        let connection = match self.connection(&parsed.host, parsed.port) {
            Ok(connection) => connection,
            Err(message) => fail!(message),
        };
        ai_trace(&format!("request {request_id}: connection ready"));
        let verb = wide_null(if request.method.is_empty() { "POST" } else { &request.method });
        let path = wide_null(&parsed.path);
        let flags = if parsed.secure { WINHTTP_FLAG_SECURE } else { windows::Win32::Networking::WinHttp::WINHTTP_OPEN_REQUEST_FLAGS(0) };
        let handle = unsafe {
            WinHttpOpenRequest(
                connection,
                PCWSTR(verb.as_ptr()),
                PCWSTR(path.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                std::ptr::null(),
                flags,
            )
        };
        if handle.is_null() {
            fail!("WinHttpOpenRequest failed".to_string());
        }

        ai_trace(&format!("request {request_id}: request handle opened"));
        let header_text = header_block(&request.headers);
        let header_wide = wide_null(&header_text);
        // WinHTTP validates the header block: when an explicit length is given it
        // must not include the terminating NUL, or the call fails with
        // E_INVALIDARG. The binding derives the length from the slice we pass.
        let header_slice = if header_wide.len() > 1 {
            Some(&header_wide[..header_wide.len() - 1])
        } else {
            None
        };
        let body_ptr = if request.body.is_empty() { None } else { Some(request.body.as_ptr() as *const core::ffi::c_void) };
        let body_len = request.body.len() as u32;
        ai_trace(&format!("request {request_id}: sending headers={} body={}", header_slice.map_or(0, |slice| slice.len()), body_len));
        let send = unsafe {
            WinHttpSendRequest(handle, header_slice, body_ptr, body_len, body_len, 0)
        };
        ai_trace(&format!("request {request_id}: sent (headers={} body={} bytes)", request.headers.len(), body_len));
        if let Err(error) = send {
            unsafe { let _ = WinHttpCloseHandle(handle); }
            fail!(format!("AI request failed to send: {error}"));
        }
        ai_trace(&format!("request {request_id}: response received"));
        if let Err(error) = unsafe { WinHttpReceiveResponse(handle, std::ptr::null_mut()) } {
            unsafe { let _ = WinHttpCloseHandle(handle); }
            fail!(format!("AI response failed: {error}"));
        }

        let mut status: u32 = 0;
        let mut status_len = std::mem::size_of::<u32>() as u32;
        unsafe {
            let _ = WinHttpQueryHeaders(
                handle,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                PCWSTR::null(),
                Some(&mut status as *mut u32 as *mut core::ffi::c_void),
                &mut status_len,
                std::ptr::null_mut(),
            );
        }
        let mut content_type_buffer = [0u16; 256];
        let mut content_type_len = (content_type_buffer.len() * 2) as u32;
        unsafe {
            let _ = WinHttpQueryHeaders(
                handle,
                WINHTTP_QUERY_CONTENT_TYPE,
                PCWSTR::null(),
                Some(content_type_buffer.as_mut_ptr() as *mut core::ffi::c_void),
                &mut content_type_len,
                std::ptr::null_mut(),
            );
        }
        let content_chars = (content_type_len as usize / 2).min(content_type_buffer.len());
        let content_type = String::from_utf16_lossy(&content_type_buffer[..content_chars])
            .trim_end_matches('\0')
            .to_string();
        ai_trace(&format!("request {request_id}: status {status} content-type {content_type:?}"));
        emit(HostMessage::AiHeaders { request_id, status, content_type: Some(content_type) });

        let mut buffer = vec![0u8; READ_CHUNK_BYTES];
        loop {
            if cancel.load(Ordering::Relaxed) {
                emit(HostMessage::AiError { request_id, message: "AI request aborted".to_string() });
                break;
            }
            let mut available: u32 = 0;
            if let Err(error) = unsafe { WinHttpQueryDataAvailable(handle, &mut available) } {
                emit(HostMessage::AiError { request_id, message: format!("AI stream interrupted: {error}") });
                break;
            }
            if available == 0 {
                emit(HostMessage::AiDone { request_id });
                break;
            }
            let to_read = available.min(READ_CHUNK_BYTES as u32);
            let mut read: u32 = 0;
            match unsafe { WinHttpReadData(handle, buffer.as_mut_ptr() as *mut core::ffi::c_void, to_read, &mut read) } {
                Ok(()) => {
                    if read == 0 {
                        emit(HostMessage::AiDone { request_id });
                        break;
                    }
                    emit(HostMessage::AiChunk { request_id, data: hex_encode(&buffer[..read as usize]) });
                }
                Err(error) => {
                    emit(HostMessage::AiError { request_id, message: format!("AI stream read failed: {error}") });
                    break;
                }
            }
        }
        unsafe { let _ = WinHttpCloseHandle(handle); }
    }
}

impl Drop for AiTransport {
    fn drop(&mut self) {
        if let Ok(mut connections) = self.connections.lock() {
            for handle in connections.drain() {
                unsafe { let _ = WinHttpCloseHandle(handle.1); }
            }
        }
        if !self.session.is_null() {
            unsafe { let _ = WinHttpCloseHandle(self.session); }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_parsing_covers_the_provider_shapes() {
        assert_eq!(
            parse_url("https://api.deepseek.com/v1/chat/completions").unwrap(),
            ParsedUrl {
                host: "api.deepseek.com".into(),
                port: 443,
                secure: true,
                path: "/v1/chat/completions".into()
            }
        );
        assert_eq!(
            parse_url("http://127.0.0.1:8080/v1/chat/completions?x=1").unwrap(),
            ParsedUrl { host: "127.0.0.1".into(), port: 8080, secure: false, path: "/v1/chat/completions?x=1".into() }
        );
        // No path: defaults to "/".
        assert_eq!(parse_url("https://example.com").unwrap().path, "/");
        // IPv6 literal.
        let ipv6 = parse_url("http://[::1]:9000/v1").unwrap();
        assert_eq!(ipv6.host, "::1");
        assert_eq!(ipv6.port, 9000);
        // Rejected shapes.
        assert!(parse_url("ftp://example.com/x").is_err());
        assert!(parse_url("example.com/x").is_err());
        assert!(parse_url("https://user:pass@example.com/x").is_err());
        assert!(parse_url("https://").is_err());
        assert!(parse_url("https://example.com:notaport/x").is_err());
    }

    #[test]
    fn hex_encoding_preserves_bytes_and_case() {
        assert_eq!(hex_encode(&[]), "");
        assert_eq!(hex_encode(&[0x00, 0x0f, 0xa5, 0xff]), "000fa5ff");
        // A multi-byte UTF-8 character survives the hex round trip.
        let text = "翻译".as_bytes();
        let hex = hex_encode(text);
        let mut decoded = Vec::new();
        for index in (0..hex.len()).step_by(2) {
            decoded.push(u8::from_str_radix(&hex[index..index + 2], 16).unwrap());
        }
        assert_eq!(decoded, text);
    }

    #[test]
    fn header_block_drops_injection_attempts() {
        let block = header_block(&[
            ("authorization".into(), "Bearer abc".into()),
            ("x-empty".into(), String::new()),
            ("bad\r\nInjected".into(), "value".into()),
            ("also-bad".into(), "value\nnext".into()),
        ]);
        assert_eq!(block, "authorization: Bearer abc\r\nx-empty: \r\n");
    }

    #[test]
    fn winhttp_session_can_be_created() {
        // No network traffic: creating the session and shutting it down only
        // touches winhttp.dll. Proves the bindings and the feature flags work.
        let transport = AiTransport::new().expect("WinHTTP session");
        drop(transport);
    }
}

