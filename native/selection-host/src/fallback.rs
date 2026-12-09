//! Clipboard copy fallback orchestration.
//!
//! The fallback is the last resort of the selection pipeline: UIA and MSAA both
//! failed to expose the selection, so the host backs up the user's clipboard,
//! injects Ctrl+Insert (then Ctrl+C), reads the copied text and restores the
//! backup. Ported from `SelectionEngine::GetTextViaClipboard` and its helpers in
//! `vendor/selection-hook/src/windows/core/engine.cc`.
//!
//! Safety rules kept verbatim:
//!   * a terminal must never receive the synthesized shortcut (program list,
//!     terminal markers and the editor-host rule in [`crate::copy_guard`]);
//!   * a selected UI object (arrow cursor, non-text MSAA selection) is never
//!     turned into a text copy;
//!   * the shortcut is only injected while the foreground window and the
//!     retrieval target are unchanged;
//!   * every clipboard mutation is guarded by the backup/restore transaction.

use windows::Win32::Foundation::HWND;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS,
    KEYEVENTF_KEYUP, VIRTUAL_KEY, VK_CONTROL, VK_INSERT, VK_MENU, VK_RCONTROL, VK_SHIFT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, IsWindow, LoadCursorW, IDC_ARROW, IDC_HAND, IDC_IBEAM,
};

use crate::clipboard;
use crate::copy_guard::{self, ClipboardCopyGuardReason, ClipboardCopyGuardVerdict};
use crate::selection::Gesture;
use crate::transient::{input_tag, CoordinatorSnapshot};

/// `SelectionMethod::Clipboard` in the legacy addon: the text came from a
/// synthesized copy shortcut rather than UIA (1) or MSAA (3).
pub const METHOD_CLIPBOARD: u32 = 99;

/// Process policy needed by one acquisition attempt. Values are snapshotted when
/// the gesture is dispatched, so a settings change cannot alter a retrieval that
/// already started.
pub struct ClipboardFallbackConfig<'a> {
    pub enabled: bool,
    pub excluded_apps: &'a [String],
    pub coordinator: CoordinatorSnapshot,
    pub stopping: &'a dyn Fn() -> bool,
}

#[derive(Clone, Copy)]
struct CursorHandles {
    beam: isize,
    arrow: isize,
    hand: isize,
}

fn cursor_handles() -> CursorHandles {
    let load = |name: windows::core::PCWSTR| unsafe {
        LoadCursorW(None, name).map(|cursor| cursor.0 as isize).unwrap_or(0)
    };
    CursorHandles { beam: load(IDC_IBEAM), arrow: load(IDC_ARROW), hand: load(IDC_HAND) }
}

fn key_down(key: VIRTUAL_KEY) -> bool {
    (unsafe { GetAsyncKeyState(key.0 as i32) } as u16 & 0x8000) != 0
}

/// True while `key` is physically down (event-time read used by the fallback).
pub fn key_pressed(key: VIRTUAL_KEY) -> bool {
    key_down(key)
}

/// True when a new user Ctrl action started while the automatic retrieval was
/// running; the fallback must yield instead of fighting the user.
pub fn should_key_interrupt() -> bool {
    key_down(VK_CONTROL)
}

/// Sleep in 5 ms slices so a stopping host aborts promptly. Returns false when
/// the host is stopping.
pub fn sleep_interruptibly(milliseconds: u32, stopping: &dyn Fn() -> bool) -> bool {
    let mut elapsed = 0;
    while elapsed < milliseconds {
        if stopping() {
            return false;
        }
        let wait = 5.min(milliseconds - elapsed);
        std::thread::sleep(std::time::Duration::from_millis(u64::from(wait)));
        elapsed += wait;
    }
    !stopping()
}

/// Cursor heuristic ported from `ShouldProcessViaClipboard`: a UI-object
/// selection shows an arrow/hand cursor and must not be copied as text. A
/// Chromium page can still expose text under those cursors, so the known UIA
/// control types keep the fallback. Custom cursors are rejected (the fine-tuned
/// bypass list is empty in this product).
fn should_process_with_cursors(
    program: &str,
    gesture: &Gesture,
    control_type: i32,
    excluded_apps: &[String],
    cursors: CursorHandles,
) -> bool {
    if copy_guard::is_copy_protected(program, excluded_apps) {
        return false;
    }
    if gesture.down_cursor != cursors.beam && gesture.up_cursor != cursors.beam {
        if gesture.up_cursor != cursors.arrow && gesture.up_cursor != cursors.hand {
            return false;
        }
        if !copy_guard::CURSOR_FALLBACK_CONTROL_TYPES.contains(&control_type) {
            return false;
        }
    }
    true
}

/// Decide whether the clipboard fallback may run for this selection.
pub fn should_process_via_clipboard(
    program: &str,
    gesture: &Gesture,
    control_type: i32,
    config: &ClipboardFallbackConfig<'_>,
) -> bool {
    config.enabled && should_process_with_cursors(program, gesture, control_type, config.excluded_apps, cursor_handles())
}

/// Cheap Win32 identity re-check right before each synthesized key: the
/// foreground window and the retrieval target process must be unchanged.
pub fn verify_focus(
    target: HWND,
    foreground_at_start: HWND,
    target_process_id: u32,
    program: &str,
) -> bool {
    let current_process_id = if unsafe { IsWindow(Some(target)) }.as_bool() {
        clipboard::window_process_id(target)
    } else {
        0
    };
    let foreground_stable = unsafe { GetForegroundWindow() } == foreground_at_start;
    let process_stable = target_process_id != 0 && current_process_id == target_process_id;
    if foreground_stable && process_stable {
        return true;
    }
    // Same bounded evidence the legacy addon records for a focus skip.
    let evidence = copy_guard::ClipboardCopyGuardEvidence {
        program_name: program.to_string(),
        program_is_clipboard_copy_protected: copy_guard::is_protected_program(program),
        foreground_matches_retrieval_start: foreground_stable,
        target_process_id,
        target_window_class: clipboard::window_class_name(target),
        ..Default::default()
    };
    copy_guard::record_decision(
        copy_guard::ClipboardCopyGuardDecision {
            verdict: ClipboardCopyGuardVerdict::Skip,
            reason: ClipboardCopyGuardReason::SkipFocusChanged,
        },
        Some(&evidence),
    );
    false
}

fn keyboard_input(key: VIRTUAL_KEY, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: key,
                wScan: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: input_tag(),
            },
        },
    }
}

/// Inject Ctrl+Insert (`ctrl_insert = true`) or Ctrl+C while respecting the
/// modifiers the user already holds. A real Ctrl+C in progress belongs to the
/// user and is never duplicated. The injected modifier sequence is compatibility
/// behaviour; changing it requires physical Alt/Shift/Ctrl regression testing.
pub fn send_copy_key(ctrl_insert: bool) {
    let c_pressing = key_down(VIRTUAL_KEY(b'C' as u16));
    let ctrl_pressing = key_down(VK_CONTROL);
    let alt_pressing = key_down(VK_MENU);
    let shift_pressing = key_down(VK_SHIFT);
    if ctrl_pressing && c_pressing {
        return;
    }
    let key = if ctrl_insert { VK_INSERT } else { VIRTUAL_KEY(b'C' as u16) };
    let mut inputs: Vec<INPUT> = Vec::with_capacity(5);
    if alt_pressing {
        inputs.push(keyboard_input(VK_MENU, KEYEVENTF_KEYUP));
    }
    if shift_pressing {
        inputs.push(keyboard_input(VK_SHIFT, KEYEVENTF_KEYUP));
    }
    // Do not release Ctrl when the user already held it before this sequence.
    if !ctrl_pressing {
        inputs.push(keyboard_input(VK_RCONTROL, KEYBD_EVENT_FLAGS(0)));
    }
    inputs.push(keyboard_input(key, KEYBD_EVENT_FLAGS(0)));
    inputs.push(keyboard_input(key, KEYEVENTF_KEYUP));
    if !ctrl_pressing {
        inputs.push(keyboard_input(VK_RCONTROL, KEYEVENTF_KEYUP));
    }
    unsafe {
        SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::selection::GestureKind;
    use crate::transient::Coordinator;

    fn gesture(down_cursor: isize, up_cursor: isize) -> Gesture {
        Gesture {
            kind: GestureKind::Drag,
            mouse_start: crate::protocol::Point { x: 10, y: 10 },
            mouse_end: crate::protocol::Point { x: 50, y: 10 },
            down_cursor,
            up_cursor,
            clipboard_sequence: 0,
        }
    }

    fn cursors() -> CursorHandles {
        CursorHandles { beam: 11, arrow: 22, hand: 33 }
    }

    fn never_stopping() -> bool {
        false
    }

    fn config<'a>(excluded: &'a [String], enabled: bool, stopping: &'a dyn Fn() -> bool) -> ClipboardFallbackConfig<'a> {
        ClipboardFallbackConfig {
            enabled,
            excluded_apps: excluded,
            coordinator: Coordinator::new().snapshot(),
            stopping,
        }
    }

    #[test]
    fn disabled_fallback_never_runs() {
        let empty: Vec<String> = Vec::new();
        let config = config(&empty, false, &never_stopping);
        assert!(!should_process_via_clipboard("notepad.exe", &gesture(11, 11), 50032, &config));
    }

    #[test]
    fn beam_cursor_allows_the_fallback() {
        let empty: Vec<String> = Vec::new();
        assert!(should_process_with_cursors("notepad.exe", &gesture(11, 0), 50032, &empty, cursors()));
        assert!(should_process_with_cursors("notepad.exe", &gesture(0, 11), 50032, &empty, cursors()));
    }

    #[test]
    fn arrow_cursor_rejects_an_object_selection_unless_uia_reports_text() {
        let empty: Vec<String> = Vec::new();
        // Default UIA control type (window) with an arrow cursor: UI object.
        assert!(!should_process_with_cursors("explorer.exe", &gesture(22, 22), 50032, &empty, cursors()));
        // Chromium exposes text under an arrow cursor: Group/Document/Text keep it.
        for control_type in copy_guard::CURSOR_FALLBACK_CONTROL_TYPES {
            assert!(should_process_with_cursors("chrome.exe", &gesture(22, 22), control_type, &empty, cursors()));
        }
        // Hand cursor is treated like the arrow cursor.
        assert!(!should_process_with_cursors("explorer.exe", &gesture(22, 33), 50032, &empty, cursors()));
        // A custom cursor is rejected outright.
        assert!(!should_process_with_cursors("app.exe", &gesture(44, 44), 50020, &empty, cursors()));
    }

    #[test]
    fn protected_programs_never_get_a_synthetic_shortcut() {
        let empty: Vec<String> = Vec::new();
        assert!(!should_process_with_cursors("WindowsTerminal.exe", &gesture(11, 11), 50032, &empty, cursors()));
        let excluded = vec!["myterminal.exe".to_string()];
        assert!(!should_process_with_cursors("MyTerminal.exe", &gesture(11, 11), 50032, &excluded, cursors()));
    }

    #[test]
    fn focus_verification_rejects_null_and_dead_targets() {
        // A null target can never be a valid injection target.
        assert!(!verify_focus(HWND::default(), HWND::default(), 0, "notepad.exe"));
    }

    #[test]
    fn interruptible_sleep_aborts_for_a_stopping_host() {
        assert!(!sleep_interruptibly(200, &|| true));
        assert!(sleep_interruptibly(5, &never_stopping));
    }
}
