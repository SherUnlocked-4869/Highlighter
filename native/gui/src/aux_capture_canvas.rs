//! Native capture canvas seed (`--window capture-canvas`).
//!
//! The first native slice of the screenshot editor canvas: decode the screenshot
//! (base64 PNG or a file path), paint it aspect-fit into the window, dim what lies
//! outside the selection (the shipped `rgba(0,0,0,.46)` mask), draw the accent
//! dashed selection border with its eight 8x8 handles and the size badge, and run
//! a simple selection gesture: drag outside to draw a new rectangle, drag inside
//! to move it, drag a handle to resize it. A finished gesture emits
//! [`CaptureCanvasAction::SelectionChanged`] in screen DIP.
//!
//! Still WebView-only: annotations (pen / shapes / text / serial / watermark /
//! mosaic / magnifier), undo-redo, the document editor, export composition and
//! the product entry (the capture domain still opens the WebView editor).

use egui::{
    Color32, CornerRadius, CursorIcon, FontFamily, FontId, Pos2, Rect, Sense, Stroke, StrokeKind,
    TextureHandle, TextureOptions, Ui, Vec2,
};

use crate::aux_long_capture::ScreenRect;
use crate::i18n::{pick, t, Language};
use crate::theme::{display_font, Palette};

/// The WebView's shipped selection mask `rgba(0,0,0,.46)` (`capture.js` renderOverlay).
pub const SELECTION_MASK_ALPHA: u8 = 117;
/// 8x8 white handle pad (`capture.js` drawHandles).
pub const HANDLE_SIZE: f32 = 8.0;
/// Extra hit padding around a handle, giving a 16x16 target.
pub const HANDLE_HIT_PADDING: f32 = 4.0;
/// A release below this size discards the rectangle (`capture.js`: w<3 || h<3).
pub const MIN_SELECTION_SIZE: f32 = 3.0;
/// Selection border dash and gap (`capture.js`: `setLineDash([4,3])`).
pub const BORDER_DASH: f32 = 4.0;
pub const BORDER_GAP: f32 = 3.0;

/// One of the eight selection resize handles (corners first, then edge midpoints).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CanvasHandle {
    NorthWest,
    NorthEast,
    SouthWest,
    SouthEast,
    North,
    South,
    East,
    West,
}

impl CanvasHandle {
    pub fn all() -> [CanvasHandle; 8] {
        [
            Self::NorthWest,
            Self::NorthEast,
            Self::SouthWest,
            Self::SouthEast,
            Self::North,
            Self::South,
            Self::East,
            Self::West,
        ]
    }

    pub fn is_west(self) -> bool {
        matches!(self, Self::West | Self::NorthWest | Self::SouthWest)
    }

    pub fn is_east(self) -> bool {
        matches!(self, Self::East | Self::NorthEast | Self::SouthEast)
    }

    pub fn is_north(self) -> bool {
        matches!(self, Self::North | Self::NorthWest | Self::NorthEast)
    }

    pub fn is_south(self) -> bool {
        matches!(self, Self::South | Self::SouthWest | Self::SouthEast)
    }

    pub fn cursor(self) -> CursorIcon {
        match self {
            Self::NorthWest | Self::SouthEast => CursorIcon::ResizeNwSe,
            Self::NorthEast | Self::SouthWest => CursorIcon::ResizeNeSw,
            Self::North | Self::South => CursorIcon::ResizeVertical,
            Self::East | Self::West => CursorIcon::ResizeHorizontal,
        }
    }
}

/// The capture editor init payload, as far as the native canvas seed reads it.
#[derive(Clone, Debug, PartialEq)]
pub struct CaptureCanvasPayload {
    /// The display the capture window covers (screen DIP).
    pub display_bounds: ScreenRect,
    /// The screen-DIP rectangle the screenshot covers (`captureBounds`).
    pub capture_bounds: ScreenRect,
    /// Initial selection in screen DIP (or the capture-local `selection` shape).
    pub selection_bounds: Option<ScreenRect>,
    /// Physical pixels per DIP: the natural screenshot size is capture DIP * scale.
    pub scale_factor: f32,
    /// Bare base64 PNG (a `data:image/png;base64,...` URL is accepted too).
    pub image_base64: String,
    /// Path to a PNG on disk, an alternative to `imageBase64`.
    pub image_path: String,
}

impl Default for CaptureCanvasPayload {
    fn default() -> Self {
        Self {
            display_bounds: ScreenRect::default(),
            capture_bounds: ScreenRect::default(),
            selection_bounds: None,
            scale_factor: 1.0,
            image_base64: String::new(),
            image_path: String::new(),
        }
    }
}

fn rect_value(value: &serde_json::Value) -> Option<ScreenRect> {
    let object = value.as_object()?;
    let number = |key: &str| -> Option<f32> {
        object
            .get(key)
            .and_then(serde_json::Value::as_f64)
            .filter(|number| number.is_finite())
            .map(|number| number as f32)
    };
    Some(ScreenRect::new(
        number("x")?,
        number("y")?,
        number("width").or_else(|| number("w"))?.max(0.0),
        number("height").or_else(|| number("h"))?.max(0.0),
    ))
}

fn parse_selection(json: &serde_json::Value, capture: ScreenRect) -> Option<ScreenRect> {
    if let Some(selection) = json.get("selectionBounds").and_then(rect_value) {
        return Some(selection);
    }
    // capture.js keeps a screen-local `selection` {x,y,w,h} in CSS px (= capture DIP).
    let local = json.get("selection").and_then(rect_value)?;
    Some(ScreenRect::new(
        capture.x + local.x,
        capture.y + local.y,
        local.width,
        local.height,
    ))
}

impl CaptureCanvasPayload {
    pub fn parse(json: &serde_json::Value) -> Self {
        let display_bounds = ScreenRect::from_json(json.get("displayBounds"));
        let capture_bounds = ScreenRect::from_json(json.get("captureBounds"));
        let selection_bounds = parse_selection(json, capture_bounds);
        let scale_factor = json
            .get("scaleFactor")
            .and_then(serde_json::Value::as_f64)
            .filter(|value| value.is_finite() && *value > 0.0)
            .map_or(1.0, |value| value as f32);
        Self {
            display_bounds,
            capture_bounds,
            selection_bounds,
            scale_factor,
            image_base64: json
                .get("imageBase64")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            image_path: json
                .get("imagePath")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_owned(),
        }
    }

    pub fn from_json_text(text: &str) -> Result<Self, String> {
        let json: serde_json::Value = serde_json::from_str(text)
            .map_err(|error| format!("invalid capture canvas payload: {error}"))?;
        if !json.is_object() {
            return Err("capture canvas payload must be a JSON object".to_owned());
        }
        Ok(Self::parse(&json))
    }

    /// The screen-DIP rectangle the screenshot covers: `captureBounds` when it has
    /// a positive area, else `displayBounds` (fullscreen / image captures that only
    /// carry the display).
    pub fn image_bounds(&self) -> ScreenRect {
        if self.capture_bounds.width > 0.0 && self.capture_bounds.height > 0.0 {
            self.capture_bounds
        } else if self.display_bounds.width > 0.0 && self.display_bounds.height > 0.0 {
            self.display_bounds
        } else {
            ScreenRect::default()
        }
    }

    /// Natural screenshot size implied by the capture DIP size and `scaleFactor`.
    pub fn expected_image_size(&self) -> [u32; 2] {
        let bounds = self.image_bounds();
        [
            (bounds.width * self.scale_factor).round().max(0.0) as u32,
            (bounds.height * self.scale_factor).round().max(0.0) as u32,
        ]
    }
}

/// Window placement from the payload in screen DIP: `captureBounds`, else
/// `displayBounds`. `None` when neither has a usable size.
pub fn window_bounds(json: &serde_json::Value) -> Option<[f32; 4]> {
    let payload = CaptureCanvasPayload::parse(json);
    let bounds = payload.image_bounds();
    (bounds.width >= 80.0 && bounds.height >= 80.0).then_some([
        bounds.x,
        bounds.y,
        bounds.width,
        bounds.height,
    ])
}

/// Map between the screenshot's screen-DIP rectangle and where it is painted.
///
/// The real capture window is exactly `captureBounds` in DIP, so `scale` is 1 and
/// `view` is the whole window. A differently-shaped window (tests, resized shells)
/// letterboxes the screenshot aspect-fit and centred instead of distorting it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CanvasGeometry {
    pub screen: ScreenRect,
    pub view: Rect,
    pub scale: f32,
}

impl CanvasGeometry {
    pub fn new(payload: &CaptureCanvasPayload, viewport: Rect) -> Self {
        let screen = payload.image_bounds();
        let usable = screen.width > 0.0
            && screen.height > 0.0
            && viewport.width() > 0.0
            && viewport.height() > 0.0;
        if !usable {
            return Self {
                screen,
                view: viewport,
                scale: 1.0,
            };
        }
        let scale = (viewport.width() / screen.width).min(viewport.height() / screen.height);
        let size = Vec2::new(screen.width * scale, screen.height * scale);
        Self {
            screen,
            view: Rect::from_center_size(viewport.center(), size),
            scale,
        }
    }

    pub fn to_view(&self, screen: ScreenRect) -> Rect {
        Rect::from_min_size(
            self.point_to_view(Pos2::new(screen.x, screen.y)),
            Vec2::new(screen.width * self.scale, screen.height * self.scale),
        )
    }

    pub fn point_to_view(&self, point: Pos2) -> Pos2 {
        Pos2::new(
            self.view.min.x + (point.x - self.screen.x) * self.scale,
            self.view.min.y + (point.y - self.screen.y) * self.scale,
        )
    }

    pub fn point_to_screen(&self, point: Pos2) -> Pos2 {
        Pos2::new(
            self.screen.x + (point.x - self.view.min.x) / self.scale,
            self.screen.y + (point.y - self.view.min.y) / self.scale,
        )
    }

    pub fn delta_to_screen(&self, delta: Vec2) -> Vec2 {
        delta / self.scale
    }
}

/// Clamp a selection into `bounds` without changing its size unless it is larger.
pub fn clamp_selection(selection: ScreenRect, bounds: ScreenRect) -> ScreenRect {
    let width = selection.width.max(0.0).min(bounds.width.max(0.0));
    let height = selection.height.max(0.0).min(bounds.height.max(0.0));
    let max_x = (bounds.x + bounds.width - width).max(bounds.x);
    let max_y = (bounds.y + bounds.height - height).max(bounds.y);
    ScreenRect::new(
        selection.x.clamp(bounds.x, max_x),
        selection.y.clamp(bounds.y, max_y),
        width,
        height,
    )
}

/// Move a selection by a screen-DIP delta, keeping it inside `bounds`.
pub fn move_selection(selection: ScreenRect, bounds: ScreenRect, dx: f32, dy: f32) -> ScreenRect {
    let width = selection.width.max(0.0).min(bounds.width.max(0.0));
    let height = selection.height.max(0.0).min(bounds.height.max(0.0));
    let max_x = (bounds.x + bounds.width - width).max(bounds.x);
    let max_y = (bounds.y + bounds.height - height).max(bounds.y);
    ScreenRect::new(
        (selection.x + dx).clamp(bounds.x, max_x),
        (selection.y + dy).clamp(bounds.y, max_y),
        width,
        height,
    )
}

/// Resize a selection by dragging one handle `dx,dy` screen DIP: only the dragged
/// edges move, the result stays inside `bounds` and never shrinks below
/// [`MIN_SELECTION_SIZE`].
pub fn resize_selection(
    selection: ScreenRect,
    bounds: ScreenRect,
    handle: CanvasHandle,
    dx: f32,
    dy: f32,
) -> ScreenRect {
    let start = clamp_selection(selection, bounds);
    let mut left = start.x;
    let mut top = start.y;
    let mut right = start.x + start.width;
    let mut bottom = start.y + start.height;
    let min_w = MIN_SELECTION_SIZE.min(bounds.width.max(0.0));
    let min_h = MIN_SELECTION_SIZE.min(bounds.height.max(0.0));
    if handle.is_west() {
        left = (left + dx).clamp(bounds.x, (right - min_w).max(bounds.x));
    }
    if handle.is_east() {
        right = (right + dx).clamp(
            (left + min_w).min(bounds.x + bounds.width),
            bounds.x + bounds.width,
        );
    }
    if handle.is_north() {
        top = (top + dy).clamp(bounds.y, (bottom - min_h).max(bounds.y));
    }
    if handle.is_south() {
        bottom = (bottom + dy).clamp(
            (top + min_h).min(bounds.y + bounds.height),
            bounds.y + bounds.height,
        );
    }
    ScreenRect::new(left, top, (right - left).max(0.0), (bottom - top).max(0.0))
}

/// A new selection from the press anchor to the current pointer, normalised and
/// clipped to the capture bounds.
pub fn new_selection(anchor: Pos2, pointer: Pos2, bounds: ScreenRect) -> ScreenRect {
    let min_x = bounds.x;
    let max_x = bounds.x + bounds.width.max(0.0);
    let min_y = bounds.y;
    let max_y = bounds.y + bounds.height.max(0.0);
    let ax = anchor.x.clamp(min_x, max_x);
    let ay = anchor.y.clamp(min_y, max_y);
    let px = pointer.x.clamp(min_x, max_x);
    let py = pointer.y.clamp(min_y, max_y);
    ScreenRect::new(ax.min(px), ay.min(py), (ax - px).abs(), (ay - py).abs())
}

/// Per-window capture canvas state: the selection in screen DIP plus the transient drag.
#[derive(Clone, Debug, PartialEq)]
pub struct CaptureCanvasState {
    /// `None` is the WebView's "nothing selected yet" state: the screenshot stays dimmed.
    pub selection: Option<ScreenRect>,
    drag: Option<DragState>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct DragState {
    kind: DragKind,
    last_pointer: Pos2,
    start_selection: Option<ScreenRect>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum DragKind {
    New { anchor: Pos2 },
    Move,
    Resize(CanvasHandle),
}

impl CaptureCanvasState {
    pub fn new(payload: &CaptureCanvasPayload) -> Self {
        let bounds = payload.image_bounds();
        let selection = payload
            .selection_bounds
            .map(|selection| clamp_selection(selection, bounds))
            .filter(|selection| {
                selection.width >= MIN_SELECTION_SIZE && selection.height >= MIN_SELECTION_SIZE
            });
        Self {
            selection,
            drag: None,
        }
    }

    pub fn dragging(&self) -> bool {
        self.drag.is_some()
    }
}

/// What the host should forward to the capture domain.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum CaptureCanvasAction {
    #[default]
    None,
    /// A selection gesture finished: the selection in screen DIP (`selectionBounds`).
    SelectionChanged(ScreenRect),
    /// Escape: close the canvas (the host also treats Escape globally).
    Close,
}

/// Borrowed host services needed by [`render`].
pub struct CaptureCanvasCtx<'a> {
    pub palette: &'a Palette,
    pub lang: Language,
    /// Decoded screenshot texture (host: [`load_texture`]).
    pub image: Option<&'a TextureHandle>,
}

/// Decode the payload's PNG bytes: `imageBase64` first, else `imagePath`.
pub fn decode_image(payload: &CaptureCanvasPayload) -> Option<image::RgbaImage> {
    let bytes = if !payload.image_base64.trim().is_empty() {
        let text = payload.image_base64.trim();
        let data = text
            .strip_prefix("data:")
            .and_then(|rest| rest.split_once(',').map(|(_, data)| data))
            .unwrap_or(text);
        crate::aux_record_editor::decode_base64(data)?
    } else if !payload.image_path.trim().is_empty() {
        std::fs::read(payload.image_path.trim()).ok()?
    } else {
        return None;
    };
    let image = image::load_from_memory(&bytes).ok()?;
    Some(image.to_rgba8())
}

/// Decode the payload image and upload it once as an egui texture.
pub fn load_texture(ctx: &egui::Context, payload: &CaptureCanvasPayload) -> Option<TextureHandle> {
    let image = decode_image(payload)?;
    let color = egui::ColorImage::from_rgba_unmultiplied(
        [image.width() as usize, image.height() as usize],
        image.as_raw(),
    );
    Some(ctx.load_texture("capture-canvas-image", color, TextureOptions::LINEAR))
}

fn handle_center(handle: CanvasHandle, rect: Rect) -> Pos2 {
    match handle {
        CanvasHandle::North => Pos2::new(rect.center().x, rect.top()),
        CanvasHandle::South => Pos2::new(rect.center().x, rect.bottom()),
        CanvasHandle::East => Pos2::new(rect.right(), rect.center().y),
        CanvasHandle::West => Pos2::new(rect.left(), rect.center().y),
        CanvasHandle::NorthWest => rect.left_top(),
        CanvasHandle::NorthEast => rect.right_top(),
        CanvasHandle::SouthWest => rect.left_bottom(),
        CanvasHandle::SouthEast => rect.right_bottom(),
    }
}

fn hit_handle(rect: Rect, pointer: Pos2) -> Option<CanvasHandle> {
    CanvasHandle::all().into_iter().find(|handle| {
        Rect::from_center_size(
            handle_center(*handle, rect),
            Vec2::splat(HANDLE_SIZE + HANDLE_HIT_PADDING),
        )
        .contains(pointer)
    })
}

fn paint_mask(painter: &egui::Painter, view: Rect, selection: Rect) {
    let mask = Color32::from_rgba_premultiplied(0, 0, 0, SELECTION_MASK_ALPHA);
    let selection = selection.intersect(view);
    let bands = [
        Rect::from_min_max(view.min, Pos2::new(view.max.x, selection.min.y)),
        Rect::from_min_max(Pos2::new(view.min.x, selection.max.y), view.max),
        Rect::from_min_max(
            Pos2::new(view.min.x, selection.min.y),
            Pos2::new(selection.min.x, selection.max.y),
        ),
        Rect::from_min_max(
            Pos2::new(selection.max.x, selection.min.y),
            Pos2::new(view.max.x, selection.max.y),
        ),
    ];
    for band in bands {
        if band.width() > 0.0 && band.height() > 0.0 {
            painter.rect_filled(band, CornerRadius::ZERO, mask);
        }
    }
}

/// Draw the missing-image placeholder and publish its accessible label.
fn missing_image(ui: &mut Ui, palette: &Palette, lang: Language, area: Rect) {
    let text = pick(lang, "等待截图…", "Waiting for screenshot…");
    let galley = ui
        .painter()
        .layout_no_wrap(text.to_owned(), display_font(14.0), palette.muted);
    let rect = Rect::from_center_size(area.center(), galley.size());
    ui.painter().galley(rect.min, galley, palette.muted);
    let response = ui.interact(
        area,
        ui.id().with("capture-canvas-missing-image"),
        Sense::hover(),
    );
    response.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Label, true, text));
}

/// Draw one frame of the native capture canvas seed.
pub fn render(
    ui: &mut Ui,
    payload: &CaptureCanvasPayload,
    state: &mut CaptureCanvasState,
    ctx: &CaptureCanvasCtx<'_>,
) -> CaptureCanvasAction {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let mut action = CaptureCanvasAction::None;
    let viewport = ui.max_rect();
    let geometry = CanvasGeometry::new(payload, viewport);
    let bounds = geometry.screen;

    ui.painter()
        .rect_filled(viewport, CornerRadius::ZERO, palette.bg);
    if let Some(texture) = ctx.image {
        ui.painter().image(
            texture.id(),
            geometry.view,
            Rect::from_min_max(Pos2::ZERO, Pos2::new(1.0, 1.0)),
            Color32::WHITE,
        );
    } else {
        missing_image(ui, palette, lang, geometry.view);
    }

    let selection_view = state.selection.map(|selection| geometry.to_view(selection));
    match selection_view {
        Some(selection) => paint_mask(ui.painter(), geometry.view, selection),
        None => {
            ui.painter().rect_filled(
                geometry.view,
                CornerRadius::ZERO,
                Color32::from_rgba_premultiplied(0, 0, 0, SELECTION_MASK_ALPHA),
            );
        }
    }

    if let Some(selection) = selection_view {
        let border = Stroke::new(1.0_f32, palette.primary);
        let outline = [
            selection.left_top(),
            selection.right_top(),
            selection.right_bottom(),
            selection.left_bottom(),
            selection.left_top(),
        ];
        for shape in egui::Shape::dashed_line(&outline, border, BORDER_DASH, BORDER_GAP) {
            ui.painter().add(shape);
        }
        for handle in CanvasHandle::all() {
            let rect =
                Rect::from_center_size(handle_center(handle, selection), Vec2::splat(HANDLE_SIZE));
            ui.painter()
                .rect_filled(rect, CornerRadius::same(1), Color32::WHITE);
            ui.painter()
                .rect_stroke(rect, CornerRadius::same(1), border, StrokeKind::Inside);
        }
        let badge_text = format!(
            "{} × {}",
            (selection.width() / geometry.scale).round() as i64,
            (selection.height() / geometry.scale).round() as i64
        );
        let galley = ui.painter().layout_no_wrap(
            badge_text.clone(),
            FontId::new(12.0, FontFamily::Monospace),
            Color32::WHITE,
        );
        let badge_size = galley.size() + Vec2::new(16.0, 8.0);
        let badge_rect = Rect::from_min_size(
            Pos2::new(
                selection.left().max(4.0),
                (selection.top() - badge_size.y - 3.0).max(4.0),
            ),
            badge_size,
        );
        ui.painter().rect_filled(
            badge_rect,
            CornerRadius::same(palette.radius_sm),
            Color32::from_black_alpha(194),
        );
        ui.painter()
            .galley(badge_rect.min + Vec2::new(8.0, 4.0), galley, Color32::WHITE);
        let badge_response = ui.interact(
            badge_rect,
            ui.id().with("capture-canvas-size-badge"),
            Sense::hover(),
        );
        badge_response.widget_info(|| {
            egui::WidgetInfo::labeled(egui::WidgetType::Label, true, badge_text.as_str())
        });
    }

    if state.drag.is_none() {
        let hint = t(lang, "capture.tip.drag");
        let galley =
            ui.painter()
                .layout_no_wrap(hint.to_owned(), display_font(12.0), Color32::WHITE);
        let padding = Vec2::new(14.0, 8.0);
        let rect = Rect::from_center_size(
            Pos2::new(
                viewport.center().x,
                viewport.top() + 22.0 + (galley.size().y + padding.y) / 2.0,
            ),
            galley.size() + padding * 2.0,
        );
        ui.painter().rect_filled(
            rect,
            CornerRadius::same(palette.radius),
            Color32::from_black_alpha(158),
        );
        ui.painter()
            .galley(rect.min + padding, galley, Color32::WHITE);
        let response = ui.interact(rect, ui.id().with("capture-canvas-hint"), Sense::hover());
        response.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Label, true, hint));
    }

    let stage = ui.interact(
        geometry.view,
        ui.id().with("capture-canvas-stage"),
        Sense::click_and_drag(),
    );
    if let Some(pointer) = stage.hover_pos() {
        let cursor = match state.selection {
            Some(selection) => {
                let sel = geometry.to_view(selection);
                if let Some(handle) = hit_handle(sel, pointer) {
                    handle.cursor()
                } else if sel.contains(pointer) {
                    CursorIcon::Move
                } else {
                    CursorIcon::Crosshair
                }
            }
            None => CursorIcon::Crosshair,
        };
        ui.ctx().set_cursor_icon(cursor);
    }

    if stage.drag_started() {
        if let Some(pointer_view) = stage.interact_pointer_pos() {
            let press_view = ui
                .input(|input| input.pointer.press_origin())
                .unwrap_or(pointer_view);
            let press = geometry.point_to_screen(press_view);
            let pointer = geometry.point_to_screen(pointer_view);
            let kind = match state.selection {
                Some(selection) => {
                    let sel = geometry.to_view(selection);
                    if let Some(handle) = hit_handle(sel, press_view) {
                        DragKind::Resize(handle)
                    } else if sel.contains(press_view) {
                        DragKind::Move
                    } else {
                        DragKind::New { anchor: press }
                    }
                }
                None => DragKind::New { anchor: press },
            };
            if matches!(kind, DragKind::New { .. }) {
                state.selection = None;
            }
            state.drag = Some(DragState {
                kind,
                last_pointer: pointer - geometry.delta_to_screen(stage.drag_delta()),
                start_selection: state.selection,
            });
        }
    }

    if stage.dragged() {
        if let (Some(pointer_view), Some(drag)) = (stage.interact_pointer_pos(), state.drag) {
            let pointer = geometry.point_to_screen(pointer_view);
            let delta = pointer - drag.last_pointer;
            if let Some(active) = state.drag.as_mut() {
                active.last_pointer = pointer;
            }
            let current = state.selection.unwrap_or_default();
            state.selection = Some(match drag.kind {
                DragKind::New { anchor } => new_selection(anchor, pointer, bounds),
                DragKind::Move => move_selection(current, bounds, delta.x, delta.y),
                DragKind::Resize(handle) => {
                    resize_selection(current, bounds, handle, delta.x, delta.y)
                }
            });
        }
    }

    if stage.drag_stopped() {
        if let Some(drag) = state.drag.take() {
            let mut selection = state.selection;
            if matches!(drag.kind, DragKind::New { .. })
                && selection.is_some_and(|selection| {
                    selection.width < MIN_SELECTION_SIZE || selection.height < MIN_SELECTION_SIZE
                })
            {
                selection = None;
                state.selection = None;
            }
            if let Some(selection) = selection {
                if state.selection != drag.start_selection {
                    action = CaptureCanvasAction::SelectionChanged(selection);
                }
            }
        }
    }

    if action == CaptureCanvasAction::None && ui.input(|input| input.key_pressed(egui::Key::Escape))
    {
        action = CaptureCanvasAction::Close;
    }

    action
}
