//! Test target for the clipboard copy fallback (not part of the product).
//!
//! A minimal Win32 window that:
//!   * has **no** accessibility provider (`WM_GETOBJECT` returns 0), so both the
//!     UIA and MSAA retrieval paths fail and the host must use the clipboard
//!     fallback;
//!   * shows an I-beam cursor, so the cursor heuristic accepts the selection;
//!   * implements Ctrl+Insert / Ctrl+C by copying its "selection" to the
//!     clipboard, like a real editor;
//!   * seeds the clipboard with text plus a private registered format before the
//!     probe starts, then verifies after the fallback that the host restored
//!     both formats exactly.
//!
//! The probe (`scripts/probe-selection-fallback.js`) spawns this executable,
//! brings the window to the foreground and writes `select\n` to its stdin; the
//! window then injects a real drag with `SendInput` (the host is started with
//! `HIGHLIGHTER_SELECTION_HOST_ALLOW_INJECTED=1` for the probe).
//!
//! Usage: fallback_target [selection text] [initial clipboard text]
//! stdout: one JSON event per line (`ready`, `copied`, `restore`, `timeout`).

use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicBool, Ordering};

use windows::core::w;
use windows::Win32::Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, EndPaint, FillRect, GetSysColorBrush, InvalidateRect, SetBkMode, SetTextColor,
    TextOutW, UpdateWindow, COLOR_WINDOW, HBRUSH, PAINTSTRUCT, TRANSPARENT,
};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, OpenClipboard, RegisterClipboardFormatW,
    SetClipboardData,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE,
};
use windows::Win32::System::Ole::CF_UNICODETEXT;
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentProcessId, GetCurrentThreadId};
use windows::Win32::UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetKeyState, SendInput, SetFocus, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE, MOUSEINPUT, VK_CONTROL, VK_INSERT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GetForegroundWindow, GetMessageW,
    GetSystemMetrics, GetWindowLongPtrW, GetWindowThreadProcessId, KillTimer, LoadCursorW,
    MessageBoxW, PostMessageW, PostQuitMessage, RegisterClassW, SetCursor, SetCursorPos,
    SetForegroundWindow, SetTimer, SetWindowLongPtrW, SetWindowPos, ShowWindow, TranslateMessage,
    CS_HREDRAW, CS_VREDRAW, GWLP_USERDATA, HWND_TOPMOST, IDC_IBEAM, MB_ICONERROR, MSG, SM_CXSCREEN,
    SM_CYSCREEN, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SW_SHOW, WINDOW_EX_STYLE, WM_APP, WM_CLOSE,
    WM_COPY, WM_DESTROY, WM_GETOBJECT, WM_KEYDOWN, WM_PAINT, WM_SETCURSOR, WM_SYSKEYDOWN, WM_TIMER,
    WNDCLASSW, WS_OVERLAPPEDWINDOW,
};

const TRIGGER_SELECT: u32 = WM_APP + 1;
const TRIGGER_FOCUS: u32 = WM_APP + 2;
const RESTORE_TIMER: usize = 1;
const TIMEOUT_TIMER: usize = 2;

struct TargetState {
    hwnd: HWND,
    selection: String,
    initial_clipboard: String,
    copied: AtomicBool,
    custom_format: u32,
    copied_format: u32,
}

impl TargetState {
    fn seed_clipboard(&self) {
        unsafe {
            if OpenClipboard(Some(self.hwnd)).is_err() {
                return;
            }
            let _ = EmptyClipboard();
            write_clipboard_text(self.initial_clipboard.as_str());
            write_clipboard_bytes(self.custom_format, b"probe-payload");
            let _ = CloseClipboard();
        }
    }

    fn copy_selection(&self) {
        unsafe {
            if OpenClipboard(Some(self.hwnd)).is_err() {
                return;
            }
            let _ = EmptyClipboard();
            write_clipboard_text(self.selection.as_str());
            let _ = CloseClipboard();
        }
        self.copied.store(true, Ordering::Release);
        eprintln!(
            "fallback-target: copied selection to clipboard sequence={}",
            unsafe { windows::Win32::System::DataExchange::GetClipboardSequenceNumber() }
        );
    }

    fn verify_restore(&self) -> String {
        unsafe {
            if OpenClipboard(Some(self.hwnd)).is_err() {
                return r#"{"event":"restore","error":"clipboard-unavailable"}"#.to_string();
            }
            let text = read_clipboard_text().unwrap_or_default();
            let custom = read_clipboard_bytes(self.custom_format).unwrap_or_default();
            let copied_marker = read_clipboard_bytes(self.copied_format).is_some();
            let _ = CloseClipboard();
            format!(
                r#"{{"event":"restore","textMatches":{},"customFormatMatches":{},"copyMarkerAbsent":{}}}"#,
                text == self.initial_clipboard,
                custom == b"probe-payload",
                !copied_marker
            )
        }
    }
}

unsafe fn write_clipboard_text(text: &str) {
    let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let bytes = wide.len() * 2;
    let Ok(global) = GlobalAlloc(GMEM_MOVEABLE, bytes) else { return };
    let pointer = GlobalLock(global);
    if pointer.is_null() {
        return;
    }
    std::ptr::copy_nonoverlapping(wide.as_ptr().cast::<u8>(), pointer.cast::<u8>(), bytes);
    let _ = GlobalUnlock(global);
    if SetClipboardData(CF_UNICODETEXT.0 as u32, Some(windows::Win32::Foundation::HANDLE(global.0))).is_err() {
        let _ = windows::Win32::Foundation::GlobalFree(Some(global));
    }
}

unsafe fn write_clipboard_bytes(format: u32, bytes: &[u8]) {
    let Ok(global) = GlobalAlloc(GMEM_MOVEABLE, bytes.len()) else { return };
    let pointer = GlobalLock(global);
    if pointer.is_null() {
        return;
    }
    std::ptr::copy_nonoverlapping(bytes.as_ptr(), pointer.cast::<u8>(), bytes.len());
    let _ = GlobalUnlock(global);
    if SetClipboardData(format, Some(windows::Win32::Foundation::HANDLE(global.0))).is_err() {
        let _ = windows::Win32::Foundation::GlobalFree(Some(global));
    }
}

unsafe fn read_clipboard_text() -> Option<String> {
    let handle = GetClipboardData(CF_UNICODETEXT.0 as u32).ok()?;
    if handle.is_invalid() {
        return None;
    }
    let size = GlobalSize(windows::Win32::Foundation::HGLOBAL(handle.0));
    let pointer = GlobalLock(windows::Win32::Foundation::HGLOBAL(handle.0)).cast::<u16>();
    if pointer.is_null() || size < 2 {
        return None;
    }
    let units = std::slice::from_raw_parts(pointer, size / 2);
    let end = units.iter().position(|unit| *unit == 0).unwrap_or(units.len());
    let text = String::from_utf16_lossy(&units[..end]);
    let _ = GlobalUnlock(windows::Win32::Foundation::HGLOBAL(handle.0));
    Some(text)
}

unsafe fn read_clipboard_bytes(format: u32) -> Option<Vec<u8>> {
    let handle = GetClipboardData(format).ok()?;
    if handle.is_invalid() {
        return None;
    }
    let size = GlobalSize(windows::Win32::Foundation::HGLOBAL(handle.0));
    let pointer = GlobalLock(windows::Win32::Foundation::HGLOBAL(handle.0)).cast::<u8>();
    if pointer.is_null() {
        return None;
    }
    let bytes = std::slice::from_raw_parts(pointer, size).to_vec();
    let _ = GlobalUnlock(windows::Win32::Foundation::HGLOBAL(handle.0));
    Some(bytes)
}

fn emit(line: &str) {
    let mut stdout = std::io::stdout();
    let _ = writeln!(stdout, "{line}");
    let _ = stdout.flush();
}

/// Inject a real 40 px drag across the window. The host hook is started with
/// `HIGHLIGHTER_SELECTION_HOST_ALLOW_INJECTED=1` so it classifies injected
/// gestures during the probe. Absolute coordinates are used because relative
/// `SendInput` motion is subject to Windows pointer acceleration.
unsafe fn inject_drag() {
    // The window is created at (120, 120) with a 480x240 client area; its centre
    // is a fixed physical screen point.
    let start_x = 120 + 240;
    let start_y = 120 + 120;
    let width = GetSystemMetrics(SM_CXSCREEN).max(2);
    let height = GetSystemMetrics(SM_CYSCREEN).max(2);
    let absolute = |x: i32, y: i32, flags: windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS| INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: x.saturating_mul(65535) / (width - 1),
                dy: y.saturating_mul(65535) / (height - 1),
                mouseData: 0,
                dwFlags: flags | MOUSEEVENTF_ABSOLUTE,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let _ = SetCursorPos(start_x, start_y);
    if let Ok(cursor) = LoadCursorW(None, IDC_IBEAM) {
        SetCursor(Some(cursor));
    }
    let _ = SendInput(
        &[absolute(start_x, start_y, MOUSEEVENTF_LEFTDOWN)],
        std::mem::size_of::<INPUT>() as i32,
    );
    for step in 1..=4 {
        let _ = SendInput(
            &[absolute(start_x + step * 10, start_y, MOUSEEVENTF_MOVE)],
            std::mem::size_of::<INPUT>() as i32,
        );
        std::thread::sleep(std::time::Duration::from_millis(6));
    }
    let _ = SendInput(
        &[absolute(start_x + 40, start_y, MOUSEEVENTF_LEFTUP)],
        std::mem::size_of::<INPUT>() as i32,
    );
}

/// Bring the probe window to the foreground. A background process cannot call
/// `SetForegroundWindow` directly, so attach to the current foreground thread,
/// raise the window above it and retry until the foreground really moved.
unsafe fn ensure_foreground(hwnd: HWND) {
    for _ in 0..10 {
        if GetForegroundWindow() == hwnd {
            return;
        }
        let _ = SetWindowPos(
            hwnd,
            Some(HWND_TOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
        );
        let foreground = GetForegroundWindow();
        let foreground_thread = GetWindowThreadProcessId(foreground, None);
        let current_thread = GetCurrentThreadId();
        let attached = foreground_thread != 0
            && foreground_thread != current_thread
            && AttachThreadInput(current_thread, foreground_thread, true).as_bool();
        let _ = SetForegroundWindow(hwnd);
        let _ = SetFocus(Some(hwnd));
        if attached {
            let _ = AttachThreadInput(current_thread, foreground_thread, false);
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

unsafe extern "system" fn window_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let state = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const TargetState;
    match message {
        WM_PAINT => {
            let mut paint = PAINTSTRUCT::default();
            let device = BeginPaint(hwnd, &mut paint);
            let rect = RECT { left: 0, top: 0, right: 480, bottom: 240 };
            let brush: HBRUSH = GetSysColorBrush(COLOR_WINDOW);
            let _ = FillRect(device, &rect, brush);
            let _ = SetBkMode(device, TRANSPARENT);
            let _ = SetTextColor(device, COLORREF(0x00202020));
            if !state.is_null() {
                let wide: Vec<u16> = (*state).selection.encode_utf16().collect();
                let _ = TextOutW(device, 16, 16, &wide);
            }
            let _ = EndPaint(hwnd, &paint);
            LRESULT(0)
        }
        WM_SETCURSOR => {
            if let Ok(cursor) = LoadCursorW(None, IDC_IBEAM) {
                SetCursor(Some(cursor));
                return LRESULT(1);
            }
            unsafe { DefWindowProcW(hwnd, message, wparam, lparam) }
        }
        // No accessibility provider: both UIA and MSAA retrieval must fail.
        WM_GETOBJECT => LRESULT(0),
        WM_KEYDOWN | WM_SYSKEYDOWN => {
            let ctrl = unsafe { GetKeyState(VK_CONTROL.0 as i32) } < 0;
            let key = wparam.0 as u16;
            if !state.is_null() && ctrl && (key == b'C' as u16 || key == VK_INSERT.0) {
                unsafe { (*state).copy_selection() };
                unsafe { let _ = InvalidateRect(Some(hwnd), None, true); };
                unsafe { SetTimer(Some(hwnd), RESTORE_TIMER, 1200, None) };
                return LRESULT(0);
            }
            unsafe { DefWindowProcW(hwnd, message, wparam, lparam) }
        }
        WM_COPY => {
            if !state.is_null() {
                unsafe { (*state).copy_selection() };
                unsafe { SetTimer(Some(hwnd), RESTORE_TIMER, 1200, None) };
            }
            LRESULT(0)
        }
        TRIGGER_SELECT => {
            if !state.is_null() {
                unsafe { ensure_foreground(hwnd) };
                unsafe { (*state).seed_clipboard() };
                unsafe { SetTimer(Some(hwnd), TIMEOUT_TIMER, 8000, None) };
                unsafe { inject_drag() };
            }
            LRESULT(0)
        }
        TRIGGER_FOCUS => {
            unsafe { ensure_foreground(hwnd) };
            emit(&format!(
                r#"{{"event":"focused","isForeground":{}}}"#,
                unsafe { GetForegroundWindow() == hwnd }
            ));
            LRESULT(0)
        }
        WM_TIMER => {
            if wparam.0 == RESTORE_TIMER {
                unsafe { let _ = KillTimer(Some(hwnd), RESTORE_TIMER); };
                if !state.is_null() {
                    let line = unsafe { (*state).verify_restore() };
                    emit(&line);
                }
                emit(r#"{"event":"done"}"#);
                unsafe { PostQuitMessage(0) };
            } else if wparam.0 == TIMEOUT_TIMER {
                // No fallback copy happened (excluded application or guard
                // skip): report the clipboard state so the probe can prove it
                // was never touched.
                if !state.is_null() {
                    let line = unsafe { (*state).verify_restore() };
                    emit(&line);
                }
                emit(r#"{"event":"timeout"}"#);
                unsafe { PostQuitMessage(3) };
            }
            LRESULT(0)
        }
        WM_CLOSE => {
            unsafe { PostQuitMessage(0) };
            LRESULT(0)
        }
        WM_DESTROY => {
            unsafe { PostQuitMessage(0) };
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, message, wparam, lparam) },
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let selection = args.next().unwrap_or_else(|| "fallback selection text".to_string());
    let initial_clipboard = args.next().unwrap_or_else(|| "original clipboard text".to_string());

    unsafe {
        // Per-monitor DPI awareness so SetCursorPos / window placement use
        // physical pixels like the host's mouse hook.
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let instance: HINSTANCE = match GetModuleHandleW(None) {
            Ok(module) => HINSTANCE(module.0),
            Err(_) => return,
        };
        let class = w!("HighlighterFallbackTarget");
        let window_class = WNDCLASSW {
            style: CS_HREDRAW | CS_VREDRAW,
            lpfnWndProc: Some(window_proc),
            hInstance: instance,
            hCursor: LoadCursorW(None, IDC_IBEAM).unwrap_or_default(),
            lpszClassName: class,
            ..Default::default()
        };
        if RegisterClassW(&window_class) == 0 {
            let _ = MessageBoxW(None, w!("register class failed"), w!("fallback target"), MB_ICONERROR);
            return;
        }
        let hwnd = match CreateWindowExW(
            WINDOW_EX_STYLE(0),
            class,
            w!("Highlighter fallback probe target"),
            WS_OVERLAPPEDWINDOW,
            120,
            120,
            480,
            240,
            None,
            None,
            Some(instance),
            None,
        ) {
            Ok(hwnd) => hwnd,
            Err(_) => return,
        };
        let custom_format = RegisterClipboardFormatW(w!("Highlighter.FallbackProbe"));
        let copied_format = RegisterClipboardFormatW(w!("Highlighter.FallbackProbe.Copied"));
        let state = Box::new(TargetState {
            hwnd,
            selection,
            initial_clipboard,
            copied: AtomicBool::new(false),
            custom_format,
            copied_format,
        });
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, Box::into_raw(state) as isize);
        let _ = ShowWindow(hwnd, SW_SHOW);
        let _ = UpdateWindow(hwnd);
        // Raise above whatever the automation host had on screen, then take the
        // foreground through the foreground thread.
        ensure_foreground(hwnd);
        emit(&format!(
            r#"{{"event":"ready","pid":{},"hwnd":{}}}"#,
            GetCurrentProcessId(),
            hwnd.0 as isize
        ));

        // stdin: "select" injects the drag; "quit" closes the window.
        let hwnd_value = hwnd.0 as isize;
        std::thread::spawn(move || {
            let stdin = std::io::stdin();
            for line in stdin.lock().lines() {
                let Ok(line) = line else { break };
                match line.trim() {
                    "select" => {
                        let _ = PostMessageW(Some(HWND(hwnd_value as *mut _)), TRIGGER_SELECT, WPARAM(0), LPARAM(0));
                    }
                    "focus" => {
                        let _ = PostMessageW(Some(HWND(hwnd_value as *mut _)), TRIGGER_FOCUS, WPARAM(0), LPARAM(0));
                    }
                    "quit" => {
                        let _ = PostMessageW(Some(HWND(hwnd_value as *mut _)), WM_CLOSE, WPARAM(0), LPARAM(0));
                        break;
                    }
                    _ => {}
                }
            }
        });

        let mut message = MSG::default();
        loop {
            let result = GetMessageW(&mut message, None, 0, 0);
            if result.0 <= 0 {
                break;
            }
            let _ = TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
}
