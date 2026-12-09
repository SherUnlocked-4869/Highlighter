//! Global low-level input hooks and selection gesture detection.
//!
//! OWNERSHIP: this file is implemented by the hook/UIA workstream. Keep the
//! public surface (`HookEvent`, `HookHandle`, `spawn`) stable; `main.rs` drives
//! it from the UI thread and must not block on it.
//!
//! Design (ported from `vendor/selection-hook/src/windows/selection_hook.cc`):
//!   * one dedicated thread installs `WH_MOUSE_LL` + `WH_KEYBOARD_LL` with
//!     `SetWindowsHookExW`, reports readiness to `spawn`, then pumps a plain
//!     `GetMessageW` loop. `HookHandle::stop` posts `WM_QUIT`; the thread
//!     removes both hooks and exits.
//!   * the hook callbacks run inside the system input path, so they only do
//!     cheap work: snapshot the event-time state (`MSLLHOOKSTRUCT` /
//!     `KBDLLHOOKSTRUCT` `time`, position, window handle, window rect,
//!     modifiers) and feed the gesture detector. They never call UIA/MSAA or
//!     touch the clipboard and they never log. Forwarded events travel through
//!     the unbounded `std::sync::mpsc` channel.
//!   * gesture classification uses the hook event timestamps, never
//!     `GetTickCount()` at drain time: the two branches of the product differ
//!     by how long events can sit queued, and the legacy comment
//!     (`selection_hook.cc:1209-1212`) calls that out explicitly.
//!   * injected input is ignored for both forwarding and detection. The legacy
//!     addon re-detects gestures from its own synthesized Ctrl+C keystrokes; for
//!     the toolbar path that must never produce a selection candidate.
//!
//! Detection rules (legacy constants, `selection_hook.cc:77-81`):
//!   * drag: `dt <= 8000 ms`, distance `>= 8 px`, same event-time `HWND` and the
//!     window rect did not move (2 px per edge);
//!   * double click: current down→up `dt <= GetDoubleClickTime()`, distance
//!     `<= 3 px`, previous click was valid, previous up→down gap
//!     `<= GetDoubleClickTime()`, previous up→current up `<= 3 px`, same
//!     `HWND`/rect;
//!   * shift click: no drag/double click, event-time Shift down, Ctrl and Alt up.

use std::cell::RefCell;
use std::sync::mpsc::{self, Sender};

use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::System::DataExchange::GetClipboardSequenceNumber;
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, GetDoubleClickTime, VIRTUAL_KEY, VK_CONTROL, VK_MENU, VK_SHIFT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, GetCursorInfo, GetForegroundWindow, GetMessageW,
    GetWindowRect, CURSORINFO, KBDLLHOOKSTRUCT, LLKHF_INJECTED, LLMHF_INJECTED, MSG,
    MSLLHOOKSTRUCT, PM_NOREMOVE, PeekMessageW, SetWindowsHookExW, TranslateMessage,
    UnhookWindowsHookEx, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_LBUTTONDOWN, WM_LBUTTONUP,
    WM_MOUSEHWHEEL, WM_MOUSEMOVE, WM_MOUSEWHEEL, WM_SYSKEYDOWN, WM_USER, WindowFromPoint, HC_ACTION,
};

use crate::protocol::Point;
use crate::selection::{Gesture, GestureKind};
use crate::transient;

/// Maximum mouse-down → mouse-up delay that still counts as a drag (ms).
pub const MAX_DRAG_TIME_MS: u32 = 8000;
/// Minimum mouse-down → mouse-up distance that counts as a drag (physical px).
pub const MIN_DRAG_DISTANCE: f64 = 8.0;
/// Maximum distance between down/up (and between consecutive clicks) for a
/// double click (physical px).
pub const DOUBLE_CLICK_MAX_DISTANCE: f64 = 3.0;
/// Per-edge tolerance when deciding whether the target window moved (px).
pub const WINDOW_MOVE_TOLERANCE: i32 = 2;

/// Events the hook thread publishes to the application.
#[derive(Debug, Clone)]
pub enum HookEvent {
    /// The user just finished a gesture that selected text. The acquisition
    /// thread resolves the foreground window itself, mirroring the legacy
    /// addon's drain-time `GetForegroundWindow()` behaviour.
    SelectionCandidate(Gesture),
    /// A real (non-injected) mouse-down at a physical screen point. The
    /// application uses it to hide a visible toolbar when the click landed
    /// outside it.
    MouseDown { x: i32, y: i32 },
    /// The pointer moved far enough, with the left button still down, to become
    /// a drag. Emitted once per gesture, before mouse-up, so the acquisition
    /// thread can warm the target application's UIA tree while the user is still
    /// dragging (Chromium builds its accessibility tree on first query).
    DragStarted,
    /// Any real key-down. Hides a visible toolbar.
    KeyDown,
    /// Any wheel tick. Hides a visible toolbar.
    Wheel,
}

/// Handle for the hook thread. Dropping it stops the hooks and joins.
pub struct HookHandle {
    thread_id: u32,
    join: Option<std::thread::JoinHandle<()>>,
}

impl HookHandle {
    pub fn new(thread_id: u32, join: std::thread::JoinHandle<()>) -> Self {
        HookHandle { thread_id, join: Some(join) }
    }

    /// Posts WM_QUIT to the hook thread and joins it. Idempotent.
    pub fn stop(&mut self) {
        if let Some(join) = self.join.take() {
            unsafe {
                let _ = windows::Win32::UI::WindowsAndMessaging::PostThreadMessageW(
                    self.thread_id,
                    windows::Win32::UI::WindowsAndMessaging::WM_QUIT,
                    windows::Win32::Foundation::WPARAM(0),
                    windows::Win32::Foundation::LPARAM(0),
                );
            }
            let _ = join.join();
        }
    }
}

impl Drop for HookHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Automation escape hatch: real users never set this, but the real-device
/// probe drives the mouse with SendInput/mouse_event, which Windows marks as
/// injected. Without it every synthetic gesture would be filtered out and the
/// end-to-end path could not be exercised on a test desktop.
fn hook_trace_enabled() -> bool {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ENABLED.get_or_init(|| std::env::var_os("HIGHLIGHTER_SELECTION_HOST_TRACE").is_some())
}

fn allow_injected_input() -> bool {
    static ALLOW: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ALLOW.get_or_init(|| std::env::var_os("HIGHLIGHTER_SELECTION_HOST_ALLOW_INJECTED").is_some())
}

/// A physical-screen position as stored by the gesture detector.
fn to_point(position: POINT) -> Point {
    Point { x: position.x, y: position.y }
}

/// Current cursor handle (`HCURSOR`) as an integer. Captured in the hook
/// callback so the value is the event-time cursor, like the legacy addon's
/// `MSLLHOOKSTRUCT` companion data.
fn current_cursor() -> isize {
    let mut info = CURSORINFO { cbSize: std::mem::size_of::<CURSORINFO>() as u32, ..Default::default() };
    if unsafe { GetCursorInfo(&mut info) }.is_ok() {
        info.hCursor.0 as isize
    } else {
        0
    }
}

fn point_distance(a: Point, b: Point) -> f64 {
    let dx = f64::from(a.x - b.x);
    let dy = f64::from(a.y - b.y);
    (dx * dx + dy * dy).sqrt()
}

/// True when two event-time window handles identify the same window.
fn same_window(a: HWND, b: HWND) -> bool {
    !a.0.is_null() && a.0 == b.0
}

/// True when any edge of the window moved more than
/// [`WINDOW_MOVE_TOLERANCE`] pixels between two event-time snapshots.
fn window_moved(current: RECT, previous: RECT) -> bool {
    (current.left - previous.left).abs() > WINDOW_MOVE_TOLERANCE
        || (current.top - previous.top).abs() > WINDOW_MOVE_TOLERANCE
        || (current.right - previous.right).abs() > WINDOW_MOVE_TOLERANCE
        || (current.bottom - previous.bottom).abs() > WINDOW_MOVE_TOLERANCE
}

/// Pure gesture classifier. Extracted from the hook callback so the
/// event-timestamp rules are unit-testable without installing hooks.
#[derive(Debug)]
struct GestureDetector {
    double_click_ms: u32,
    down_pos: Point,
    down_time: u32,
    down_window: HWND,
    down_rect: RECT,
    /// Position/time of the previous mouse-up (legacy `last_mouse_up_pos/time`).
    up_pos: Point,
    up_time: u32,
    /// Whether the previous click was a "valid click" (down→up within the
    /// double-click time). Legacy `is_last_valid_click`.
    last_click_valid: bool,
    /// Left button is currently down.
    down_active: bool,
    /// The current gesture already emitted DragStarted.
    drag_reported: bool,
    /// Event-time cursor handle at mouse-down.
    down_cursor: isize,
    /// Clipboard sequence observed at mouse-down.
    down_sequence: u32,
}

impl GestureDetector {
    fn new(double_click_ms: u32) -> Self {
        GestureDetector {
            double_click_ms,
            down_pos: Point { x: 0, y: 0 },
            down_time: 0,
            down_window: HWND::default(),
            down_rect: RECT::default(),
            up_pos: Point { x: 0, y: 0 },
            up_time: 0,
            last_click_valid: false,
            down_active: false,
            drag_reported: false,
            down_cursor: 0,
            down_sequence: 0,
        }
    }

    /// Emit the drag-start hint once per gesture, as soon as the pointer has
    /// travelled the drag threshold with the button still down.
    fn maybe_start_drag(&mut self, position: Point, event_time: u32) -> bool {
        if !self.down_active || self.drag_reported {
            return false;
        }
        if event_time.wrapping_sub(self.down_time) > MAX_DRAG_TIME_MS {
            return false;
        }
        if point_distance(position, self.down_pos) < MIN_DRAG_DISTANCE {
            return false;
        }
        self.drag_reported = true;
        true
    }

    /// Record an event-time left-button-down snapshot.
    fn on_left_down(
        &mut self,
        position: Point,
        event_time: u32,
        window: HWND,
        rect: RECT,
        cursor: isize,
        clipboard_sequence: u32,
    ) {
        self.down_pos = position;
        self.down_time = event_time;
        self.down_window = window;
        self.down_rect = rect;
        self.down_active = true;
        self.drag_reported = false;
        self.down_cursor = cursor;
        self.down_sequence = clipboard_sequence;
    }

    /// Feed an event-time left-button-up snapshot and classify the completed
    /// gesture. Returns `None` when the click/drag does not select text.
    #[allow(clippy::too_many_arguments)]
    fn on_left_up(
        &mut self,
        position: Point,
        event_time: u32,
        window: HWND,
        rect: RECT,
        shift: bool,
        ctrl: bool,
        alt: bool,
        cursor: isize,
    ) -> Option<Gesture> {
        // Legacy uses the raw DWORD difference; wrapping_sub keeps the same
        // behavior when the two event timestamps are out of order.
        let elapsed = event_time.wrapping_sub(self.down_time);
        let distance = point_distance(position, self.down_pos);
        let current_click_valid = elapsed <= self.double_click_ms;
        let mut kind = None;

        if elapsed > MAX_DRAG_TIME_MS {
            // Too slow to be a deliberate drag.
        } else if distance >= MIN_DRAG_DISTANCE {
            if same_window(window, self.down_window) && !window_moved(rect, self.down_rect) {
                kind = Some(GestureKind::Drag);
            }
        } else if self.last_click_valid
            && current_click_valid
            && distance <= DOUBLE_CLICK_MAX_DISTANCE
            && point_distance(position, self.up_pos) <= DOUBLE_CLICK_MAX_DISTANCE
            && self.down_time.wrapping_sub(self.up_time) <= self.double_click_ms
            && same_window(window, self.down_window)
            && !window_moved(rect, self.down_rect)
        {
            kind = Some(GestureKind::DoubleClick);
        }

        // A Shift-click can end a keyboard-driven selection; it is the last
        // resort when neither drag nor double click matched.
        if kind.is_none() && shift && !ctrl && !alt {
            kind = Some(GestureKind::ShiftClick);
        }

        self.down_active = false;
        self.last_click_valid = current_click_valid;
        self.up_pos = position;
        self.up_time = event_time;

        kind.map(|kind| Gesture {
            kind,
            mouse_start: self.down_pos,
            mouse_end: position,
            down_cursor: self.down_cursor,
            up_cursor: cursor,
            clipboard_sequence: self.down_sequence,
        })
    }
}

/// Per-event modifier snapshot. `GetAsyncKeyState` is a cheap event-time read;
/// the legacy addon snapshots this in the hook callback for exactly this
/// reason (`selection_hook.cc:2049-2076`).
#[derive(Debug, Clone, Copy, Default)]
struct Modifiers {
    shift: bool,
    ctrl: bool,
    alt: bool,
}

fn key_is_down(key: VIRTUAL_KEY) -> bool {
    // High bit set means currently down.
    (unsafe { GetAsyncKeyState(key.0 as i32) } as u16 & 0x8000) != 0
}

fn read_modifiers() -> Modifiers {
    Modifiers {
        shift: key_is_down(VK_SHIFT),
        ctrl: key_is_down(VK_CONTROL),
        alt: key_is_down(VK_MENU),
    }
}

/// Event-time window snapshot: the window under the cursor (falling back to the
/// foreground window) and its screen rectangle in physical pixels.
fn window_snapshot(position: POINT) -> (HWND, RECT) {
    let mut window = unsafe { WindowFromPoint(position) };
    if window.0.is_null() {
        window = unsafe { GetForegroundWindow() };
    }
    if window.0.is_null() {
        return (HWND::default(), RECT::default());
    }

    let mut rect = RECT::default();
    match unsafe { GetWindowRect(window, &mut rect) } {
        Ok(()) => (window, rect),
        Err(_) => (HWND::default(), RECT::default()),
    }
}

/// Hook-thread state. Lives in a thread-local because `WH_*_LL` callbacks are
/// invoked on the thread that installed the hook and receive no user data
/// pointer.
struct HookRuntime {
    tx: Sender<HookEvent>,
    detector: GestureDetector,
}

impl HookRuntime {
    fn new(tx: Sender<HookEvent>, double_click_ms: u32) -> Self {
        HookRuntime { tx, detector: GestureDetector::new(double_click_ms) }
    }

    fn send(&self, event: HookEvent) {
        // The receiver may be gone while the application shuts down; that is
        // not an error worth reporting from the input path.
        let _ = self.tx.send(event);
    }

    fn on_mouse(&mut self, message: u32, info: &MSLLHOOKSTRUCT) {
        if info.flags & LLMHF_INJECTED != 0 && !allow_injected_input() {
            return;
        }

        let position = to_point(info.pt);
        match message {
            WM_LBUTTONDOWN => {
                let (window, rect) = window_snapshot(info.pt);
                if hook_trace_enabled() {
                    eprintln!("hook: down at ({}, {}) hwnd={:?} t={}", position.x, position.y, window, info.time);
                }
                // Event-time snapshots for the clipboard fallback: the cursor
                // tells a text selection from a UI-object selection, and the
                // clipboard sequence tells whether the application already
                // copied the selection before the retrieval started.
                let cursor = current_cursor();
                let clipboard_sequence = unsafe { GetClipboardSequenceNumber() };
                self.detector.on_left_down(position, info.time, window, rect, cursor, clipboard_sequence);
                self.send(HookEvent::MouseDown { x: position.x, y: position.y });
            }
            WM_LBUTTONUP => {
                let (window, rect) = window_snapshot(info.pt);
                let modifiers = read_modifiers();
                let cursor = current_cursor();
                let gesture = self.detector.on_left_up(
                    position,
                    info.time,
                    window,
                    rect,
                    modifiers.shift,
                    modifiers.ctrl,
                    modifiers.alt,
                    cursor,
                );
                if hook_trace_enabled() {
                    eprintln!("hook: up at ({}, {}) hwnd={:?} t={} gesture={:?}", position.x, position.y, window, info.time, gesture);
                }
                if let Some(gesture) = gesture {
                    self.send(HookEvent::SelectionCandidate(gesture));
                }
            }
            WM_MOUSEMOVE => {
                if self.detector.maybe_start_drag(position, info.time) {
                    self.send(HookEvent::DragStarted);
                }
            }
            WM_MOUSEWHEEL | WM_MOUSEHWHEEL => self.send(HookEvent::Wheel),
            _ => {}
        }
    }

    fn on_keyboard(&mut self, message: u32, info: &KBDLLHOOKSTRUCT) {
        // The clipboard lease/guardrail input serial counts physical key-downs
        // before any event filtering; only this process's own injected copy
        // shortcut is ignored (matched by dwExtraInfo in transient.rs).
        transient::observe_input(message, info.flags, info.dwExtraInfo);
        if info.flags.contains(LLKHF_INJECTED) && !allow_injected_input() {
            return;
        }
        if message == WM_KEYDOWN || message == WM_SYSKEYDOWN {
            self.send(HookEvent::KeyDown);
        }
    }
}

thread_local! {
    /// `None` outside the hook thread and after the thread stops.
    static HOOK_STATE: RefCell<Option<HookRuntime>> = const { RefCell::new(None) };
}

/// Run `f` against the hook runtime when the current thread owns one.
fn with_runtime(f: impl FnOnce(&mut HookRuntime)) {
    // `try_with` avoids panicking if the thread-local is being torn down.
    let _ = HOOK_STATE.try_with(|cell| {
        if let Ok(mut slot) = cell.try_borrow_mut() {
            if let Some(runtime) = slot.as_mut() {
                f(runtime);
            }
        }
    });
}

unsafe extern "system" fn mouse_hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        // SAFETY: for HC_ACTION the system passes a valid MSLLHOOKSTRUCT.
        if let Some(info) = (lparam.0 as *const MSLLHOOKSTRUCT).as_ref() {
            with_runtime(|runtime| runtime.on_mouse(wparam.0 as u32, info));
        }
    }
    // Input is observed, never suppressed.
    CallNextHookEx(None, code, wparam, lparam)
}

unsafe extern "system" fn keyboard_hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        // SAFETY: for HC_ACTION the system passes a valid KBDLLHOOKSTRUCT.
        if let Some(info) = (lparam.0 as *const KBDLLHOOKSTRUCT).as_ref() {
            with_runtime(|runtime| runtime.on_keyboard(wparam.0 as u32, info));
        }
    }
    CallNextHookEx(None, code, wparam, lparam)
}

/// Body of the hook thread: install both hooks, signal readiness, pump messages
/// until `WM_QUIT` (posted by [`HookHandle::stop`]), then unhook and exit.
fn hook_thread(tx: Sender<HookEvent>, ready: Sender<Result<u32, String>>) {
    // Force Windows to create this thread's message queue before installing the
    // hooks, exactly like the legacy thread procedure (`selection_hook.cc:1904-1906`).
    let mut queue_probe = MSG::default();
    unsafe {
        let _ = PeekMessageW(&mut queue_probe, None, WM_USER, WM_USER, PM_NOREMOVE);
    }

    let double_click_ms = unsafe { GetDoubleClickTime() };
    HOOK_STATE.with(|cell| *cell.borrow_mut() = Some(HookRuntime::new(tx, double_click_ms)));

    let mouse_hook = match unsafe { SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook_proc), None, 0) }
    {
        Ok(hook) => hook,
        Err(error) => {
            HOOK_STATE.with(|cell| *cell.borrow_mut() = None);
            let _ = ready.send(Err(format!("SetWindowsHookExW(WH_MOUSE_LL) failed: {error}")));
            return;
        }
    };
    let keyboard_hook =
        match unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook_proc), None, 0) } {
            Ok(hook) => hook,
            Err(error) => {
                let _ = unsafe { UnhookWindowsHookEx(mouse_hook) };
                HOOK_STATE.with(|cell| *cell.borrow_mut() = None);
                let _ = ready.send(Err(format!(
                    "SetWindowsHookExW(WH_KEYBOARD_LL) failed: {error}"
                )));
                return;
            }
        };

    let _ = ready.send(Ok(unsafe { GetCurrentThreadId() }));

    let mut message = MSG::default();
    loop {
        // > 0: a message was retrieved. 0: WM_QUIT. -1: the call failed.
        let result = unsafe { GetMessageW(&mut message, None, 0, 0) };
        if result.0 <= 0 {
            break;
        }
        unsafe {
            let _ = TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }

    // Remove the hooks before the thread (and its message queue) goes away.
    unsafe {
        let _ = UnhookWindowsHookEx(keyboard_hook);
        let _ = UnhookWindowsHookEx(mouse_hook);
    }
    HOOK_STATE.with(|cell| *cell.borrow_mut() = None);
}

/// Installs WH_MOUSE_LL + WH_KEYBOARD_LL on a dedicated thread with its own
/// message loop and starts forwarding [`HookEvent`]s through `tx`.
///
/// Blocks until the hook thread has installed both hooks (so startup failures
/// are reported here instead of silently producing a dead hook) or returns an
/// error describing which installation step failed.
pub fn spawn(tx: Sender<HookEvent>) -> Result<HookHandle, String> {
    let (ready_tx, ready_rx) = mpsc::channel::<Result<u32, String>>();
    let join = std::thread::Builder::new()
        .name("selection-hook".to_string())
        .spawn(move || hook_thread(tx, ready_tx))
        .map_err(|error| format!("failed to spawn the hook thread: {error}"))?;

    match ready_rx.recv() {
        Ok(Ok(thread_id)) => Ok(HookHandle::new(thread_id, join)),
        Ok(Err(message)) => {
            let _ = join.join();
            Err(message)
        }
        Err(_) => {
            // The thread panicked before signalling readiness.
            let _ = join.join();
            Err("the hook thread terminated before installing its hooks".to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn drag_start_hint_fires_once_after_the_threshold() {
        let mut detector = GestureDetector::new(DOUBLE_CLICK_MS);
        detector.on_left_down(point(100, 100), 1_000, window(1), standard_rect(), 0, 0);
        // Below the 8 px threshold: no hint yet.
        assert!(!detector.maybe_start_drag(point(104, 100), 1_010));
        // At the threshold the hint fires exactly once for this gesture.
        assert!(detector.maybe_start_drag(point(108, 100), 1_020));
        assert!(!detector.maybe_start_drag(point(140, 100), 1_030));
        // A new gesture re-arms it.
        let _ = detector.on_left_up(point(140, 100), 1_040, window(1), standard_rect(), false, false, false, 0);
        detector.on_left_down(point(200, 200), 2_000, window(1), standard_rect(), 0, 0);
        assert!(detector.maybe_start_drag(point(210, 200), 2_010));
    }

    #[test]
    fn drag_start_hint_ignores_a_long_press() {
        let mut detector = GestureDetector::new(DOUBLE_CLICK_MS);
        detector.on_left_down(point(0, 0), 1_000, window(1), standard_rect(), 0, 0);
        // Longer than MAX_DRAG_TIME_MS: the gesture cannot become a drag.
        assert!(!detector.maybe_start_drag(point(40, 0), 1_000 + MAX_DRAG_TIME_MS + 1));
        // ... and it stays disarmed for the rest of the gesture.
        assert!(!detector.maybe_start_drag(point(80, 0), 1_000 + MAX_DRAG_TIME_MS + 2));
    }

    #[test]
    fn drag_start_hint_is_not_emitted_without_a_pressed_button() {
        let mut detector = GestureDetector::new(DOUBLE_CLICK_MS);
        assert!(!detector.maybe_start_drag(point(50, 50), 1_000));
    }
    use super::*;

    const DOUBLE_CLICK_MS: u32 = 500;

    fn point(x: i32, y: i32) -> Point {
        Point { x, y }
    }

    fn window(seed: usize) -> HWND {
        // Only ever compared, never dereferenced: any distinct non-null fake
        // pointer works for the classifier tests.
        HWND(seed as *mut std::ffi::c_void)
    }

    fn rect(left: i32, top: i32, right: i32, bottom: i32) -> RECT {
        RECT { left, top, right, bottom }
    }

    fn standard_rect() -> RECT {
        rect(0, 0, 1920, 1080)
    }

    #[test]
    fn drag_is_detected_with_event_time_positions() {
        let mut detector = GestureDetector::new(DOUBLE_CLICK_MS);
        detector.on_left_down(point(100, 100), 1_000, window(1), standard_rect(), 0, 0);
        let gesture = detector
            .on_left_up(point(120, 108), 1_100, window(1), standard_rect(), false, false, false, 0)
            .expect("drag gesture");
        assert_eq!(gesture.kind, GestureKind::Drag);
        assert_eq!(gesture.mouse_start, point(100, 100));
        assert_eq!(gesture.mouse_end, point(120, 108));
    }

    #[test]
    fn drag_slightly_over_the_minimum_distance_is_a_drag() {
        let mut detector = GestureDetector::new(DOUBLE_CLICK_MS);
        detector.on_left_down(point(0, 0), 1_000, window(1), standard_rect(), 0, 0);
        // Exactly 8 px: the legacy rule is `distance >= MIN_DRAG_DISTANCE`.
        let gesture = detector
            .on_left_up(point(8, 0), 1_200, window(1), standard_rect(), false, false, false, 0)
            .expect("drag gesture");
        assert_eq!(gesture.kind, GestureKind::Drag);
    }

    #[test]
    fn drag_is_rejected_when_it_takes_too_long() {
        let mut detector = GestureDetector::new(DOUBLE_CLICK_MS);
        detector.on_left_down(point(0, 0), 1_000, window(1), standard_rect(), 0, 0);
        // 8001 ms > MAX_DRAG_TIME_MS.
        assert!(detector
            .on_left_up(point(100, 0), 9_001, window(1), standard_rect(), false, false, false, 0)
            .is_none());
    }

    #[test]
    fn short_slow_movement_is_not_a_drag() {
        let mut detector = GestureDetector::new(DOUBLE_CLICK_MS);
        detector.on_left_down(point(0, 0), 1_000, window(1), standard_rect(), 0, 0);
        // 5 px < 8 px.
        assert!(detector
            .on_left_up(point(5, 0), 1_200, window(1), standard_rect(), false, false, false, 0)
            .is_none());
    }

    #[test]
    fn drag_is_rejected_when_the_window_moved() {
        let mut detector = GestureDetector::new(DOUBLE_CLICK_MS);
        detector.on_left_down(point(0, 0), 1_000, window(1), standard_rect(), 0, 0);
        let moved = rect(3, 0, 1920, 1080); // left edge moved by 3 px
        assert!(detector
            .on_left_up(point(100, 0), 1_200, window(1), moved, false, false, false, 0)
            .is_none());
    }

    #[test]
    fn drag_is_rejected_for_a_different_window() {
        let mut detector = GestureDetector::new(DOUBLE_CLICK_MS);
        detector.on_left_down(point(0, 0), 1_000, window(1), standard_rect(), 0, 0);
        assert!(detector
            .on_left_up(point(100, 0), 1_200, window(2), standard_rect(), false, false, false, 0)
            .is_none());
    }

    #[test]
    fn double_click_is_detected() {
        let mut detector = GestureDetector::new(DOUBLE_CLICK_MS);
        // First click.
        detector.on_left_down(point(200, 200), 1_000, window(1), standard_rect(), 0, 0);
        assert!(detector
            .on_left_up(point(200, 200), 1_050, window(1), standard_rect(), false, false, false, 0)
            .is_none());
        // Second click within the double-click window and distance budget.
        detector.on_left_down(point(201, 200), 1_200, window(1), standard_rect(), 0, 0);
        let gesture = detector
            .on_left_up(point(201, 200), 1_250, window(1), standard_rect(), false, false, false, 0)
            .expect("double-click gesture");
        assert_eq!(gesture.kind, GestureKind::DoubleClick);
        assert_eq!(gesture.mouse_start, point(201, 200));
        assert_eq!(gesture.mouse_end, point(201, 200));
    }

    #[test]
    fn double_click_is_rejected_when_the_gap_between_clicks_is_too_long() {
        let mut detector = GestureDetector::new(DOUBLE_CLICK_MS);
        detector.on_left_down(point(200, 200), 1_000, window(1), standard_rect(), 0, 0);
        detector.on_left_up(point(200, 200), 1_050, window(1), standard_rect(), false, false, false, 0);
        // up -> down gap of 600 ms > 500 ms.
        detector.on_left_down(point(200, 200), 1_650, window(1), standard_rect(), 0, 0);
        assert!(detector
            .on_left_up(point(200, 200), 1_700, window(1), standard_rect(), false, false, false, 0)
            .is_none());
    }

    #[test]
    fn double_click_is_rejected_when_the_second_click_moved_too_far() {
        let mut detector = GestureDetector::new(DOUBLE_CLICK_MS);
        detector.on_left_down(point(200, 200), 1_000, window(1), standard_rect(), 0, 0);
        detector.on_left_up(point(200, 200), 1_050, window(1), standard_rect(), false, false, false, 0);
        // 4 px > DOUBLE_CLICK_MAX_DISTANCE (3 px), still < MIN_DRAG_DISTANCE.
        detector.on_left_down(point(204, 200), 1_200, window(1), standard_rect(), 0, 0);
        assert!(detector
            .on_left_up(point(204, 200), 1_250, window(1), standard_rect(), false, false, false, 0)
            .is_none());
    }

    #[test]
    fn shift_click_is_detected() {
        let mut detector = GestureDetector::new(DOUBLE_CLICK_MS);
        detector.on_left_down(point(300, 300), 1_000, window(1), standard_rect(), 0, 0);
        let gesture = detector
            .on_left_up(point(300, 300), 1_100, window(1), standard_rect(), true, false, false, 0)
            .expect("shift-click gesture");
        assert_eq!(gesture.kind, GestureKind::ShiftClick);
    }

    #[test]
    fn shift_click_with_ctrl_or_alt_is_not_a_selection() {
        let mut detector = GestureDetector::new(DOUBLE_CLICK_MS);
        detector.on_left_down(point(300, 300), 1_000, window(1), standard_rect(), 0, 0);
        assert!(detector
            .on_left_up(point(300, 300), 1_100, window(1), standard_rect(), true, true, false, 0)
            .is_none());

        let mut detector = GestureDetector::new(DOUBLE_CLICK_MS);
        detector.on_left_down(point(300, 300), 2_000, window(1), standard_rect(), 0, 0);
        assert!(detector
            .on_left_up(point(300, 300), 2_100, window(1), standard_rect(), true, false, true, 0)
            .is_none());
    }

    #[test]
    fn shift_click_still_applies_after_a_too_slow_hold() {
        let mut detector = GestureDetector::new(DOUBLE_CLICK_MS);
        detector.on_left_down(point(300, 300), 1_000, window(1), standard_rect(), 0, 0);
        // The drag branch is skipped for a slow hold, but the Shift fallback
        // still fires, mirroring the legacy classifier.
        let gesture = detector
            .on_left_up(point(300, 300), 10_500, window(1), standard_rect(), true, false, false, 0)
            .expect("shift-click gesture");
        assert_eq!(gesture.kind, GestureKind::ShiftClick);
    }

    #[test]
    fn window_movement_within_tolerance_is_ignored() {
        assert!(!window_moved(rect(2, -2, 1922, 1078), standard_rect()));
    }

    #[test]
    fn window_movement_beyond_tolerance_is_detected() {
        assert!(window_moved(rect(3, 0, 1920, 1080), standard_rect()));
        assert!(window_moved(rect(0, -3, 1920, 1080), standard_rect()));
        assert!(window_moved(rect(0, 0, 1923, 1080), standard_rect()));
        assert!(window_moved(rect(0, 0, 1920, 1083), standard_rect()));
    }
}
