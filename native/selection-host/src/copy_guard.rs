//! Policy for the synthesized copy shortcut used by the clipboard fallback.
//!
//! Ported from `vendor/selection-hook/src/windows/core/clipboard_copy_guard.h`.
//! A terminal resolves the synthesized Ctrl+C as SIGINT, so the fallback must
//! never inject it into a terminal surface. Standalone terminals are rejected by
//! the compiled program-name list; a process that hosts both an editor and an
//! integrated terminal (VS Code, Cursor, ...) needs the focused-control evidence
//! gathered by the UIA layer.
//!
//! Classification rules, first match wins:
//!   1. program on the compiled terminal/self list                -> skip;
//!   2. terminal-like window class / UIA class / localized type   -> skip;
//!   3. foreground or focus identity changed since retrieval      -> skip;
//!   4. editor-host process without a proven UIA Edit control     -> skip;
//!   5. anything else                                            -> allow.
//!
//! This module is pure: no COM, clipboard or input calls, so the production
//! classifier is unit-testable without a desktop.

use std::sync::atomic::{AtomicU64, Ordering};

use windows::Win32::UI::Accessibility::{
    UIA_EditControlTypeId, UIA_GroupControlTypeId, UIA_DocumentControlTypeId, UIA_TextControlTypeId,
    UIA_WindowControlTypeId,
};

/// Default focused control type when UIA never answered, matching the legacy
/// `controlType_` initialization in `engine.cc`.
pub const DEFAULT_CONTROL_TYPE: i32 = UIA_WindowControlTypeId.0;

/// Control types that keep the clipboard fallback when the cursor heuristic
/// cannot see an I-beam (Chromium exposes text under arrow/hand cursors).
pub const CURSOR_FALLBACK_CONTROL_TYPES: [i32; 3] = [
    UIA_GroupControlTypeId.0,
    UIA_DocumentControlTypeId.0,
    UIA_TextControlTypeId.0,
];

/// Programs that must never receive a synthesized copy shortcut. Kept in sync
/// with the compiled list in the legacy addon and with
/// `DEFAULT_CLIPBOARD_COPY_PROTECTION` in `main/domains/selection/index.js`.
const PROTECTED_PROGRAMS: [&str; 18] = [
    "windowsterminal.exe",
    "openconsole.exe",
    "conhost.exe",
    "cmd.exe",
    "powershell.exe",
    "pwsh.exe",
    "mintty.exe",
    "wezterm-gui.exe",
    "alacritty.exe",
    "kitty.exe",
    "hyper.exe",
    "tabby.exe",
    "fluentterminal.exe",
    "terminus.exe",
    "conemu.exe",
    "conemu64.exe",
    "highlighter",
    "huacizhushou",
];

/// Non-localized class-name fragments that identify a terminal surface.
const TERMINAL_CONTROL_MARKERS: [&str; 13] = [
    "terminal",
    "cascadia",
    "console",
    "conhost",
    "mintty",
    "wezterm",
    "alacritty",
    "kitty",
    "xterm",
    "terminus",
    "conemu",
    "helper-textarea",
    "monaco-terminal",
];

/// Programs that host an editor and an integrated terminal in one process.
const EDITOR_HOST_PROGRAMS: [&str; 5] =
    ["code.exe", "code - insiders.exe", "cursor.exe", "vscodium.exe", "windsurf.exe"];

/// Machine-readable reason for every injection decision.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ClipboardCopyGuardReason {
    #[default]
    AllowDefault = 0,
    AllowEditorEditControl = 1,
    SkipTerminalProgram = 2,
    SkipTerminalTarget = 3,
    SkipEditorHostAmbiguous = 4,
    SkipFocusChanged = 5,
}

impl ClipboardCopyGuardReason {
    pub fn key(self) -> &'static str {
        match self {
            ClipboardCopyGuardReason::AllowDefault => "allowDefault",
            ClipboardCopyGuardReason::AllowEditorEditControl => "allowEditorEditControl",
            ClipboardCopyGuardReason::SkipTerminalProgram => "skipTerminalProgram",
            ClipboardCopyGuardReason::SkipTerminalTarget => "skipTerminalTarget",
            ClipboardCopyGuardReason::SkipEditorHostAmbiguous => "skipEditorHostAmbiguous",
            ClipboardCopyGuardReason::SkipFocusChanged => "skipFocusChanged",
        }
    }

    fn index(self) -> usize {
        self as usize
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClipboardCopyGuardVerdict {
    Allow,
    Skip,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClipboardCopyGuardDecision {
    pub verdict: ClipboardCopyGuardVerdict,
    pub reason: ClipboardCopyGuardReason,
}

impl ClipboardCopyGuardDecision {
    fn allow(reason: ClipboardCopyGuardReason) -> Self {
        ClipboardCopyGuardDecision { verdict: ClipboardCopyGuardVerdict::Allow, reason }
    }
    fn skip(reason: ClipboardCopyGuardReason) -> Self {
        ClipboardCopyGuardDecision { verdict: ClipboardCopyGuardVerdict::Skip, reason }
    }
}

/// Value-only evidence gathered immediately around the injection attempt. No
/// COM interface is stored, so the value can cross a thread or a log line.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClipboardCopyGuardEvidence {
    /// Executable basename of the retrieval window.
    pub program_name: String,
    /// The compiled terminal/self list matched.
    pub program_is_clipboard_copy_protected: bool,
    /// Foreground HWND unchanged since retrieval began.
    pub foreground_matches_retrieval_start: bool,
    pub has_uia_focus: bool,
    pub uia_control_type: i32,
    pub uia_class_name: String,
    pub uia_localized_control_type: String,
    pub uia_process_id: u32,
    pub target_process_id: u32,
    pub target_window_class: String,
    pub has_msaa_role: bool,
    pub msaa_role: i32,
}

static REASON_COUNTS: [AtomicU64; 6] = [
    AtomicU64::new(0),
    AtomicU64::new(0),
    AtomicU64::new(0),
    AtomicU64::new(0),
    AtomicU64::new(0),
    AtomicU64::new(0),
];
static LOGGED: [std::sync::atomic::AtomicBool; 6] = [
    std::sync::atomic::AtomicBool::new(false),
    std::sync::atomic::AtomicBool::new(false),
    std::sync::atomic::AtomicBool::new(false),
    std::sync::atomic::AtomicBool::new(false),
    std::sync::atomic::AtomicBool::new(false),
    std::sync::atomic::AtomicBool::new(false),
];

pub fn reason_count(reason: ClipboardCopyGuardReason) -> u64 {
    REASON_COUNTS[reason.index()].load(Ordering::Acquire)
}

/// Record one decision. Counters count evaluations, not retrievals: the final
/// Ctrl+C re-check runs the classifier twice, and only skips are logged (once per
/// reason) so a terminal-focused editor cannot flood stderr.
pub fn record_decision(decision: ClipboardCopyGuardDecision, evidence: Option<&ClipboardCopyGuardEvidence>) {
    REASON_COUNTS[decision.reason.index()].fetch_add(1, Ordering::Relaxed);
    if decision.verdict == ClipboardCopyGuardVerdict::Allow {
        return;
    }
    if LOGGED[decision.reason.index()].swap(true, Ordering::AcqRel) {
        return;
    }
    match evidence {
        None => eprintln!(
            "selection-host: clipboard copy injection skipped: reason={}",
            decision.reason.key()
        ),
        Some(evidence) => eprintln!(
            "selection-host: clipboard copy injection skipped: reason={} program={} windowClass={} uiaControlType={} uiaClass={} uiaLocalizedType={} msaaRole={} uiaPid={} targetPid={} foregroundStable={}",
            decision.reason.key(),
            truncate(&evidence.program_name, 64),
            truncate(&evidence.target_window_class, 64),
            evidence.uia_control_type,
            truncate(&evidence.uia_class_name, 64),
            truncate(&evidence.uia_localized_control_type, 64),
            evidence.msaa_role,
            evidence.uia_process_id,
            evidence.target_process_id,
            evidence.foreground_matches_retrieval_start,
        ),
    }
}

fn truncate(value: &str, limit: usize) -> String {
    if value.chars().count() <= limit {
        value.to_string()
    } else {
        value.chars().take(limit).collect()
    }
}

/// Case-insensitive substring match against a lowercase program list.
pub fn matches_program_list(program_name: &str, program_list: &[String]) -> bool {
    if program_name.is_empty() || program_list.is_empty() {
        return false;
    }
    let lowered = program_name.to_lowercase();
    program_list.iter().any(|program| !program.is_empty() && lowered.contains(program))
}

/// True when the executable basename is on the compiled hard-protection list.
pub fn is_protected_program(program_name: &str) -> bool {
    if program_name.is_empty() {
        return false;
    }
    let lowered = program_name.to_lowercase();
    PROTECTED_PROGRAMS.iter().any(|program| lowered.contains(program))
}

/// True when the program is on the compiled terminal/self hard-protection list
/// OR the configuration's excluded-app list (which already contains the
/// terminal/self defaults plus the user's clipboard blacklist).
pub fn is_copy_protected(program_name: &str, configured_excluded_apps: &[String]) -> bool {
    is_protected_program(program_name) || matches_program_list(program_name, configured_excluded_apps)
}

fn contains_marker(value: &str, markers: &[&str]) -> bool {
    if value.is_empty() {
        return false;
    }
    let lowered = value.to_lowercase();
    markers.iter().any(|marker| lowered.contains(marker))
}

/// True when the retrieval window or its focused control looks like a terminal.
pub fn target_looks_like_terminal(evidence: &ClipboardCopyGuardEvidence) -> bool {
    contains_marker(&evidence.target_window_class, &TERMINAL_CONTROL_MARKERS)
        || contains_marker(&evidence.uia_class_name, &TERMINAL_CONTROL_MARKERS)
        || contains_marker(&evidence.uia_localized_control_type, &TERMINAL_CONTROL_MARKERS)
}

/// True when the executable basename is a known editor+integrated-terminal host.
pub fn is_editor_host_program(program_name: &str) -> bool {
    if program_name.is_empty() {
        return false;
    }
    let lowered = program_name.to_lowercase();
    EDITOR_HOST_PROGRAMS.iter().any(|program| lowered == *program)
}

/// Decide whether the clipboard fallback may synthesize a copy shortcut.
///
/// Order matters: terminal and focus checks run before the editor-host rule so a
/// proven terminal is never rescued by the editable-control exception. Every
/// uncertainty is a skip.
pub fn classify(evidence: &ClipboardCopyGuardEvidence) -> ClipboardCopyGuardDecision {
    if evidence.program_is_clipboard_copy_protected {
        return ClipboardCopyGuardDecision::skip(ClipboardCopyGuardReason::SkipTerminalProgram);
    }
    if target_looks_like_terminal(evidence) {
        return ClipboardCopyGuardDecision::skip(ClipboardCopyGuardReason::SkipTerminalTarget);
    }
    if !evidence.foreground_matches_retrieval_start {
        return ClipboardCopyGuardDecision::skip(ClipboardCopyGuardReason::SkipFocusChanged);
    }
    if evidence.has_uia_focus
        && evidence.target_process_id != 0
        && evidence.uia_process_id != 0
        && evidence.uia_process_id != evidence.target_process_id
    {
        return ClipboardCopyGuardDecision::skip(ClipboardCopyGuardReason::SkipFocusChanged);
    }
    if is_editor_host_program(&evidence.program_name) {
        let concrete_edit_control = evidence.has_uia_focus
            && evidence.uia_control_type == UIA_EditControlTypeId.0
            && evidence.target_process_id != 0
            && evidence.uia_process_id == evidence.target_process_id;
        if concrete_edit_control {
            return ClipboardCopyGuardDecision::allow(ClipboardCopyGuardReason::AllowEditorEditControl);
        }
        return ClipboardCopyGuardDecision::skip(ClipboardCopyGuardReason::SkipEditorHostAmbiguous);
    }
    ClipboardCopyGuardDecision::allow(ClipboardCopyGuardReason::AllowDefault)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn evidence(program: &str) -> ClipboardCopyGuardEvidence {
        ClipboardCopyGuardEvidence {
            program_name: program.to_string(),
            foreground_matches_retrieval_start: true,
            target_process_id: 100,
            ..Default::default()
        }
    }

    #[test]
    fn protected_program_list_matches_case_insensitively() {
        assert!(is_protected_program("WindowsTerminal.exe"));
        assert!(is_protected_program("C:\\Windows\\System32\\cmd.exe"));
        assert!(is_protected_program("Highlighter.exe"));
        assert!(!is_protected_program("notepad.exe"));
        assert!(!is_protected_program(""));
        let excluded = vec!["custom.exe".to_string()];
        assert!(is_copy_protected("CUSTOM.EXE", &excluded));
        assert!(!is_copy_protected("notepad.exe", &excluded));
    }

    #[test]
    fn terminal_program_is_skipped_before_anything_else() {
        let mut value = evidence("wt.exe");
        value.program_is_clipboard_copy_protected = true;
        value.foreground_matches_retrieval_start = false;
        let decision = classify(&value);
        assert_eq!(decision.verdict, ClipboardCopyGuardVerdict::Skip);
        assert_eq!(decision.reason, ClipboardCopyGuardReason::SkipTerminalProgram);
    }

    #[test]
    fn terminal_markers_are_detected_in_class_names_and_localized_types() {
        let mut value = evidence("custom.exe");
        value.target_window_class = "CASCADIA_HOSTING_WINDOW_CLASS".into();
        assert_eq!(classify(&value).reason, ClipboardCopyGuardReason::SkipTerminalTarget);

        let mut value = evidence("custom.exe");
        value.uia_class_name = "TerminalControl".into();
        assert_eq!(classify(&value).reason, ClipboardCopyGuardReason::SkipTerminalTarget);

        let mut value = evidence("custom.exe");
        value.uia_localized_control_type = "Terminal".into();
        assert_eq!(classify(&value).reason, ClipboardCopyGuardReason::SkipTerminalTarget);
    }

    #[test]
    fn changed_foreground_or_foreign_focus_is_skipped() {
        let mut value = evidence("notepad.exe");
        value.foreground_matches_retrieval_start = false;
        assert_eq!(classify(&value).reason, ClipboardCopyGuardReason::SkipFocusChanged);

        let mut value = evidence("notepad.exe");
        value.has_uia_focus = true;
        value.uia_process_id = 200;
        value.target_process_id = 100;
        assert_eq!(classify(&value).reason, ClipboardCopyGuardReason::SkipFocusChanged);

        // A UIA provider that cannot report the owning process is not a mismatch.
        let mut value = evidence("notepad.exe");
        value.has_uia_focus = true;
        value.uia_process_id = 0;
        assert_eq!(classify(&value).reason, ClipboardCopyGuardReason::AllowDefault);
    }

    #[test]
    fn editor_host_needs_a_concrete_edit_control_in_the_same_process() {
        let mut value = evidence("Code.exe");
        value.has_uia_focus = true;
        value.uia_control_type = UIA_EditControlTypeId.0;
        value.uia_process_id = 100;
        assert_eq!(classify(&value).reason, ClipboardCopyGuardReason::AllowEditorEditControl);

        let mut value = evidence("Code.exe");
        value.has_uia_focus = true;
        value.uia_control_type = UIA_DocumentControlTypeId.0;
        value.uia_process_id = 100;
        assert_eq!(classify(&value).reason, ClipboardCopyGuardReason::SkipEditorHostAmbiguous);

        let mut value = evidence("Code.exe");
        value.has_uia_focus = false;
        assert_eq!(classify(&value).reason, ClipboardCopyGuardReason::SkipEditorHostAmbiguous);

        // The Edit exception does not apply when the focus owner belongs to
        // another process.
        let mut value = evidence("Code.exe");
        value.has_uia_focus = true;
        value.uia_control_type = UIA_EditControlTypeId.0;
        value.uia_process_id = 200;
        assert_eq!(classify(&value).reason, ClipboardCopyGuardReason::SkipFocusChanged);
    }

    #[test]
    fn terminal_marker_beats_the_editor_edit_exception() {
        // An xterm.js helper textarea that UIA reports as Edit must still be
        // rejected: the terminal marker checks run before the editor exception.
        let mut value = evidence("Code.exe");
        value.has_uia_focus = true;
        value.uia_control_type = UIA_EditControlTypeId.0;
        value.uia_process_id = 100;
        value.uia_class_name = "helper-textarea".into();
        assert_eq!(classify(&value).reason, ClipboardCopyGuardReason::SkipTerminalTarget);
    }

    #[test]
    fn ordinary_application_is_allowed() {
        let decision = classify(&evidence("notepad.exe"));
        assert_eq!(decision.verdict, ClipboardCopyGuardVerdict::Allow);
        assert_eq!(decision.reason, ClipboardCopyGuardReason::AllowDefault);
    }

    #[test]
    fn recording_a_skip_increments_the_reason_counter_once_per_evaluation() {
        let before = reason_count(ClipboardCopyGuardReason::SkipTerminalProgram);
        record_decision(ClipboardCopyGuardDecision::skip(ClipboardCopyGuardReason::SkipTerminalProgram), None);
        record_decision(ClipboardCopyGuardDecision::skip(ClipboardCopyGuardReason::SkipTerminalProgram), None);
        assert_eq!(reason_count(ClipboardCopyGuardReason::SkipTerminalProgram), before + 2);
    }
}
