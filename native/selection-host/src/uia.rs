//! UI Automation text selection acquisition.
//!
//! OWNERSHIP: implemented by the hook/UIA workstream. The contract:
//!   * create one `UiaClient` on the acquisition thread (MTA) and reuse it;
//!   * `acquire(hwnd, &gesture, &fallback)` runs the UIA TextPattern pipeline
//!     ported from `vendor/selection-hook/src/windows/core/engine.cc:569-668`:
//!     `ElementFromHandle`, `GetFocusedElement`, TextPattern `GetSelection`,
//!     first/last line bounding rectangles, the LegacyIAccessible bridge and an
//!     ancestor walk (max 10, TextPattern only, for Chromium/Edge where a
//!     `tabindex` container owns focus while an ancestor Document owns the
//!     selection — issue #18);
//!   * falls back to MSAA (`AccessibleObjectFromWindow(hwnd, OBJID_CLIENT)`)
//!     for legacy applications, exactly like engine.cc:671-688;
//!   * the clipboard copy fallback is the last resort, ported from
//!     `engine.cc:765-989` (see [`crate::fallback`] and
//!     [`crate::clipboard_transaction`]);
//!   * NEVER probes DocumentRange (it froze Chromium for ~30 s per call — see
//!     engine.cc:554-563 and issue #25). Only `GetSelection()` is used;
//!   * returns `None` when nothing usable was selected or the selection is a
//!     non-text UI object (the legacy `NonTextSelection` short-circuit, which
//!     prevents the clipboard fallback from copying an object).
//!
//! Coordinates are physical screen pixels, like the legacy addon: the
//! `pos_level = 3` triangle of points is
//! `start_top = (first.left, first.top)`,
//! `start_bottom = (first.left, first.bottom)`,
//! `end_top = (last.right, last.top)`,
//! `end_bottom = (last.right, last.bottom)`
//! where `first`/`last` are the first/last *usable* UIA bounding rectangles
//! (width > 1 px, height < 100 px; see `SetTextRangeCoordinates`,
//! engine.cc:691-758).

use windows::core::Interface;
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::System::Ole::{
    SafeArrayAccessData, SafeArrayDestroy, SafeArrayGetLBound, SafeArrayGetUBound,
    SafeArrayUnaccessData,
};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::System::Variant::{VariantClear, VARIANT, VT_ARRAY, VT_BSTR, VT_DISPATCH, VT_I4, VT_UNKNOWN};
use windows::Win32::UI::Input::KeyboardAndMouse::{VIRTUAL_KEY, VK_CONTROL};
use windows::Win32::UI::Accessibility::{
    AccessibleObjectFromWindow, IAccessible, IUIAutomation, IUIAutomationElement,
    IUIAutomationLegacyIAccessiblePattern, IUIAutomationTextPattern, IUIAutomationTextRange,
    CUIAutomation, ROLE_SYSTEM_OUTLINEBUTTON, ROLE_SYSTEM_TEXT, ROLE_SYSTEM_TITLEBAR,
    UIA_LegacyIAccessiblePatternId, UIA_TextPatternId,
};
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, OBJID_CLIENT};

use crate::clipboard;
use crate::clipboard_transaction::ClipboardTransaction;
use crate::copy_guard::{self, ClipboardCopyGuardEvidence};
use crate::fallback::{self, ClipboardFallbackConfig};
use crate::protocol::Point;
use crate::selection::{Gesture, SelectionData};

/// `SelectionMethod::UIA` in the legacy ABI.
const METHOD_UIA: u32 = 1;
/// `SelectionMethod::Accessible` in the legacy ABI.
const METHOD_ACCESSIBLE: u32 = 3;
/// Legacy ancestor walk cap (`engine.cc:631-662`, `maxWalkUpLevels`).
const MAX_ANCESTOR_LEVELS: usize = 10;
/// `SelectionPositionLevel::Full`: UIA supplied first/last line rectangles.
const POS_LEVEL_FULL: u32 = 3;

/// Outcome of one retrieval method. `NonTextSelection` is the legacy
/// short-circuit: the user selected UI objects, not text, so the clipboard
/// fallback must not inject a copy shortcut for it.
enum TextRetrievalResult {
    Text(SelectionData),
    NonTextSelection,
    Unavailable,
}

/// A selection rectangle as returned by UIA `GetBoundingRectangles`.
#[derive(Debug, Clone, Copy, PartialEq)]
struct UiaRect {
    left: f64,
    top: f64,
    width: f64,
    height: f64,
}

/// UIA providers report near-zero-width artifacts and implausibly tall
/// rectangles for some documents; the legacy addon ignores those when picking
/// the first/last line (`engine.cc:728-732`). Historical compatibility
/// thresholds, not general layout validation.
fn usable_rect(rect: &UiaRect) -> bool {
    rect.width > 1.0 && rect.height < 100.0
}

/// Convert the first and last usable rectangles into the four anchor points the
/// renderer consumes (`startTop`, `startBottom`, `endTop`, `endBottom`).
fn points_from_rects(rects: &[UiaRect]) -> Option<(Point, Point, Point, Point)> {
    let first_index = rects.iter().position(usable_rect)?;
    let last_index = rects.iter().rposition(usable_rect)?;
    let first = rects[first_index];
    let last = rects[last_index];

    let start_top = Point { x: first.left as i32, y: first.top as i32 };
    let start_bottom = Point { x: first.left as i32, y: (first.top + first.height) as i32 };
    let end_top = Point { x: (last.left + last.width) as i32, y: last.top as i32 };
    let end_bottom = Point { x: (last.left + last.width) as i32, y: (last.top + last.height) as i32 };
    Some((start_top, start_bottom, end_top, end_bottom))
}

/// Remove U+FFFC object-replacement characters that UIA TextPattern providers
/// use for embedded objects (inline icons, emoji, checkboxes), plus at most one
/// adjacent line break on each side. Ported from `RemoveObjectReplacementChars`
/// (`engine.cc:177-222`): unrelated line breaks are preserved.
pub(crate) fn remove_object_replacement_chars(text: String) -> String {
    const OBJECT_REPLACEMENT: char = '\u{FFFC}';
    if !text.contains(OBJECT_REPLACEMENT) {
        return text;
    }

    let chars: Vec<char> = text.chars().collect();
    let mut cleaned: Vec<char> = Vec::with_capacity(chars.len());
    let mut index = 0;
    while index < chars.len() {
        let current = chars[index];
        if current != OBJECT_REPLACEMENT {
            cleaned.push(current);
            index += 1;
            continue;
        }

        // Drop one CRLF, LF or CR immediately before the marker.
        if cleaned.last() == Some(&'\n') {
            cleaned.pop();
            if cleaned.last() == Some(&'\r') {
                cleaned.pop();
            }
        } else if cleaned.last() == Some(&'\r') {
            cleaned.pop();
        }

        // Skip one CRLF, LF or CR immediately after the marker.
        if index + 1 < chars.len() {
            match chars[index + 1] {
                '\r' => {
                    index += 1;
                    if index + 1 < chars.len() && chars[index + 1] == '\n' {
                        index += 1;
                    }
                }
                '\n' => index += 1,
                _ => {}
            }
        }
        index += 1;
    }
    cleaned.into_iter().collect()
}

/// Text plus optional anchor geometry from one TextPattern selection range.
struct TextSelection {
    text: String,
    /// `(start_top, start_bottom, end_top, end_bottom)`, physical screen px.
    coords: Option<(Point, Point, Point, Point)>,
}

/// One `UiaClient` owns the acquisition thread's COM apartment and
/// `IUIAutomation` instance. Create it on the thread that will call
/// [`UiaClient::acquire`] and keep it alive for that thread's lifetime.
pub struct UiaClient {
    /// `None` only while being dropped (released before `CoUninitialize`).
    automation: Option<IUIAutomation>,
    com_thread_id: u32,
    com_initialized: bool,
    /// Focused element control type from the last UIA query. Kept for a future
    /// clipboard copy guard (legacy `controlType_`,
    /// `clipboard_copy_guard.h`/`engine.cc:590-603`); `None` when the last
    /// acquisition never reached UIA.
    last_control_type: Option<i32>,
}

impl UiaClient {
    /// Must be called on the thread that will use the client. Initializes a
    /// multithreaded COM apartment and creates the `IUIAutomation` instance
    /// (legacy MTA worker: `worker.cc:280-289`).
    pub fn new() -> Result<Self, String> {
        unsafe {
            let init = CoInitializeEx(None, COINIT_MULTITHREADED);
            if init.is_err() {
                return Err(format!(
                    "CoInitializeEx(COINIT_MULTITHREADED) failed: 0x{:08X}",
                    init.0
                ));
            }

            let automation: IUIAutomation = match CoCreateInstance(
                &CUIAutomation,
                None::<&windows::core::IUnknown>,
                CLSCTX_INPROC_SERVER,
            ) {
                Ok(automation) => automation,
                Err(error) => {
                    CoUninitialize();
                    return Err(format!("CoCreateInstance(CUIAutomation) failed: {error}"));
                }
            };

            Ok(UiaClient {
                automation: Some(automation),
                com_thread_id: GetCurrentThreadId(),
                com_initialized: true,
                last_control_type: None,
            })
        }
    }

    /// Focused element control type observed by the last UIA query. Reserved
    /// for the future clipboard copy guard; not used by the toolbar path yet.
    pub fn last_control_type(&self) -> Option<i32> {
        self.last_control_type
    }

    /// Warm the UIA provider of `hwnd` while the user is still dragging.
    ///
    /// Chromium (and WinUI) build their accessibility tree lazily on the first
    /// client query, which can take hundreds of milliseconds. Looking the tree up
    /// at drag start means the post-mouse-up acquisition usually hits a warm tree.
    /// Results are deliberately discarded; failures are not interesting.
    pub fn warm(&mut self, hwnd: HWND) {
        if self.automation.is_none() || hwnd.0.is_null() {
            return;
        }
        let started = std::time::Instant::now();
        let automation = self.automation.as_ref().unwrap();
        let window_element = unsafe { automation.ElementFromHandle(hwnd) }.ok();
        let focused = unsafe { automation.GetFocusedElement() }.ok();
        // A TextPattern GetSelection call is what actually flips Chromium into
        // accessibility mode; the rects/text are thrown away.
        if let Some(element) = focused.as_ref().or(window_element.as_ref()) {
            let _ = text_from_subtree(automation, element, 0);
        }
        uia_trace(&format!("prewarm took {}us", started.elapsed().as_micros()));
    }

    /// Query the selection of `hwnd`. Runs UIA first and MSAA second, then the
    /// guarded clipboard copy fallback, matching the legacy compatibility order
    /// (`engine.cc:259-363`). The mouse positions of `gesture` are copied into
    /// the result and upgrade `pos_level` when UIA produced no rectangles.
    pub fn acquire(
        &mut self,
        hwnd: HWND,
        gesture: &Gesture,
        fallback: &ClipboardFallbackConfig<'_>,
    ) -> Option<SelectionData> {
        // The legacy engine resets controlType_ at the start of every retrieval;
        // keep that so the reserved copy-guard value never goes stale.
        self.last_control_type = None;
        if hwnd.0.is_null() {
            return None;
        }

        // Legacy clears the program name when the lookup fails and continues
        // (only INCLUDE_LIST mode treats that as a hard rejection, and the
        // native host has no global filter mode — the main process filters by
        // program name after the event).
        let program_name = crate::proc_name::program_name_from_hwnd(hwnd).unwrap_or_default();
        let foreground_at_start = unsafe { GetForegroundWindow() };
        let target_process_id = clipboard::window_process_id(hwnd);

        // UIA -> MSAA, preserving the NonTextSelection short-circuit.
        let mut non_text_selection = false;
        let mut data = match self.try_uia(hwnd, &program_name, gesture) {
            TextRetrievalResult::Text(found) => Some(found),
            TextRetrievalResult::NonTextSelection => {
                non_text_selection = true;
                None
            }
            TextRetrievalResult::Unavailable => None,
        };
        if data.is_none() {
            match self.try_accessible(hwnd, &program_name) {
                TextRetrievalResult::Text(found) => data = Some(found),
                TextRetrievalResult::NonTextSelection => non_text_selection = true,
                TextRetrievalResult::Unavailable => {}
            }
        }

        // Clipboard copy is the last resort. A selected UI object is never
        // turned into a text copy, so a NonTextSelection skips it entirely.
        if data.is_none() && !non_text_selection {
            let control_type =
                self.last_control_type.unwrap_or(copy_guard::DEFAULT_CONTROL_TYPE);
            if let Some(text) = self.try_clipboard_fallback(
                hwnd,
                &program_name,
                gesture,
                foreground_at_start,
                target_process_id,
                control_type,
                fallback,
            ) {
                data = Some(SelectionData::new(
                    text,
                    program_name.clone(),
                    fallback::METHOD_CLIPBOARD,
                ));
            }
        }

        let mut data = data?;
        // The legacy worker drops whitespace-only results before emitting
        // (`worker.cc:401`, `IsTrimmedEmpty`); the toolbar would only flash.
        if data.text.trim().is_empty() {
            return None;
        }

        data.apply_gesture(gesture);
        Some(data)
    }

    /// UIA path: TextPattern on the focused element, then the UIA
    /// LegacyIAccessible bridge, then the ancestor walk (Chromium/Edge).
    fn try_uia(&mut self, hwnd: HWND, program_name: &str, gesture: &Gesture) -> TextRetrievalResult {
        let Some(automation) = self.automation.as_ref() else {
            return TextRetrievalResult::Unavailable;
        };

        // Legacy probes ElementFromHandle first but does not treat a failure as
        // fatal: some providers expose nothing for the focused-element path when
        // the target HWND is unusable, and the focused element still answers.
        let window_element = match unsafe { automation.ElementFromHandle(hwnd) } {
            Ok(element) => {
                uia_trace("ElementFromHandle ok");
                Some(element)
            }
            Err(error) => {
                uia_trace(&format!("ElementFromHandle failed: {error}"));
                None
            }
        };
        let focused = match unsafe { automation.GetFocusedElement() } {
            Ok(element) => element,
            Err(error) => {
                uia_trace(&format!("GetFocusedElement failed: {error}"));
                return TextRetrievalResult::Unavailable;
            }
        };

        // Read the focused control type even if the text query fails: the
        // legacy addon reuses it for its clipboard-cursor heuristic and the copy
        // guard. `UIA_WindowControlTypeId` was the legacy default, but `None`
        // faithfully records "UIA never answered".
        if let Ok(control_type) = unsafe { focused.CurrentControlType() } {
            self.last_control_type = Some(control_type.0);
            uia_trace(&format!("focused control type {}", control_type.0));
        }

        if let Some(selection) = text_from_subtree(automation, &focused, MAX_ANCESTOR_LEVELS) {
            uia_trace(&format!("focused subtree TextPattern selection: {} chars", selection.text.len()));
            return TextRetrievalResult::Text(data_from_selection(selection, program_name, METHOD_UIA));
        }
        uia_trace("focused element had no TextPattern selection");
        // The window element itself is a cheap single query and covers providers
        // that expose the document only at the root.
        if let Some(element) = window_element.as_ref() {
            if let Some(selection) = text_from_subtree(automation, element, 0) {
                uia_trace(&format!("window element TextPattern selection: {} chars", selection.text.len()));
                return TextRetrievalResult::Text(data_from_selection(selection, program_name, METHOD_UIA));
            }
        }
        // WinUI/Chromium hosts can put the document in a child island while focus
        // sits on window chrome. ElementFromPoint at the gesture end reaches the
        // control the user actually dragged over.
        for point in [gesture.mouse_end, gesture.mouse_start] {
            if !point.is_valid() {
                continue;
            }
            let native = windows::Win32::Foundation::POINT { x: point.x, y: point.y };
            match unsafe { automation.ElementFromPoint(native) } {
                Ok(element) => {
                    let control_type = unsafe { element.CurrentControlType() }.map(|value| value.0).unwrap_or(-1);
                    uia_trace(&format!("ElementFromPoint({}, {}) control type {}", point.x, point.y, control_type));
                    if let Some(selection) = text_from_subtree(automation, &element, 4) {
                        uia_trace(&format!("point subtree TextPattern selection: {} chars", selection.text.len()));
                        return TextRetrievalResult::Text(data_from_selection(selection, program_name, METHOD_UIA));
                    }
                }
                Err(error) => uia_trace(&format!("ElementFromPoint failed: {error}")),
            }
        }

        // UIA's LegacyIAccessible bridge: legacy treats text found here as UIA
        // (`engine.cc:609-629`), not as `SelectionMethod::Accessible`. A non-text
        // object selection is propagated so the clipboard fallback is skipped.
        if let Ok(pattern) = unsafe {
            focused.GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
                UIA_LegacyIAccessiblePatternId,
            )
        } {
            if let Ok(accessible) = unsafe { pattern.GetIAccessible() } {
                match accessible_selection_outcome(&accessible) {
                    AccessibleSelection::Text(text) => {
                        return TextRetrievalResult::Text(SelectionData::new(
                            text,
                            program_name.to_string(),
                            METHOD_UIA,
                        ));
                    }
                    AccessibleSelection::NonText => return TextRetrievalResult::NonTextSelection,
                    AccessibleSelection::Unavailable => {}
                }
            }
        }

        TextRetrievalResult::Unavailable
    }

    /// MSAA path for legacy applications: the window's `OBJID_CLIENT`
    /// `IAccessible` selection. Only a `VT_BSTR` selection yields text; object
    /// selections are classified as non-text so no simulated copy is ever
    /// injected for them.
    fn try_accessible(&self, hwnd: HWND, program_name: &str) -> TextRetrievalResult {
        let mut raw: *mut core::ffi::c_void = std::ptr::null_mut();
        let result = unsafe {
            AccessibleObjectFromWindow(hwnd, OBJID_CLIENT.0 as u32, &IAccessible::IID, &mut raw)
        };
        if result.is_err() || raw.is_null() {
            return TextRetrievalResult::Unavailable;
        }
        // SAFETY: a successful AccessibleObjectFromWindow returns an owned
        // IAccessible reference for the requested IID.
        let accessible = unsafe { IAccessible::from_raw(raw) };
        match accessible_selection_outcome(&accessible) {
            AccessibleSelection::Text(text) => TextRetrievalResult::Text(SelectionData::new(
                text,
                program_name.to_string(),
                METHOD_ACCESSIBLE,
            )),
            AccessibleSelection::NonText => TextRetrievalResult::NonTextSelection,
            AccessibleSelection::Unavailable => TextRetrievalResult::Unavailable,
        }
    }

    /// Gather the DEV-10 evidence about the target of the synthesized copy
    /// shortcut. Runs only on the clipboard-fallback path, never on a successful
    /// UIA/MSAA read, so the extra probes do not affect the hot selection path.
    fn copy_guard_evidence(
        &self,
        hwnd: HWND,
        program_name: &str,
        foreground_at_start: HWND,
    ) -> ClipboardCopyGuardEvidence {
        let mut evidence = ClipboardCopyGuardEvidence {
            program_name: program_name.to_string(),
            program_is_clipboard_copy_protected: copy_guard::is_protected_program(program_name),
            foreground_matches_retrieval_start: unsafe { GetForegroundWindow() }
                == foreground_at_start,
            target_process_id: clipboard::window_process_id(hwnd),
            target_window_class: clipboard::window_class_name(hwnd),
            ..Default::default()
        };
        if let Some(automation) = self.automation.as_ref() {
            if let Ok(focused) = unsafe { automation.GetFocusedElement() } {
                evidence.has_uia_focus = true;
                if let Ok(control_type) = unsafe { focused.CurrentControlType() } {
                    evidence.uia_control_type = control_type.0;
                }
                if let Ok(process_id) = unsafe { focused.CurrentProcessId() } {
                    evidence.uia_process_id = process_id.max(0) as u32;
                }
                if let Ok(class_name) = unsafe { focused.CurrentClassName() } {
                    evidence.uia_class_name = class_name.to_string();
                }
                if let Ok(localized) = unsafe { focused.CurrentLocalizedControlType() } {
                    evidence.uia_localized_control_type = localized.to_string();
                }
            }
        }
        if !evidence.has_uia_focus {
            if let Some(role) = probe_msaa_focus_role(hwnd) {
                evidence.has_msaa_role = true;
                evidence.msaa_role = role;
            }
        }
        evidence
    }

    /// Last-resort retrieval through a synthesized copy shortcut, ported from
    /// `SelectionEngine::GetTextViaClipboard` (`engine.cc:765-989`). Returns the
    /// copied text only when the entire guarded transaction succeeded.
    #[allow(clippy::too_many_arguments)]
    fn try_clipboard_fallback(
        &mut self,
        hwnd: HWND,
        program_name: &str,
        gesture: &Gesture,
        foreground_at_start: HWND,
        target_process_id: u32,
        control_type: i32,
        config: &ClipboardFallbackConfig<'_>,
    ) -> Option<String> {
        if hwnd.0.is_null() || (config.stopping)() {
            return None;
        }
        // A target owned by this thread would have to dispatch the synthesized
        // key while this thread blocks in the poll loops: refuse before touching
        // the clipboard (legacy engine.cc:777-787).
        if clipboard::window_is_on_calling_thread(hwnd) {
            return None;
        }
        if !fallback::should_process_via_clipboard(program_name, gesture, control_type, config) {
            uia_trace(&format!(
                "clipboard fallback refused by policy: program={program_name} controlType={control_type} downCursor={} upCursor={}",
                gesture.down_cursor, gesture.up_cursor
            ));
            return None;
        }

        // DEV-10 preflight: refuse before any clipboard mutation when the target
        // is (or may be) a terminal surface.
        let preflight = self.copy_guard_evidence(hwnd, program_name, foreground_at_start);
        let preflight_decision = copy_guard::classify(&preflight);
        copy_guard::record_decision(preflight_decision, Some(&preflight));
        uia_trace(&format!(
            "clipboard fallback preflight: program={program_name} verdict={:?} reason={} foregroundStable={} targetPid={} uiaPid={} uiaControlType={} windowClass={}",
            preflight_decision.verdict,
            preflight_decision.reason.key(),
            preflight.foreground_matches_retrieval_start,
            preflight.target_process_id,
            preflight.uia_process_id,
            preflight.uia_control_type,
            preflight.target_window_class
        ));
        if preflight_decision.verdict == copy_guard::ClipboardCopyGuardVerdict::Skip {
            return None;
        }

        // A sequence change since mouse-down means the application (or the user)
        // already copied the selection; read it directly without injecting a key.
        if clipboard::clipboard_sequence() != gesture.clipboard_sequence {
            return clipboard::read_text(false).filter(|text| !text.is_empty());
        }

        // Avoid interfering with a user's Ctrl+C / Ctrl+X / Ctrl+V already in
        // progress. Five 40 ms polls retain the historical ~200 ms window.
        let mut ctrl_pressed = false;
        let mut letter_pressed = false;
        let mut checks = 0;
        while checks < 5 {
            if (config.stopping)() {
                return None;
            }
            if clipboard::clipboard_sequence() != gesture.clipboard_sequence {
                return clipboard::read_text(false).filter(|text| !text.is_empty());
            }
            let ctrl = fallback::key_pressed(VK_CONTROL);
            let c = fallback::key_pressed(VIRTUAL_KEY(b'C' as u16));
            let x = fallback::key_pressed(VIRTUAL_KEY(b'X' as u16));
            let v = fallback::key_pressed(VIRTUAL_KEY(b'V' as u16));
            if !ctrl && !c && !x && !v {
                break;
            }
            ctrl_pressed |= ctrl;
            letter_pressed |= c || x || v;
            checks += 1;
            if !fallback::sleep_interruptibly(40, config.stopping) {
                return None;
            }
        }
        if checks >= 5 || (ctrl_pressed && letter_pressed) {
            return None;
        }

        let mut transaction = ClipboardTransaction::new(
            hwnd,
            config.coordinator.clone(),
            true,
            config.stopping,
        );
        if !transaction.ready() {
            uia_trace("clipboard fallback transaction not ready (focus/lease/backup)");
            return None;
        }
        uia_trace("clipboard fallback transaction ready; trying Ctrl+Insert");

        // Ctrl+Insert is tried first because it is less likely to collide with
        // application shortcuts, though some applications do not support it.
        if !transaction.ready()
            || (config.stopping)()
            || fallback::should_key_interrupt()
            || !fallback::verify_focus(hwnd, foreground_at_start, target_process_id, program_name)
        {
            uia_trace(&format!(
                "clipboard fallback Ctrl+Insert guard failed: ready={} stopping={} interrupt={} foreground={:?} target={:?}",
                transaction.ready(),
                (config.stopping)(),
                fallback::should_key_interrupt(),
                unsafe { GetForegroundWindow() },
                hwnd
            ));
            transaction.complete();
            return None;
        }
        let sequence = clipboard::clipboard_sequence();
        fallback::send_copy_key(true);
        let mut has_new_content = false;
        for _ in 0..20 {
            if (config.stopping)() {
                break;
            }
            if clipboard::clipboard_sequence() != sequence {
                has_new_content = true;
                transaction.observe(clipboard::clipboard_sequence());
                break;
            }
            if !fallback::sleep_interruptibly(5, config.stopping) {
                break;
            }
        }
        if has_new_content {
            if !fallback::sleep_interruptibly(10, config.stopping) {
                transaction.complete();
                return None;
            }
            let text = transaction.read();
            transaction.complete();
            uia_trace(&format!(
                "clipboard fallback Ctrl+Insert read: {} chars, sequence after complete={}",
                text.as_ref().map(|value| value.len()).unwrap_or(0),
                crate::clipboard::clipboard_sequence()
            ));
            return text;
        }
        uia_trace("clipboard fallback Ctrl+Insert produced no clipboard change; trying Ctrl+C");

        if !transaction.ready()
            || (config.stopping)()
            || fallback::should_key_interrupt()
            || !fallback::verify_focus(hwnd, foreground_at_start, target_process_id, program_name)
        {
            transaction.complete();
            return None;
        }

        // Ctrl+C is the shortcut a terminal resolves as SIGINT: re-classify the
        // focused target immediately before injecting it.
        let final_evidence = self.copy_guard_evidence(hwnd, program_name, foreground_at_start);
        let final_decision = copy_guard::classify(&final_evidence);
        if final_decision.verdict == copy_guard::ClipboardCopyGuardVerdict::Skip {
            copy_guard::record_decision(final_decision, Some(&final_evidence));
            transaction.complete();
            return None;
        }

        let sequence = clipboard::clipboard_sequence();
        fallback::send_copy_key(false);
        let mut has_new_content = false;
        for _ in 0..36 {
            if (config.stopping)() {
                break;
            }
            if clipboard::clipboard_sequence() != sequence {
                has_new_content = true;
                transaction.observe(clipboard::clipboard_sequence());
                break;
            }
            if !fallback::sleep_interruptibly(5, config.stopping) {
                break;
            }
        }
        if !has_new_content || (config.stopping)() {
            transaction.complete();
            return None;
        }
        if !fallback::sleep_interruptibly(10, config.stopping) || fallback::should_key_interrupt() {
            transaction.complete();
            return None;
        }
        let text = transaction.read();
        transaction.complete();
        uia_trace(&format!(
            "clipboard fallback Ctrl+C read: {} chars",
            text.as_ref().map(|value| value.len()).unwrap_or(0)
        ));
        text
    }

    #[cfg(test)]
    fn has_automation(&self) -> bool {
        self.automation.is_some()
    }
}

impl Drop for UiaClient {
    fn drop(&mut self) {
        // Release the UIA instance before leaving the COM apartment, then
        // uninitialize only on the thread that initialized it.
        self.automation = None;
        if self.com_initialized && self.com_thread_id == unsafe { GetCurrentThreadId() } {
            unsafe { CoUninitialize() };
        }
    }
}

fn data_from_selection(selection: TextSelection, program_name: &str, method: u32) -> SelectionData {
    let mut data = SelectionData::new(selection.text, program_name.to_string(), method);
    if let Some((start_top, start_bottom, end_top, end_bottom)) = selection.coords {
        data.start_top = start_top;
        data.start_bottom = start_bottom;
        data.end_top = end_top;
        data.end_bottom = end_bottom;
        data.pos_level = POS_LEVEL_FULL;
    }
    data
}

/// TextPattern on one element and up to MAX_ANCESTOR_LEVELS ancestors. A
/// tabindex container can hold focus while an ancestor Document owns the
/// selection (Chromium/Edge), and WinUI hosts put the document in a child
/// island, so the same walker is used from window/focus/point roots.
fn text_from_subtree(
    automation: &IUIAutomation,
    root: &IUIAutomationElement,
    max_levels: usize,
) -> Option<TextSelection> {
    let walker = unsafe { automation.ControlViewWalker() }.ok();
    let mut current = root.clone();
    for level in 0..=max_levels {
        if let Some(selection) = text_from_element(&current) {
            if !selection.text.trim().is_empty() {
                return Some(selection);
            }
        }
        if level == max_levels {
            break;
        }
        let Some(walker) = walker.as_ref() else { break };
        current = match unsafe { walker.GetParentElement(&current) } {
            Ok(parent) => parent,
            Err(_) => break,
        };
    }
    None
}

/// Read the selection through one element's UIA TextPattern. Only
/// `GetSelection` is used — never `DocumentRange` (Chromium freeze, issue #25).
fn text_from_element(element: &IUIAutomationElement) -> Option<TextSelection> {
    // Two ways to fetch the pattern: the generic GetCurrentPatternAs, and
    // GetCurrentPattern + cast. Real providers have been observed to fail the
    // generic binding while the raw pattern is available, so try both before
    // reporting the element as non-text.
    let pattern: IUIAutomationTextPattern = match unsafe {
        element.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
    } {
        Ok(pattern) => pattern,
        Err(first_error) => {
            uia_trace(&format!("GetCurrentPatternAs(TextPattern) failed: {first_error}"));
            let raw = match unsafe { element.GetCurrentPattern(UIA_TextPatternId) } {
                Ok(raw) => raw,
                Err(error) => {
                    uia_trace(&format!("GetCurrentPattern(TextPattern) failed: {error}"));
                    return None;
                }
            };
            match raw.cast::<IUIAutomationTextPattern>() {
                Ok(pattern) => pattern,
                Err(error) => {
                    uia_trace(&format!("TextPattern cast failed: {error}"));
                    return None;
                }
            }
        }
    };
    let ranges = match unsafe { pattern.GetSelection() } {
        Ok(ranges) => ranges,
        Err(error) => {
            uia_trace(&format!("TextPattern.GetSelection failed: {error}"));
            return None;
        }
    };
    let count = unsafe { ranges.Length() }.unwrap_or(0);
    uia_trace(&format!("TextPattern selection range count: {count}"));

    // Legacy accepts a range only when its text AND usable coordinates are
    // found; it keeps scanning further ranges until both are available.
    let mut first_text_without_coords: Option<String> = None;
    for index in 0..count {
        let range = match unsafe { ranges.GetElement(index) } {
            Ok(range) => range,
            Err(_) => continue,
        };
        let raw_text = match unsafe { range.GetText(-1) } {
            Ok(text) => text,
            Err(error) => {
                uia_trace(&format!("range {index} GetText failed: {error}"));
                continue;
            }
        };
        uia_trace(&format!("range {index} raw text units: {}", raw_text.len()));
        // BSTR derefs to the length-prefixed wide slice, preserving embedded
        // NULs exactly like the legacy `SysStringLen` extraction.
        let text = remove_object_replacement_chars(String::from_utf16_lossy(&raw_text));
        if text.is_empty() {
            continue;
        }

        match coords_from_range(&range) {
            Some(coords) => {
                uia_trace(&format!("range {index} accepted with coords ({} chars)", text.len()));
                return Some(TextSelection { text, coords: Some(coords) });
            }
            None => {
                uia_trace(&format!("range {index} has text but no usable rects"));
                if first_text_without_coords.is_none() {
                    first_text_without_coords = Some(text);
                }
            }
        }
    }

    // Deviation from the legacy engine: text without usable provider
    // rectangles is still returned (pos_level 0, upgraded from the gesture by
    // `SelectionData::apply_gesture`). The legacy engine discarded it and let
    // the clipboard fallback run; this host has no clipboard fallback, so
    // discarding would lose real selections in providers with sloppy geometry.
    first_text_without_coords.map(|text| TextSelection { text, coords: None })
}

fn uia_trace(message: &str) {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    if *ENABLED.get_or_init(|| std::env::var_os("HIGHLIGHTER_SELECTION_HOST_TRACE").is_some()) {
        eprintln!("uia: {message}");
    }
}

/// Read the first/last usable rectangles of one text range through
/// `GetBoundingRectangles`, then release the SAFEARRAY on every path.
fn coords_from_range(range: &IUIAutomationTextRange) -> Option<(Point, Point, Point, Point)> {
    let array = unsafe { range.GetBoundingRectangles() }.ok()?;
    if array.is_null() {
        return None;
    }

    let mut data: *mut core::ffi::c_void = std::ptr::null_mut();
    let access = unsafe { SafeArrayAccessData(array, &mut data) };
    if access.is_err() || data.is_null() {
        let _ = unsafe { SafeArrayDestroy(array) };
        return None;
    }

    let lower = unsafe { SafeArrayGetLBound(array, 1) }.unwrap_or(0);
    let upper = unsafe { SafeArrayGetUBound(array, 1) }.unwrap_or(-1);
    let values = if upper >= lower { (upper - lower + 1) as usize } else { 0 };
    let rect_count = values / 4;

    // SAFETY: the array layout is 4 f64 values (left, top, width, height) per
    // rectangle, as documented for UIAutomationClient::GetBoundingRectangles.
    let mut rects = Vec::with_capacity(rect_count);
    unsafe {
        let doubles = data as *const f64;
        for index in 0..rect_count {
            let values = std::slice::from_raw_parts(doubles.add(index * 4), 4);
            rects.push(UiaRect {
                left: values[0],
                top: values[1],
                width: values[2],
                height: values[3],
            });
        }
    }

    let points = points_from_rects(&rects);

    let _ = unsafe { SafeArrayUnaccessData(array) };
    let _ = unsafe { SafeArrayDestroy(array) };
    points
}

/// Outcome of one MSAA selection query.
enum AccessibleSelection {
    Text(String),
    NonText,
    Unavailable,
}

/// Interpret the VARIANT returned by `IAccessible::accSelection`
/// (`engine.cc:449-498`). Only `VT_BSTR` carries text; an object/enumerated
/// selection is classified as non-text so the clipboard fallback never injects a
/// copy for it.
fn accessible_selection_outcome(accessible: &IAccessible) -> AccessibleSelection {
    let mut selection: VARIANT = match unsafe { accessible.accSelection() } {
        Ok(selection) => selection,
        Err(_) => return AccessibleSelection::Unavailable,
    };
    let outcome = unsafe { selection_outcome(accessible, &selection) };
    unsafe {
        let _ = VariantClear(&mut selection);
    }
    outcome
}

unsafe fn selection_outcome(accessible: &IAccessible, selection: &VARIANT) -> AccessibleSelection {
    let variant_type = selection.Anonymous.Anonymous.vt;

    if variant_type == VT_BSTR {
        let bstr = &selection.Anonymous.Anonymous.Anonymous.bstrVal;
        let text = remove_object_replacement_chars(String::from_utf16_lossy(bstr));
        return if text.is_empty() {
            AccessibleSelection::Unavailable
        } else {
            AccessibleSelection::Text(text)
        };
    }

    if variant_type == VT_UNKNOWN || (variant_type.0 & VT_ARRAY.0) != 0 {
        // Object or enumerated selection: not text.
        return AccessibleSelection::NonText;
    }

    if variant_type == VT_I4 {
        // A child id was returned: classify the object role. No text is
        // retrievable from this variant either way.
        return if unsafe { classify_accessible_role(accessible, selection) } {
            AccessibleSelection::NonText
        } else {
            AccessibleSelection::Unavailable
        };
    }

    if variant_type == VT_DISPATCH {
        // QI the IDispatch to IAccessible and classify CHILDID_SELF
        // (engine.cc:487-497). No text is retrievable from this variant.
        let dispatch = &selection.Anonymous.Anonymous.Anonymous.pdispVal;
        if let Some(dispatch) = dispatch.as_ref() {
            if let Ok(selected) = dispatch.cast::<IAccessible>() {
                let child_self = child_id_self();
                return if unsafe { classify_accessible_role(&selected, &child_self) } {
                    AccessibleSelection::NonText
                } else {
                    AccessibleSelection::Unavailable
                };
            }
        }
    }

    AccessibleSelection::Unavailable
}

/// VARIANT carrying `VT_I4` / `CHILDID_SELF`.
fn child_id_self() -> VARIANT {
    let mut value = VARIANT::default();
    unsafe {
        // ManuallyDrop's DerefMut needs the explicit dereference.
        (*value.Anonymous.Anonymous).vt = VT_I4;
        (*value.Anonymous.Anonymous).Anonymous.lVal = 0;
    }
    value
}

/// Probe the MSAA focus owner role of a window's client accessible object. This
/// is DEV-10 evidence only; no MSAA role distinguishes an integrated terminal
/// from editor content, so the classifier records the value but never permits
/// injection because of it.
fn probe_msaa_focus_role(hwnd: HWND) -> Option<i32> {
    if hwnd.0.is_null() {
        return None;
    }
    let mut raw: *mut core::ffi::c_void = std::ptr::null_mut();
    let result = unsafe {
        AccessibleObjectFromWindow(hwnd, OBJID_CLIENT.0 as u32, &IAccessible::IID, &mut raw)
    };
    if result.is_err() || raw.is_null() {
        return None;
    }
    let accessible = unsafe { IAccessible::from_raw(raw) };
    let mut focus = match unsafe { accessible.accFocus() } {
        Ok(focus) => focus,
        Err(_) => return None,
    };
    let role = unsafe { role_from_focus(&accessible, &focus) };
    unsafe {
        let _ = VariantClear(&mut focus);
    }
    role
}

unsafe fn role_from_focus(accessible: &IAccessible, focus: &VARIANT) -> Option<i32> {
    let variant_type = focus.Anonymous.Anonymous.vt;
    if variant_type == VT_I4 {
        return unsafe { role_of(accessible, focus) };
    }
    if variant_type == VT_DISPATCH {
        let dispatch = &focus.Anonymous.Anonymous.Anonymous.pdispVal;
        if let Some(dispatch) = dispatch.as_ref() {
            if let Ok(focused) = dispatch.cast::<IAccessible>() {
                let child_self = child_id_self();
                return unsafe { role_of(&focused, &child_self) };
            }
        }
    }
    None
}

unsafe fn role_of(accessible: &IAccessible, child: &VARIANT) -> Option<i32> {
    let mut role: VARIANT = unsafe { accessible.get_accRole(child) }.ok()?;
    let value = unsafe {
        if role.Anonymous.Anonymous.vt == VT_I4 {
            Some(role.Anonymous.Anonymous.Anonymous.lVal)
        } else {
            None
        }
    };
    unsafe {
        let _ = VariantClear(&mut role);
    }
    value
}

/// Legacy `ClassifyAccessibleRole`: returns `true` when the selected object's
/// MSAA role is a concrete non-text UI role (`ROLE_SYSTEM_TITLEBAR..
/// ROLE_SYSTEM_OUTLINEBUTTON`, excluding `ROLE_SYSTEM_TEXT`).
unsafe fn classify_accessible_role(accessible: &IAccessible, child: &VARIANT) -> bool {
    let mut role: VARIANT = match unsafe { accessible.get_accRole(child) } {
        Ok(role) => role,
        Err(_) => return false,
    };

    let non_text = unsafe {
        if role.Anonymous.Anonymous.vt == VT_I4 {
            let value = role.Anonymous.Anonymous.Anonymous.lVal;
            value != ROLE_SYSTEM_TEXT as i32
                && value >= ROLE_SYSTEM_TITLEBAR as i32
                && value <= ROLE_SYSTEM_OUTLINEBUTTON as i32
        } else {
            false
        }
    };

    unsafe {
        let _ = VariantClear(&mut role);
    }
    non_text
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::selection::GestureKind;

    fn point(x: i32, y: i32) -> Point {
        Point { x, y }
    }

    #[test]
    fn object_replacement_chars_are_removed_with_one_adjacent_break() {
        assert_eq!(remove_object_replacement_chars("a\u{FFFC}b".to_string()), "ab");
        assert_eq!(remove_object_replacement_chars("a\n\u{FFFC}\nb".to_string()), "ab");
        assert_eq!(remove_object_replacement_chars("a\r\n\u{FFFC}\r\nb".to_string()), "ab");
        assert_eq!(remove_object_replacement_chars("a\r\u{FFFC}\rb".to_string()), "ab");
    }

    #[test]
    fn object_replacement_chars_keep_unrelated_breaks() {
        // Only one adjacent line break is dropped on each side.
        assert_eq!(remove_object_replacement_chars("a\n\n\u{FFFC}b".to_string()), "a\nb");
        assert_eq!(remove_object_replacement_chars("a\u{FFFC}\n\nb".to_string()), "a\nb");
        // Inline objects inside a line keep the surrounding text intact.
        assert_eq!(
            remove_object_replacement_chars("hello \u{FFFC} world".to_string()),
            "hello  world"
        );
    }

    #[test]
    fn text_without_object_replacement_chars_is_untouched() {
        let text = "plain\nselection\r\nwith breaks".to_string();
        assert_eq!(remove_object_replacement_chars(text.clone()), text);
        assert_eq!(remove_object_replacement_chars(String::new()), "");
    }

    #[test]
    fn only_object_replacement_chars_leaves_an_empty_string() {
        assert_eq!(remove_object_replacement_chars("\u{FFFC}".to_string()), "");
        assert_eq!(remove_object_replacement_chars("\u{FFFC}\u{FFFC}".to_string()), "");
    }

    #[test]
    fn rects_map_to_the_four_anchor_points() {
        let rects = [
            UiaRect { left: 10.0, top: 20.0, width: 100.0, height: 15.0 },
            UiaRect { left: 10.0, top: 40.0, width: 50.0, height: 20.0 },
        ];
        let (start_top, start_bottom, end_top, end_bottom) =
            points_from_rects(&rects).expect("points");
        assert_eq!(start_top, point(10, 20));
        assert_eq!(start_bottom, point(10, 35));
        assert_eq!(end_top, point(60, 40));
        assert_eq!(end_bottom, point(60, 60));
    }

    #[test]
    fn unusable_rectangles_are_skipped() {
        // Zero-width artifact and an implausibly tall rectangle are skipped.
        let rects = [
            UiaRect { left: 0.0, top: 0.0, width: 1.0, height: 10.0 },
            UiaRect { left: 5.0, top: 5.0, width: 30.0, height: 12.0 },
            UiaRect { left: 0.0, top: 0.0, width: 20.0, height: 500.0 },
            UiaRect { left: 7.0, top: 30.0, width: 40.0, height: 14.0 },
        ];
        let (start_top, _, end_top, _) = points_from_rects(&rects).expect("points");
        assert_eq!(start_top, point(5, 5));
        assert_eq!(end_top, point(47, 30));
    }

    #[test]
    fn no_usable_rectangles_means_no_points() {
        assert!(points_from_rects(&[]).is_none());
        assert!(points_from_rects(&[UiaRect {
            left: 0.0,
            top: 0.0,
            width: 0.0,
            height: 10.0,
        }])
        .is_none());
    }

    #[test]
    fn single_rectangle_supplies_all_anchor_points() {
        let rects = [UiaRect { left: 100.0, top: 200.0, width: 80.0, height: 16.0 }];
        let (start_top, start_bottom, end_top, end_bottom) =
            points_from_rects(&rects).expect("points");
        assert_eq!(start_top, point(100, 200));
        assert_eq!(start_bottom, point(100, 216));
        assert_eq!(end_top, point(180, 200));
        assert_eq!(end_bottom, point(180, 216));
    }

    #[test]
    fn null_window_acquisition_returns_none_without_touching_uia() {
        // Welcome smoke test: creating the client proves COM/UIA can be
        // initialized on this thread; a null HWND must short-circuit.
        let mut client = match UiaClient::new() {
            Ok(client) => client,
            Err(error) => {
                // A machine without UIAutomation is not a code failure.
                eprintln!("skipping UIA smoke test: {error}");
                return;
            }
        };
        assert!(client.has_automation());
        assert_eq!(client.last_control_type(), None);
        let gesture = Gesture {
            kind: GestureKind::DoubleClick,
            mouse_start: point(10, 10),
            mouse_end: point(12, 11),
            down_cursor: 0,
            up_cursor: 0,
            clipboard_sequence: 0,
        };
        let coordinator = crate::transient::Coordinator::new();
        let config = ClipboardFallbackConfig {
            enabled: true,
            excluded_apps: &[],
            coordinator: coordinator.snapshot(),
            stopping: &never_stopping,
        };
        assert!(client.acquire(HWND::default(), &gesture, &config).is_none());
        // A null handle never reaches UIA, so no control type was recorded.
        assert_eq!(client.last_control_type(), None);
    }

    fn never_stopping() -> bool {
        false
    }
}
