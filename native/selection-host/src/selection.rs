//! Selection data shared by the hook and acquisition layers.

use crate::protocol::Point;

/// What kind of gesture ended the selection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GestureKind {
    Drag,
    DoubleClick,
    ShiftClick,
}

impl GestureKind {
    pub fn as_str(self) -> &'static str {
        match self {
            GestureKind::Drag => "drag",
            GestureKind::DoubleClick => "doubleClick",
            GestureKind::ShiftClick => "shiftClick",
        }
    }
}

/// A gesture the hook classified as "the user selected text". The acquisition
/// layer turns it into a [`SelectionData`] by asking the foreground window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Gesture {
    pub kind: GestureKind,
    /// Physical screen pixels at mouse-down / mouse-up.
    pub mouse_start: Point,
    pub mouse_end: Point,
    /// `HCURSOR` handle observed at mouse-down / mouse-up (event-time). The
    /// clipboard fallback's cursor heuristic uses it to tell a text selection
    /// from a selected UI object.
    pub down_cursor: isize,
    pub up_cursor: isize,
    /// Clipboard sequence number observed at mouse-down. A change before the
    /// fallback runs means the application (or the user) already copied the
    /// selection, so the host reads the clipboard instead of injecting a copy.
    pub clipboard_sequence: u32,
}

/// Result of one acquisition attempt. Coordinates are physical screen pixels,
/// exactly like the legacy addon.
#[derive(Debug, Clone, PartialEq)]
pub struct SelectionData {
    pub text: String,
    pub program_name: String,
    /// 1 = UIA, 3 = MSAA/IAccessible.
    pub method: u32,
    /// 0 none, 1 mouse single, 2 mouse dual, 3 full.
    pub pos_level: u32,
    pub start_top: Point,
    pub start_bottom: Point,
    pub end_top: Point,
    pub end_bottom: Point,
    pub mouse_start: Point,
    pub mouse_end: Point,
}

impl SelectionData {
    pub fn new(text: String, program_name: String, method: u32) -> Self {
        SelectionData {
            text,
            program_name,
            method,
            pos_level: 0,
            start_top: Point::INVALID,
            start_bottom: Point::INVALID,
            end_top: Point::INVALID,
            end_bottom: Point::INVALID,
            mouse_start: Point::INVALID,
            mouse_end: Point::INVALID,
        }
    }

    /// Worker-side upgrade, ported from worker.cc:357-384: mouse positions are
    /// always filled, and the level is only upgraded when UIA found no geometry.
    pub fn apply_gesture(&mut self, gesture: &Gesture) {
        self.mouse_start = gesture.mouse_start;
        self.mouse_end = gesture.mouse_end;
        if self.pos_level == 0 {
            self.pos_level = match gesture.kind {
                GestureKind::DoubleClick => 1,
                GestureKind::Drag | GestureKind::ShiftClick => 2,
            };
        }
    }
}
