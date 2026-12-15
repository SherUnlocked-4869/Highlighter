//! Native capture canvas (`--window capture-canvas`).
//!
//! The native screenshot editor canvas: decode the screenshot (base64 PNG or a
//! file path), paint it aspect-fit into the window, dim what lies outside the
//! selection (the shipped `rgba(0,0,0,.46)` mask), draw the accent dashed
//! selection border with its eight 8x8 handles and the size badge, and run the
//! selection gesture: drag outside to draw a new rectangle, drag inside to move
//! it, drag a handle to resize it. A finished gesture emits
//! [`CaptureCanvasAction::SelectionChanged`] in screen DIP.
//!
//! Round 30 adds annotation drawing: a [`CanvasAnnotation`] model in source
//! pixels (rect / ellipse / arrow / line / pen polyline / translucent highlight
//! / text label), source-to-view geometry mapping, a small in-canvas tool strip
//! (tools + undo / redo / clear) and Ctrl+Z / Ctrl+Y history. With `Select` the
//! selection gestures stay active; with a shape tool a drag creates an
//! annotation; the pen accumulates a polyline. A commit / undo / redo emits the
//! matching [`CaptureCanvasAction`] for the capture domain.
//!
//! Round 33 adds the Text and Mosaic tools: a Text-tool click or drag opens an
//! inline `egui::TextEdit` at the anchor (Enter or blur commits, Escape
//! cancels without closing the canvas) and commits a text annotation; the
//! Mosaic tool drags a rectangle whose source pixels are averaged in 12px
//! blocks and painted back over the screenshot.
//!
//! Still WebView-only: serial / watermark / magnifier composition, OCR and the
//! product entry (the capture domain still opens the WebView editor). The
//! annotation actions are forwarded through the `capture.canvas-action` bridge
//! handler.

use egui::{
    Align2, Color32, CornerRadius, CursorIcon, FontFamily, FontId, Pos2, Rect, Sense, Stroke,
    StrokeKind, TextureHandle, TextureOptions, Ui, Vec2,
};

use crate::aux_long_capture::ScreenRect;
use crate::i18n::{pick, t, Language};
use crate::theme::{display_font, Palette};
use crate::ui::widgets::{self, ButtonKind};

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
/// Default annotation stroke width in source pixels (the medium preset, 4).
pub const DEFAULT_ANNOTATION_WIDTH: f32 = 4.0;
/// The capture toolbar's shipped annotation colour (`#ff3b30`).
pub const DEFAULT_ANNOTATION_COLOR: Color32 = crate::aux_capture_toolbar::DEFAULT_COLOR;
/// The WebView medium highlight alpha (0.28) as an alpha byte.
pub const HIGHLIGHT_FILL_ALPHA: u8 = 71;
/// A gesture shorter than this (source pixels) does not commit an annotation.
pub const MIN_ANNOTATION_SIZE: f32 = 3.0;
/// Mosaic block edge in source pixels (the WebView `MOSAIC_CELL` is 12).
pub const MOSAIC_CELL: f32 = 12.0;
/// The WebView's text font-size formula: `max(14, width * 5)` source pixels.
pub const TEXT_FONT_SCALE: f32 = 5.0;
pub const MIN_TEXT_SIZE: f32 = 14.0;
pub const MAX_TEXT_SIZE: f32 = 200.0;

/// Font size (source pixels) for a text annotation created at the given stroke
/// width: mirrors the WebView `textFontSize` helper (annotation-style.js).
pub fn text_font_size(width: f32) -> f32 {
    (width.max(0.0) * TEXT_FONT_SCALE).clamp(MIN_TEXT_SIZE, MAX_TEXT_SIZE)
}

/// Drawing tools the canvas understands. `Select` keeps the selection gestures;
/// the rest create annotations in source-pixel coordinates.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum CanvasTool {
    #[default]
    Select,
    Rect,
    Ellipse,
    Arrow,
    Line,
    Pen,
    Highlight,
    Mosaic,
    Text,
}

impl CanvasTool {
    pub fn all() -> [CanvasTool; 9] {
        [
            Self::Select,
            Self::Rect,
            Self::Ellipse,
            Self::Arrow,
            Self::Line,
            Self::Pen,
            Self::Highlight,
            Self::Mosaic,
            Self::Text,
        ]
    }

    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "rect" | "rectangle" => Self::Rect,
            "ellipse" | "oval" => Self::Ellipse,
            "arrow" => Self::Arrow,
            "line" => Self::Line,
            "pen" | "freehand" => Self::Pen,
            "highlight" => Self::Highlight,
            "mosaic" | "blur" | "pixelate" => Self::Mosaic,
            "text" | "label" => Self::Text,
            _ => Self::Select,
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::Select => "select",
            Self::Rect => "rect",
            Self::Ellipse => "ellipse",
            Self::Arrow => "arrow",
            Self::Line => "line",
            Self::Pen => "pen",
            Self::Highlight => "highlight",
            Self::Mosaic => "mosaic",
            Self::Text => "text",
        }
    }

    pub fn label_key(self) -> &'static str {
        match self {
            Self::Select => "capture.toolbar.select-tip",
            Self::Rect => "capture.toolbar.rect",
            Self::Ellipse => "capture.toolbar.ellipse",
            Self::Arrow => "capture.toolbar.arrow",
            Self::Line => "capture.toolbar.line",
            Self::Pen => "capture.toolbar.pen",
            Self::Highlight => "capture.toolbar.highlight",
            Self::Mosaic => "capture.toolbar.blur",
            Self::Text => "capture.toolbar.text",
        }
    }

    /// The annotation kind a drag with this tool creates (`None` for select).
    pub fn annotation_kind(self) -> Option<AnnotationKind> {
        match self {
            Self::Select => None,
            Self::Rect => Some(AnnotationKind::Rect),
            Self::Ellipse => Some(AnnotationKind::Ellipse),
            Self::Arrow => Some(AnnotationKind::Arrow),
            Self::Line => Some(AnnotationKind::Line),
            Self::Pen => Some(AnnotationKind::Pen),
            Self::Highlight => Some(AnnotationKind::Highlight),
            Self::Mosaic => Some(AnnotationKind::Mosaic),
            Self::Text => Some(AnnotationKind::Text),
        }
    }
}

/// The kinds of annotation the native canvas paints.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AnnotationKind {
    Rect,
    Ellipse,
    Arrow,
    Line,
    Pen,
    Highlight,
    Text,
    Mosaic,
}

impl AnnotationKind {
    pub fn parse(value: &str) -> Option<Self> {
        let name = value.trim().to_ascii_lowercase().replace(['_', '-'], "");
        match name.as_str() {
            "rect" | "rectangle" | "box" => Some(Self::Rect),
            "ellipse" | "oval" | "circle" => Some(Self::Ellipse),
            "arrow" => Some(Self::Arrow),
            "line" => Some(Self::Line),
            "pen" | "freehand" | "polyline" => Some(Self::Pen),
            "highlight" | "highlighter" => Some(Self::Highlight),
            "text" | "label" => Some(Self::Text),
            "mosaic" | "blur" | "pixelate" => Some(Self::Mosaic),
            _ => None,
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::Rect => "rect",
            Self::Ellipse => "ellipse",
            Self::Arrow => "arrow",
            Self::Line => "line",
            Self::Pen => "pen",
            Self::Highlight => "highlight",
            Self::Text => "text",
            Self::Mosaic => "mosaic",
        }
    }
}

/// One annotation in source-screenshot pixels.
///
/// `points[0]` is the press anchor and `points[1]` the release pointer for the
/// two-point kinds; box kinds use their bounding rectangle, while `Arrow` and
/// `Line` keep the drag direction. `Pen` stores the sampled polyline.
#[derive(Clone, Debug, PartialEq)]
pub struct CanvasAnnotation {
    pub kind: AnnotationKind,
    pub points: Vec<Pos2>,
    pub color: Color32,
    /// Stroke width in source pixels (font size for `Text`).
    pub width: f32,
    pub text: Option<String>,
}

impl CanvasAnnotation {
    pub fn shape(
        kind: AnnotationKind,
        anchor: Pos2,
        pointer: Pos2,
        color: Color32,
        width: f32,
    ) -> Self {
        Self {
            kind,
            points: vec![anchor, pointer],
            color,
            width,
            text: None,
        }
    }

    pub fn freehand(points: Vec<Pos2>, color: Color32, width: f32) -> Self {
        Self {
            kind: AnnotationKind::Pen,
            points,
            color,
            width,
            text: None,
        }
    }

    pub fn label(at: Pos2, text: impl Into<String>, color: Color32, width: f32) -> Self {
        Self {
            kind: AnnotationKind::Text,
            points: vec![at],
            color,
            width,
            text: Some(text.into()),
        }
    }

    /// Bounding rectangle in source pixels.
    pub fn bounds(&self) -> Option<Rect> {
        let first = *self.points.first()?;
        let mut min = first;
        let mut max = first;
        for point in &self.points {
            min.x = min.x.min(point.x);
            min.y = min.y.min(point.y);
            max.x = max.x.max(point.x);
            max.y = max.y.max(point.y);
        }
        Some(Rect::from_min_max(min, max))
    }

    /// Whether a finished gesture is large enough to commit.
    pub fn is_meaningful(&self) -> bool {
        match self.kind {
            AnnotationKind::Text => self
                .text
                .as_deref()
                .is_some_and(|text| !text.trim().is_empty()),
            AnnotationKind::Pen => {
                self.points.len() >= 2
                    && self
                        .points
                        .windows(2)
                        .map(|pair| pair[0].distance(pair[1]))
                        .sum::<f32>()
                        >= MIN_ANNOTATION_SIZE
            }
            AnnotationKind::Line | AnnotationKind::Arrow => {
                match (self.points.first(), self.points.get(1)) {
                    (Some(a), Some(b)) => a.distance(*b) >= MIN_ANNOTATION_SIZE,
                    _ => false,
                }
            }
            _ => self.bounds().is_some_and(|bounds| {
                bounds.width() >= MIN_ANNOTATION_SIZE && bounds.height() >= MIN_ANNOTATION_SIZE
            }),
        }
    }

    /// The `capture.canvas-action` annotation object.
    pub fn to_json(&self) -> serde_json::Value {
        let mut value = serde_json::json!({
            "kind": self.kind.id(),
            "points": self.points.iter().map(|point| [point.x, point.y]).collect::<Vec<_>>(),
            "color": crate::aux_capture_toolbar::annotation_color_hex(self.color),
            "width": self.width,
        });
        if let Some(text) = &self.text {
            value["text"] = serde_json::Value::String(text.clone());
        }
        value
    }

    /// Parse one `annotations` entry (our `kind`/`points` schema, also the
    /// WebView `type` + `x/y/x2/y2` shape object).
    pub fn parse(value: &serde_json::Value) -> Option<Self> {
        let object = value.as_object()?;
        let kind = object
            .get("kind")
            .or_else(|| object.get("type"))
            .and_then(serde_json::Value::as_str)
            .and_then(AnnotationKind::parse)?;
        let mut points = object
            .get("points")
            .and_then(serde_json::Value::as_array)
            .map(|list| list.iter().filter_map(parse_point).collect::<Vec<_>>())
            .unwrap_or_default();
        if points.is_empty() {
            if let Some(start) = parse_point(value) {
                points.push(start);
                if kind != AnnotationKind::Text {
                    let end = match (json_number(object, "x2"), json_number(object, "y2")) {
                        (Some(x2), Some(y2)) => Some(Pos2::new(x2, y2)),
                        (Some(x2), None) => Some(Pos2::new(x2, start.y)),
                        (None, Some(y2)) => Some(Pos2::new(start.x, y2)),
                        (None, None) => {
                            match (json_number(object, "w"), json_number(object, "h")) {
                                (Some(w), Some(h)) => Some(Pos2::new(start.x + w, start.y + h)),
                                _ => None,
                            }
                        }
                    };
                    points.push(end.unwrap_or(start));
                }
            }
        }
        match kind {
            AnnotationKind::Text => points.truncate(1),
            AnnotationKind::Pen => {
                if points.is_empty() {
                    return None;
                }
            }
            _ => {
                if points.len() < 2 {
                    return None;
                }
                points.truncate(2);
            }
        }
        Some(Self {
            kind,
            points,
            color: object
                .get("color")
                .and_then(serde_json::Value::as_str)
                .and_then(crate::aux_capture_toolbar::parse_annotation_color)
                .unwrap_or(DEFAULT_ANNOTATION_COLOR),
            width: json_number(object, "width")
                .filter(|width| *width > 0.0)
                .unwrap_or(DEFAULT_ANNOTATION_WIDTH),
            text: object
                .get("text")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned),
        })
    }
}

fn json_number(object: &serde_json::Map<String, serde_json::Value>, key: &str) -> Option<f32> {
    object
        .get(key)
        .and_then(serde_json::Value::as_f64)
        .filter(|number| number.is_finite())
        .map(|number| number as f32)
}

fn parse_point(value: &serde_json::Value) -> Option<Pos2> {
    if let Some(array) = value.as_array() {
        let x = array.first()?.as_f64()? as f32;
        let y = array.get(1)?.as_f64()? as f32;
        return (x.is_finite() && y.is_finite()).then_some(Pos2::new(x, y));
    }
    let object = value.as_object()?;
    Some(Pos2::new(
        json_number(object, "x")?,
        json_number(object, "y")?,
    ))
}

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
    /// Initial annotated shapes in source pixels (`annotations` payload array).
    pub annotations: Vec<CanvasAnnotation>,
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
            annotations: Vec::new(),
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
            annotations: json
                .get("annotations")
                .and_then(serde_json::Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(CanvasAnnotation::parse)
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default(),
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
    /// Screenshot source pixels per screen DIP (`payload.scale_factor`).
    pub source_scale: f32,
}

impl CanvasGeometry {
    pub fn new(payload: &CaptureCanvasPayload, viewport: Rect) -> Self {
        let screen = payload.image_bounds();
        let source_scale = if payload.scale_factor.is_finite() && payload.scale_factor > 0.0 {
            payload.scale_factor
        } else {
            1.0
        };
        let usable = screen.width > 0.0
            && screen.height > 0.0
            && viewport.width() > 0.0
            && viewport.height() > 0.0;
        if !usable {
            return Self {
                screen,
                view: viewport,
                scale: 1.0,
                source_scale,
            };
        }
        let scale = (viewport.width() / screen.width).min(viewport.height() / screen.height);
        let size = Vec2::new(screen.width * scale, screen.height * scale);
        Self {
            screen,
            view: Rect::from_center_size(viewport.center(), size),
            scale,
            source_scale,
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

    /// Width and height of the screenshot in source pixels.
    pub fn source_size(&self) -> Vec2 {
        Vec2::new(
            self.screen.width * self.source_scale,
            self.screen.height * self.source_scale,
        )
    }

    /// View pixels per source pixel.
    pub fn view_per_source(&self) -> f32 {
        self.scale / self.source_scale.max(f32::EPSILON)
    }

    /// Map a source-pixel annotation point (origin top-left of the screenshot)
    /// to where the screenshot is painted in the window.
    pub fn source_to_view(&self, point: Pos2) -> Pos2 {
        let factor = self.view_per_source();
        Pos2::new(
            self.view.min.x + point.x * factor,
            self.view.min.y + point.y * factor,
        )
    }

    /// The inverse: a view point to source-pixel annotation coordinates.
    pub fn view_to_source(&self, point: Pos2) -> Pos2 {
        let factor = self.view_per_source().max(f32::EPSILON);
        Pos2::new(
            (point.x - self.view.min.x) / factor,
            (point.y - self.view.min.y) / factor,
        )
    }

    pub fn source_len_to_view(&self, length: f32) -> f32 {
        length * self.view_per_source()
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

/// Per-window capture canvas state: the selection in screen DIP, the annotation
/// list in source pixels, the active tool and the annotation undo/redo history.
#[derive(Clone, Debug, PartialEq)]
pub struct CaptureCanvasState {
    /// `None` is the WebView's "nothing selected yet" state: the screenshot stays dimmed.
    pub selection: Option<ScreenRect>,
    drag: Option<DragState>,
    /// Committed annotations in source pixels, painted in array order (last on top).
    pub annotations: Vec<CanvasAnnotation>,
    /// Active drawing tool. `Select` runs the round-29 selection gestures.
    pub tool: CanvasTool,
    /// Colour and source-pixel width used by the next annotation.
    pub color: Color32,
    pub width: f32,
    /// Annotation snapshots before each change, oldest first.
    pub undo_stack: Vec<Vec<CanvasAnnotation>>,
    pub redo_stack: Vec<Vec<CanvasAnnotation>>,
    draft: Option<CanvasAnnotation>,
    /// Inline text editor opened by the Text tool (None when no text is being edited).
    pub text_editor: Option<TextEditorState>,
}

/// The inline text editor a Text-tool click or drag opens at its anchor.
///
/// The text is committed as a [`CanvasAnnotation::label`] on Enter or focus loss;
/// Escape cancels without touching the annotation history.
#[derive(Clone, Debug, PartialEq)]
pub struct TextEditorState {
    /// Top-left anchor of the text in source pixels.
    pub anchor: Pos2,
    /// The text being typed (still a draft until it commits).
    pub text: String,
    /// Font size in source pixels, stored as `CanvasAnnotation::width` on commit.
    pub font_size: f32,
    pub color: Color32,
    /// Whether the editor already asked for keyboard focus (first-frame request).
    pub focus_requested: bool,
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
            annotations: payload.annotations.clone(),
            tool: CanvasTool::Select,
            color: DEFAULT_ANNOTATION_COLOR,
            width: DEFAULT_ANNOTATION_WIDTH,
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
            draft: None,
            text_editor: None,
        }
    }

    pub fn dragging(&self) -> bool {
        self.drag.is_some() || self.draft.is_some()
    }

    pub fn can_undo(&self) -> bool {
        !self.undo_stack.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo_stack.is_empty()
    }

    fn snapshot_undo(&mut self) {
        self.undo_stack.push(self.annotations.clone());
        self.redo_stack.clear();
    }

    /// Commit one annotation: a snapshot lands on the undo stack and redo is cleared.
    pub fn add_annotation(&mut self, annotation: CanvasAnnotation) {
        self.snapshot_undo();
        self.annotations.push(annotation);
    }

    /// Step the annotation list back one snapshot. Returns whether anything changed.
    pub fn undo(&mut self) -> bool {
        let Some(previous) = self.undo_stack.pop() else {
            return false;
        };
        self.redo_stack
            .push(std::mem::replace(&mut self.annotations, previous));
        true
    }

    /// Re-apply the newest undone snapshot. Returns whether anything changed.
    pub fn redo(&mut self) -> bool {
        let Some(next) = self.redo_stack.pop() else {
            return false;
        };
        self.undo_stack
            .push(std::mem::replace(&mut self.annotations, next));
        true
    }

    /// Remove every annotation as one undoable step.
    pub fn clear_annotations(&mut self) -> bool {
        if self.annotations.is_empty() {
            return false;
        }
        self.snapshot_undo();
        self.annotations.clear();
        true
    }

    /// Open the inline text editor at a source-pixel anchor. The font size follows
    /// the WebView text tool: `max(14, width * 5)` source pixels for the active width.
    pub fn begin_text_editor(&mut self, anchor: Pos2) {
        self.text_editor = Some(TextEditorState {
            anchor,
            text: String::new(),
            font_size: text_font_size(self.width),
            color: self.color,
            focus_requested: false,
        });
    }

    /// Close the text editor without touching the history or the annotation list.
    pub fn cancel_text_editor(&mut self) -> bool {
        self.text_editor.take().is_some()
    }

    /// Commit the text editor's text as a Text annotation (one undoable step). An
    /// empty draft just closes the editor. Returns the annotation that was added.
    pub fn commit_text_editor(&mut self) -> Option<CanvasAnnotation> {
        let session = self.text_editor.take()?;
        if session.text.trim().is_empty() {
            return None;
        }
        let annotation = CanvasAnnotation::label(
            session.anchor,
            session.text,
            session.color,
            session.font_size,
        );
        self.add_annotation(annotation.clone());
        Some(annotation)
    }
}

/// What the host should forward to the capture domain.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum CaptureCanvasAction {
    #[default]
    None,
    /// A selection gesture finished: the selection in screen DIP (`selectionBounds`).
    SelectionChanged(ScreenRect),
    /// A new selection drag ended below [`MIN_SELECTION_SIZE`] and was discarded.
    SelectionCleared,
    /// A drawing gesture committed an annotation (source pixels).
    AnnotationAdded(CanvasAnnotation),
    /// Ctrl+Z or the undo button stepped the annotation list back.
    AnnotationUndone,
    /// Ctrl+Y / Ctrl+Shift+Z or the redo button re-applied a snapshot.
    AnnotationRedone,
    /// The clear button emptied the annotation list as one undoable step.
    AnnotationsCleared,
    /// Escape: close the canvas (the host also treats Escape globally).
    Close,
}

impl CaptureCanvasAction {
    /// The body of a `capture.canvas-action` bridge call (`None` for local
    /// actions: `None` and `Close`).
    pub fn bridge_payload(&self) -> Option<serde_json::Value> {
        Some(match self {
            Self::None | Self::Close => return None,
            Self::SelectionChanged(selection) => serde_json::json!({
                "action": "selection-changed",
                "selectionBounds": {
                    "x": selection.x,
                    "y": selection.y,
                    "width": selection.width,
                    "height": selection.height
                }
            }),
            Self::SelectionCleared => serde_json::json!({ "action": "selection-cleared" }),
            Self::AnnotationAdded(annotation) => serde_json::json!({
                "action": "annotation-added",
                "annotation": annotation.to_json(),
            }),
            Self::AnnotationUndone => serde_json::json!({ "action": "annotation-undone" }),
            Self::AnnotationRedone => serde_json::json!({ "action": "annotation-redone" }),
            Self::AnnotationsCleared => {
                serde_json::json!({ "action": "annotations-cleared" })
            }
        })
    }
}

/// Borrowed host services needed by [`render`].
pub struct CaptureCanvasCtx<'a> {
    pub palette: &'a Palette,
    pub lang: Language,
    /// Decoded screenshot texture (host: [`load_texture`]).
    pub image: Option<&'a TextureHandle>,
    /// The screenshot's source pixels: the mosaic painter averages blocks from
    /// here instead of the already-composited texture.
    pub pixels: Option<&'a image::RgbaImage>,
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
    Some(texture_from_image(ctx, &image))
}

/// Upload already-decoded screenshot pixels as the canvas texture (the host keeps
/// the same image for mosaic sampling, so it only decodes the PNG once).
pub fn texture_from_image(ctx: &egui::Context, image: &image::RgbaImage) -> TextureHandle {
    let color = egui::ColorImage::from_rgba_unmultiplied(
        [image.width() as usize, image.height() as usize],
        image.as_raw(),
    );
    ctx.load_texture("capture-canvas-image", color, TextureOptions::LINEAR)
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

fn annotation_view_rect(annotation: &CanvasAnnotation, geometry: &CanvasGeometry) -> Option<Rect> {
    let start = *annotation.points.first()?;
    let end = *annotation.points.get(1)?;
    Some(Rect::from_two_pos(
        geometry.source_to_view(start),
        geometry.source_to_view(end),
    ))
}

fn paint_arrow(painter: &egui::Painter, start: Pos2, end: Pos2, stroke: Stroke) {
    let delta = end - start;
    let length = delta.length();
    if length < 1.0 {
        return;
    }
    let direction = delta / length;
    let normal = Vec2::new(-direction.y, direction.x);
    let head = (stroke.width * 4.0).clamp(8.0, length * 0.5);
    let base = end - direction * head;
    painter.line_segment([start, end], stroke);
    painter.add(egui::Shape::convex_polygon(
        vec![
            end,
            base + normal * (head * 0.5),
            base - normal * (head * 0.5),
        ],
        stroke.color,
        Stroke::NONE,
    ));
}

/// Paint one annotation: source-pixel points map through the canvas geometry,
/// and stroke widths / text size scale with the same source-to-view factor.
fn paint_annotation(
    painter: &egui::Painter,
    geometry: &CanvasGeometry,
    annotation: &CanvasAnnotation,
    source: Option<&image::RgbaImage>,
) {
    let stroke = Stroke::new(
        geometry.source_len_to_view(annotation.width).max(1.0),
        annotation.color,
    );
    match annotation.kind {
        AnnotationKind::Rect => {
            if let Some(rect) = annotation_view_rect(annotation, geometry) {
                painter.rect_stroke(rect, CornerRadius::same(2), stroke, StrokeKind::Inside);
            }
        }
        AnnotationKind::Ellipse => {
            if let Some(rect) = annotation_view_rect(annotation, geometry) {
                painter.add(egui::Shape::ellipse_stroke(
                    rect.center(),
                    rect.size() / 2.0,
                    stroke,
                ));
            }
        }
        AnnotationKind::Arrow => {
            if let (Some(start), Some(end)) = (annotation.points.first(), annotation.points.get(1))
            {
                paint_arrow(
                    painter,
                    geometry.source_to_view(*start),
                    geometry.source_to_view(*end),
                    stroke,
                );
            }
        }
        AnnotationKind::Line => {
            if let (Some(start), Some(end)) = (annotation.points.first(), annotation.points.get(1))
            {
                painter.line_segment(
                    [
                        geometry.source_to_view(*start),
                        geometry.source_to_view(*end),
                    ],
                    stroke,
                );
            }
        }
        AnnotationKind::Pen => {
            let points: Vec<Pos2> = annotation
                .points
                .iter()
                .map(|point| geometry.source_to_view(*point))
                .collect();
            match points.as_slice() {
                [] => {}
                [only] => {
                    painter.circle_filled(*only, (stroke.width / 2.0).max(1.0), stroke.color);
                }
                _ => {
                    painter.add(egui::Shape::line(points, stroke));
                }
            }
        }
        AnnotationKind::Highlight => {
            if let Some(rect) = annotation_view_rect(annotation, geometry) {
                let color = annotation.color;
                painter.rect_filled(
                    rect,
                    CornerRadius::same(2),
                    Color32::from_rgba_unmultiplied(
                        color.r(),
                        color.g(),
                        color.b(),
                        HIGHLIGHT_FILL_ALPHA,
                    ),
                );
            }
        }
        AnnotationKind::Text => {
            if let (Some(at), Some(text)) = (annotation.points.first(), annotation.text.as_deref())
            {
                if !text.is_empty() {
                    let size = geometry.source_len_to_view(annotation.width).max(12.0);
                    painter.text(
                        geometry.source_to_view(*at),
                        Align2::LEFT_TOP,
                        text,
                        FontId::proportional(size),
                        annotation.color,
                    );
                }
            }
        }
        AnnotationKind::Mosaic => {
            if let Some(source) = source {
                paint_mosaic(painter, geometry, annotation, source);
            }
        }
    }
}

/// Average colour of the source pixels in `[left,right) x [top,bottom)`.
fn average_block(
    source: &image::RgbaImage,
    left: u32,
    top: u32,
    right: u32,
    bottom: u32,
) -> Color32 {
    let width = source.width() as usize;
    let raw = source.as_raw();
    let mut sums = [0u64; 3];
    let mut count = 0u64;
    for y in top..bottom {
        let row = y as usize * width;
        for x in left..right {
            let index = (row + x as usize) * 4;
            sums[0] += u64::from(raw[index]);
            sums[1] += u64::from(raw[index + 1]);
            sums[2] += u64::from(raw[index + 2]);
            count += 1;
        }
    }
    if count == 0 {
        return Color32::TRANSPARENT;
    }
    let channel = |sum: u64| ((sum + count / 2) / count).min(255) as u8;
    Color32::from_rgb(channel(sums[0]), channel(sums[1]), channel(sums[2]))
}

/// Pixelate the annotation rectangle in place: blocks of [`MOSAIC_CELL`] source
/// pixels, each filled with the average colour of that block in the original
/// screenshot (the WebView mosaics the source, so a mosaic covers earlier
/// annotations without sampling their pixels).
fn paint_mosaic(
    painter: &egui::Painter,
    geometry: &CanvasGeometry,
    annotation: &CanvasAnnotation,
    source: &image::RgbaImage,
) {
    let Some(bounds) = annotation.bounds() else {
        return;
    };
    let image_width = source.width() as i32;
    let image_height = source.height() as i32;
    let left = (bounds.min.x.floor() as i32).clamp(0, image_width);
    let top = (bounds.min.y.floor() as i32).clamp(0, image_height);
    let right = (bounds.max.x.ceil() as i32).clamp(0, image_width);
    let bottom = (bounds.max.y.ceil() as i32).clamp(0, image_height);
    if right <= left || bottom <= top {
        return;
    }
    let cell = MOSAIC_CELL.round().max(1.0) as i32;
    let mut y = top;
    while y < bottom {
        let y1 = (y + cell).min(bottom);
        let mut x = left;
        while x < right {
            let x1 = (x + cell).min(right);
            let color = average_block(source, x as u32, y as u32, x1 as u32, y1 as u32);
            let view = Rect::from_min_max(
                geometry.source_to_view(Pos2::new(x as f32, y as f32)),
                geometry.source_to_view(Pos2::new(x1 as f32, y1 as f32)),
            );
            painter.rect_filled(view, CornerRadius::ZERO, color);
            x = x1;
        }
        y = y1;
    }
}

fn undo_shortcut_pressed(ui: &Ui) -> bool {
    ui.input_mut(|input| {
        input.consume_shortcut(&egui::KeyboardShortcut::new(
            egui::Modifiers::COMMAND,
            egui::Key::Z,
        )) || input.consume_shortcut(&egui::KeyboardShortcut::new(
            egui::Modifiers::CTRL,
            egui::Key::Z,
        ))
    })
}

fn redo_shortcut_pressed(ui: &Ui) -> bool {
    ui.input_mut(|input| {
        [
            egui::KeyboardShortcut::new(
                egui::Modifiers::COMMAND | egui::Modifiers::SHIFT,
                egui::Key::Z,
            ),
            egui::KeyboardShortcut::new(
                egui::Modifiers::CTRL | egui::Modifiers::SHIFT,
                egui::Key::Z,
            ),
            egui::KeyboardShortcut::new(egui::Modifiers::COMMAND, egui::Key::Y),
            egui::KeyboardShortcut::new(egui::Modifiers::CTRL, egui::Key::Y),
        ]
        .iter()
        .any(|shortcut| input.consume_shortcut(shortcut))
    })
}

fn clamp_to_rect(point: Pos2, rect: Rect) -> Pos2 {
    Pos2::new(
        point.x.clamp(rect.min.x, rect.max.x),
        point.y.clamp(rect.min.y, rect.max.y),
    )
}

/// In-canvas tool strip: the seven tools plus undo / redo / clear. It lives on
/// the foreground layer above the stage interaction.
fn draw_tool_strip(
    ui: &mut Ui,
    state: &mut CaptureCanvasState,
    palette: &Palette,
    lang: Language,
) -> CaptureCanvasAction {
    let mut action = CaptureCanvasAction::None;
    let ctx = ui.ctx().clone();
    egui::Area::new(egui::Id::new("capture-canvas-tool-strip"))
        .anchor(Align2::CENTER_BOTTOM, Vec2::new(0.0, -12.0))
        .order(egui::Order::Foreground)
        .movable(false)
        .show(&ctx, |ui| {
            egui::Frame::new()
                .fill(palette.surface)
                .stroke(Stroke::new(1.0_f32, palette.line_2))
                .corner_radius(CornerRadius::same(palette.radius_lg))
                .inner_margin(egui::Margin::symmetric(8, 6))
                .show(ui, |ui| {
                    ui.horizontal(|ui| {
                        ui.spacing_mut().item_spacing.x = 4.0;
                        for tool in CanvasTool::all() {
                            let kind = if state.tool == tool {
                                ButtonKind::Primary
                            } else {
                                ButtonKind::Subtle
                            };
                            if widgets::button(ui, palette, t(lang, tool.label_key()), kind)
                                .clicked()
                                && state.tool != tool
                            {
                                state.tool = tool;
                                state.draft = None;
                            }
                        }
                        ui.separator();
                        ui.add_enabled_ui(state.can_undo(), |ui| {
                            if widgets::button(
                                ui,
                                palette,
                                t(lang, "capture.toolbar.undo"),
                                ButtonKind::Subtle,
                            )
                            .clicked()
                                && state.undo()
                            {
                                action = CaptureCanvasAction::AnnotationUndone;
                            }
                        });
                        ui.add_enabled_ui(state.can_redo(), |ui| {
                            if widgets::button(
                                ui,
                                palette,
                                t(lang, "capture.toolbar.redo"),
                                ButtonKind::Subtle,
                            )
                            .clicked()
                                && state.redo()
                            {
                                action = CaptureCanvasAction::AnnotationRedone;
                            }
                        });
                        ui.add_enabled_ui(!state.annotations.is_empty(), |ui| {
                            if widgets::button(
                                ui,
                                palette,
                                pick(lang, "清除标注", "Clear"),
                                ButtonKind::Subtle,
                            )
                            .clicked()
                                && state.clear_annotations()
                            {
                                action = CaptureCanvasAction::AnnotationsCleared;
                            }
                        });
                    });
                });
        });
    action
}

/// What `text_editor_overlay` decided for this frame.
enum TextEditorOutcome {
    None,
    Cancelled,
    Committed(CanvasAnnotation),
}

/// The inline text field floating above the stage at the Text tool's anchor.
///
/// Enter commits, losing focus (a click elsewhere or a toolbar button) commits,
/// and Escape cancels without emitting the canvas Close. Focus is requested on
/// the first frame so typing goes straight into the field.
fn text_editor_overlay(
    ui: &mut Ui,
    state: &mut CaptureCanvasState,
    geometry: &CanvasGeometry,
    palette: &Palette,
    lang: Language,
) -> TextEditorOutcome {
    let Some(session) = state.text_editor.as_ref() else {
        return TextEditorOutcome::None;
    };
    let anchor_view = geometry.source_to_view(session.anchor);
    let font_size = geometry.source_len_to_view(session.font_size).max(12.0);
    let ctx = ui.ctx().clone();
    let mut request_focus = false;
    let response = {
        let session = state
            .text_editor
            .as_mut()
            .expect("text_editor checked above");
        let response = egui::Area::new(egui::Id::new("capture-canvas-text-editor"))
            .order(egui::Order::Foreground)
            .fixed_pos(anchor_view)
            .movable(false)
            .show(&ctx, |ui| {
                egui::Frame::new()
                    .fill(palette.surface)
                    .stroke(Stroke::new(1.0_f32, palette.primary))
                    .corner_radius(CornerRadius::same(palette.radius_sm))
                    .inner_margin(egui::Margin::symmetric(4, 2))
                    .show(ui, |ui| {
                        let desired = (session.text.chars().count() as f32 * font_size * 0.6)
                            .clamp(120.0, 520.0);
                        ui.add(
                            egui::TextEdit::singleline(&mut session.text)
                                .font(FontId::proportional(font_size))
                                .text_color(session.color)
                                .desired_width(desired)
                                .hint_text(pick(lang, "输入文字…", "Type text…"))
                                .margin(egui::Margin::symmetric(2, 0)),
                        )
                    })
                    .inner
            })
            .inner;
        if !session.focus_requested {
            session.focus_requested = true;
            request_focus = true;
        }
        response
    };
    if request_focus {
        response.request_focus();
    }
    if ui.input(|input| input.key_pressed(egui::Key::Escape)) {
        state.text_editor = None;
        return TextEditorOutcome::Cancelled;
    }
    if ui.input(|input| input.key_pressed(egui::Key::Enter)) || response.lost_focus() {
        return match state.commit_text_editor() {
            Some(annotation) => TextEditorOutcome::Committed(annotation),
            None => TextEditorOutcome::None,
        };
    }
    TextEditorOutcome::None
}

/// Draw one frame of the native capture canvas.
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

    // The inline text editor runs first: a click elsewhere must commit the pending
    // text before the stage sees that same press and replaces the editor.
    let mut escape_consumed = false;
    match text_editor_overlay(ui, state, &geometry, palette, lang) {
        TextEditorOutcome::None => {}
        TextEditorOutcome::Cancelled => escape_consumed = true,
        TextEditorOutcome::Committed(annotation) => {
            action = CaptureCanvasAction::AnnotationAdded(annotation);
        }
    }
    if action == CaptureCanvasAction::None && state.text_editor.is_none() {
        if redo_shortcut_pressed(ui) && state.redo() {
            action = CaptureCanvasAction::AnnotationRedone;
        } else if undo_shortcut_pressed(ui) && state.undo() {
            action = CaptureCanvasAction::AnnotationUndone;
        }
    }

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

    for annotation in &state.annotations {
        paint_annotation(ui.painter(), &geometry, annotation, ctx.pixels);
    }
    if let Some(draft) = &state.draft {
        paint_annotation(ui.painter(), &geometry, draft, ctx.pixels);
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

    if state.drag.is_none() && state.draft.is_none() {
        let hint = if state.tool == CanvasTool::Select {
            t(lang, "capture.tip.drag")
        } else if state.tool == CanvasTool::Text {
            pick(lang, "点击或拖动添加文字", "Click or drag to add text")
        } else if state.tool == CanvasTool::Mosaic {
            pick(lang, "拖动打码", "Drag to pixelate")
        } else {
            pick(lang, "拖动绘制标注", "Drag to draw")
        };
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
        let cursor = if state.tool == CanvasTool::Select {
            match state.selection {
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
            }
        } else {
            CursorIcon::Crosshair
        };
        ui.ctx().set_cursor_icon(cursor);
    }

    if state.tool == CanvasTool::Select {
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
                let mut cleared = false;
                if matches!(drag.kind, DragKind::New { .. })
                    && selection.is_some_and(|selection| {
                        selection.width < MIN_SELECTION_SIZE
                            || selection.height < MIN_SELECTION_SIZE
                    })
                {
                    selection = None;
                    state.selection = None;
                    cleared = true;
                }
                if let Some(selection) = selection {
                    if state.selection != drag.start_selection {
                        action = CaptureCanvasAction::SelectionChanged(selection);
                    }
                } else if cleared {
                    // The discard dropped the local selection: tell the domain so its
                    // snapshot and the WebView selection are cleared too.
                    action = CaptureCanvasAction::SelectionCleared;
                }
            }
        }
    } else if state.tool == CanvasTool::Text {
        // Text tool: a click (or a drag, anchored at its press point) opens the
        // inline editor at that source-pixel position.
        let clip_view = state
            .selection
            .map(|selection| geometry.to_view(selection))
            .unwrap_or(geometry.view);
        let font_size = text_font_size(state.width);
        if stage.drag_started() {
            if let Some(pointer_view) = stage.interact_pointer_pos() {
                let press_view = ui
                    .input(|input| input.pointer.press_origin())
                    .unwrap_or(pointer_view);
                let anchor = geometry.view_to_source(clamp_to_rect(press_view, clip_view));
                state.draft = Some(CanvasAnnotation::shape(
                    AnnotationKind::Text,
                    anchor,
                    anchor,
                    state.color,
                    font_size,
                ));
            }
        }
        if stage.dragged() {
            if let (Some(pointer_view), Some(draft)) =
                (stage.interact_pointer_pos(), state.draft.as_mut())
            {
                let pointer = geometry.view_to_source(clamp_to_rect(pointer_view, clip_view));
                if let Some(end) = draft.points.get_mut(1) {
                    *end = pointer;
                }
            }
        }
        if stage.drag_stopped() {
            if let Some(draft) = state.draft.take() {
                if let Some(anchor) = draft.points.first().copied() {
                    state.begin_text_editor(anchor);
                }
            }
        }
        if stage.clicked() {
            if let Some(pointer_view) = stage.interact_pointer_pos() {
                let anchor = geometry.view_to_source(clamp_to_rect(pointer_view, clip_view));
                state.begin_text_editor(anchor);
            }
        }
    } else if let Some(kind) = state.tool.annotation_kind() {
        let clip_view = state
            .selection
            .map(|selection| geometry.to_view(selection))
            .unwrap_or(geometry.view);
        if stage.drag_started() {
            if let Some(pointer_view) = stage.interact_pointer_pos() {
                let press_view = ui
                    .input(|input| input.pointer.press_origin())
                    .unwrap_or(pointer_view);
                let anchor = geometry.view_to_source(clamp_to_rect(press_view, clip_view));
                let pointer = geometry.view_to_source(clamp_to_rect(pointer_view, clip_view));
                if kind == AnnotationKind::Pen {
                    let mut points = vec![anchor];
                    if anchor.distance(pointer) > 0.5 {
                        points.push(pointer);
                    }
                    state.draft =
                        Some(CanvasAnnotation::freehand(points, state.color, state.width));
                } else {
                    state.draft = Some(CanvasAnnotation::shape(
                        kind,
                        anchor,
                        pointer,
                        state.color,
                        state.width,
                    ));
                }
            }
        }
        if stage.dragged() {
            if let (Some(pointer_view), Some(draft)) =
                (stage.interact_pointer_pos(), state.draft.as_mut())
            {
                let pointer = geometry.view_to_source(clamp_to_rect(pointer_view, clip_view));
                if draft.kind == AnnotationKind::Pen {
                    if draft
                        .points
                        .last()
                        .is_none_or(|last| last.distance(pointer) >= 1.0)
                    {
                        draft.points.push(pointer);
                    }
                } else if let Some(end) = draft.points.get_mut(1) {
                    *end = pointer;
                }
            }
        }
        if stage.drag_stopped() {
            if let Some(draft) = state.draft.take() {
                if draft.is_meaningful() {
                    state.add_annotation(draft.clone());
                    action = CaptureCanvasAction::AnnotationAdded(draft);
                }
            }
        }
    }

    if action == CaptureCanvasAction::None
        && !escape_consumed
        && state.text_editor.is_none()
        && ui.input(|input| input.key_pressed(egui::Key::Escape))
    {
        action = CaptureCanvasAction::Close;
    }

    let strip_action = draw_tool_strip(ui, state, palette, lang);
    if strip_action != CaptureCanvasAction::None {
        action = strip_action;
    }

    action
}
