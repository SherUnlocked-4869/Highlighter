//! Native long-capture selection overlay (`--window long-capture-overlay`).
//!
//! While a scrolling capture runs the WebView overlay draws the selected region
//! over the display and, in the edit step, lets the user move or resize it (the
//! stitching engine stays in Electron). This module renders the same frame in
//! egui: accent border, status label, resize handles while editing and the
//! drag handling that clamps the selection to the display.

use egui::{
    Color32, CornerRadius, FontFamily, FontId, Pos2, Rect, Sense, Stroke, StrokeKind, Ui, Vec2,
};

use crate::i18n::{t, Language};
use crate::theme::Palette;

/// The selection can never become thinner than this (same floor as overlay.js).
pub const MIN_SELECTION_SIZE: f32 = 80.0;
/// Edge length of one resize handle in points.
pub const HANDLE_SIZE: f32 = 10.0;

/// A screen rectangle in display-independent points.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ScreenRect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

impl ScreenRect {
    pub fn new(x: f32, y: f32, width: f32, height: f32) -> Self {
        Self {
            x,
            y,
            width,
            height,
        }
    }

    pub fn from_json(value: Option<&serde_json::Value>) -> Self {
        let Some(value) = value.filter(|value| value.is_object()) else {
            return Self::default();
        };
        let number = |key: &str| -> f32 {
            value
                .get(key)
                .and_then(serde_json::Value::as_f64)
                .filter(|value| value.is_finite())
                .map_or(0.0, |value| value as f32)
        };
        Self {
            x: number("x"),
            y: number("y"),
            width: number("width").max(0.0),
            height: number("height").max(0.0),
        }
    }

    pub fn right(&self) -> f32 {
        self.x + self.width
    }

    pub fn bottom(&self) -> f32 {
        self.y + self.height
    }
}

/// The overlay's init payload: the display it covers and the initial selection.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct LongCaptureOverlayPayload {
    pub display_bounds: ScreenRect,
    pub selection_bounds: ScreenRect,
}

impl LongCaptureOverlayPayload {
    pub fn parse(json: &serde_json::Value) -> Self {
        Self {
            display_bounds: ScreenRect::from_json(json.get("displayBounds")),
            selection_bounds: ScreenRect::from_json(
                json.get("selectionBounds")
                    .or_else(|| json.get("selection")),
            ),
        }
    }

    pub fn from_json_text(text: &str) -> Result<Self, String> {
        let json: serde_json::Value = serde_json::from_str(text)
            .map_err(|error| format!("invalid long-capture overlay payload: {error}"))?;
        if !json.is_object() {
            return Err("long-capture overlay payload must be a JSON object".to_owned());
        }
        Ok(Self::parse(&json))
    }
}

/// The axis a selection is locked to once strips exist (only that axis may move).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OverlayAxis {
    Vertical,
    Horizontal,
}

impl OverlayAxis {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "vertical" => Some(Self::Vertical),
            "horizontal" => Some(Self::Horizontal),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Vertical => "vertical",
            Self::Horizontal => "horizontal",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OverlayHandle {
    Move,
    N,
    S,
    E,
    W,
    NorthWest,
    NorthEast,
    SouthWest,
    SouthEast,
}

impl OverlayHandle {
    pub fn all() -> [OverlayHandle; 8] {
        [
            Self::N,
            Self::S,
            Self::E,
            Self::W,
            Self::NorthWest,
            Self::NorthEast,
            Self::SouthWest,
            Self::SouthEast,
        ]
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct DragState {
    handle: OverlayHandle,
    last_pointer: Pos2,
    start_selection: ScreenRect,
}

/// Per-window state: the current selection plus the transient edit/drag state.
#[derive(Clone, Debug, PartialEq)]
pub struct LongCaptureOverlayState {
    /// Selection in screen coordinates (the same space the domain stores).
    pub selection: ScreenRect,
    pub editing: bool,
    pub locked_axis: Option<OverlayAxis>,
    /// Capturing is active: the border turns from accent to ok.
    pub active: bool,
    drag: Option<DragState>,
}

impl LongCaptureOverlayState {
    pub fn new(payload: &LongCaptureOverlayPayload) -> Self {
        Self {
            selection: payload.selection_bounds,
            editing: false,
            locked_axis: None,
            active: false,
            drag: None,
        }
    }

    pub fn dragging(&self) -> bool {
        self.drag.is_some()
    }

    /// Apply a `long-capture.overlay-state` snapshot from the main process.
    /// A selection move while the user is dragging is ignored so polling cannot
    /// fight the pointer; the drag's own BoundsChanged is the next authority.
    pub fn apply_snapshot(&mut self, json: &serde_json::Value) {
        if self.drag.is_none() {
            if let Some(selection) = json
                .get("selectionBounds")
                .filter(|value| value.is_object())
            {
                self.selection = ScreenRect::from_json(Some(selection));
            }
        }
        self.editing = json
            .get("editing")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        self.locked_axis = OverlayAxis::parse(
            json.get("lockedAxis")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default(),
        );
        self.active = json
            .get("active")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
    }
}

/// What the host should forward to the long-capture domain.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum LongCaptureOverlayAction {
    #[default]
    None,
    /// The drag finished with a (clamped) selection in screen coordinates.
    BoundsChanged(ScreenRect),
}

/// Borrowed host services needed by [`render`].
pub struct LongCaptureOverlayCtx<'a> {
    pub palette: &'a Palette,
    pub lang: Language,
}

fn clamp_selection(selection: ScreenRect, display: ScreenRect) -> ScreenRect {
    let mut next = selection;
    next.width = next
        .width
        .max(MIN_SELECTION_SIZE)
        .min(display.width.max(MIN_SELECTION_SIZE));
    next.height = next
        .height
        .max(MIN_SELECTION_SIZE)
        .min(display.height.max(MIN_SELECTION_SIZE));
    next.x = next
        .x
        .max(display.x)
        .min(display.x + display.width - next.width);
    next.y = next
        .y
        .max(display.y)
        .min(display.y + display.height - next.height);
    next
}

/// Apply one accumulated pointer delta to the selection, following overlay.js:
/// moves keep the size, resizes touch only the dragged edges, and both are clamped.
pub fn apply_drag(
    selection: ScreenRect,
    display: ScreenRect,
    handle: OverlayHandle,
    locked_axis: Option<OverlayAxis>,
    dx: f32,
    dy: f32,
) -> ScreenRect {
    let mut next = selection;
    if handle == OverlayHandle::Move {
        if locked_axis != Some(OverlayAxis::Vertical) {
            next.x += dx;
        }
        if locked_axis != Some(OverlayAxis::Horizontal) {
            next.y += dy;
        }
    } else if locked_axis.is_none() {
        let west = matches!(
            handle,
            OverlayHandle::W | OverlayHandle::NorthWest | OverlayHandle::SouthWest
        );
        let east = matches!(
            handle,
            OverlayHandle::E | OverlayHandle::NorthEast | OverlayHandle::SouthEast
        );
        let north = matches!(
            handle,
            OverlayHandle::N | OverlayHandle::NorthWest | OverlayHandle::NorthEast
        );
        let south = matches!(
            handle,
            OverlayHandle::S | OverlayHandle::SouthWest | OverlayHandle::SouthEast
        );
        if west {
            next.x += dx;
            next.width -= dx;
        }
        if east {
            next.width += dx;
        }
        if north {
            next.y += dy;
            next.height -= dy;
        }
        if south {
            next.height += dy;
        }
    }
    clamp_selection(next, display)
}

fn handle_center(handle: OverlayHandle, rect: Rect) -> Pos2 {
    match handle {
        OverlayHandle::N => Pos2::new(rect.center().x, rect.top()),
        OverlayHandle::S => Pos2::new(rect.center().x, rect.bottom()),
        OverlayHandle::E => Pos2::new(rect.right(), rect.center().y),
        OverlayHandle::W => Pos2::new(rect.left(), rect.center().y),
        OverlayHandle::NorthWest => rect.left_top(),
        OverlayHandle::NorthEast => rect.right_top(),
        OverlayHandle::SouthWest => rect.left_bottom(),
        OverlayHandle::SouthEast => rect.right_bottom(),
        OverlayHandle::Move => rect.center(),
    }
}

fn pick_handle(
    state: &LongCaptureOverlayState,
    local: Rect,
    pointer: Pos2,
) -> Option<OverlayHandle> {
    if state.locked_axis.is_none() {
        for handle in OverlayHandle::all() {
            let center = handle_center(handle, local);
            let hit = Rect::from_center_size(center, Vec2::splat(HANDLE_SIZE + 4.0));
            if hit.contains(pointer) {
                return Some(handle);
            }
        }
    }
    if local.contains(pointer) {
        Some(OverlayHandle::Move)
    } else {
        None
    }
}

/// Draw one frame of the selection overlay.
pub fn render(
    ui: &mut Ui,
    payload: &LongCaptureOverlayPayload,
    state: &mut LongCaptureOverlayState,
    ctx: &LongCaptureOverlayCtx<'_>,
) -> LongCaptureOverlayAction {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let mut action = LongCaptureOverlayAction::None;
    let viewport = ui.max_rect();
    let origin = Pos2::new(payload.display_bounds.x, payload.display_bounds.y);
    let local = Rect::from_min_size(
        Pos2::new(state.selection.x - origin.x, state.selection.y - origin.y),
        Vec2::new(state.selection.width, state.selection.height),
    );
    let border = if state.active {
        palette.ok
    } else {
        palette.primary
    };

    // The WebView overlay is a transparent window: only the frame, the label and
    // the handles are painted (the desktop behind stays visible).
    ui.painter().rect_stroke(
        local,
        CornerRadius::ZERO,
        Stroke::new(2.0_f32, border),
        StrokeKind::Inside,
    );
    ui.painter().rect_stroke(
        local.expand(1.0),
        CornerRadius::ZERO,
        Stroke::new(1.0_f32, Color32::from_black_alpha(115)),
        StrokeKind::Outside,
    );

    let label = if state.editing {
        if state.locked_axis.is_some() {
            t(lang, "long-capture.overlay.move-along-axis")
        } else {
            t(lang, "long-capture.overlay.adjust-selection")
        }
    } else {
        t(lang, "long-capture.header.title")
    };
    let font = FontId::new(12.0, FontFamily::Proportional);
    let galley = ui
        .painter()
        .layout_no_wrap(label.to_owned(), font, palette.on_primary);
    let size = galley.size();
    let label_rect = Rect::from_min_size(
        Pos2::new(local.left(), local.top() - size.y - 3.0),
        Vec2::new(size.x + 16.0, size.y),
    );
    ui.painter()
        .rect_filled(label_rect, CornerRadius::ZERO, border);
    ui.painter().galley(
        label_rect.min + Vec2::new(8.0, 0.0),
        galley,
        palette.on_primary,
    );
    let label_response = ui.interact(
        label_rect,
        ui.id().with("long-capture-overlay-label"),
        Sense::hover(),
    );
    label_response.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Label, true, label));

    if state.editing && state.locked_axis.is_none() {
        for handle in OverlayHandle::all() {
            let center = handle_center(handle, local);
            let rect = Rect::from_center_size(center, Vec2::splat(HANDLE_SIZE));
            ui.painter()
                .rect_filled(rect, CornerRadius::same(2), Color32::WHITE);
            ui.painter().rect_stroke(
                rect,
                CornerRadius::same(2),
                Stroke::new(1.0_f32, palette.primary),
                StrokeKind::Inside,
            );
        }
    }

    if state.editing {
        let response = ui.interact(
            viewport,
            ui.id().with("long-capture-overlay"),
            Sense::click_and_drag(),
        );
        if response.drag_started() {
            if let Some(pointer) = response.interact_pointer_pos() {
                // The frame that crosses egui's drag threshold already moved this much;
                // keep it so the first drag frame does not lose the pointer delta.
                let start_delta = response.drag_delta();
                // Hit-test the press origin, not the pointer after the drag threshold
                // was crossed (that has already left a small corner handle).
                let press_origin = ui
                    .input(|input| input.pointer.press_origin())
                    .unwrap_or(pointer);
                state.drag = pick_handle(state, local, press_origin).map(|handle| DragState {
                    handle,
                    last_pointer: pointer - start_delta,
                    start_selection: state.selection,
                });
            }
        }
        if response.dragged() {
            if let (Some(pointer), Some(drag)) =
                (response.interact_pointer_pos(), state.drag.as_mut())
            {
                let delta = pointer - drag.last_pointer;
                drag.last_pointer = pointer;
                let handle = drag.handle;
                let display = payload.display_bounds;
                state.selection = apply_drag(
                    state.selection,
                    display,
                    handle,
                    state.locked_axis,
                    delta.x,
                    delta.y,
                );
            }
        }
        if response.drag_stopped() {
            if let Some(drag) = state.drag.take() {
                if state.selection != drag.start_selection {
                    action = LongCaptureOverlayAction::BoundsChanged(state.selection);
                }
            }
        }
    } else {
        state.drag = None;
    }
    action
}
