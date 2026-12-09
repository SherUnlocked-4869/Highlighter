//! Highlighter selection host.
//!
//! One long-lived process that owns the 划词工具栏 hot path end to end:
//! WH_MOUSE_LL/WH_KEYBOARD_LL hooks, UIA text acquisition and the native
//! toolbar window. The Electron main process keeps the control plane (settings,
//! AI, history) and talks to this process over JSONL on stdin/stdout; see
//! `src/protocol.rs` and `main/services/selection-rust-host.js`.
//!
//! Threads:
//!   * main/UI thread: window message loop, presentation decisions, pipe writes;
//!   * stdin reader: protocol frames -> AppEvent;
//!   * hook thread: low-level input hooks -> HookEvent;
//!   * acquisition thread: serialized UIA/MSAA text retrieval.
//!
//! Only the UI thread touches the window; only the acquisition thread touches
//! COM, mirroring the isolation the legacy utility-process host provided.

use std::io::{self, BufRead, BufReader, BufWriter, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::Arc;
use std::thread;
use std::time::Instant;

use highlighter_selection_host::ai::{AiRequest as AiRequestSpec, AiTransport};
use highlighter_selection_host::config::RuntimeConfig;
use highlighter_selection_host::fallback::ClipboardFallbackConfig;
use highlighter_selection_host::geometry::{self, RectI};
use highlighter_selection_host::hook::{self, HookEvent, HookHandle};
use highlighter_selection_host::protocol::{
    now_millis, HostMessage, PeerMessage, Point, SelectionEventData, StartOptions,
};
use highlighter_selection_host::selection::{Gesture, SelectionData};
use highlighter_selection_host::theme;
use highlighter_selection_host::transient::{
    diagnostics_json, Coordinator, CoordinatorSnapshot, Endpoint, TransientLease,
};
use highlighter_selection_host::uia::UiaClient;
use highlighter_selection_host::window::{drain_events, ShowPayload, ToolbarWindow, WindowEvent};

use windows::Win32::Foundation::{CloseHandle, HANDLE, POINT};
use windows::Win32::Graphics::Dwm::DwmFlush;
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST, HMONITOR,
};
use windows::Win32::System::Threading::{CreateEventW, ResetEvent, SetEvent};
use windows::Win32::UI::HiDpi::{
    GetDpiForMonitor, SetProcessDpiAwareness, SetProcessDpiAwarenessContext, MDT_EFFECTIVE_DPI,
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, PROCESS_PER_MONITOR_DPI_AWARE,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetCursorPos, GetForegroundWindow, MSG, MWMO_INPUTAVAILABLE, PM_REMOVE, QS_ALLINPUT,
};

const WM_QUIT_MESSAGE: u32 = 0x0012;
const MAX_PIPE_LINE_BYTES: usize = 1 << 20;

/// A Win32 event handle that worker threads may signal. Event handles are
/// process-wide kernel objects and safe to use from any thread, but the raw
/// pointer wrapper the windows crate exposes is not automatically Send.
#[derive(Clone, Copy)]
struct Waker(HANDLE);
unsafe impl Send for Waker {}
/// SetEvent is safe from any thread; the closure that carries a Waker into the
/// AI worker is shared by Arc, so Sync is the remaining marker.
unsafe impl Sync for Waker {}

impl Waker {
    fn signal(self) {
        let _ = unsafe { SetEvent(self.0) };
    }
}

/// Work items for the serialized acquisition thread. A warm request only asks
/// the target application's UIA provider to build its tree; it never produces a
/// selection.
#[derive(Debug)]
enum AcquireCommand {
    Warm,
    Acquire(AcquireRequest),
}

/// One retrieval request. The policy snapshot is taken when the gesture is
/// dispatched so a settings change cannot alter a retrieval already in flight.
#[derive(Debug)]
struct AcquireRequest {
    gesture: Gesture,
    fallback: FallbackOptions,
}

#[derive(Debug)]
struct FallbackOptions {
    enabled: bool,
    excluded_apps: Vec<String>,
    coordinator: CoordinatorSnapshot,
}

#[derive(Debug)]
enum AppEvent {
    /// A frame produced by a worker thread that the UI thread must write out.
    HostFrame(HostMessage),
    Peer(PeerMessage),
    PeerEof,
    Hook(HookEvent),
    Acquired(Option<SelectionData>),
    AcquireFailed(String),
}

struct Outbox {
    writer: BufWriter<io::Stdout>,
}

impl Outbox {
    fn new() -> Self {
        Outbox { writer: BufWriter::with_capacity(8 * 1024, io::stdout()) }
    }

    /// One JSON object per line. Returns false when the pipe is gone, which the
    /// application treats as "the parent died" and shuts down.
    fn send(&mut self, message: &HostMessage) -> bool {
        let frame = match serde_json::to_string(message) {
            Ok(frame) => frame,
            Err(error) => {
                eprintln!("selection-host: cannot serialise host message: {error}");
                return true;
            }
        };
        if self.writer.write_all(frame.as_bytes()).is_err() {
            return false;
        }
        if self.writer.write_all(b"\n").is_err() {
            return false;
        }
        self.writer.flush().is_ok()
    }

    fn status(&mut self, status: &str, hook_running: bool, reason: Option<String>) {
        let _ = self.send(&HostMessage::status(status, hook_running, reason));
    }
}

fn trace_enabled() -> bool {
    std::env::var_os("HIGHLIGHTER_SELECTION_HOST_TRACE").is_some()
}

fn trace(message: &str) {
    if trace_enabled() {
        eprintln!("selection-host: {message}");
    }
}

struct App {
    outbox: Outbox,
    config: RuntimeConfig,
    window: Box<ToolbarWindow>,
    hook_tx: Sender<HookEvent>,
    hook: Option<HookHandle>,
    acquire_tx: Sender<AcquireCommand>,
    /// One warm request already went out for the in-flight gesture.
    warm_sent: bool,
    /// Debug-only acquisition duration measurement.
    acquire_started_for_log: Option<Instant>,
    /// WinHTTP transport; None when the session could not be created, in which
    /// case the main process keeps using the openai SDK's network stack.
    ai: Option<Arc<AiTransport>>,
    /// Channel/waker used by AI worker threads to deliver frames to the UI thread.
    event_tx: Sender<AppEvent>,
    wake: Waker,
    /// HLC1 coordinator configuration shared with the acquisition and health
    /// threads. The UI thread owns every write.
    coordinator: Arc<Coordinator>,
    /// Serialized lease-health worker: one thread serves every configure/check
    /// round trip so a health check costs a pipe round trip, not a thread spawn.
    lease_tx: Sender<u64>,
    /// Set while the host is stopping; in-flight clipboard transactions abort
    /// between their bounded waits.
    stopping: Arc<AtomicBool>,
    started: bool,
    last_input_at: u64,
    acquiring: bool,
    /// When the in-flight acquisition started. UIA providers can block inside a
    /// COM call; the legacy worker abandoned a wedged retrieval after 2 s so the
    /// next selection was not permanently suppressed.
    acquire_started: Option<Instant>,
    candidate_at: Option<Instant>,
    last_text: String,
    last_program: String,
    quitting: bool,
}

impl App {
    #[allow(clippy::too_many_arguments)]
    fn new(
        outbox: Outbox,
        window: Box<ToolbarWindow>,
        acquire_tx: Sender<AcquireCommand>,
        wake: Waker,
        event_tx: Sender<AppEvent>,
        ai: Option<Arc<AiTransport>>,
        coordinator: Arc<Coordinator>,
        lease_tx: Sender<u64>,
        stopping: Arc<AtomicBool>,
    ) -> Result<Self, String> {
        let (hook_tx, hook_rx) = channel::<HookEvent>();
        // The hook thread only knows about HookEvent; this bridge puts its events
        // on the application queue AND wakes the UI thread, which is blocked in
        // MsgWaitForMultipleObjectsEx between selections.
        let bridge_tx = event_tx.clone();
        thread::Builder::new()
            .name("selection-host-hook-bridge".into())
            .spawn(move || {
                while let Ok(event) = hook_rx.recv() {
                    if bridge_tx.send(AppEvent::Hook(event)).is_err() {
                        break;
                    }
                    wake.signal();
                }
            })
            .map_err(|error| format!("hook bridge thread failed: {error}"))?;
        Ok(App {
            outbox,
            config: RuntimeConfig::default(),
            window,
            hook_tx,
            hook: None,
            acquire_tx,
            warm_sent: false,
            acquire_started_for_log: None,
            ai,
            event_tx,
            wake,
            coordinator,
            lease_tx,
            stopping,
            started: false,
            last_input_at: 0,
            acquiring: false,
            acquire_started: None,
            candidate_at: None,
            last_text: String::new(),
            last_program: String::new(),
            quitting: false,
        })
    }

    fn handle(&mut self, event: AppEvent) {
        match event {
            AppEvent::HostFrame(message) => {
                let _ = self.outbox.send(&message);
            }
            AppEvent::Peer(message) => self.handle_peer(message),
            AppEvent::PeerEof => {
                trace("stdin closed; shutting down");
                self.stopping.store(true, Ordering::Release);
                self.quitting = true;
            }
            AppEvent::Hook(event) => self.handle_hook(event),
            AppEvent::Acquired(data) => {
                self.acquiring = false;
                self.acquire_started = None;
                self.warm_sent = false;
                if let Some(started) = self.acquire_started_for_log.take() {
                    trace(&format!("UIA acquisition took {}us (result={})", started.elapsed().as_micros(), data.is_some()));
                }
                if let Some(data) = data {
                    self.present(data);
                } else if let Some(candidate_at) = self.candidate_at.take() {
                    trace(&format!("selection dropped after {}us (no text)", candidate_at.elapsed().as_micros()));
                }
            }
            AppEvent::AcquireFailed(message) => {
                self.acquiring = false;
                self.acquire_started = None;
                self.candidate_at = None;
                eprintln!("selection-host: acquisition failed: {message}");
            }
        }
    }

    fn handle_peer(&mut self, message: PeerMessage) {
        match message {
            PeerMessage::Start { options } => self.start(options),
            PeerMessage::UpdateOptions { options } => self.update_options(options),
            PeerMessage::Ping => {
                let _ = self.outbox.send(&HostMessage::Pong {
                    hook_running: self.started,
                    last_input_at: self.last_input_at,
                    pid: std::process::id(),
                    clipboard_coordinator: Some(diagnostics_json(self.coordinator.required())),
                });
            }
            PeerMessage::Stop { reason } => {
                let _ = reason;
                self.stopping.store(true, Ordering::Release);
                self.stop_hooks();
                self.window.hide();
                self.outbox.status("stopped", false, Some("peer-stop".into()));
            }
            PeerMessage::Dispose => {
                self.stopping.store(true, Ordering::Release);
                self.stop_hooks();
                self.window.hide();
                self.outbox.status("stopped", false, Some("dispose".into()));
                self.quitting = true;
            }
            PeerMessage::ToolbarVisibility { visible } => {
                // The native host owns presentation; a stale visibility mirror
                // from the legacy domain must not fight it, but hiding on
                // `visible == false` is harmless and keeps the two paths
                // consistent if both are ever armed.
                if !visible {
                    self.window.hide();
                }
            }
            PeerMessage::AiRequest { request_id, url, method, headers, body } => {
                let Some(ai) = self.ai.clone() else {
                    let _ = self.outbox.send(&HostMessage::AiError {
                        request_id,
                        message: "AI transport is unavailable".to_string(),
                    });
                    return;
                };
                let spec = AiRequestSpec {
                    request_id,
                    url,
                    method,
                    headers,
                    body: body.into_bytes(),
                };
                let tx = self.event_tx.clone();
                let waker = self.wake;
                let emit: Arc<dyn Fn(HostMessage) + Send + Sync> = Arc::new(move |message: HostMessage| {
                    if tx.send(AppEvent::HostFrame(message)).is_ok() {
                        waker.signal();
                    }
                });
                if let Err(message) = ai.start(spec, emit) {
                    let _ = self.outbox.send(&HostMessage::AiError { request_id, message });
                }
            }
            PeerMessage::AiCancel { request_id } => {
                if let Some(ai) = self.ai.as_ref() {
                    ai.cancel(request_id);
                }
            }
            PeerMessage::SetClipboardCoordinator { request_id, endpoint } => {
                self.set_clipboard_coordinator(request_id, endpoint);
            }
            PeerMessage::CheckClipboardCoordinator { request_id } => {
                if !self.coordinator.required() {
                    let _ = self.outbox.send(&HostMessage::ClipboardCoordinatorAck {
                        request_id,
                        ok: false,
                        code: "COORDINATOR_UNAVAILABLE".to_string(),
                    });
                    return;
                }
                self.spawn_lease_health(request_id);
            }
        }
    }

    /// Apply a private HLC1 endpoint and acknowledge only after a real lease
    /// handshake succeeded. Credentials never reach logs or diagnostics; a bad
    /// endpoint fails closed (`required` stays true until a valid one arrives).
    fn set_clipboard_coordinator(&mut self, request_id: u64, endpoint: serde_json::Value) {
        let ack = |ok: bool, code: &str| HostMessage::ClipboardCoordinatorAck {
            request_id,
            ok,
            code: code.to_string(),
        };
        if self.acquiring {
            // The legacy addon also refuses while a retrieval is in flight.
            let _ = self.outbox.send(&ack(false, "SELECTION_BUSY"));
            return;
        }
        if endpoint.is_null() {
            self.coordinator.set_endpoint(None);
            let _ = self.outbox.send(&ack(true, "APPLIED"));
            return;
        }
        let Some(parsed) = Endpoint::from_json(&endpoint, std::process::id()) else {
            let _ = self.outbox.send(&ack(false, "INVALID_COORDINATOR"));
            return;
        };
        self.coordinator.set_endpoint(Some(parsed));
        self.spawn_lease_health(request_id);
    }

    /// Run one begin+end lease round trip on the shared health worker and
    /// acknowledge the pending request. Blocking pipe I/O (up to ~200 ms worst
    /// case) must not block the UI thread that also serves heartbeats.
    fn spawn_lease_health(&mut self, request_id: u64) {
        let _ = self.lease_tx.send(request_id);
    }

    fn start(&mut self, options: StartOptions) {
        if let Err(message) = self.config.apply(options) {
            eprintln!("selection-host: refusing start: {message}");
            let _ = self.outbox.send(&HostMessage::Error { message: message.clone() });
            self.outbox.status("start-failed", false, Some(message));
            return;
        }
        // Clipboard history enabled means the host must hold HLC1 leases: fail
        // closed until the parent configures an endpoint.
        self.coordinator
            .set_required(self.config.clipboard_coordination_required());
        self.stopping.store(false, Ordering::Release);
        if let Some(toolbar) = self.config.toolbar() {
            if let Err(message) = self.window.apply_config(toolbar) {
                eprintln!("selection-host: toolbar config failed: {message}");
            }
            let primary = unsafe { MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTONEAREST) };
            let scale = monitor_scale(primary);
            match self.window.prepare(toolbar, scale) {
                Ok(()) => trace("toolbar surface prepared ahead of the first selection"),
                Err(message) => eprintln!("selection-host: toolbar prepare failed: {message}"),
            }
        }
        if self.hook.is_none() {
            match hook::spawn(self.hook_tx.clone()) {
                Ok(handle) => self.hook = Some(handle),
                Err(message) => {
                    eprintln!("selection-host: hook start failed: {message}");
                    let _ = self.outbox.send(&HostMessage::Error { message: message.clone() });
                    self.outbox.status("start-failed", false, Some(message));
                    return;
                }
            }
        }
        self.started = true;
        self.last_input_at = now_millis();
        trace("hook started");
        self.outbox.status("started", true, None);
    }

    fn update_options(&mut self, options: StartOptions) {
        let toolbar_before = self.config.toolbar().cloned();
        if let Err(message) = self.config.apply(options) {
            eprintln!("selection-host: update-options refused: {message}");
            let _ = self.outbox.send(&HostMessage::Error { message });
            return;
        }
        self.coordinator
            .set_required(self.config.clipboard_coordination_required());
        self.stopping.store(false, Ordering::Release);
        let Some(toolbar) = self.config.toolbar().cloned() else { return };
        if toolbar_before.as_ref().map(|before| before.width != toolbar.width || before.actions != toolbar.actions)
            == Some(true)
            || toolbar_before.is_none()
        {
            if let Err(message) = self.window.apply_config(&toolbar) {
                eprintln!("selection-host: toolbar re-config failed: {message}");
            }
        } else if let Err(message) = self.window.apply_config(&toolbar) {
            eprintln!("selection-host: toolbar appearance update failed: {message}");
        }
        if !toolbar.enabled || toolbar.game_mode {
            self.window.hide();
        }
    }

    fn stop_hooks(&mut self) {
        self.started = false;
        if let Some(mut handle) = self.hook.take() {
            handle.stop();
        }
    }

    fn handle_hook(&mut self, event: HookEvent) {
        self.last_input_at = now_millis();
        match event {
            HookEvent::DragStarted => {
                if self.warm_sent || self.acquiring {
                    return;
                }
                self.warm_sent = true;
                let _ = self.acquire_tx.send(AcquireCommand::Warm);
            }
            HookEvent::SelectionCandidate(gesture) => {
                self.warm_sent = false;
                if self.acquiring {
                    trace("selection candidate dropped while acquisition is in flight");
                    return;
                }
                self.acquiring = true;
                self.acquire_started = Some(Instant::now());
                self.acquire_started_for_log = Some(Instant::now());
                self.candidate_at = Some(Instant::now());
                let request = AcquireRequest {
                    gesture,
                    fallback: FallbackOptions {
                        enabled: self.config.enable_clipboard(),
                        excluded_apps: self.config.clipboard_excluded_apps().to_vec(),
                        coordinator: self.coordinator.snapshot(),
                    },
                };
                if self.acquire_tx.send(AcquireCommand::Acquire(request)).is_err() {
                    self.acquiring = false;
                    self.acquire_started = None;
                    self.candidate_at = None;
                }
            }
            HookEvent::MouseDown { x, y } => {
                if self.window.is_visible() {
                    let rect = self.window.rect_phys();
                    let inside = x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
                    if !inside {
                        self.window.hide();
                    }
                }
            }
            HookEvent::KeyDown | HookEvent::Wheel => {
                if self.window.is_visible() {
                    self.window.hide();
                }
            }
        }
    }

    fn present(&mut self, data: SelectionData) {
        let Some(candidate_at) = self.candidate_at.take() else { return };
        let text = data.text.trim().to_string();
        self.last_program = data.program_name.clone();
        self.last_text = text.clone();
        if !self.config.should_present(&data.program_name, text.len()) {
            return;
        }
        let Some(toolbar) = self.config.toolbar().cloned() else { return };
        let cursor = cursor_position();
        let probe = anchor_probe_point(&data, cursor);
        let monitor = unsafe { MonitorFromPoint(POINT { x: probe.x, y: probe.y }, MONITOR_DEFAULTTONEAREST) };
        let scale = monitor_scale(monitor);
        let anchor = geometry::resolve_anchor(
            data.pos_level,
            data.start_bottom,
            data.end_bottom,
            data.mouse_end,
            cursor,
            scale,
        );
        let work_area = monitor_work_area(monitor);
        let layout = geometry::compute_layout(&toolbar.actions, toolbar.width, toolbar.height);
        let position = geometry::place_toolbar(&anchor, toolbar.width, toolbar.height, work_area, scale);
        let appearance_theme = theme::resolve(&toolbar.appearance.theme, &toolbar.appearance.main_color);
        let payload = ShowPayload {
            text: text.clone(),
            config: toolbar.clone(),
            theme: appearance_theme,
            layout,
            position: POINT { x: position.x, y: position.y },
            scale,
        };
        match self.window.show(&payload) {
            Ok(timing) => {
                let mut presented_micros = timing.show_micros;
                if trace_enabled() {
                    let flush_start = Instant::now();
                    let _ = unsafe { DwmFlush() };
                    presented_micros = timing.show_micros + flush_start.elapsed().as_micros() as u64;
                }
                let total_micros = candidate_at.elapsed().as_micros() as u64;
                trace(&format!(
                    "selection shown: text={} chars program={} method={} posLevel={} paint={}us show={}us presented={}us total={}us",
                    text.len(),
                    data.program_name,
                    data.method,
                    data.pos_level,
                    timing.paint_micros,
                    timing.show_micros,
                    presented_micros,
                    total_micros
                ));
                let placement = self.window.placement_dip();
                let trigger = trigger_name(&data);
                let event = SelectionEventData {
                    text,
                    program_name: data.program_name,
                    method: data.method,
                    pos_level: data.pos_level,
                    start_top: data.start_top,
                    start_bottom: data.start_bottom,
                    end_top: data.end_top,
                    end_bottom: data.end_bottom,
                    mouse_pos_start: data.mouse_start,
                    mouse_pos_end: data.mouse_end,
                    presented_by_native: true,
                    toolbar: placement,
                    trigger,
                    show_micros: total_micros,
                };
                let _ = self.outbox.send(&HostMessage::Event { event: "text-selection".to_string(), data: event });
            }
            Err(message) => eprintln!("selection-host: toolbar show failed: {message}"),
        }
    }

    fn handle_window_event(&mut self, event: WindowEvent) {
        match event {
            WindowEvent::Action(index) => {
                let Some(action_id) = self.window.action_id(index).map(str::to_string) else { return };
                let text = self.last_text.clone();
                let program = self.last_program.clone();
                self.window.hide();
                let _ = self.outbox.send(&HostMessage::ToolbarAction { action: action_id, text, program_name: program });
            }
            WindowEvent::HoverLeft => {}
        }
    }
}

fn trigger_name(data: &SelectionData) -> String {
    if data.pos_level >= 3 {
        // A UIA rectangle pair is the common case; the gesture kind is not
        // carried through the worker result, so report the generic path.
        return "drag".to_string();
    }
    if data.pos_level == 1 {
        "doubleClick".to_string()
    } else {
        "drag".to_string()
    }
}

fn cursor_position() -> Point {
    let mut point = POINT { x: 0, y: 0 };
    let _ = unsafe { GetCursorPos(&mut point) };
    Point { x: point.x, y: point.y }
}

fn anchor_probe_point(data: &SelectionData, cursor: Point) -> Point {
    if data.pos_level > 1 {
        if data.end_bottom.is_valid() {
            return data.end_bottom;
        }
        if data.mouse_end.is_valid() {
            return data.mouse_end;
        }
    } else if data.pos_level == 1 && data.mouse_end.is_valid() {
        return data.mouse_end;
    }
    cursor
}

fn monitor_scale(monitor: HMONITOR) -> f64 {
    let mut dpi_x = 96u32;
    let mut dpi_y = 96u32;
    let _ = unsafe { GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y) };
    f64::from(dpi_x.max(48)) / 96.0
}

fn monitor_work_area(monitor: HMONITOR) -> RectI {
    let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
    if unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool() {
        RectI {
            x: info.rcWork.left,
            y: info.rcWork.top,
            width: info.rcWork.right - info.rcWork.left,
            height: info.rcWork.bottom - info.rcWork.top,
        }
    } else {
        RectI { x: 0, y: 0, width: 1920, height: 1080 }
    }
}

fn spawn_stdin_reader(tx: Sender<AppEvent>, wake: Waker) {
    thread::Builder::new()
        .name("selection-host-stdin".into())
        .spawn(move || {
            let stdin = io::stdin();
            let mut reader = BufReader::new(stdin.lock());
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) => {
                        let _ = tx.send(AppEvent::PeerEof);
                        wake.signal();
                        break;
                    }
                    Ok(_) => {
                        let payload = line.trim_end_matches(['\r', '\n']);
                        if payload.is_empty() {
                            continue;
                        }
                        if payload.len() > MAX_PIPE_LINE_BYTES {
                            eprintln!("selection-host: dropping oversized peer frame ({} bytes)", payload.len());
                            continue;
                        }
                        match serde_json::from_str::<PeerMessage>(payload) {
                            Ok(message) => {
                                if tx.send(AppEvent::Peer(message)).is_err() {
                                    break;
                                }
                            }
                            Err(error) => eprintln!("selection-host: peer frame rejected: {error}"),
                        }
                        wake.signal();
                    }
                    Err(error) => {
                        eprintln!("selection-host: stdin read failed: {error}");
                        let _ = tx.send(AppEvent::PeerEof);
                        wake.signal();
                        break;
                    }
                }
            }
        })
        .expect("stdin reader thread");
}

fn spawn_acquisition(
    tx: Sender<AppEvent>,
    wake: Waker,
    stopping: Arc<AtomicBool>,
) -> Sender<AcquireCommand> {
    let (gesture_tx, gesture_rx) = channel::<AcquireCommand>();
    thread::Builder::new()
        .name("selection-host-uia".into())
        .spawn(move || {
            // COM MTA lives for the whole thread; the client is reused so the
            // CUIAutomation instance is built once, like the legacy worker.
            let mut client: Option<UiaClient> = None;
            while let Ok(command) = gesture_rx.recv() {
                if client.is_none() {
                    match UiaClient::new() {
                        Ok(created) => client = Some(created),
                        Err(message) => {
                            let _ = tx.send(AppEvent::AcquireFailed(format!("COM/UIA init failed: {message}")));
                            wake.signal();
                            continue;
                        }
                    }
                }
                let hwnd = unsafe { GetForegroundWindow() };
                match command {
                    AcquireCommand::Warm => {
                        if let Some(client) = client.as_mut() {
                            client.warm(hwnd);
                        }
                    }
                    AcquireCommand::Acquire(request) => {
                        let AcquireRequest { gesture, fallback } = request;
                        let FallbackOptions { enabled, excluded_apps, coordinator } = fallback;
                        let flag = stopping.clone();
                        let stopping_closure = move || flag.load(Ordering::Acquire);
                        let config = ClipboardFallbackConfig {
                            enabled,
                            excluded_apps: &excluded_apps,
                            coordinator,
                            stopping: &stopping_closure,
                        };
                        let result = client
                            .as_mut()
                            .and_then(|client| client.acquire(hwnd, &gesture, &config));
                        if tx.send(AppEvent::Acquired(result)).is_err() {
                            break;
                        }
                        wake.signal();
                    }
                }
            }
        })
        .expect("acquisition thread");
    gesture_tx
}

fn spawn_lease_worker(
    coordinator: Arc<Coordinator>,
    tx: Sender<AppEvent>,
    wake: Waker,
) -> Sender<u64> {
    let (job_tx, job_rx) = channel::<u64>();
    thread::Builder::new()
        .name("selection-host-lease".into())
        .spawn(move || {
            while let Ok(request_id) = job_rx.recv() {
                let snapshot = coordinator.snapshot();
                let mut lease = TransientLease::new(snapshot.clone(), true);
                let available = lease.valid() && lease.finish([0; 5], 2);
                drop(lease);
                let ok = available && snapshot.current();
                let message = HostMessage::ClipboardCoordinatorAck {
                    request_id,
                    ok,
                    code: if ok { "APPLIED" } else { "COORDINATOR_UNAVAILABLE" }.to_string(),
                };
                if tx.send(AppEvent::HostFrame(message)).is_ok() {
                    wake.signal();
                }
            }
        })
        .expect("lease worker thread");
    job_tx
}

fn install_dpi_awareness() {
    let result = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    if result.is_err() {
        let _ = unsafe { SetProcessDpiAwareness(PROCESS_PER_MONITOR_DPI_AWARE) };
    }
}

fn main() {
    if std::env::args().any(|argument| argument == "--benchmark-toolbar") {
        run_toolbar_benchmark();
        return;
    }
    install_dpi_awareness();
    // Nothing in this process is a console app; stderr still reaches the parent
    // through the piped handle, which is where diagnostics belong (stdout is the
    // protocol channel).
    let window = match ToolbarWindow::create() {
        Ok(window) => window,
        Err(message) => {
            eprintln!("selection-host: cannot create toolbar window: {message}");
            std::process::exit(2);
        }
    };
    let wake = match unsafe { CreateEventW(None, false, false, None) } {
        Ok(handle) => handle,
        Err(error) => {
            eprintln!("selection-host: CreateEventW failed: {error}");
            std::process::exit(2);
        }
    };
    let (event_tx, event_rx) = channel::<AppEvent>();
    let waker = Waker(wake);
    let coordinator = Coordinator::new();
    let lease_tx = spawn_lease_worker(coordinator.clone(), event_tx.clone(), waker);
    let stopping = Arc::new(AtomicBool::new(false));
    let acquire_tx = spawn_acquisition(event_tx.clone(), waker, stopping.clone());
    spawn_stdin_reader(event_tx.clone(), waker);
    let ai = match AiTransport::new() {
        Ok(transport) => {
            trace("WinHTTP AI transport ready");
            Some(transport)
        }
        Err(message) => {
            eprintln!("selection-host: AI transport unavailable: {message}");
            None
        }
    };
    let outbox = Outbox::new();
    let mut app = match App::new(outbox, window, acquire_tx, waker, event_tx, ai, coordinator, lease_tx, stopping) {
        Ok(app) => app,
        Err(message) => {
            eprintln!("selection-host: startup failed: {message}");
            std::process::exit(2);
        }
    };
    // Ready before any command: the supervisor starts its heartbeat as soon as
    // the host object exists, exactly like the utility-process host.
    let _ = app.outbox.send(&HostMessage::Ready {
        pid: std::process::id(),
        protocol_version: highlighter_selection_host::protocol::PROTOCOL_VERSION,
        ai_transport: app.ai.is_some(),
    });

    let mut running = true;
    while running {
        // Drain application events first; input hooks and the pipe both push
        // into this queue and set the Win32 wake event.
        loop {
            match event_rx.try_recv() {
                Ok(event) => {
                    app.handle(event);
                    if app.quitting {
                        running = false;
                        break;
                    }
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => break,
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    running = false;
                    break;
                }
            }
        }
        if !running {
            break;
        }
        loop {
            let mut message = MSG::default();
            let has_message = unsafe { windows::Win32::UI::WindowsAndMessaging::PeekMessageW(&mut message, None, 0, 0, PM_REMOVE) };
            if !has_message.as_bool() {
                break;
            }
            if message.message == WM_QUIT_MESSAGE {
                running = false;
                break;
            }
            unsafe {
                let _ = windows::Win32::UI::WindowsAndMessaging::TranslateMessage(&message);
                windows::Win32::UI::WindowsAndMessaging::DispatchMessageW(&message);
            }
        }
        if !running {
            break;
        }
        for event in drain_events() {
            app.handle_window_event(event);
        }
        // A UIA provider may block its COM call; do not let one wedged retrieval
        // suppress every later selection (the legacy worker uses 2 s).
        if let Some(started) = app.acquire_started {
            if started.elapsed().as_millis() > 2000 {
                trace("abandoning a wedged UIA acquisition; next selection may retry");
                app.acquiring = false;
                app.acquire_started = None;
                app.candidate_at = None;
            }
        }
        if app.quitting {
            break;
        }
        unsafe {
            windows::Win32::UI::WindowsAndMessaging::MsgWaitForMultipleObjectsEx(
                Some(&[wake]),
                u32::MAX,
                QS_ALLINPUT,
                MWMO_INPUTAVAILABLE,
            );
            let _ = ResetEvent(wake);
        }
    }
    app.stop_hooks();
    let _ = unsafe { CloseHandle(wake) };
    trace("selection host exited");
}

// ---------------------------------------------------------------------------
// Self benchmark: native/selection-host --benchmark-toolbar
//
// Measures the numbers the delivery report quotes:
//   * warm paint:    the Direct2D pass into the layered surface;
//   * warm presented: paint + DwmFlush (the compositor committed the frame);
//   * cold:          window creation INCLUDED, i.e. what a session pays when the
//                    legacy Electron path had to rebuild its toolbar window.
// It parks the strip against the right edge of the work area and hides it
// between samples; nothing is left on screen when it exits.
// ---------------------------------------------------------------------------

fn percentile(sorted: &[u64], fraction: f64) -> u64 {
    if sorted.is_empty() {
        return 0;
    }
    let index = ((sorted.len() as f64 * fraction).ceil() as usize).saturating_sub(1).min(sorted.len() - 1);
    sorted[index]
}

fn summarise(samples: &mut [u64]) -> serde_json::Value {
    samples.sort_unstable();
    serde_json::json!({
        "count": samples.len(),
        "p50": percentile(samples, 0.50),
        "p90": percentile(samples, 0.90),
        "p95": percentile(samples, 0.95),
        "max": samples.last().copied().unwrap_or(0),
        "min": samples.first().copied().unwrap_or(0),
    })
}

fn benchmark_actions() -> Vec<highlighter_selection_host::protocol::ToolbarAction> {
    use highlighter_selection_host::protocol::ToolbarAction;
    [
        ("copy", "复制", "copy", "local"),
        ("search", "搜索", "search", "local"),
        ("translate", "翻译", "translate", "ai"),
        ("explain", "解释", "lightbulb", "ai"),
    ]
    .into_iter()
    .map(|(id, label, icon, kind)| ToolbarAction {
        id: id.to_string(),
        label: label.to_string(),
        icon: icon.to_string(),
        kind: kind.to_string(),
    })
    .collect()
}

fn run_toolbar_benchmark() {
    use highlighter_selection_host::protocol::{Appearance, ToolbarConfig};
    install_dpi_awareness();
    // An idle DwmFlush waits for the next composition. When the display is
    // powered down (or the session is locked) that never arrives and the call
    // blocks for far longer than a frame; presented-latency numbers measured in
    // that state are meaningless and the report says so.
    let idle_start = Instant::now();
    let _ = unsafe { DwmFlush() };
    let idle_dwm_flush_micros = idle_start.elapsed().as_micros() as u64;
    let presented_comparable = idle_dwm_flush_micros < 50_000;
    let samples: usize = std::env::args()
        .position(|argument| argument == "--samples")
        .and_then(|index| std::env::args().nth(index + 1))
        .and_then(|value| value.parse().ok())
        .unwrap_or(120);
    let actions = benchmark_actions();
    let width = geometry::toolbar_width_dip(&actions);
    let config = ToolbarConfig {
        enabled: true,
        game_mode: false,
        actions: actions.clone(),
        width,
        height: 40.0,
        appearance: Appearance { theme: "light".to_string(), main_color: "#e5a44c".to_string(), radius: 13.0 },
        filters: Vec::new(),
        debug: false,
    };
    let layout = geometry::compute_layout(&actions, width, 40.0);
    let theme = theme::resolve("light", "#e5a44c");
    let monitor = unsafe { MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTONEAREST) };
    let scale = monitor_scale(monitor);
    let work = monitor_work_area(monitor);
    let position = POINT {
        x: work.x + work.width - (width * scale).round() as i32 - 8,
        y: work.y + 8,
    };
    let payload = ShowPayload {
        text: "benchmark selection text".to_string(),
        config: config.clone(),
        theme,
        layout: layout.clone(),
        position,
        scale,
    };
    let mut window = match ToolbarWindow::create() {
        Ok(window) => window,
        Err(message) => {
            eprintln!("benchmark: cannot create toolbar window: {message}");
            return;
        }
    };
    for _ in 0..10 {
        let _ = window.show(&payload);
        std::thread::sleep(std::time::Duration::from_millis(20));
        window.hide();
    }
    let mut paints = Vec::with_capacity(samples);
    let mut shows = Vec::with_capacity(samples);
    let mut presented = Vec::with_capacity(samples);
    for _ in 0..samples {
        match window.show(&payload) {
            Ok(timing) => {
                let flush = Instant::now();
                let _ = unsafe { DwmFlush() };
                paints.push(timing.paint_micros);
                shows.push(timing.show_micros);
                presented.push(timing.show_micros + flush.elapsed().as_micros() as u64);
            }
            Err(message) => eprintln!("benchmark: show failed: {message}"),
        }
        window.hide();
        std::thread::sleep(std::time::Duration::from_millis(8));
    }
    let mut cold = Vec::with_capacity(12);
    for _ in 0..12 {
        drop(window);
        let started = Instant::now();
        window = match ToolbarWindow::create() {
            Ok(window) => window,
            Err(message) => {
                eprintln!("benchmark: recreate failed: {message}");
                return;
            }
        };
        let _ = window.show(&payload);
        let _ = unsafe { DwmFlush() };
        cold.push(started.elapsed().as_micros() as u64);
        window.hide();
        std::thread::sleep(std::time::Duration::from_millis(16));
    }
    let report = serde_json::json!({
        "kind": "selection-toolbar-native",
        "host": {
            "dpiScale": scale,
            "workArea": { "x": work.x, "y": work.y, "width": work.width, "height": work.height },
            "toolbar": { "width": width, "height": 40.0 },
            "samples": samples,
        },
        "warm": {
            "paintMicros": summarise(&mut paints),
            "showMicros": summarise(&mut shows),
            "presentedMicros": summarise(&mut presented),
        },
        "coldMicros": summarise(&mut cold),
        "presentedComparable": presented_comparable,
        "idleDwmFlushMicros": idle_dwm_flush_micros,
    });
    println!("{}", serde_json::to_string_pretty(&report).unwrap());
}


