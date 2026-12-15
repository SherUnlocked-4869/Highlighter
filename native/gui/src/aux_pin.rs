//! Pinned-image window for the native `--window pin` process.
//!
//! The Electron host prepares one JSON payload before the window opens (the
//! picture bytes are inlined as base64, this module never reads the file
//! itself). The payload describes the source picture, the initial zoom,
//! rotation, opacity and the two window flags; this module turns it into pixels
//! and keeps the per-window view state (zoom, pan, rotation, opacity and the
//! click-through switch).
//!
//! Anything that changes the outside world is returned as a [`PinAction`] for
//! the host to execute after the frame has finished:
//!
//! * `Close` / `Copy` / `Save` / `StartAnnotation` are plain host commands;
//! * `ToggleClickThrough` is executed by the host with
//!   [`eframe::egui::ViewportCommand::MousePassthrough`];
//! * `SetOpacity` / `ZoomTo` / `Rotate` let the host persist or mirror the view
//!   state (the module has already applied it to [`PinState`]).
//!
//! The rendering entry point is [`render`], independent of `AppState` and of
//! the auxiliary-window shell, so the window can be tested headlessly and
//! mounted by any host that can supply a [`PinCtx`].
//!
//! Interaction rules follow the WebView pin window:
//!
//! * the picture fills the window and keeps its aspect ratio (letterboxed when
//!   the window is not the same shape);
//! * a left drag pans the picture inside the window, the wheel zooms around the
//!   pointer, a double click resets zoom and pan;
//! * rotation is display-only (90/180/270 clockwise): the original bytes and the
//!   source dimensions returned to the host never change;
//! * while click-through is on the window ignores the pointer entirely, so the
//!   module only paints the picture and a small status badge and leaves the
//!   exit path (global shortcut, tray, Esc) to the host. `Esc` is reported as
//!   [`PinAction::Close`]; the host can read [`PinState::click_through`] and
//!   interpret it as "leave passthrough" instead of closing the window;
//! * `Esc` closes, `Ctrl+C` copies, `Ctrl+S` saves, `+`/`-` zoom, `0` fits,
//!   `1` goes to 100% and `R` rotates by 90 degrees.
//!
//! The payload describes the initial view. The host can mirror later changes
//! through [`PinState::set_zoom`], [`PinState::set_rotation`],
//! [`PinState::set_opacity`], [`PinState::set_click_through`] and
//! [`PinState::set_always_on_top`] without rebuilding the payload.

use egui::{
    Align, Color32, CornerRadius, FontFamily, FontId, Label, Layout, Rect, RichText, Sense, Shape,
    Stroke, StrokeKind, TextWrapMode, Ui, UiBuilder, Vec2,
};

use crate::i18n::{pick, Language};
use crate::icons::{Icon, IconCache};
use crate::theme::{display_font, with_alpha, Palette};
use crate::ui::images::ImageCache;
use crate::ui::widgets::{self, ButtonKind};

/// Minimum display scale (10%).
pub const MIN_ZOOM: f32 = 0.1;
/// Maximum display scale (800%).
pub const MAX_ZOOM: f32 = 8.0;
/// One wheel notch or one `+`/`-` press multiplies the zoom by this factor.
pub const ZOOM_STEP: f32 = 1.1;
/// Minimum window opacity accepted from the payload and the slider.
pub const MIN_OPACITY: f32 = 0.1;
/// Maximum window opacity accepted from the payload and the slider.
pub const MAX_OPACITY: f32 = 1.0;
/// Largest source edge accepted from the payload.
pub const MAX_EDGE: u32 = 65_535;
/// Longest side uploaded to the texture cache; larger sources are sampled down
/// for display only, never re-encoded. Kept at the smallest limit egui hosts
/// are guaranteed to support (the headless harness uses 2048 as well).
pub const TEXTURE_MAX_SIDE: u32 = 2048;
/// Longest side uploaded to the texture cache for a long-capture strip. The
/// strip only starts at width-fit zoom (one screen-width slice), so a larger
/// cap keeps the text legible; eframe requests an 8192 texture dimension for
/// its wgpu device (see egui-wgpu `WgpuSetupCreateNew`).
pub const LONG_CAPTURE_TEXTURE_MAX_SIDE: u32 = 8192;
/// Smallest / largest OS display scale factor accepted from egui viewport info.
pub const MIN_SCALE_FACTOR: f32 = 0.25;
pub const MAX_SCALE_FACTOR: f32 = 4.0;

const TEXTURE_KEY_PREFIX: &str = "pin-source";
const TOOLBAR_MAX_WIDTH: f32 = 760.0;
const TOOLBAR_HEIGHT: f32 = 74.0;
const TOOLBAR_ROW_HEIGHT: f32 = 30.0;
const TOOLBAR_TOP: f32 = 10.0;
const TOOLBAR_PADDING: f32 = 8.0;
const TOOLBAR_GAP: f32 = 4.0;
const MIN_TOOLBAR_WIDTH: f32 = 150.0;
const MIN_VISIBLE_IMAGE: f32 = 24.0;
/// Bounded read-only OCR text blocks accepted from the host payload/command.
pub const OCR_BLOCK_LIMIT: usize = 200;
/// Longest OCR block text painted over the picture (characters).
pub const OCR_TEXT_LIMIT: usize = 400;

// ---------------------------------------------------------------------------
// Payload
// ---------------------------------------------------------------------------

/// One read-only OCR text block. `box_points` are source-pixel corners
/// (clockwise from the top-left), the same block shape the WebView overlay
/// consumes (`text`, `text_score`, `box_points`).
#[derive(Clone, Debug, PartialEq)]
pub struct OcrBlock {
    pub text: String,
    pub text_score: f32,
    pub box_points: [egui::Pos2; 4],
}

impl OcrBlock {
    /// Axis-aligned source-pixel bounds of the four corners.
    pub fn source_rect(&self) -> Rect {
        let mut min = self.box_points[0];
        let mut max = self.box_points[0];
        for point in &self.box_points[1..] {
            min.x = min.x.min(point.x);
            min.y = min.y.min(point.y);
            max.x = max.x.max(point.x);
            max.y = max.y.max(point.y);
        }
        Rect::from_min_max(min, max)
    }
}

/// One pinned-image payload as prepared by the host.
#[derive(Clone, Debug, PartialEq)]
pub struct PinPayload {
    /// Decoded PNG/JPEG/WebP/GIF bytes. `None` when the payload has no usable
    /// picture or the base64 data was invalid.
    pub image: Option<Vec<u8>>,
    /// Source width in pixels; `0` means the payload did not provide it.
    pub width: u32,
    /// Source height in pixels; `0` means the payload did not provide it.
    pub height: u32,
    /// Window opacity, clamped to `0.1 ..= 1.0`.
    pub opacity: f32,
    /// Whether the host keeps this window above normal windows.
    pub always_on_top: bool,
    /// Whether the window starts in mouse-passthrough mode.
    pub click_through: bool,
    /// Display rotation in degrees; normalised to `0`, `90`, `180` or `270`.
    pub rotation: i32,
    /// Initial display scale in points per source pixel, clamped to
    /// `0.1 ..= 8.0` (`1.0` is 100%).
    pub scale: f32,
    /// `capture`, `file`, `clipboard` (normalised to lowercase) or empty.
    pub source: String,
    /// Whether the host offers the annotation entry. The native product entry
    /// passes `true` for annotatable pins: the host answers `pin.action annotate`
    /// by reopening the capture editor on the pin's pixels.
    pub annotate: bool,
    /// Long-capture strip: wheel scrolls instead of zooming, the view opens on
    /// the top edge and rotation stays disabled, like the WebView body.long-capture.
    pub long_capture: bool,
    /// Persisted OCR scan supplement blocks drawn read-only over the picture.
    pub ocr_blocks: Vec<OcrBlock>,
    /// Whether the host offers the OCR and translate triggers (the OCR plugin switch).
    pub ocr: bool,
}

impl Default for PinPayload {
    fn default() -> Self {
        Self {
            image: None,
            width: 0,
            height: 0,
            opacity: MAX_OPACITY,
            always_on_top: true,
            click_through: false,
            rotation: 0,
            scale: 1.0,
            source: String::new(),
            annotate: true,
            long_capture: false,
            ocr_blocks: Vec::new(),
            ocr: false,
        }
    }
}

impl PinPayload {
    /// Read the host payload shape. Unknown or wrongly typed fields fall back to
    /// their default value; the whole window never fails because one field is
    /// odd. `filePath` is intentionally ignored: the host inlines the picture
    /// in `imageBase64` before opening the window, so this module performs no
    /// I/O.
    pub fn parse(json: &serde_json::Value) -> Self {
        let image = json
            .get("imageBase64")
            .or_else(|| json.get("imagePngBase64"))
            .or_else(|| json.get("image"))
            .and_then(serde_json::Value::as_str)
            .and_then(decode_image);
        let mut width = dimension(json, "width");
        let mut height = dimension(json, "height");
        if let Some(bytes) = image.as_deref() {
            if width == 0 || height == 0 {
                if let Ok(decoded) = image::load_from_memory(bytes) {
                    if width == 0 {
                        width = decoded.width().min(MAX_EDGE);
                    }
                    if height == 0 {
                        height = decoded.height().min(MAX_EDGE);
                    }
                }
            }
        }
        let opacity = number(json, "opacity")
            .map(|value| value as f32)
            .map_or(MAX_OPACITY, |value| value.clamp(MIN_OPACITY, MAX_OPACITY));
        let always_on_top = json
            .get("alwaysOnTop")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(true);
        let click_through = json
            .get("clickThrough")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        let rotation = number(json, "rotation").map_or(0, normalize_rotation_degrees);
        let scale = number(json, "scale")
            .filter(|value| *value > 0.0)
            .map(|value| value as f32)
            .map_or(1.0, |value| value.clamp(MIN_ZOOM, MAX_ZOOM));
        let source = json
            .get("source")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        let annotate = json
            .get("annotate")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(true);
        let long_capture = json
            .get("longCapture")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        let ocr_blocks = parse_ocr_blocks(json.get("ocrBlocks"), width, height);
        let ocr = json
            .get("ocr")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        Self {
            image,
            width,
            height,
            opacity,
            always_on_top,
            click_through,
            rotation,
            scale,
            source,
            annotate,
            long_capture,
            ocr_blocks,
            ocr,
        }
    }

    /// Parse the JSON text read from the host's `--payload` file.
    pub fn from_json_text(text: &str) -> Result<Self, String> {
        let json: serde_json::Value =
            serde_json::from_str(text).map_err(|error| format!("invalid pin payload: {error}"))?;
        if !json.is_object() {
            return Err("pin payload must be a JSON object".to_owned());
        }
        Ok(Self::parse(&json))
    }

    /// Whether the payload carries a non-empty picture.
    pub fn has_image(&self) -> bool {
        self.image.as_deref().is_some_and(|bytes| !bytes.is_empty())
    }
}

fn number(json: &serde_json::Value, key: &str) -> Option<f64> {
    json.get(key)
        .and_then(serde_json::Value::as_f64)
        .filter(|value| value.is_finite())
}

fn dimension(json: &serde_json::Value, key: &str) -> u32 {
    json.get(key)
        .and_then(serde_json::Value::as_u64)
        .map_or(0, |value| value.min(u64::from(MAX_EDGE)) as u32)
}

/// Parse and bound the OCR block list. The host applies the shared
/// `sanitizeAnnotationScans` rules before it sends the list; the same checks
/// are repeated here so a malformed payload can neither panic the window nor
/// paint outside the picture.
pub fn parse_ocr_blocks(
    value: Option<&serde_json::Value>,
    width: u32,
    height: u32,
) -> Vec<OcrBlock> {
    let Some(blocks) = value.and_then(serde_json::Value::as_array) else {
        return Vec::new();
    };
    if width == 0 || height == 0 {
        return Vec::new();
    }
    let mut output = Vec::new();
    for block in blocks.iter().take(OCR_BLOCK_LIMIT) {
        let Some(text) = block.get("text").and_then(serde_json::Value::as_str) else {
            continue;
        };
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        let Some(points) = block
            .get("box_points")
            .and_then(serde_json::Value::as_array)
        else {
            continue;
        };
        if points.len() != 4 {
            continue;
        }
        let mut corners = [egui::Pos2::ZERO; 4];
        let mut valid = true;
        for (index, point) in points.iter().enumerate() {
            let x = point.get("x").and_then(serde_json::Value::as_f64);
            let y = point.get("y").and_then(serde_json::Value::as_f64);
            let (Some(x), Some(y)) = (x, y) else {
                valid = false;
                break;
            };
            let (x, y) = (x as f32, y as f32);
            if !x.is_finite()
                || !y.is_finite()
                || x < 0.0
                || y < 0.0
                || x > width as f32
                || y > height as f32
            {
                valid = false;
                break;
            }
            corners[index] = egui::pos2(x, y);
        }
        if !valid {
            continue;
        }
        let score = block
            .get("text_score")
            .and_then(serde_json::Value::as_f64)
            .filter(|value| value.is_finite())
            .map_or(1.0, |value| value.clamp(0.0, 1.0) as f32);
        let block = OcrBlock {
            text: text.chars().take(OCR_TEXT_LIMIT).collect(),
            text_score: score,
            box_points: corners,
        };
        let bounds = block.source_rect();
        if bounds.width() <= 0.0 || bounds.height() <= 0.0 {
            continue;
        }
        output.push(block);
    }
    output
}

fn decode_image(value: &str) -> Option<Vec<u8>> {
    let value = value.trim();
    let encoded = match value.strip_prefix("data:") {
        Some(rest) => rest.split_once(',').map(|(_, data)| data)?,
        None => value,
    };
    let bytes = decode_base64(encoded)?;
    (!bytes.is_empty()).then_some(bytes)
}

/// Private standard-base64 decoder (RFC 4648 alphabet plus the URL-safe
/// `-`/`_` aliases, optional data-URI prefix handled by the caller). Whitespace
/// is ignored so wrapped payloads still work.
fn decode_base64(value: &str) -> Option<Vec<u8>> {
    let mut output = Vec::with_capacity(value.len() * 3 / 4);
    let mut buffer = 0u32;
    let mut bits = 0u8;
    let mut digits = 0usize;
    for byte in value.bytes() {
        let digit = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            b'\r' | b'\n' | b' ' | b'\t' => continue,
            _ => return None,
        };
        buffer = (buffer << 6) | u32::from(digit);
        bits += 6;
        digits += 1;
        if bits >= 8 {
            bits -= 8;
            output.push((buffer >> bits) as u8);
            buffer &= (1 << bits) - 1;
        }
    }
    if digits == 0 {
        return None;
    }
    Some(output)
}

/// Snap an arbitrary angle to the nearest quarter turn, in `0..360`.
fn normalize_rotation_degrees(value: f64) -> i32 {
    if !value.is_finite() {
        return 0;
    }
    let normalized = value.rem_euclid(360.0);
    let snapped = (normalized / 90.0).round() as i32 * 90;
    snapped.rem_euclid(360)
}

/// Nearest quarter turn for an already integral angle.
pub fn normalize_rotation(value: i32) -> i32 {
    let normalized = value.rem_euclid(360);
    ((normalized + 45) / 90) * 90 % 360
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/// The recognition status badge shown over the picture until the next result.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum OcrStatus {
    #[default]
    Idle,
    Recognizing,
    /// The host is translating an OCR result (`ocr-status` phase `translating`).
    Translating,
    Empty,
    Failed,
    /// OCR succeeded but the translation call failed (`translation-failed`).
    TranslationFailed,
}

/// Per-window pin state. The host keeps one value for the lifetime of the pin
/// window; [`render`] only needs a mutable reference to it.
#[derive(Clone, Debug)]
pub struct PinState {
    initialized: bool,
    width: u32,
    height: u32,
    zoom: f32,
    rotation: i32,
    opacity: f32,
    always_on_top: bool,
    click_through: bool,
    source: String,
    pan: Vec2,
    toolbar_visible: bool,
    pointer_entered: bool,
    texture_key: String,
    source_signature: Option<(usize, u64)>,
    decode_failed: bool,
    canvas_size: Vec2,
    image_rect: Rect,
    long_capture: bool,
    display_scale_factor: f32,
    anchor_top: bool,
    ocr_blocks: Vec<OcrBlock>,
    ocr_visible: bool,
    ocr_status: OcrStatus,
}

impl Default for PinState {
    fn default() -> Self {
        Self {
            initialized: false,
            width: 0,
            height: 0,
            zoom: 1.0,
            rotation: 0,
            opacity: MAX_OPACITY,
            always_on_top: true,
            click_through: false,
            source: String::new(),
            pan: Vec2::ZERO,
            toolbar_visible: true,
            pointer_entered: false,
            texture_key: format!("{TEXTURE_KEY_PREFIX}-empty"),
            source_signature: None,
            decode_failed: false,
            canvas_size: Vec2::ZERO,
            image_rect: Rect::ZERO,
            long_capture: false,
            display_scale_factor: 1.0,
            anchor_top: false,
            ocr_blocks: Vec::new(),
            ocr_visible: true,
            ocr_status: OcrStatus::Idle,
        }
    }
}

impl PinState {
    /// Create a state already initialised from `payload`.
    pub fn new(payload: &PinPayload) -> Self {
        let mut state = Self::default();
        state.sync_payload(payload);
        state
    }

    pub fn width(&self) -> u32 {
        self.width
    }

    pub fn height(&self) -> u32 {
        self.height
    }

    /// Display scale in points per source pixel (`1.0` is 100%).
    pub fn zoom(&self) -> f32 {
        self.zoom
    }

    /// Display rotation in degrees: `0`, `90`, `180` or `270`, clockwise.
    pub fn rotation(&self) -> i32 {
        self.rotation
    }

    pub fn opacity(&self) -> f32 {
        self.opacity
    }

    pub fn always_on_top(&self) -> bool {
        self.always_on_top
    }

    pub fn click_through(&self) -> bool {
        self.click_through
    }

    pub fn source(&self) -> &str {
        &self.source
    }

    pub fn long_capture(&self) -> bool {
        self.long_capture
    }

    pub fn display_scale_factor(&self) -> f32 {
        self.display_scale_factor
    }

    /// The read-only OCR text blocks painted over the picture.
    pub fn ocr_blocks(&self) -> &[OcrBlock] {
        &self.ocr_blocks
    }

    /// Whether the OCR text overlay is shown (the context menu toggles it).
    pub fn ocr_visible(&self) -> bool {
        self.ocr_visible
    }

    pub fn set_ocr_visible(&mut self, visible: bool) {
        self.ocr_visible = visible;
    }

    pub fn ocr_status(&self) -> OcrStatus {
        self.ocr_status
    }

    /// Map one source-pixel point to its on-screen point for the current zoom,
    /// pan and quarter-turn rotation (the transform the picture mesh uses).
    pub fn source_to_view(&self, point: egui::Pos2, viewport: Rect) -> egui::Pos2 {
        let scale = self.zoom / self.display_scale_factor.max(MIN_SCALE_FACTOR);
        let dx = (point.x - self.width as f32 / 2.0) * scale;
        let dy = (point.y - self.height as f32 / 2.0) * scale;
        let rotated = match self.rotation.rem_euclid(360) {
            90 => Vec2::new(-dy, dx),
            180 => Vec2::new(-dx, -dy),
            270 => Vec2::new(dy, -dx),
            _ => Vec2::new(dx, dy),
        };
        viewport.center() + self.pan + rotated
    }

    /// Map a source-pixel rectangle to its axis-aligned view rectangle.
    pub fn source_rect_to_view(&self, rect: Rect, viewport: Rect) -> Rect {
        let corners = [
            self.source_to_view(rect.left_top(), viewport),
            self.source_to_view(rect.right_top(), viewport),
            self.source_to_view(rect.right_bottom(), viewport),
            self.source_to_view(rect.left_bottom(), viewport),
        ];
        let mut min = corners[0];
        let mut max = corners[0];
        for point in &corners[1..] {
            min.x = min.x.min(point.x);
            min.y = min.y.min(point.y);
            max.x = max.x.max(point.x);
            max.y = max.y.max(point.y);
        }
        Rect::from_min_max(min, max)
    }

    /// Adopt the OS display scale factor reported by egui viewport info.
    /// `1.0` is a 100% display; on a 125% display one point is 1.25 pixels.
    pub fn set_display_scale_factor(&mut self, value: f32) -> bool {
        if !value.is_finite() || value <= 0.0 {
            return false;
        }
        let value = value.clamp(MIN_SCALE_FACTOR, MAX_SCALE_FACTOR);
        if (value - self.display_scale_factor).abs() <= f32::EPSILON {
            return false;
        }
        self.display_scale_factor = value;
        true
    }

    /// Longest side uploaded to the texture cache for the current picture.
    pub fn texture_max_side(&self) -> u32 {
        if self.long_capture {
            LONG_CAPTURE_TEXTURE_MAX_SIDE
        } else {
            TEXTURE_MAX_SIDE
        }
    }

    pub fn pan(&self) -> Vec2 {
        self.pan
    }

    pub fn canvas_size(&self) -> Vec2 {
        self.canvas_size
    }

    /// The axis-aligned rectangle the rotated picture occupied during the last
    /// frame.
    pub fn image_rect(&self) -> Rect {
        self.image_rect
    }

    pub fn toolbar_visible(&self) -> bool {
        self.toolbar_visible
    }

    pub fn decode_failed(&self) -> bool {
        self.decode_failed
    }

    /// The logical key of the texture cached for the current picture.
    pub fn texture_key(&self) -> &str {
        &self.texture_key
    }

    /// The scale at which the rotated source fits the given viewport.
    pub fn fit_zoom(&self, viewport: Vec2) -> f32 {
        if self.width == 0 || self.height == 0 {
            return clamp_zoom(self.zoom);
        }
        let size = self.rotated_source_size();
        if size.x <= 0.0 || size.y <= 0.0 || viewport.x <= 0.0 || viewport.y <= 0.0 {
            return clamp_zoom(self.zoom);
        }
        let fit = (viewport.x / size.x).min(viewport.y / size.y) * self.display_scale_factor;
        fit.clamp(MIN_ZOOM, MAX_ZOOM)
    }

    /// Set the display scale. Returns `true` when the value actually changed.
    pub fn set_zoom(&mut self, zoom: f32) -> bool {
        if !zoom.is_finite() {
            return false;
        }
        let zoom = clamp_zoom(zoom);
        if (zoom - self.zoom).abs() <= f32::EPSILON {
            return false;
        }
        self.zoom = zoom;
        true
    }

    /// Set the clockwise rotation; the angle snaps to the nearest quarter turn.
    pub fn set_rotation(&mut self, degrees: i32) -> bool {
        let rotation = normalize_rotation(degrees);
        if rotation == self.rotation {
            return false;
        }
        self.rotation = rotation;
        self.pan = Vec2::ZERO;
        true
    }

    /// Set the window opacity. Returns `true` when the value changed.
    pub fn set_opacity(&mut self, opacity: f32) -> bool {
        if !opacity.is_finite() {
            return false;
        }
        let opacity = opacity.clamp(MIN_OPACITY, MAX_OPACITY);
        if (opacity - self.opacity).abs() <= f32::EPSILON {
            return false;
        }
        self.opacity = opacity;
        true
    }

    pub fn set_click_through(&mut self, enabled: bool) -> bool {
        if enabled == self.click_through {
            return false;
        }
        self.click_through = enabled;
        if enabled {
            self.toolbar_visible = false;
        }
        true
    }

    pub fn set_always_on_top(&mut self, enabled: bool) -> bool {
        if enabled == self.always_on_top {
            return false;
        }
        self.always_on_top = enabled;
        true
    }

    /// Centre the picture and fit it to `viewport`.
    pub fn reset_view(&mut self, viewport: Vec2) {
        self.zoom = self.fit_zoom(viewport);
        self.pan = Vec2::ZERO;
    }

    /// The zoom at which the picture exactly fills the viewport width: the
    /// width-fit state a long-capture strip starts in.
    pub fn width_fit_zoom(&self, viewport: Vec2) -> f32 {
        if self.width == 0 || self.height == 0 {
            return clamp_zoom(self.zoom);
        }
        let size = self.rotated_source_size();
        if size.x <= 0.0 || viewport.x <= 0.0 {
            return clamp_zoom(self.zoom);
        }
        (viewport.x / size.x * self.display_scale_factor).clamp(MIN_ZOOM, MAX_ZOOM)
    }

    /// The picture size in egui points at the current zoom and display scale.
    fn display_size(&self) -> Vec2 {
        let scale = self.zoom / self.display_scale_factor.max(MIN_SCALE_FACTOR);
        Vec2::new(self.width.max(1) as f32, self.height.max(1) as f32) * scale
    }

    fn rotated_display_size(&self) -> Vec2 {
        let size = self.display_size();
        if self.rotation.rem_euclid(180) == 90 {
            Vec2::new(size.y, size.x)
        } else {
            size
        }
    }

    fn rotated_source_size(&self) -> Vec2 {
        let width = self.width.max(1) as f32;
        let height = self.height.max(1) as f32;
        if self.rotation.rem_euclid(180) == 90 {
            Vec2::new(height, width)
        } else {
            Vec2::new(width, height)
        }
    }

    fn sync_payload(&mut self, payload: &PinPayload) {
        let signature = payload
            .image
            .as_deref()
            .map(|bytes| (bytes.len(), image_signature(bytes)));
        if self.initialized
            && self.source_signature == signature
            && self.width == payload.width
            && self.height == payload.height
        {
            return;
        }
        self.initialized = true;
        let (width, height) = payload_dimensions(payload);
        self.width = width;
        self.height = height;
        self.zoom = clamp_zoom(payload.scale);
        self.rotation = normalize_rotation(payload.rotation);
        self.opacity = payload.opacity.clamp(MIN_OPACITY, MAX_OPACITY);
        self.always_on_top = payload.always_on_top;
        self.click_through = payload.click_through;
        self.source = payload.source.clone();
        self.pan = Vec2::ZERO;
        self.pointer_entered = false;
        self.long_capture = payload.long_capture;
        self.anchor_top = payload.long_capture;
        self.toolbar_visible = !payload.click_through;
        self.source_signature = signature;
        self.texture_key = match signature {
            Some((length, hash)) => format!("{TEXTURE_KEY_PREFIX}-{length}-{hash:016x}"),
            None => format!("{TEXTURE_KEY_PREFIX}-empty"),
        };
        self.decode_failed = false;
        self.image_rect = Rect::ZERO;
        self.ocr_blocks = payload.ocr_blocks.clone();
        self.ocr_visible = true;
        self.ocr_status = OcrStatus::Idle;
    }

    /// Swap the displayed picture to `payload`'s image without resetting the
    /// user's view state (zoom, rotation, opacity, always-on-top, click-through).
    ///
    /// A live-window pin streams fresh frames into the same window. The host
    /// updates the payload first; the next `render` then calls `sync_payload`
    /// with the same signature and stays a no-op, so the state written here is
    /// what the frame is drawn with. Returns whether the picture changed.
    pub fn replace_image(&mut self, payload: &PinPayload) -> bool {
        let Some(signature) = payload
            .image
            .as_deref()
            .filter(|bytes| !bytes.is_empty())
            .map(|bytes| (bytes.len(), image_signature(bytes)))
        else {
            return false;
        };
        let (width, height) = payload_dimensions(payload);
        if self.initialized
            && self.source_signature == Some(signature)
            && self.width == width
            && self.height == height
        {
            return false;
        }
        let resized = self.width != width || self.height != height;
        self.initialized = true;
        self.width = width;
        self.height = height;
        self.source_signature = Some(signature);
        self.texture_key = format!("{TEXTURE_KEY_PREFIX}-{}-{:016x}", signature.0, signature.1);
        self.decode_failed = false;
        if resized {
            self.pan = Vec2::ZERO;
        }
        true
    }
}

/// Source dimensions for a payload: explicit width/height win, otherwise the
/// picture's own size when one arrives without them (live frames normally carry
/// the PNG dimensions).
fn payload_dimensions(payload: &PinPayload) -> (u32, u32) {
    let mut width = payload.width;
    let mut height = payload.height;
    if (width == 0 || height == 0) && payload.has_image() {
        if let Ok(decoded) = image::load_from_memory(payload.image.as_deref().unwrap_or(&[])) {
            if width == 0 {
                width = decoded.width().min(MAX_EDGE);
            }
            if height == 0 {
                height = decoded.height().min(MAX_EDGE);
            }
        }
    }
    (width, height)
}

/// One accepted `image` pin command (a live-window frame).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PinImageAck {
    /// The live session generation to echo in the `frame-shown` action.
    pub generation: Option<u64>,
    /// The frame sequence to echo in the `frame-shown` action.
    pub sequence: Option<u64>,
}

/// Apply one host `image` command: decode the base64 frame into the payload,
/// then swap the state's picture without resetting the view. The native pin
/// acknowledges the accepted frame with `frame-shown` (the counterpart of the
/// WebView pin's `shown` live command), so the host can release the in-flight
/// frame and publish the next one. Returns `None` for an invalid command.
pub fn apply_image_command(
    payload: &mut PinPayload,
    state: &mut PinState,
    command: &serde_json::Value,
) -> Option<PinImageAck> {
    let bytes = command
        .get("imageBase64")
        .and_then(serde_json::Value::as_str)
        .and_then(decode_image)?;
    if bytes.is_empty() {
        return None;
    }
    let dimension = |key: &str| {
        command
            .get(key)
            .and_then(serde_json::Value::as_u64)
            .map_or(0, |value| value.min(u64::from(MAX_EDGE)) as u32)
    };
    payload.image = Some(bytes);
    payload.width = dimension("width");
    payload.height = dimension("height");
    state.replace_image(payload);
    // Keep the payload's dimensions in step with the state after a header-only
    // (zero width/height) command so the next `sync_payload` is a no-op too.
    payload.width = state.width();
    payload.height = state.height();
    Some(PinImageAck {
        generation: command
            .get("generation")
            .and_then(serde_json::Value::as_u64),
        sequence: command.get("sequence").and_then(serde_json::Value::as_u64),
    })
}

/// Apply one host `ocr-blocks` / `ocr-status` command drained from `pin.poll`.
/// `ocr-blocks` replaces the read-only overlay (a fresh recognition result, or
/// an empty list after the picture changed); `ocr-status` sets the status badge
/// for the recognizing/translating/empty/failed phases. Returns whether the
/// command was an OCR command at all.
pub fn apply_ocr_command(state: &mut PinState, command: &serde_json::Value) -> bool {
    match command.get("type").and_then(serde_json::Value::as_str) {
        Some("ocr-blocks") => {
            state.ocr_blocks = parse_ocr_blocks(command.get("blocks"), state.width, state.height);
            state.ocr_status = OcrStatus::Idle;
            state.ocr_visible = true;
            true
        }
        Some("ocr-status") => {
            state.ocr_status = match command.get("phase").and_then(serde_json::Value::as_str) {
                Some("recognizing") => OcrStatus::Recognizing,
                Some("translating") => OcrStatus::Translating,
                Some("empty") => OcrStatus::Empty,
                Some("failed") => OcrStatus::Failed,
                Some("translation-failed") => OcrStatus::TranslationFailed,
                _ => OcrStatus::Idle,
            };
            true
        }
        _ => false,
    }
}

fn clamp_zoom(value: f32) -> f32 {
    if value.is_finite() {
        value.clamp(MIN_ZOOM, MAX_ZOOM)
    } else {
        1.0
    }
}

fn image_signature(bytes: &[u8]) -> u64 {
    let head = &bytes[..bytes.len().min(64)];
    let tail_start = bytes.len().saturating_sub(64);
    let tail = &bytes[tail_start..];
    fnv1a(head) ^ fnv1a(tail).rotate_left(1)
}

fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

// ---------------------------------------------------------------------------
// Actions and context
// ---------------------------------------------------------------------------

/// The side effect the host should perform after rendering.
///
/// `SetOpacity`, `ZoomTo` and `Rotate` have already been applied to
/// [`PinState`] when they are returned; the variants let the host mirror or
/// persist the new view. `ToggleClickThrough` is the only action the module
/// cannot apply itself: the host owns the window and must call
/// `ViewportCommand::MousePassthrough`.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum PinAction {
    #[default]
    None,
    /// Close the host window.
    Close,
    /// Copy the original picture bytes (the current rotation/scale stay in
    /// [`PinState`] for the host's metadata).
    Copy,
    /// Save the original picture bytes (same metadata rule as [`Self::Copy`]).
    Save,
    /// Enable or disable mouse passthrough for the whole window.
    ToggleClickThrough(bool),
    /// The window opacity changed; the host applies it to the window.
    SetOpacity(f32),
    /// The display scale changed (points per source pixel).
    ZoomTo(f32),
    /// The display rotation changed, clockwise, in `0..360`.
    Rotate(i32),
    /// The context menu toggled whether the pin stays always on top.
    SetAlwaysOnTop(bool),
    /// The user asked for the annotation surface.
    StartAnnotation,
    /// The display pan changed; points relative to the viewport centre.
    PanTo(Vec2),
    /// The user asked to export the current view as an image.
    ExportView,
    /// The user asked to export the current view as a PDF.
    ExportPdf,
    /// The user asked to open the image-split editor on the pin's picture.
    Split,
    /// The user asked to recognize the picture text (the host runs OCR and
    /// answers with `ocr-blocks` / `ocr-status` commands).
    RecognizeText,
    /// The user asked to translate the picture text (the host runs OCR + translation
    /// and answers with `ocr-blocks` / `ocr-status` commands).
    TranslateText,
    /// The user asked to copy the recognized text to the clipboard.
    CopyOcrText,
    /// The OCR text layer was shown/hidden; the host mirrors it for the view export.
    OcrVisibility(bool),
}

/// Borrowed host services needed by [`render`].
pub struct PinCtx<'a> {
    pub palette: &'a Palette,
    pub lang: Language,
    pub icons: &'a mut IconCache,
    pub images: &'a mut ImageCache,
}

// ---------------------------------------------------------------------------
// Render entry point
// ---------------------------------------------------------------------------

/// Draw one frame of the pinned-image window.
///
/// The UI fills the whole available rectangle of `ui`; the host only needs to
/// place it inside its window (a `CentralPanel` or a bare `Ui` both work). No
/// title bar is drawn: the picture is full-bleed and the controls float above
/// it.
pub fn render(
    ui: &mut Ui,
    payload: &PinPayload,
    state: &mut PinState,
    ctx: &mut PinCtx<'_>,
) -> PinAction {
    state.sync_payload(payload);
    // egui geometry is in points; the pin domain sizes its window in points too
    // (baseWidth = pixelWidth / scaleFactor), so the display scale factor has to
    // divide the picture size as well. 100% zoom is one source pixel per physical
    // pixel at any display scaling, the same contract as the WebView pin.
    let display_scale = ui
        .ctx()
        .native_pixels_per_point()
        .unwrap_or_else(|| ui.ctx().pixels_per_point());
    state.set_display_scale_factor(display_scale);
    let viewport = ui.max_rect();
    ui.spacing_mut().item_spacing = Vec2::ZERO;
    ui.painter()
        .rect_filled(viewport, CornerRadius::same(0), ctx.palette.bg);

    let has_image = payload.has_image();
    let pointer = ui.input(|input| input.pointer.hover_pos());
    let pointer_inside = pointer.is_some_and(|position| viewport.contains(position));
    if pointer_inside {
        state.pointer_entered = true;
    }
    // Keep the chrome up while the pointer is inside the pin (or while the
    // keyboard is in use) and auto-hide it once the pointer has left. The
    // picture itself is never covered when the user is looking elsewhere.
    let key_activity = ui.input(|input| {
        input.events.iter().any(|event| {
            matches!(
                event,
                egui::Event::Key { pressed: true, .. }
                    | egui::Event::Text(_)
                    | egui::Event::Paste(_)
                    | egui::Event::Copy
                    | egui::Event::Cut
            )
        })
    });
    state.toolbar_visible =
        !state.click_through && (!state.pointer_entered || pointer_inside || key_activity);

    let toolbar_rect = toolbar_rect(viewport);
    let mut action = PinAction::None;
    keyboard_action(ui, state, viewport, has_image, &mut action);
    canvas(
        ui,
        payload,
        state,
        ctx,
        viewport,
        toolbar_rect,
        has_image,
        pointer_inside,
        &mut action,
    );

    if state.click_through {
        click_through_badge(ui, ctx, viewport);
    } else if state.toolbar_visible {
        if let Some(rect) = toolbar_rect {
            toolbar(ui, payload, state, ctx, rect, viewport, &mut action);
        }
    }
    if state.ocr_status != OcrStatus::Idle {
        ocr_status_badge(ui, ctx, viewport, state.ocr_status);
    }
    action
}

fn keyboard_action(
    ui: &Ui,
    state: &mut PinState,
    viewport: Rect,
    has_image: bool,
    action: &mut PinAction,
) {
    let (escape, copy_shortcut, save_shortcut, zoom_in, zoom_out, fit, actual, rotate, copy_event) =
        ui.input(|input| {
            let command = input.modifiers.command || input.modifiers.ctrl;
            (
                input.key_pressed(egui::Key::Escape),
                command && input.key_pressed(egui::Key::C),
                command && input.key_pressed(egui::Key::S),
                input.key_pressed(egui::Key::Plus) || input.key_pressed(egui::Key::Equals),
                input.key_pressed(egui::Key::Minus),
                input.key_pressed(egui::Key::Num0),
                input.key_pressed(egui::Key::Num1),
                !command && input.key_pressed(egui::Key::R),
                input
                    .events
                    .iter()
                    .any(|event| matches!(event, egui::Event::Copy)),
            )
        });
    if escape {
        set_action(action, PinAction::Close);
        return;
    }
    if !has_image {
        return;
    }
    if copy_shortcut || copy_event {
        set_action(action, PinAction::Copy);
        return;
    }
    if save_shortcut {
        set_action(action, PinAction::Save);
        return;
    }
    if rotate && !state.long_capture {
        state.rotation = normalize_rotation(state.rotation + 90);
        state.pan = Vec2::ZERO;
        set_action(action, PinAction::Rotate(state.rotation));
        return;
    }
    if fit {
        state.reset_view(viewport.size());
        set_action(action, PinAction::ZoomTo(state.zoom));
        return;
    }
    if actual {
        state.set_zoom(1.0);
        state.pan = Vec2::ZERO;
        set_action(action, PinAction::ZoomTo(state.zoom));
        return;
    }
    if zoom_in {
        if state.set_zoom(state.zoom * ZOOM_STEP) {
            set_action(action, PinAction::ZoomTo(state.zoom));
        }
        return;
    }
    if zoom_out && state.set_zoom(state.zoom / ZOOM_STEP) {
        set_action(action, PinAction::ZoomTo(state.zoom));
    }
}

// ---------------------------------------------------------------------------
// Canvas
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
fn canvas(
    ui: &mut Ui,
    payload: &PinPayload,
    state: &mut PinState,
    ctx: &mut PinCtx<'_>,
    viewport: Rect,
    toolbar_rect: Option<Rect>,
    has_image: bool,
    pointer_inside: bool,
    action: &mut PinAction,
) {
    state.canvas_size = viewport.size();
    if !has_image {
        state.image_rect = Rect::ZERO;
        placeholder(
            ui,
            ctx,
            viewport,
            pick(ctx.lang, "没有可显示的图片", "No image to display"),
        );
        return;
    }
    if state.decode_failed {
        state.image_rect = Rect::ZERO;
        placeholder(
            ui,
            ctx,
            viewport,
            pick(ctx.lang, "图片无法显示", "The image could not be displayed"),
        );
        return;
    }
    let bytes = payload.image.as_deref().unwrap_or_default();
    // Never exceed what the renderer can actually upload: egui reports the
    // backend max texture side in its input (the headless harness reports 2048).
    let texture_limit = state
        .texture_max_side()
        .min(ui.input(|input| input.max_texture_side).max(1) as u32);
    let max_side = if state.width == 0 || state.height == 0 {
        texture_limit
    } else {
        state.width.max(state.height).clamp(1, texture_limit)
    };
    let texture = {
        let images = &mut *ctx.images;
        images.texture_bytes(ui.ctx(), &state.texture_key, bytes, max_side)
    };
    let Some(texture) = texture else {
        state.decode_failed = true;
        state.image_rect = Rect::ZERO;
        placeholder(
            ui,
            ctx,
            viewport,
            pick(ctx.lang, "图片无法显示", "The image could not be displayed"),
        );
        return;
    };
    let texture_size = texture.size_vec2();
    if texture_size.x <= 0.0 || texture_size.y <= 0.0 {
        state.decode_failed = true;
        state.image_rect = Rect::ZERO;
        placeholder(
            ui,
            ctx,
            viewport,
            pick(ctx.lang, "图片无法显示", "The image could not be displayed"),
        );
        return;
    }
    if state.width == 0 {
        state.width = texture_size.x.max(1.0) as u32;
    }
    if state.height == 0 {
        state.height = texture_size.y.max(1.0) as u32;
    }

    // The canvas is not a Tab stop: the toolbar provides the keyboard focus.
    let sense = if state.click_through {
        Sense::hover()
    } else {
        Sense::CLICK | Sense::DRAG
    };
    let response = ui.interact(viewport, ui.id().with("pin-canvas"), sense);
    response.widget_info(|| {
        egui::WidgetInfo::labeled(
            egui::WidgetType::Image,
            ui.is_enabled(),
            pick(ctx.lang, "贴图画面", "Pinned picture"),
        )
    });

    if !state.click_through {
        let lang = ctx.lang;
        response.context_menu(|ui| {
            if ui.button(pick(lang, "复制原图", "Copy original")).clicked() {
                set_action(action, PinAction::Copy);
                ui.close();
            }
            if ui.button(pick(lang, "保存原图", "Save original")).clicked() {
                set_action(action, PinAction::Save);
                ui.close();
            }
            if ui.button(pick(lang, "拆分图片", "Split image")).clicked() {
                set_action(action, PinAction::Split);
                ui.close();
            }
            if ui
                .button(pick(lang, "导出当前视图", "Export current view"))
                .clicked()
            {
                set_action(action, PinAction::ExportView);
                ui.close();
            }
            if ui.button(pick(lang, "导出 PDF", "Export PDF")).clicked() {
                set_action(action, PinAction::ExportPdf);
                ui.close();
            }
            if payload.ocr
                && ui
                    .button(pick(lang, "识别文字（OCR）", "Recognize text (OCR)"))
                    .clicked()
            {
                set_action(action, PinAction::RecognizeText);
                ui.close();
            }
            if payload.ocr
                && ui
                    .button(pick(lang, "翻译文字", "Translate text"))
                    .clicked()
            {
                set_action(action, PinAction::TranslateText);
                ui.close();
            }
            if !state.ocr_blocks.is_empty() {
                let layer_label = if state.ocr_visible {
                    pick(lang, "隐藏文字层", "Hide text layer")
                } else {
                    pick(lang, "显示文字层", "Show text layer")
                };
                if ui.button(layer_label).clicked() {
                    state.ocr_visible = !state.ocr_visible;
                    set_action(action, PinAction::OcrVisibility(state.ocr_visible));
                    ui.close();
                }
                if ui
                    .button(pick(lang, "复制识别文字", "Copy recognized text"))
                    .clicked()
                {
                    set_action(action, PinAction::CopyOcrText);
                    ui.close();
                }
            }
            ui.separator();
            if !state.long_capture && ui.button(pick(lang, "旋转 90°", "Rotate 90°")).clicked()
            {
                state.rotation = normalize_rotation(state.rotation + 90);
                state.pan = Vec2::ZERO;
                set_action(action, PinAction::Rotate(state.rotation));
                ui.close();
            }
            let top_label = if state.always_on_top {
                pick(lang, "取消置顶", "Stop keeping on top")
            } else {
                pick(lang, "置顶", "Always on top")
            };
            if ui.button(top_label).clicked() {
                state.always_on_top = !state.always_on_top;
                set_action(action, PinAction::SetAlwaysOnTop(state.always_on_top));
                ui.close();
            }
            if ui.button(pick(lang, "点击穿透", "Click-through")).clicked() {
                state.set_click_through(true);
                set_action(action, PinAction::ToggleClickThrough(true));
                ui.close();
            }
            if ui
                .button(pick(lang, "更透明 (-10%)", "Less opaque (-10%)"))
                .clicked()
            {
                let next = (state.opacity() - 0.1).clamp(MIN_OPACITY, MAX_OPACITY);
                if state.set_opacity(next) {
                    set_action(action, PinAction::SetOpacity(state.opacity()));
                }
                ui.close();
            }
            if ui
                .button(pick(lang, "更不透明 (+10%)", "More opaque (+10%)"))
                .clicked()
            {
                let next = (state.opacity() + 0.1).clamp(MIN_OPACITY, MAX_OPACITY);
                if state.set_opacity(next) {
                    set_action(action, PinAction::SetOpacity(state.opacity()));
                }
                ui.close();
            }
            ui.separator();
            if ui.button(pick(lang, "关闭贴图", "Close pin")).clicked() {
                set_action(action, PinAction::Close);
                ui.close();
            }
        });
    }

    let mut pan_drag_stopped = false;
    if !state.click_through {
        // At fit scale the picture fills the window, so a drag moves the window
        // (the WebView pin's drag behaviour). Zoomed in, a drag pans the picture.
        // A long-capture strip starts at width fit, which is larger than the
        // whole-strip fit: it is still the "window drag" state (the WebView
        // long-capture body is moved by dragging too and scrolls on the wheel).
        let fit = if state.long_capture {
            state.width_fit_zoom(viewport.size())
        } else {
            state.fit_zoom(viewport.size())
        };
        let window_drag = state.zoom <= fit + 0.001;
        if response.drag_stopped() && !window_drag {
            pan_drag_stopped = true;
        }
        if response.drag_started() && window_drag {
            ui.ctx().send_viewport_cmd(egui::ViewportCommand::StartDrag);
        }
        if response.dragged() {
            if !window_drag {
                state.pan += response.drag_delta();
            }
            ui.ctx().set_cursor_icon(egui::CursorIcon::Grabbing);
        } else if response.hovered() {
            ui.ctx().set_cursor_icon(egui::CursorIcon::Grab);
        }
        if response.double_clicked() {
            state.reset_view(viewport.size());
            set_action(action, PinAction::ZoomTo(state.zoom));
        }
        if pointer_inside {
            let over_toolbar = ui
                .input(|input| input.pointer.hover_pos())
                .zip(toolbar_rect)
                .is_some_and(|(position, rect)| rect.contains(position));
            if !over_toolbar {
                let wheel = ui.input(|input| input.raw_scroll_delta.y);
                if wheel.abs() > f32::EPSILON {
                    if let Some(anchor) = ui.input(|input| input.pointer.hover_pos()) {
                        if viewport.contains(anchor) {
                            if state.long_capture {
                                // WebView long captures scroll (pin.js skips wheel zoom
                                // for them): move the strip vertically instead.
                                let before = state.pan;
                                state.pan.y += wheel;
                                state.pan = clamp_scroll_pan(
                                    state.pan,
                                    state.rotated_display_size(),
                                    viewport.size(),
                                );
                                if state.pan != before {
                                    set_action(action, PinAction::PanTo(state.pan));
                                }
                            } else {
                                zoom_around(state, viewport.center(), anchor, wheel, action);
                            }
                        }
                    }
                }
            }
        }
    }

    let base_size = state.display_size();
    let rotated_size = state.rotated_display_size();
    // A long-capture strip opens on its top edge (the WebView body starts at
    // scrollTop = 0) instead of the centred view an ordinary pin uses.
    if state.anchor_top {
        state.anchor_top = false;
        if state.long_capture {
            state.pan = clamp_scroll_pan(
                Vec2::new(0.0, (rotated_size.y - viewport.height()) / 2.0),
                rotated_size,
                viewport.size(),
            );
            set_action(action, PinAction::PanTo(state.pan));
        }
    }
    state.pan = if state.long_capture {
        clamp_scroll_pan(state.pan, rotated_size, viewport.size())
    } else {
        clamp_pan(state.pan, rotated_size, viewport.size())
    };
    if pan_drag_stopped {
        // The host mirrors the pan so "export the current view" composes the same
        // picture. The wheel-zoom path carries the pan on its ZoomTo action.
        set_action(action, PinAction::PanTo(state.pan));
    }
    let center = viewport.center() + state.pan;
    let base_rect = Rect::from_center_size(center, base_size);
    let uv = Rect::from_min_max(egui::pos2(0.0, 0.0), egui::pos2(1.0, 1.0));
    let mut mesh = egui::Mesh::with_texture(texture.id());
    let alpha = (state.opacity.clamp(MIN_OPACITY, MAX_OPACITY) * 255.0).round() as u8;
    mesh.add_rect_with_uv(base_rect, uv, Color32::from_white_alpha(alpha));
    if state.rotation != 0 {
        mesh.rotate(
            egui::emath::Rot2::from_angle((state.rotation as f32).to_radians()),
            base_rect.center(),
        );
    }
    ui.painter().with_clip_rect(viewport).add(Shape::mesh(mesh));
    state.image_rect = Rect::from_center_size(center, rotated_size);
    ocr_overlay(ui, state, viewport);
}

fn zoom_around(
    state: &mut PinState,
    viewport_center: egui::Pos2,
    anchor: egui::Pos2,
    wheel: f32,
    action: &mut PinAction,
) {
    let previous = state.zoom;
    let factor = if wheel > 0.0 {
        ZOOM_STEP
    } else {
        1.0 / ZOOM_STEP
    };
    let next = clamp_zoom(previous * factor);
    if (next - previous).abs() <= f32::EPSILON {
        return;
    }
    let offset = anchor - viewport_center - state.pan;
    state.pan += offset * (1.0 - next / previous);
    state.zoom = next;
    set_action(action, PinAction::ZoomTo(next));
}

fn clamp_pan(pan: Vec2, image: Vec2, viewport: Vec2) -> Vec2 {
    let axis = |offset: f32, image: f32, viewport: f32| -> f32 {
        let limit = if image <= viewport {
            ((viewport - image) / 2.0).max(0.0)
        } else {
            (image / 2.0 + viewport / 2.0 - MIN_VISIBLE_IMAGE).max(0.0)
        };
        offset.clamp(-limit, limit)
    };
    Vec2::new(
        axis(pan.x, image.x, viewport.x),
        axis(pan.y, image.y, viewport.y),
    )
}

/// Scroll bounds for a long-capture strip: the visible slice may not leave the
/// picture (no blank margin like the free pan clamp above), so the wheel scroll
/// stops exactly at the top and bottom edges like the WebView scroll container.
fn clamp_scroll_pan(pan: Vec2, image: Vec2, viewport: Vec2) -> Vec2 {
    let axis = |offset: f32, image: f32, viewport: f32| -> f32 {
        let limit = ((image - viewport) / 2.0).max(0.0);
        offset.clamp(-limit, limit)
    };
    Vec2::new(
        axis(pan.x, image.x, viewport.x),
        axis(pan.y, image.y, viewport.y),
    )
}

fn placeholder(ui: &mut Ui, ctx: &mut PinCtx<'_>, viewport: Rect, message: &str) {
    let palette = ctx.palette;
    let mut child = ui.new_child(
        UiBuilder::new()
            .max_rect(viewport)
            .layout(Layout::top_down(Align::Center)),
    );
    let top = ((viewport.height() - 72.0) * 0.35).max(0.0);
    child.add_space(top);
    let _ = ctx.icons.show(&mut child, Icon::Image, palette.faint, 32.0);
    child.add_space(10.0);
    child.add(
        Label::new(RichText::new(message).size(12.5).color(palette.muted))
            .wrap_mode(TextWrapMode::Wrap),
    );
}

// ---------------------------------------------------------------------------
// Floating toolbar
// ---------------------------------------------------------------------------

fn toolbar_rect(viewport: Rect) -> Option<Rect> {
    let width = (viewport.width() - 16.0).min(TOOLBAR_MAX_WIDTH);
    if width < MIN_TOOLBAR_WIDTH || viewport.height() < TOOLBAR_HEIGHT + TOOLBAR_TOP {
        return None;
    }
    let height = TOOLBAR_HEIGHT;
    let top = viewport.top() + TOOLBAR_TOP;
    Some(Rect::from_min_size(
        egui::pos2(viewport.center().x - width / 2.0, top),
        Vec2::new(width, height),
    ))
}

fn toolbar(
    ui: &mut Ui,
    payload: &PinPayload,
    state: &mut PinState,
    ctx: &mut PinCtx<'_>,
    rect: Rect,
    viewport: Rect,
    action: &mut PinAction,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    ui.painter().rect(
        rect,
        CornerRadius::same(palette.radius_lg),
        palette.titlebar,
        Stroke::new(1.0_f32, palette.line_2),
        StrokeKind::Inside,
    );
    ui.painter().hline(
        rect.x_range(),
        rect.top() + 0.5,
        Stroke::new(1.0_f32, with_alpha(palette.glass_highlight, 90)),
    );

    let inner = rect.shrink2(Vec2::new(TOOLBAR_PADDING, 6.0));
    if inner.width() <= 1.0 || inner.height() <= 1.0 {
        return;
    }
    let row_height = TOOLBAR_ROW_HEIGHT.min((inner.height() - TOOLBAR_GAP) / 2.0);
    if row_height < 16.0 {
        return;
    }
    let row1_rect = Rect::from_min_size(inner.min, Vec2::new(inner.width(), row_height));
    let row2_rect = Rect::from_min_size(
        egui::pos2(inner.left(), row1_rect.bottom() + TOOLBAR_GAP),
        Vec2::new(inner.width(), row_height),
    );

    let mut row1 = ui.new_child(
        UiBuilder::new()
            .max_rect(row1_rect)
            .layout(Layout::left_to_right(Align::Center)),
    );
    row1.spacing_mut().item_spacing.x = TOOLBAR_GAP;
    row1.set_clip_rect(rect);

    let icons = &mut *ctx.icons;
    let _ = icons.show(&mut row1, Icon::Pin, palette.primary_text, 14.0);
    row1.add(
        Label::new(
            RichText::new(pick(lang, "贴图", "Pin"))
                .font(display_or_default(ui.ctx(), 13.5))
                .color(palette.ink),
        )
        .truncate(),
    );
    row1.add_space(4.0);

    if tool_button(
        &mut row1,
        palette,
        pick(lang, "缩小", "Zoom out"),
        ButtonKind::Subtle,
    )
    .on_hover_text(pick(lang, "缩小 (-)", "Zoom out (-)"))
    .clicked()
        && state.set_zoom(state.zoom / ZOOM_STEP)
    {
        set_action(action, PinAction::ZoomTo(state.zoom));
    }
    row1.add(
        Label::new(
            RichText::new(format!(
                "{} {}%",
                pick(lang, "缩放", "Zoom"),
                zoom_percent(state.zoom)
            ))
            .font(FontId::new(11.5, FontFamily::Monospace))
            .color(palette.muted),
        )
        .truncate(),
    );
    if tool_button(
        &mut row1,
        palette,
        pick(lang, "放大", "Zoom in"),
        ButtonKind::Subtle,
    )
    .on_hover_text(pick(lang, "放大 (+)", "Zoom in (+)"))
    .clicked()
        && state.set_zoom(state.zoom * ZOOM_STEP)
    {
        set_action(action, PinAction::ZoomTo(state.zoom));
    }
    if tool_button(
        &mut row1,
        palette,
        pick(lang, "适应", "Fit"),
        ButtonKind::Subtle,
    )
    .on_hover_text(pick(
        lang,
        "适应窗口（双击或 0）",
        "Fit the window (double-click or 0)",
    ))
    .clicked()
    {
        state.reset_view(viewport.size());
        set_action(action, PinAction::ZoomTo(state.zoom));
    }
    if tool_button(&mut row1, palette, "100%", ButtonKind::Subtle)
        .on_hover_text(pick(lang, "实际像素（1）", "Actual pixels (1)"))
        .clicked()
    {
        state.set_zoom(1.0);
        state.pan = Vec2::ZERO;
        set_action(action, PinAction::ZoomTo(state.zoom));
    }
    if !state.long_capture
        && tool_button(
            &mut row1,
            palette,
            pick(lang, "旋转", "Rotate"),
            ButtonKind::Subtle,
        )
        .on_hover_text(pick(lang, "旋转 90°（R）", "Rotate 90° (R)"))
        .clicked()
    {
        state.rotation = normalize_rotation(state.rotation + 90);
        state.pan = Vec2::ZERO;
        set_action(action, PinAction::Rotate(state.rotation));
    }

    row1.with_layout(Layout::right_to_left(Align::Center), |ui| {
        let size_text = if state.width > 0 && state.height > 0 {
            format!("{} × {}", state.width, state.height)
        } else {
            "—".to_owned()
        };
        let source = source_label(lang, state.source.as_str());
        let response = ui.add(
            Label::new(
                RichText::new(size_text)
                    .font(FontId::new(11.5, FontFamily::Monospace))
                    .color(palette.muted),
            )
            .truncate(),
        );
        if let Some(source) = source {
            response.on_hover_text(source);
        }
    });

    let mut row2 = ui.new_child(
        UiBuilder::new()
            .max_rect(row2_rect)
            .layout(Layout::left_to_right(Align::Center)),
    );
    row2.spacing_mut().item_spacing.x = TOOLBAR_GAP;
    row2.set_clip_rect(rect);

    row2.add(
        Label::new(
            RichText::new(pick(lang, "不透明度", "Opacity"))
                .size(11.5)
                .color(palette.muted),
        )
        .truncate(),
    );
    let mut opacity = state.opacity;
    let slider = widgets::slider(
        &mut row2,
        palette,
        &mut opacity,
        MIN_OPACITY..=MAX_OPACITY,
        92.0,
    );
    let opacity_label = pick(lang, "不透明度", "Opacity");
    let slider_value = opacity.clamp(MIN_OPACITY, MAX_OPACITY);
    slider.widget_info(|| egui::WidgetInfo::slider(true, f64::from(slider_value), opacity_label));
    if slider.changed() {
        let value = opacity.clamp(MIN_OPACITY, MAX_OPACITY);
        if state.set_opacity(value) {
            set_action(action, PinAction::SetOpacity(state.opacity));
        }
    }
    row2.add(
        Label::new(
            RichText::new(format!(
                "{} {}%",
                opacity_label,
                zoom_percent(state.opacity)
            ))
            .size(11.5)
            .color(palette.muted),
        )
        .truncate(),
    );

    let click_through_label = pick(lang, "点击穿透", "Click-through");
    let active = state.click_through;
    let toggle = egui::Button::new(RichText::new(click_through_label).size(12.5).color(
        if active {
            palette.primary_text
        } else {
            palette.ink
        },
    ))
    .fill(if active {
        palette.primary_soft
    } else {
        palette.surface_3
    })
    .stroke(Stroke::new(
        1.0_f32,
        if active {
            palette.primary
        } else {
            palette.line_2
        },
    ))
    .corner_radius(CornerRadius::same(palette.radius_sm))
    .min_size(Vec2::new(0.0, TOOLBAR_ROW_HEIGHT));
    let toggle_response = row2.add(toggle);
    focus_ring(&row2, palette, &toggle_response);
    if toggle_response
        .on_hover_text(pick(
            lang,
            "开启后鼠标穿透窗口；由宿主执行，Esc 或全局快捷键退出",
            "Let the mouse pass through; the host applies it, Esc or the global shortcut exits",
        ))
        .clicked()
    {
        let enabled = !state.click_through;
        state.set_click_through(enabled);
        set_action(action, PinAction::ToggleClickThrough(enabled));
    }

    if tool_button_enabled(
        &mut row2,
        palette,
        pick(lang, "复制", "Copy"),
        ButtonKind::Default,
        payload.has_image(),
    )
    .on_hover_text(pick(
        lang,
        "复制原图（Ctrl+C）",
        "Copy the original (Ctrl+C)",
    ))
    .clicked()
    {
        set_action(action, PinAction::Copy);
    }
    if tool_button_enabled(
        &mut row2,
        palette,
        pick(lang, "保存", "Save"),
        ButtonKind::Default,
        payload.has_image(),
    )
    .on_hover_text(pick(
        lang,
        "保存原图（Ctrl+S）",
        "Save the original (Ctrl+S)",
    ))
    .clicked()
    {
        set_action(action, PinAction::Save);
    }
    if payload.annotate
        && tool_button_enabled(
            &mut row2,
            palette,
            pick(lang, "标注", "Annotate"),
            ButtonKind::Default,
            payload.has_image(),
        )
        .on_hover_text(pick(lang, "开始标注", "Start annotating"))
        .clicked()
    {
        set_action(action, PinAction::StartAnnotation);
    }
    if payload.ocr
        && tool_button_enabled(
            &mut row2,
            palette,
            pick(lang, "识别文字", "Recognize text"),
            ButtonKind::Default,
            payload.has_image(),
        )
        .on_hover_text(pick(
            lang,
            "识别图片中的文字（OCR）",
            "Recognize the text in the picture (OCR)",
        ))
        .clicked()
    {
        set_action(action, PinAction::RecognizeText);
    }
    if tool_button(
        &mut row2,
        palette,
        pick(lang, "关闭", "Close"),
        ButtonKind::Default,
    )
    .on_hover_text(pick(lang, "关闭（Esc）", "Close (Esc)"))
    .clicked()
    {
        set_action(action, PinAction::Close);
    }
}

fn tool_button(ui: &mut Ui, palette: &Palette, label: &str, kind: ButtonKind) -> egui::Response {
    let response = widgets::button(ui, palette, label, kind);
    focus_ring(ui, palette, &response);
    response
}

fn tool_button_enabled(
    ui: &mut Ui,
    palette: &Palette,
    label: &str,
    kind: ButtonKind,
    enabled: bool,
) -> egui::Response {
    let response = ui
        .add_enabled_ui(enabled, |ui| widgets::button(ui, palette, label, kind))
        .inner;
    focus_ring(ui, palette, &response);
    response
}

fn focus_ring(ui: &Ui, palette: &Palette, response: &egui::Response) {
    if response.has_focus() {
        ui.painter().rect_stroke(
            response.rect,
            CornerRadius::same(palette.radius_sm),
            Stroke::new(1.0_f32, palette.primary_text),
            StrokeKind::Inside,
        );
    }
}

fn click_through_badge(ui: &mut Ui, ctx: &PinCtx<'_>, viewport: Rect) {
    let palette = ctx.palette;
    let text = pick(ctx.lang, "点击穿透中", "Click-through active");
    let galley = ui.painter().layout_no_wrap(
        text.to_owned(),
        FontId::new(11.5, FontFamily::Proportional),
        palette.ink,
    );
    let size = galley.size() + Vec2::new(20.0, 12.0);
    let rect = Rect::from_min_size(
        egui::pos2(
            (viewport.right() - size.x - 10.0).max(viewport.left()),
            viewport.top() + 10.0,
        ),
        size,
    );
    ui.painter().rect(
        rect,
        CornerRadius::same(palette.radius),
        palette.titlebar,
        Stroke::new(1.0_f32, palette.line_2),
        StrokeKind::Inside,
    );
    ui.painter().circle_filled(
        egui::pos2(rect.left() + 10.0, rect.center().y),
        3.0,
        palette.warn,
    );
    ui.painter().galley(
        egui::pos2(rect.left() + 17.0, rect.center().y - galley.size().y / 2.0),
        galley,
        palette.ink,
    );
    let response = ui.interact(
        rect,
        ui.id().with("pin-click-through-badge"),
        Sense::hover(),
    );
    response.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Label, true, text));
}

/// Paint the read-only OCR text layer over the picture: translucent boxes with
/// the recognized text. The block corners are source-pixel coordinates and
/// [`PinState::source_rect_to_view`] applies the same zoom/pan/rotation the
/// picture mesh uses. Colours mirror the WebView `#pinOcrOverlay` block style.
fn ocr_overlay(ui: &Ui, state: &PinState, viewport: Rect) {
    if !state.ocr_visible || state.ocr_blocks.is_empty() {
        return;
    }
    for block in state.ocr_blocks() {
        let rect = state
            .source_rect_to_view(block.source_rect(), viewport)
            .intersect(viewport);
        if rect.width() < 1.0 || rect.height() < 1.0 {
            continue;
        }
        let painter = ui.painter().with_clip_rect(viewport);
        painter.rect_filled(
            rect,
            CornerRadius::same(2),
            Color32::from_rgba_unmultiplied(0xe9, 0xf3, 0xff, 235),
        );
        painter.rect_stroke(
            rect,
            CornerRadius::same(2),
            Stroke::new(1.0_f32, Color32::from_rgb(0x16, 0x86, 0xe5)),
            StrokeKind::Inside,
        );
        if rect.width() < 10.0 || rect.height() < 10.0 {
            continue;
        }
        let font_size = (rect.height() * 0.62).clamp(8.0, 22.0);
        let galley = painter.layout(
            block.text.clone(),
            FontId::new(font_size, FontFamily::Proportional),
            Color32::from_rgb(0x14, 0x36, 0x58),
            (rect.width() - 4.0).max(1.0),
        );
        painter.with_clip_rect(rect).galley(
            rect.left_top() + Vec2::new(2.0, 1.0),
            galley,
            Color32::from_rgb(0x14, 0x36, 0x58),
        );
    }
}

/// The recognition status badge: a small floating label near the bottom edge.
fn ocr_status_badge(ui: &Ui, ctx: &PinCtx<'_>, viewport: Rect, status: OcrStatus) {
    let palette = ctx.palette;
    let text = match status {
        OcrStatus::Recognizing => pick(ctx.lang, "正在识别文字…", "Recognizing text…"),
        OcrStatus::Translating => pick(ctx.lang, "正在翻译…", "Translating…"),
        OcrStatus::Empty => pick(ctx.lang, "未识别到文字", "No text found"),
        OcrStatus::Failed => pick(ctx.lang, "文字识别失败", "Text recognition failed"),
        OcrStatus::TranslationFailed => pick(ctx.lang, "翻译失败", "Translation failed"),
        OcrStatus::Idle => return,
    };
    let galley = ui.painter().layout_no_wrap(
        text.to_owned(),
        FontId::new(11.5, FontFamily::Proportional),
        palette.ink,
    );
    let size = galley.size() + Vec2::new(20.0, 12.0);
    let rect = Rect::from_min_size(
        egui::pos2(
            (viewport.center().x - size.x / 2.0).max(viewport.left() + 4.0),
            (viewport.bottom() - size.y - 16.0).max(viewport.top() + 4.0),
        ),
        size,
    );
    ui.painter().rect(
        rect,
        CornerRadius::same(palette.radius),
        palette.titlebar,
        Stroke::new(1.0_f32, palette.line_2),
        StrokeKind::Inside,
    );
    ui.painter().galley(
        egui::pos2(rect.left() + 10.0, rect.center().y - galley.size().y / 2.0),
        galley,
        palette.ink,
    );
    let response = ui.interact(rect, ui.id().with("pin-ocr-status-badge"), Sense::hover());
    response.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Label, true, text));
}

fn zoom_percent(zoom: f32) -> i32 {
    (zoom.clamp(MIN_ZOOM, MAX_ZOOM) * 100.0).round() as i32
}

fn source_label(lang: Language, source: &str) -> Option<&'static str> {
    match source {
        "capture" => Some(pick(lang, "来源：截图", "Source: capture")),
        "file" => Some(pick(lang, "来源：文件", "Source: file")),
        "clipboard" => Some(pick(lang, "来源：剪贴板", "Source: clipboard")),
        _ => None,
    }
}

fn display_or_default(ctx: &egui::Context, size: f32) -> FontId {
    let installed = ctx.fonts(|fonts| {
        fonts
            .families()
            .iter()
            .any(|family| matches!(family, FontFamily::Name(name) if name.as_ref() == "display"))
    });
    if installed {
        display_font(size)
    } else {
        FontId::new(size, FontFamily::Proportional)
    }
}

fn set_action(action: &mut PinAction, value: PinAction) {
    if *action == PinAction::None {
        *action = value;
    }
}
