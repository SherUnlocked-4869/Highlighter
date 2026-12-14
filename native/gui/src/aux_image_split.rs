//! Image split editor window for the native `--window image-split` process.
//!
//! The Electron host prepares one JSON payload before the window opens (the
//! image bytes are inlined as base64, the module never reads the file itself).
//! This module turns that payload into pixels and keeps the editing state for
//! one window: the split mode, the axis, the numeric parameters and the cut
//! lines. Anything that changes the outside world (opening a file, exporting the
//! blocks, closing the window) is returned as an [`ImageSplitAction`] for the
//! host to execute after the frame has finished.
//!
//! The rendering entry point is [`render`], independent of `AppState` and of the
//! auxiliary-window shell. The host only needs a [`ImageSplitCtx`]; this keeps
//! the page testable headlessly and mountable by any host that can supply the
//! palette, the language and the two caches.
//!
//! Geometry follows `shared/image-split.js`:
//!
//! * blocks use source-image half-open intervals `[x0, x1) x [y0, y1)`;
//! * a cut at `position p` separates pixels `p - 1` and `p`, so internal cuts
//!   always live in `1 ..= length - 1`;
//! * `vertical` means vertical cut lines (X coordinates, side-by-side blocks),
//!   `horizontal` means horizontal cut lines (Y coordinates, stacked blocks) and
//!   `grid` uses both axes.
//!
//! The smart mode has no OCR input in this native window yet, so it previews the
//! equal split and says so in the status rail. The equal and precise algorithms
//! are the same integer algorithms the WebView editor uses, including the
//! remainder-to-the-first-blocks rule and the per-step percent rounding.

use egui::{
    Align, Color32, CornerRadius, FontFamily, FontId, Label, Layout, Pos2, Rect, Response,
    RichText, Sense, Stroke, StrokeKind, TextWrapMode, Ui, UiBuilder, Vec2,
};

use crate::i18n::{pick, t, Language};
use crate::icons::{Icon, IconCache};
use crate::theme::{display_font, with_alpha, Palette, TITLEBAR_HEIGHT};
use crate::ui::images::ImageCache;
use crate::ui::widgets::{self, ButtonKind};

/// Maximum number of cut lines kept across both axes.
pub const MAX_SPLIT_LINES: usize = 100;
/// Maximum number of blocks per axis accepted from the payload and the UI.
pub const MAX_BLOCKS: u32 = 100;
/// Maximum source edge the editor accepts for its integer geometry.
pub const MAX_EDGE: u32 = 65_535;
/// A grid with 51 blocks per axis still fits the 100-line budget.
const MAX_GRID_BLOCKS: u32 = 51;
const HISTORY_LIMIT: usize = 50;
const SIDE_WIDTH: f32 = 288.0;
const STATUS_HEIGHT: f32 = 58.0;
const BUTTON_HEIGHT: f32 = 30.0;
const TEXTURE_MAX_SIDE: u32 = 2048;
const TEXTURE_KEY_PREFIX: &str = "image-split-source";

// ---------------------------------------------------------------------------
// Payload
// ---------------------------------------------------------------------------

/// One split-editor payload as prepared by the host.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImageSplitPayload {
    /// Decoded PNG/JPEG bytes. `None` when the payload has no usable image.
    pub image: Option<Vec<u8>>,
    /// Source width in pixels; `0` means the payload did not provide it.
    pub width: u32,
    /// Source height in pixels; `0` means the payload did not provide it.
    pub height: u32,
    /// `smart`, `equal` or `precise` (normalised to lowercase).
    pub mode: String,
    /// `vertical`, `horizontal` or `grid` (normalised to lowercase).
    pub axis: String,
    /// Requested blocks per axis; clamped to `1 ..= MAX_BLOCKS`.
    pub count: u32,
    /// Precise step in pixels; clamped to `1 ..= MAX_EDGE`.
    pub step: u32,
    /// Optional absolute cut positions (source pixels) for the primary axis.
    pub positions: Vec<u32>,
    /// OCR row boxes in source pixels, used by the "show text boxes" overlay and
    /// by the host's smart-cut protection.
    pub ocr_boxes: Vec<OcrBox>,
    /// A user-facing failure reported by the host, if any.
    pub error: Option<String>,
}

impl Default for ImageSplitPayload {
    fn default() -> Self {
        Self {
            image: None,
            width: 0,
            height: 0,
            mode: SplitMode::Smart.as_str().to_owned(),
            axis: SplitAxis::Vertical.as_str().to_owned(),
            count: 3,
            step: 300,
            positions: Vec::new(),
            ocr_boxes: Vec::new(),
            error: None,
        }
    }
}

impl ImageSplitPayload {
    /// Read the host payload shape. Unknown or wrongly typed fields fall back to
    /// their empty value; the whole window never fails because one field is odd.
    ///
    /// `filePath` is intentionally ignored: the host inlines the file content in
    /// `imageBase64` before opening the window, so this module performs no I/O.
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
        let mode = SplitMode::parse(
            json.get("mode")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("smart"),
        )
        .as_str()
        .to_owned();
        let axis = SplitAxis::parse(
            json.get("axis")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default(),
            width,
            height,
        )
        .as_str()
        .to_owned();
        let count = json
            .get("count")
            .and_then(serde_json::Value::as_u64)
            .map_or(3, |value| value.min(u64::from(MAX_BLOCKS)) as u32)
            .max(1);
        let step = json
            .get("step")
            .and_then(serde_json::Value::as_u64)
            .map_or(300, |value| value.min(u64::from(MAX_EDGE)) as u32)
            .max(1);
        let mut positions = Vec::new();
        if let Some(values) = json.get("positions").and_then(serde_json::Value::as_array) {
            for value in values.iter().take(MAX_SPLIT_LINES) {
                if let Some(position) = value.as_u64() {
                    let position = position.min(u64::from(u32::MAX)) as u32;
                    if position > 0 && !positions.contains(&position) {
                        positions.push(position);
                    }
                }
            }
            positions.sort_unstable();
        }
        let error = json
            .get("error")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|message| !message.is_empty())
            .map(ToOwned::to_owned);
        let mut ocr_boxes = Vec::new();
        if let Some(values) = json.get("ocrBoxes").and_then(serde_json::Value::as_array) {
            for value in values.iter().take(12000) {
                let x0 = value.get("x0").and_then(serde_json::Value::as_u64);
                let y0 = value.get("y0").and_then(serde_json::Value::as_u64);
                let x1 = value.get("x1").and_then(serde_json::Value::as_u64);
                let y1 = value.get("y1").and_then(serde_json::Value::as_u64);
                if let (Some(x0), Some(y0), Some(x1), Some(y1)) = (x0, y0, x1, y1) {
                    if x1 > x0 && y1 > y0 {
                        ocr_boxes.push(OcrBox {
                            x0: x0 as u32,
                            y0: y0 as u32,
                            x1: x1 as u32,
                            y1: y1 as u32,
                        });
                    }
                }
            }
        }
        Self {
            image,
            width,
            height,
            mode,
            axis,
            count,
            step,
            positions,
            ocr_boxes,
            error,
        }
    }

    /// Parse the JSON text read from the host's `--payload` file.
    pub fn from_json_text(text: &str) -> Result<Self, String> {
        let json: serde_json::Value = serde_json::from_str(text)
            .map_err(|error| format!("invalid image-split payload: {error}"))?;
        if !json.is_object() {
            return Err("image-split payload must be a JSON object".to_owned());
        }
        Ok(Self::parse(&json))
    }
}

fn dimension(json: &serde_json::Value, key: &str) -> u32 {
    json.get(key)
        .and_then(serde_json::Value::as_u64)
        .map_or(0, |value| value.min(u64::from(MAX_EDGE)) as u32)
}

// ---------------------------------------------------------------------------
// Modes, axes, units
// ---------------------------------------------------------------------------

/// One split mode. The enum keeps the payload/state strings typed.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SplitMode {
    #[default]
    Smart,
    Equal,
    Precise,
}

impl SplitMode {
    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "equal" | "even" => Self::Equal,
            "precise" | "step" => Self::Precise,
            _ => Self::Smart,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Smart => "smart",
            Self::Equal => "equal",
            Self::Precise => "precise",
        }
    }

    pub fn index(self) -> usize {
        match self {
            Self::Smart => 0,
            Self::Equal => 1,
            Self::Precise => 2,
        }
    }

    pub fn from_index(index: usize) -> Option<Self> {
        match index {
            0 => Some(Self::Smart),
            1 => Some(Self::Equal),
            2 => Some(Self::Precise),
            _ => None,
        }
    }

    pub fn label(self, lang: Language) -> &'static str {
        match self {
            Self::Smart => t(lang, "image-split.mode.smart"),
            Self::Equal => t(lang, "image-split.mode.equal"),
            Self::Precise => t(lang, "image-split.mode.precise"),
        }
    }
}

/// One split direction. `Grid` uses both cut axes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SplitAxis {
    #[default]
    Vertical,
    Horizontal,
    Grid,
}

impl SplitAxis {
    pub fn parse(value: &str, width: u32, height: u32) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "vertical" => Self::Vertical,
            "horizontal" => Self::Horizontal,
            "grid" => Self::Grid,
            _ if height > 0 && height > width.saturating_mul(6) / 5 => Self::Horizontal,
            _ => Self::Vertical,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Vertical => "vertical",
            Self::Horizontal => "horizontal",
            Self::Grid => "grid",
        }
    }

    pub fn label(self, lang: Language) -> &'static str {
        match self {
            Self::Vertical => t(lang, "image-split.axis.vertical-short"),
            Self::Horizontal => t(lang, "image-split.axis.horizontal-short"),
            Self::Grid => t(lang, "image-split.axis.grid-short"),
        }
    }

    pub fn tooltip(self, lang: Language) -> &'static str {
        match self {
            Self::Vertical => t(lang, "image-split.axis.vertical"),
            Self::Horizontal => t(lang, "image-split.axis.horizontal"),
            Self::Grid => t(lang, "image-split.axis.grid"),
        }
    }

    pub fn uses_vertical(self) -> bool {
        matches!(self, Self::Vertical | Self::Grid)
    }

    pub fn uses_horizontal(self) -> bool {
        matches!(self, Self::Horizontal | Self::Grid)
    }
}

/// Unit of the precise-mode step.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SplitUnit {
    #[default]
    Pixels,
    Percent,
}

impl SplitUnit {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pixels => "pixels",
            Self::Percent => "percent",
        }
    }

    pub fn label(self, lang: Language) -> &'static str {
        match self {
            Self::Pixels => t(lang, "image-split.params.unit-pixels"),
            Self::Percent => t(lang, "image-split.params.unit-percent"),
        }
    }
}

/// One absolute cut line returned to the host.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SplitLine {
    /// `vertical` or `horizontal`.
    pub axis: String,
    /// Absolute position in source pixels.
    pub at: u32,
}

/// One OCR text-row box in source pixel coordinates.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct OcrBox {
    pub x0: u32,
    pub y0: u32,
    pub x1: u32,
    pub y1: u32,
}

/// The side effect the host should perform after rendering.
///
/// `Undo`, `Redo` and `Reset` have already been applied to [`ImageSplitState`]
/// when they are returned; the variants tell the host to mirror the change in
/// its own controls or history log. `Export` carries the exact cut lines the
/// user saw, so the host can never export a layout that was not previewed.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum ImageSplitAction {
    #[default]
    None,
    /// Close the host window.
    Close,
    /// Ask the host to show its open-file dialog and reopen with a new payload.
    OpenFile,
    /// Write the blocks described by these absolute cut lines. Vertical lines
    /// come first, then horizontal ones, each ascending.
    Export(Vec<SplitLine>),
    /// Confirm the cut at this absolute source-pixel position.
    AdoptLine(u32),
    /// The state has already been restored to the previous snapshot.
    Undo,
    /// The state has already been restored to the next snapshot.
    Redo,
    /// The state has already recomputed the cuts from the current mode.
    Reset,
}

/// A user-facing validation failure stored by the editor.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SplitIssue {
    InvalidSize,
    NoSelection,
    OutOfRange,
    Duplicate,
    CrossesNeighbor,
    InvalidNumber,
}

impl SplitIssue {
    fn text(self, lang: Language, value: Option<u32>) -> String {
        let rendered = match self {
            Self::InvalidSize => t(lang, "image-split.error.invalid-size"),
            Self::NoSelection => pick(lang, "请先选择一条切线", "Select a cut line first"),
            Self::OutOfRange => t(lang, "image-split.error.out-of-range"),
            Self::InvalidNumber => {
                pick(lang, "请输入有效的切线坐标", "Enter a valid cut coordinate")
            }
            Self::Duplicate => t(lang, "image-split.error.duplicate-cut"),
            Self::CrossesNeighbor => t(lang, "image-split.error.crosses-neighbor"),
        };
        match value {
            Some(value) => rendered.replace("{value}", &value.to_string()),
            None => rendered.replace("{value}", ""),
        }
    }
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

/// Equal split: integer block sizes, remainder handed out in order to the FIRST
/// blocks (900/4 -> 225/225/225/225; 10/3 -> 4/3/3). Only internal cuts are
/// returned, so the outer image edges stay implicit. The result is sorted and
/// capped at [`MAX_SPLIT_LINES`].
pub fn equal_cuts(length: u32, count: u32) -> Vec<u32> {
    if length < 2 {
        return Vec::new();
    }
    let blocks = count.clamp(1, length);
    if blocks <= 1 {
        return Vec::new();
    }
    let base = length / blocks;
    let remainder = length % blocks;
    let mut cuts = Vec::with_capacity(((blocks - 1) as usize).min(MAX_SPLIT_LINES));
    let mut position = 0u32;
    for block in 0..blocks - 1 {
        position = position.saturating_add(base + if block < remainder { 1 } else { 0 });
        if position == 0 || position >= length {
            break;
        }
        cuts.push(position);
        if cuts.len() >= MAX_SPLIT_LINES {
            break;
        }
    }
    cuts
}

/// Precise split: a constant step in source pixels or in percent of the axis.
///
/// Percent steps are converted one by one against the original length and
/// rounded half up (matching `Math.round` for positive values), so 1001 px at
/// 25% gives 250/501/751 instead of the off-by-one drift a single scaled step
/// would produce. A final partial block is always kept; only internal cuts are
/// returned.
pub fn precise_cuts(length: u32, step: u32, unit: SplitUnit) -> Vec<u32> {
    if length < 2 {
        return Vec::new();
    }
    let mut cuts = Vec::new();
    match unit {
        SplitUnit::Percent => {
            let step = step.clamp(1, 100);
            let mut ordinal = 1u32;
            while ordinal.saturating_mul(step) < 100 {
                let numerator = u64::from(length) * u64::from(ordinal) * u64::from(step);
                let position = ((numerator + 50) / 100) as u32;
                if position >= length {
                    break;
                }
                if position >= 1 && cuts.last().copied() != Some(position) {
                    cuts.push(position);
                    if cuts.len() >= MAX_SPLIT_LINES {
                        break;
                    }
                }
                ordinal = ordinal.saturating_add(1);
                if ordinal > 10_000 {
                    break;
                }
            }
        }
        SplitUnit::Pixels => {
            let step = step.max(1);
            let mut position = step;
            while position < length {
                cuts.push(position);
                if cuts.len() >= MAX_SPLIT_LINES {
                    break;
                }
                let Some(next) = position.checked_add(step) else {
                    break;
                };
                if next <= position {
                    break;
                }
                position = next;
            }
        }
    }
    cuts
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct Cut {
    at: u32,
    manual: bool,
    confirmed: bool,
}

#[derive(Clone, Debug)]
struct Snapshot {
    mode: SplitMode,
    axis: SplitAxis,
    count: u32,
    step: u32,
    unit: SplitUnit,
    vertical: Vec<Cut>,
    horizontal: Vec<Cut>,
    selected: Option<(SplitAxis, usize)>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum ZoomMode {
    #[default]
    Fit,
    Actual,
}

#[derive(Clone, Copy, Debug)]
struct ViewLayout {
    canvas: Rect,
    image: Rect,
    scale: f32,
}

impl Default for ViewLayout {
    fn default() -> Self {
        let zero = Rect::from_min_max(Pos2::ZERO, Pos2::ZERO);
        Self {
            canvas: zero,
            image: zero,
            scale: 0.0,
        }
    }
}

/// Per-window editor state. The host keeps one value for the lifetime of the
/// image-split window; [`render`] only needs a mutable reference to it.
#[derive(Clone, Debug)]
pub struct ImageSplitState {
    initialized: bool,
    width: u32,
    height: u32,
    mode: SplitMode,
    axis: SplitAxis,
    count: u32,
    step: u32,
    unit: SplitUnit,
    vertical: Vec<Cut>,
    horizontal: Vec<Cut>,
    selected: Option<(SplitAxis, usize)>,
    position_input: String,
    show_boxes: bool,
    ocr_boxes: Vec<OcrBox>,
    zoom: ZoomMode,
    history: Vec<Snapshot>,
    future: Vec<Snapshot>,
    issue: Option<(SplitIssue, Option<u32>)>,
    canvas_size: Vec2,
    view: ViewLayout,
    source_signature: Option<(usize, u64)>,
    texture_key: String,
    decode_failed: bool,
}

impl Default for ImageSplitState {
    fn default() -> Self {
        Self {
            initialized: false,
            width: 1,
            height: 1,
            mode: SplitMode::Smart,
            axis: SplitAxis::Vertical,
            count: 3,
            step: 300,
            unit: SplitUnit::Pixels,
            vertical: Vec::new(),
            horizontal: Vec::new(),
            selected: None,
            position_input: String::new(),
            show_boxes: false,
            ocr_boxes: Vec::new(),
            zoom: ZoomMode::Fit,
            history: Vec::new(),
            future: Vec::new(),
            issue: None,
            canvas_size: Vec2::ZERO,
            view: ViewLayout::default(),
            source_signature: None,
            texture_key: format!("{TEXTURE_KEY_PREFIX}-empty"),
            decode_failed: false,
        }
    }
}

impl ImageSplitState {
    /// Create a state already initialised from `payload`.
    pub fn new(payload: &ImageSplitPayload) -> Self {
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

    pub fn mode(&self) -> SplitMode {
        self.mode
    }

    pub fn axis(&self) -> SplitAxis {
        self.axis
    }

    pub fn count(&self) -> u32 {
        self.count
    }

    pub fn step(&self) -> u32 {
        self.step
    }

    pub fn unit(&self) -> SplitUnit {
        self.unit
    }

    pub fn show_boxes(&self) -> bool {
        self.show_boxes
    }

    pub fn canvas_size(&self) -> Vec2 {
        self.canvas_size
    }

    /// The rectangle the source image occupied during the last frame.
    pub fn image_rect(&self) -> Rect {
        self.view.image
    }

    /// The zoom factor used by the last frame (source pixels to points).
    pub fn view_scale(&self) -> f32 {
        self.view.scale
    }

    pub fn can_undo(&self) -> bool {
        !self.history.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.future.is_empty()
    }

    pub fn issue(&self) -> Option<SplitIssue> {
        self.issue.map(|(issue, _)| issue)
    }

    /// Every cut line in drawing/export order: vertical first, then horizontal,
    /// each ascending. The vector is capped at [`MAX_SPLIT_LINES`].
    pub fn lines(&self) -> Vec<SplitLine> {
        let mut lines = Vec::with_capacity(self.vertical.len() + self.horizontal.len());
        for cut in &self.vertical {
            lines.push(SplitLine {
                axis: SplitAxis::Vertical.as_str().to_owned(),
                at: cut.at,
            });
        }
        for cut in &self.horizontal {
            lines.push(SplitLine {
                axis: SplitAxis::Horizontal.as_str().to_owned(),
                at: cut.at,
            });
        }
        lines
    }

    /// The blocks the host will export when the user presses the primary
    /// button. Cut lines are the authoritative layout; no block is projected
    /// past an unconfirmed smart suggestion (this native port has none yet).
    pub fn export_plan(&self) -> Vec<SplitLine> {
        self.lines()
    }

    /// Vertical blocks times horizontal blocks, at least one.
    pub fn block_count(&self) -> u64 {
        (self.vertical.len() as u64 + 1) * (self.horizontal.len() as u64 + 1)
    }

    pub fn selected_line(&self) -> Option<SplitLine> {
        let (axis, index) = self.selected?;
        let cut = self.cuts(axis).get(index)?;
        Some(SplitLine {
            axis: axis.as_str().to_owned(),
            at: cut.at,
        })
    }

    /// Current text of the cut-coordinate field.
    pub fn position_input(&self) -> &str {
        &self.position_input
    }

    pub fn set_position_input(&mut self, value: &str) {
        self.position_input = value.to_owned();
    }

    pub fn set_mode(&mut self, mode: SplitMode) -> bool {
        if mode == self.mode {
            return false;
        }
        self.push_history();
        self.mode = mode;
        self.selected = None;
        self.position_input.clear();
        self.recompute();
        true
    }

    pub fn set_axis(&mut self, axis: SplitAxis) -> bool {
        if axis == self.axis {
            return false;
        }
        self.push_history();
        self.axis = axis;
        self.selected = None;
        self.position_input.clear();
        self.recompute();
        true
    }

    pub fn set_count(&mut self, count: u32) -> bool {
        let count = count.clamp(1, MAX_BLOCKS);
        if count == self.count {
            return false;
        }
        self.push_history();
        self.count = count;
        self.recompute();
        true
    }

    pub fn set_step(&mut self, step: u32) -> bool {
        let maximum = if self.unit == SplitUnit::Percent {
            100
        } else {
            MAX_EDGE
        };
        let step = step.clamp(1, maximum);
        if step == self.step {
            return false;
        }
        self.push_history();
        self.step = step;
        self.recompute();
        true
    }

    pub fn set_unit(&mut self, unit: SplitUnit) -> bool {
        if unit == self.unit {
            return false;
        }
        self.push_history();
        self.unit = unit;
        if unit == SplitUnit::Percent {
            self.step = self.step.clamp(1, 100);
        }
        self.recompute();
        true
    }

    pub fn toggle_text_boxes(&mut self) -> bool {
        self.show_boxes = !self.show_boxes;
        self.show_boxes
    }

    /// Replace the OCR overlay boxes. The host fetches them on demand; they are
    /// never persisted and never touch the cut history.
    pub fn apply_ocr_boxes(&mut self, boxes: &[OcrBox]) {
        self.ocr_boxes = boxes
            .iter()
            .copied()
            .filter(|item| item.x1 > item.x0 && item.y1 > item.y0)
            .take(12000)
            .collect();
        if !self.ocr_boxes.is_empty() {
            self.show_boxes = true;
        }
    }

    pub fn ocr_box_count(&self) -> usize {
        self.ocr_boxes.len()
    }

    pub fn set_fit(&mut self) {
        self.zoom = ZoomMode::Fit;
    }

    pub fn set_actual_size(&mut self) {
        self.zoom = ZoomMode::Actual;
    }

    pub fn undo(&mut self) -> bool {
        let Some(snapshot) = self.history.pop() else {
            return false;
        };
        let current = self.snapshot();
        self.push_future(current);
        self.restore(snapshot);
        true
    }

    pub fn redo(&mut self) -> bool {
        let Some(snapshot) = self.future.pop() else {
            return false;
        };
        let current = self.snapshot();
        self.history.push(current);
        if self.history.len() > HISTORY_LIMIT {
            self.history.remove(0);
        }
        self.restore(snapshot);
        true
    }

    /// Drop hand adjustments and recompute the cuts from the current mode and
    /// parameters.
    pub fn reset(&mut self) -> bool {
        self.push_history();
        self.selected = None;
        self.position_input.clear();
        self.recompute();
        self.issue = None;
        true
    }

    pub fn restore_equal(&mut self) -> bool {
        if self.mode == SplitMode::Equal && !self.has_manual_cuts() {
            return false;
        }
        self.push_history();
        self.mode = SplitMode::Equal;
        self.selected = None;
        self.position_input.clear();
        self.recompute();
        true
    }

    /// Replace the primary axis cuts with positions computed by the host's smart
    /// profile search. Used when the host answers [`ImageSplitAction`] with
    /// `image-split.smart-cuts`.
    pub fn apply_smart_positions(&mut self, positions: &[u32]) -> bool {
        if !self.initialized {
            return false;
        }
        let axis = self.primary_axis();
        let length = self.axis_length(axis);
        if length < 2 || positions.is_empty() {
            return false;
        }
        let mut values = positions
            .iter()
            .copied()
            .filter(|at| *at > 0 && *at < length)
            .collect::<Vec<_>>();
        values.sort_unstable();
        values.dedup();
        values.truncate(MAX_SPLIT_LINES);
        if values.is_empty() {
            return false;
        }
        self.push_history();
        self.mode = SplitMode::Smart;
        *self.cuts_mut(axis) = cut_list(values);
        self.selected = None;
        self.issue = None;
        self.fix_selection();
        true
    }

    pub fn has_manual_cuts(&self) -> bool {
        self.vertical
            .iter()
            .chain(self.horizontal.iter())
            .any(|cut| cut.manual)
    }

    /// Select a cut that already exists. Returns `false` for an invalid index.
    pub fn select_cut(&mut self, axis: SplitAxis, index: usize) -> bool {
        let axis = if axis == SplitAxis::Grid {
            SplitAxis::Vertical
        } else {
            axis
        };
        let Some(cut) = self.cuts(axis).get(index) else {
            return false;
        };
        let at = cut.at;
        self.selected = Some((axis, index));
        self.position_input = at.to_string();
        self.issue = None;
        true
    }

    /// Insert a manual cut on the editor's primary axis. Used by canvas clicks
    /// and exposed so the host can add a line without synthesising pointer
    /// events.
    pub fn add_manual_line(&mut self, at: u32) -> bool {
        let axis = if self.axis == SplitAxis::Horizontal {
            SplitAxis::Horizontal
        } else {
            SplitAxis::Vertical
        };
        self.add_manual_cut(axis, at)
    }

    /// Replace the selected cut with an absolute source-pixel position.
    pub fn apply_position(&mut self, at: u32) -> bool {
        let Some((axis, index)) = self.selected else {
            self.issue = Some((SplitIssue::NoSelection, None));
            return false;
        };
        let length = self.axis_length(axis);
        if length < 2 || at < 1 || at >= length {
            self.issue = Some((SplitIssue::OutOfRange, Some(at)));
            return false;
        }
        let previous = if index > 0 {
            self.cuts(axis)[index - 1].at
        } else {
            0
        };
        let next = self.cuts(axis).get(index + 1).map_or(length, |cut| cut.at);
        if self
            .cuts(axis)
            .iter()
            .enumerate()
            .any(|(other, cut)| other != index && cut.at == at)
        {
            self.issue = Some((SplitIssue::Duplicate, Some(at)));
            return false;
        }
        if at <= previous || at >= next {
            self.issue = Some((SplitIssue::CrossesNeighbor, Some(at)));
            return false;
        }
        if self.cuts(axis)[index].at == at {
            self.position_input = at.to_string();
            self.issue = None;
            return true;
        }
        self.push_history();
        let cut = &mut self.cuts_mut(axis)[index];
        cut.at = at;
        cut.manual = true;
        cut.confirmed = true;
        self.position_input = at.to_string();
        self.issue = None;
        true
    }

    /// Parse [`Self::position_input`] and apply it.
    pub fn apply_position_input(&mut self) -> bool {
        let text = self.position_input.trim().to_owned();
        match text.parse::<u32>() {
            Ok(position) => self.apply_position(position),
            Err(_) => {
                self.issue = Some((SplitIssue::InvalidNumber, None));
                false
            }
        }
    }

    fn primary_axis(&self) -> SplitAxis {
        if self.axis == SplitAxis::Horizontal {
            SplitAxis::Horizontal
        } else {
            SplitAxis::Vertical
        }
    }

    fn axis_length(&self, axis: SplitAxis) -> u32 {
        match axis {
            SplitAxis::Vertical => self.width.max(1),
            SplitAxis::Horizontal => self.height.max(1),
            SplitAxis::Grid => self.width.max(1),
        }
    }

    fn cuts(&self, axis: SplitAxis) -> &[Cut] {
        match axis {
            SplitAxis::Vertical | SplitAxis::Grid => &self.vertical,
            SplitAxis::Horizontal => &self.horizontal,
        }
    }

    fn cuts_mut(&mut self, axis: SplitAxis) -> &mut Vec<Cut> {
        match axis {
            SplitAxis::Vertical | SplitAxis::Grid => &mut self.vertical,
            SplitAxis::Horizontal => &mut self.horizontal,
        }
    }

    fn add_manual_cut(&mut self, axis: SplitAxis, at: u32) -> bool {
        let axis = if axis == SplitAxis::Grid {
            SplitAxis::Vertical
        } else {
            axis
        };
        let length = self.axis_length(axis);
        if length < 2 {
            self.issue = Some((SplitIssue::InvalidSize, None));
            return false;
        }
        let at = at.clamp(1, length - 1);
        if self.cuts(axis).iter().any(|cut| cut.at == at) {
            if let Some(index) = self.cuts(axis).iter().position(|cut| cut.at == at) {
                self.select_cut(axis, index);
            }
            return false;
        }
        if self.vertical.len() + self.horizontal.len() >= MAX_SPLIT_LINES {
            self.issue = Some((SplitIssue::OutOfRange, Some(at)));
            return false;
        }
        self.push_history();
        let cuts = self.cuts_mut(axis);
        cuts.push(Cut {
            at,
            manual: true,
            confirmed: true,
        });
        cuts.sort_by_key(|cut| cut.at);
        let index = cuts.iter().position(|cut| cut.at == at).unwrap_or(0);
        self.selected = Some((axis, index));
        self.position_input = at.to_string();
        self.issue = None;
        true
    }

    fn sync_payload(&mut self, payload: &ImageSplitPayload) {
        let signature = payload
            .image
            .as_deref()
            .map(|bytes| (bytes.len(), image_signature(bytes)));
        let dimensions_changed = self.width != payload.width || self.height != payload.height;
        if self.initialized && !dimensions_changed && self.source_signature == signature {
            return;
        }
        self.initialized = true;
        self.width = payload.width;
        self.height = payload.height;
        self.source_signature = signature;
        self.texture_key = match signature {
            Some((length, hash)) => format!("{TEXTURE_KEY_PREFIX}-{length}-{hash:016x}"),
            None => format!("{TEXTURE_KEY_PREFIX}-empty"),
        };
        self.mode = SplitMode::parse(&payload.mode);
        self.axis = SplitAxis::parse(&payload.axis, payload.width, payload.height);
        self.count = payload.count.clamp(1, MAX_BLOCKS);
        self.step = payload.step.clamp(1, MAX_EDGE);
        self.unit = SplitUnit::Pixels;
        self.vertical.clear();
        self.horizontal.clear();
        self.selected = None;
        self.position_input.clear();
        self.show_boxes = false;
        self.ocr_boxes.clear();
        self.zoom = ZoomMode::Fit;
        self.history.clear();
        self.future.clear();
        self.issue = None;
        self.decode_failed = false;
        if payload.positions.is_empty() {
            self.recompute();
        } else {
            self.seed_positions(&payload.positions);
        }
    }

    fn seed_positions(&mut self, positions: &[u32]) {
        let axis = self.primary_axis();
        let length = self.axis_length(axis);
        if length < 2 {
            self.recompute();
            return;
        }
        let primary_limit = if self.axis == SplitAxis::Grid {
            MAX_SPLIT_LINES / 2
        } else {
            MAX_SPLIT_LINES
        };
        let mut cuts = Vec::new();
        for &position in positions {
            if position == 0 || position >= length {
                continue;
            }
            if cuts.last().copied() == Some(position) {
                continue;
            }
            cuts.push(position);
            if cuts.len() >= primary_limit {
                break;
            }
        }
        cuts.sort_unstable();
        cuts.dedup();
        self.cuts_mut(axis).clear();
        for at in cuts {
            self.cuts_mut(axis).push(Cut {
                at,
                manual: true,
                confirmed: true,
            });
        }
        if self.axis == SplitAxis::Grid {
            let other = if axis == SplitAxis::Vertical {
                SplitAxis::Horizontal
            } else {
                SplitAxis::Vertical
            };
            let length = self.axis_length(other);
            let cuts = equal_cuts(length, self.count.min(MAX_GRID_BLOCKS));
            self.cuts_mut(other).clear();
            for at in cuts {
                self.cuts_mut(other).push(Cut {
                    at,
                    manual: false,
                    confirmed: true,
                });
            }
            let total = self.vertical.len() + self.horizontal.len();
            if total > MAX_SPLIT_LINES {
                let excess = total - MAX_SPLIT_LINES;
                let horizontal_len = self.horizontal.len();
                self.horizontal
                    .truncate(horizontal_len.saturating_sub(excess));
            }
        }
        self.fix_selection();
    }

    fn recompute(&mut self) {
        self.issue = None;
        let per_axis_limit = if self.axis == SplitAxis::Grid {
            MAX_SPLIT_LINES / 2
        } else {
            MAX_SPLIT_LINES
        };
        let mut vertical = if self.axis.uses_vertical() {
            self.compute_axis(SplitAxis::Vertical)
        } else {
            Vec::new()
        };
        let mut horizontal = if self.axis.uses_horizontal() {
            self.compute_axis(SplitAxis::Horizontal)
        } else {
            Vec::new()
        };
        vertical.truncate(per_axis_limit);
        horizontal.truncate(per_axis_limit);
        self.vertical = cut_list(vertical);
        self.horizontal = cut_list(horizontal);
        self.fix_selection();
    }

    fn compute_axis(&self, axis: SplitAxis) -> Vec<u32> {
        let length = self.axis_length(axis);
        if length < 2 {
            return Vec::new();
        }
        match self.mode {
            SplitMode::Smart | SplitMode::Equal => {
                let count = if self.axis == SplitAxis::Grid {
                    self.count.min(MAX_GRID_BLOCKS)
                } else {
                    self.count
                };
                equal_cuts(length, count)
            }
            SplitMode::Precise => precise_cuts(length, self.step, self.unit),
        }
    }

    fn fix_selection(&mut self) {
        match self.selected {
            Some((axis, index)) if index < self.cuts(axis).len() => {
                self.position_input = self.cuts(axis)[index].at.to_string();
            }
            _ => {
                self.selected = None;
                self.position_input.clear();
            }
        }
    }

    fn snapshot(&self) -> Snapshot {
        Snapshot {
            mode: self.mode,
            axis: self.axis,
            count: self.count,
            step: self.step,
            unit: self.unit,
            vertical: self.vertical.clone(),
            horizontal: self.horizontal.clone(),
            selected: self.selected,
        }
    }

    fn restore(&mut self, snapshot: Snapshot) {
        self.mode = snapshot.mode;
        self.axis = snapshot.axis;
        self.count = snapshot.count;
        self.step = snapshot.step;
        self.unit = snapshot.unit;
        self.vertical = snapshot.vertical;
        self.horizontal = snapshot.horizontal;
        self.selected = snapshot.selected;
        self.issue = None;
        self.fix_selection();
    }

    fn push_history(&mut self) {
        let snapshot = self.snapshot();
        self.history.push(snapshot);
        if self.history.len() > HISTORY_LIMIT {
            self.history.remove(0);
        }
        self.future.clear();
    }

    fn push_future(&mut self, snapshot: Snapshot) {
        self.future.push(snapshot);
        if self.future.len() > HISTORY_LIMIT {
            self.future.remove(0);
        }
    }
}

fn cut_list(positions: Vec<u32>) -> Vec<Cut> {
    positions
        .into_iter()
        .map(|at| Cut {
            at,
            manual: false,
            confirmed: true,
        })
        .collect()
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
// Context and render entry point
// ---------------------------------------------------------------------------

/// Borrowed host services needed by [`render`].
pub struct ImageSplitCtx<'a> {
    pub palette: &'a Palette,
    pub lang: Language,
    pub icons: &'a mut IconCache,
    pub images: &'a mut ImageCache,
}

/// Draw one frame of the image-split editor.
///
/// The UI fills the whole available rectangle of `ui`; the host only needs to
/// place it inside its window (a `CentralPanel` or a bare `Ui` both work).
pub fn render(
    ui: &mut Ui,
    payload: &ImageSplitPayload,
    state: &mut ImageSplitState,
    ctx: &mut ImageSplitCtx<'_>,
) -> ImageSplitAction {
    state.sync_payload(payload);
    let mut action = ImageSplitAction::None;
    ui.spacing_mut().item_spacing = Vec2::ZERO;
    ui.painter()
        .rect_filled(ui.max_rect(), CornerRadius::same(0), ctx.palette.bg);

    if ui.input(|input| input.key_pressed(egui::Key::Escape)) {
        action = ImageSplitAction::Close;
    }

    title_bar(ui, payload, state, ctx, &mut action);

    let status_height = STATUS_HEIGHT.min(ui.available_height().max(0.0));
    let body_height = (ui.available_height() - status_height).max(0.0);
    let width = ui.available_width();
    let (body_rect, _) = ui.allocate_exact_size(Vec2::new(width, body_height), Sense::hover());
    if body_rect.width() > 2.0 && body_rect.height() > 2.0 {
        let side_width = SIDE_WIDTH
            .min((body_rect.width() * 0.42).max(240.0))
            .min(body_rect.width() - 80.0);
        let canvas_rect = Rect::from_min_max(
            body_rect.min,
            egui::pos2(body_rect.right() - side_width, body_rect.bottom()),
        );
        let side_rect = Rect::from_min_max(
            egui::pos2(body_rect.right() - side_width, body_rect.top()),
            body_rect.max,
        );
        let mut canvas_ui = ui.new_child(
            UiBuilder::new()
                .max_rect(canvas_rect)
                .layout(Layout::top_down(Align::Min)),
        );
        canvas_ui.spacing_mut().item_spacing = Vec2::ZERO;
        canvas_area(&mut canvas_ui, payload, state, ctx);
        let mut side_ui = ui.new_child(
            UiBuilder::new()
                .max_rect(side_rect)
                .layout(Layout::top_down(Align::Min)),
        );
        side_ui.spacing_mut().item_spacing = Vec2::ZERO;
        side_panel(&mut side_ui, payload, state, ctx, &mut action);
    }

    status_bar(ui, payload, state, ctx, &mut action);
    action
}

fn action_is_free(action: &ImageSplitAction) -> bool {
    *action == ImageSplitAction::None
}

// ---------------------------------------------------------------------------
// Title bar
// ---------------------------------------------------------------------------

fn title_bar(
    ui: &mut Ui,
    payload: &ImageSplitPayload,
    state: &mut ImageSplitState,
    ctx: &mut ImageSplitCtx<'_>,
    action: &mut ImageSplitAction,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let width = ui.available_width();
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, TITLEBAR_HEIGHT), Sense::hover());
    if rect.width() <= 1.0 {
        return;
    }
    let painter = ui.painter();
    painter.rect_filled(rect, CornerRadius::same(0), palette.titlebar);
    painter.hline(
        rect.x_range(),
        rect.bottom() - 0.5,
        Stroke::new(1.0_f32, palette.line),
    );

    let actions_width = 336.0_f32.min(rect.width() * 0.46);
    let modes_width = 204.0_f32.min((rect.width() * 0.24).max(150.0));
    let modes_x =
        (rect.right() - 12.0 - actions_width - 12.0 - modes_width).max(rect.left() + 96.0);
    let brand_right = (modes_x - 10.0).max(rect.left() + 40.0);
    let brand_rect = Rect::from_min_max(
        egui::pos2(rect.left() + 16.0, rect.top()),
        egui::pos2(brand_right, rect.bottom()),
    );
    let mut brand = ui.new_child(
        UiBuilder::new()
            .max_rect(brand_rect)
            .layout(Layout::left_to_right(Align::Center)),
    );
    brand.spacing_mut().item_spacing.x = 10.0;
    brand.label(
        RichText::new(pick(lang, "拆分图片", "Split image"))
            .font(display_or_default(ui.ctx(), 16.0))
            .color(palette.ink),
    );
    let dimensions = if payload.width > 0 && payload.height > 0 {
        format!("{} × {}", payload.width, payload.height)
    } else {
        "—".to_owned()
    };
    let dimensions_color = if payload.error.is_some() || payload.width == 0 || payload.height == 0 {
        palette.danger
    } else {
        palette.muted
    };
    brand.add(
        Label::new(
            RichText::new(dimensions)
                .font(FontId::new(12.0, FontFamily::Monospace))
                .color(dimensions_color),
        )
        .truncate(),
    );

    let modes_rect = Rect::from_min_size(
        egui::pos2(modes_x, rect.top() + (TITLEBAR_HEIGHT - 34.0) / 2.0),
        Vec2::new(modes_width, 34.0),
    );
    if modes_rect.right() < rect.right() - 8.0 {
        let mut modes_ui = ui.new_child(
            UiBuilder::new()
                .max_rect(modes_rect)
                .layout(Layout::left_to_right(Align::Center)),
        );
        modes_ui.spacing_mut().item_spacing.x = 0.0;
        let mut selected = state.mode.index();
        let labels = [
            SplitMode::Smart.label(lang),
            SplitMode::Equal.label(lang),
            SplitMode::Precise.label(lang),
        ];
        if widgets::tabs(&mut modes_ui, palette, &labels, &mut selected) {
            if let Some(mode) = SplitMode::from_index(selected) {
                state.set_mode(mode);
            }
        }
    }

    let actions_rect = Rect::from_min_max(
        egui::pos2(rect.right() - actions_width - 12.0, rect.top()),
        egui::pos2(rect.right() - 12.0, rect.bottom()),
    );
    let mut actions = ui.new_child(
        UiBuilder::new()
            .max_rect(actions_rect)
            .layout(Layout::right_to_left(Align::Center)),
    );
    actions.spacing_mut().item_spacing.x = 6.0;

    let close = widgets::button(
        &mut actions,
        palette,
        pick(lang, "关闭", "Close"),
        ButtonKind::Default,
    )
    .on_hover_text(t(lang, "image-split.header.close"));
    if close.clicked() && action_is_free(action) {
        *action = ImageSplitAction::Close;
    }
    if widgets::button(
        &mut actions,
        palette,
        t(lang, "image-split.action.actual-size"),
        ButtonKind::Default,
    )
    .clicked()
    {
        state.set_actual_size();
    }
    if widgets::button(
        &mut actions,
        palette,
        t(lang, "image-split.action.fit"),
        ButtonKind::Default,
    )
    .clicked()
    {
        state.set_fit();
    }
    if widgets::button(
        &mut actions,
        palette,
        t(lang, "image-split.action.open"),
        ButtonKind::Default,
    )
    .clicked()
        && action_is_free(action)
    {
        *action = ImageSplitAction::OpenFile;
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

// ---------------------------------------------------------------------------
// Canvas
// ---------------------------------------------------------------------------

fn canvas_area(
    ui: &mut Ui,
    payload: &ImageSplitPayload,
    state: &mut ImageSplitState,
    ctx: &mut ImageSplitCtx<'_>,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let area = ui.max_rect();
    let painter = ui.painter();
    painter.rect_filled(area, CornerRadius::same(0), palette.bg);
    let card = area.shrink2(Vec2::new(16.0, 12.0));
    if card.width() <= 4.0 || card.height() <= 4.0 {
        state.canvas_size = Vec2::ZERO;
        return;
    }
    painter.rect(
        card,
        CornerRadius::same(palette.radius_lg),
        palette.surface_2,
        Stroke::new(1.0_f32, palette.line),
        StrokeKind::Inside,
    );
    let viewport = card.shrink(12.0);
    if viewport.width() <= 8.0 || viewport.height() <= 8.0 {
        state.canvas_size = Vec2::ZERO;
        return;
    }
    state.canvas_size = viewport.size();

    let Some(bytes) = payload.image.as_deref().filter(|bytes| !bytes.is_empty()) else {
        state.view = ViewLayout {
            canvas: viewport,
            ..ViewLayout::default()
        };
        canvas_placeholder(
            ui,
            ctx,
            viewport,
            Icon::Image,
            t(lang, "image-split.empty.no-image"),
            pick(
                lang,
                "点击工具栏的“打开 PNG”选择图片。",
                "Choose an image with “Open PNG” in the toolbar.",
            ),
            palette.muted,
        );
        return;
    };

    if let Some(error) = payload
        .error
        .as_deref()
        .map(str::trim)
        .filter(|message| !message.is_empty())
    {
        state.view = ViewLayout {
            canvas: viewport,
            ..ViewLayout::default()
        };
        canvas_placeholder(
            ui,
            ctx,
            viewport,
            Icon::Info,
            pick(lang, "无法打开图片", "Cannot open the image"),
            error,
            palette.danger,
        );
        return;
    }

    if payload.width < 2 || payload.height < 2 {
        state.view = ViewLayout {
            canvas: viewport,
            ..ViewLayout::default()
        };
        canvas_placeholder(
            ui,
            ctx,
            viewport,
            Icon::Info,
            t(lang, "image-split.error.invalid-size"),
            pick(
                lang,
                "图片尺寸必须至少为 2×2 像素。",
                "The source image must be at least 2×2 pixels.",
            ),
            palette.danger,
        );
        return;
    }

    if state.decode_failed {
        state.view = ViewLayout {
            canvas: viewport,
            ..ViewLayout::default()
        };
        canvas_placeholder(
            ui,
            ctx,
            viewport,
            Icon::Info,
            t(lang, "image-split.error.decode-failed"),
            pick(
                lang,
                "宿主提供的图片内容无法解码。",
                "The image bytes provided by the host could not be decoded.",
            ),
            palette.danger,
        );
        return;
    }

    let key = state.texture_key.clone();
    let texture = ctx
        .images
        .texture_bytes(ui.ctx(), &key, bytes, TEXTURE_MAX_SIDE);
    let Some(texture) = texture else {
        state.decode_failed = true;
        state.view = ViewLayout {
            canvas: viewport,
            ..ViewLayout::default()
        };
        canvas_placeholder(
            ui,
            ctx,
            viewport,
            Icon::Info,
            t(lang, "image-split.error.decode-failed"),
            pick(
                lang,
                "宿主提供的图片内容无法解码。",
                "The image bytes provided by the host could not be decoded.",
            ),
            palette.danger,
        );
        return;
    };
    state.decode_failed = false;

    let scale = match state.zoom {
        ZoomMode::Actual => 1.0,
        ZoomMode::Fit => {
            let available = (viewport.size() - Vec2::splat(24.0)).max(Vec2::splat(1.0));
            (available.x / payload.width as f32)
                .min(available.y / payload.height as f32)
                .max(0.001)
        }
    };
    let image_size = Vec2::new(payload.width as f32, payload.height as f32) * scale;
    let image_rect = Rect::from_center_size(viewport.center(), image_size);
    state.view = ViewLayout {
        canvas: viewport,
        image: image_rect,
        scale,
    };

    let response = ui.interact(viewport, ui.id().with("image-split-canvas"), Sense::click());
    if response.clicked() {
        if let Some(position) = response.interact_pointer_pos() {
            handle_canvas_click(state, position, image_rect, scale);
        }
    }
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::Crosshair);
    }
    let enabled = ui.is_enabled();
    response.widget_info(|| {
        egui::WidgetInfo::labeled(
            egui::WidgetType::Image,
            enabled,
            pick(lang, "拆分预览", "Split preview"),
        )
    });

    let painter = ui
        .painter()
        .with_clip_rect(viewport.intersect(ui.clip_rect()));
    painter.image(
        texture.id(),
        image_rect,
        Rect::from_min_max(Pos2::ZERO, egui::pos2(1.0, 1.0)),
        // A white tint multiplies the texture by 1.0; it is not a theme colour.
        Color32::WHITE,
    );
    painter.rect_stroke(
        image_rect,
        CornerRadius::same(palette.radius_sm),
        Stroke::new(1.0_f32, palette.line_2),
        StrokeKind::Inside,
    );
    draw_cuts(&painter, state, palette);
    if state.show_boxes {
        if state.ocr_boxes.is_empty() {
            draw_boxes_note(&painter, state, palette, lang);
        } else {
            draw_ocr_boxes(&painter, state, palette);
        }
    }
}

fn handle_canvas_click(state: &mut ImageSplitState, pointer: Pos2, image: Rect, scale: f32) {
    if scale <= 0.0 || !image.is_positive() {
        return;
    }
    let mut nearest: Option<(SplitAxis, usize, f32)> = None;
    for axis in [SplitAxis::Vertical, SplitAxis::Horizontal] {
        if (axis == SplitAxis::Vertical && !state.axis.uses_vertical())
            || (axis == SplitAxis::Horizontal && !state.axis.uses_horizontal())
        {
            continue;
        }
        for (index, cut) in state.cuts(axis).iter().enumerate() {
            let (within, distance) = if axis == SplitAxis::Vertical {
                let screen = image.left() + cut.at as f32 * scale;
                (
                    pointer.y >= image.top() - 8.0 && pointer.y <= image.bottom() + 8.0,
                    (pointer.x - screen).abs(),
                )
            } else {
                let screen = image.top() + cut.at as f32 * scale;
                (
                    pointer.x >= image.left() - 8.0 && pointer.x <= image.right() + 8.0,
                    (pointer.y - screen).abs(),
                )
            };
            if within && distance <= 10.0 && nearest.is_none_or(|(_, _, best)| distance < best) {
                nearest = Some((axis, index, distance));
            }
        }
    }
    if let Some((axis, index, _)) = nearest {
        state.select_cut(axis, index);
        return;
    }
    let axis = state.primary_axis();
    let length = state.axis_length(axis);
    if length < 2 {
        return;
    }
    let raw = if axis == SplitAxis::Vertical {
        (pointer.x - image.left()) / scale
    } else {
        (pointer.y - image.top()) / scale
    };
    if !raw.is_finite() {
        return;
    }
    let at = raw.round().clamp(1.0, (length - 1) as f32) as u32;
    state.add_manual_cut(axis, at);
}

fn draw_cuts(painter: &egui::Painter, state: &ImageSplitState, palette: &Palette) {
    let view = state.view;
    if view.scale <= 0.0 || !view.image.is_positive() {
        return;
    }
    for axis in [SplitAxis::Vertical, SplitAxis::Horizontal] {
        if (axis == SplitAxis::Vertical && !state.axis.uses_vertical())
            || (axis == SplitAxis::Horizontal && !state.axis.uses_horizontal())
        {
            continue;
        }
        for (index, cut) in state.cuts(axis).iter().enumerate() {
            if cut.at == 0 || cut.at >= state.axis_length(axis) {
                continue;
            }
            let selected = state.selected == Some((axis, index));
            let color = if selected {
                palette.primary
            } else if !cut.confirmed || cut.manual {
                palette.warn
            } else {
                palette.primary_text
            };
            let width = if selected { 2.5_f32 } else { 1.5_f32 };
            let underlay = with_alpha(palette.ink, 120);
            let label = if state.axis == SplitAxis::Grid {
                let prefix = if axis == SplitAxis::Vertical {
                    "V"
                } else {
                    "H"
                };
                format!("{prefix}{}", index + 1)
            } else {
                format!("{}", index + 1)
            };
            match axis {
                SplitAxis::Vertical => {
                    let x = view.image.left() + cut.at as f32 * view.scale;
                    painter.line_segment(
                        [
                            egui::pos2(x, view.image.top()),
                            egui::pos2(x, view.image.bottom()),
                        ],
                        Stroke::new(4.0_f32, underlay),
                    );
                    painter.line_segment(
                        [
                            egui::pos2(x, view.image.top()),
                            egui::pos2(x, view.image.bottom()),
                        ],
                        Stroke::new(width, color),
                    );
                    if x >= view.canvas.left() && x <= view.canvas.right() {
                        draw_line_label(
                            painter,
                            egui::pos2(x + 4.0, view.image.top() + 4.0),
                            &label,
                            palette,
                            color,
                        );
                    }
                }
                SplitAxis::Horizontal => {
                    let y = view.image.top() + cut.at as f32 * view.scale;
                    painter.line_segment(
                        [
                            egui::pos2(view.image.left(), y),
                            egui::pos2(view.image.right(), y),
                        ],
                        Stroke::new(4.0_f32, underlay),
                    );
                    painter.line_segment(
                        [
                            egui::pos2(view.image.left(), y),
                            egui::pos2(view.image.right(), y),
                        ],
                        Stroke::new(width, color),
                    );
                    if y >= view.canvas.top() && y <= view.canvas.bottom() {
                        draw_line_label(
                            painter,
                            egui::pos2(view.image.left() + 4.0, y + 3.0),
                            &label,
                            palette,
                            color,
                        );
                    }
                }
                SplitAxis::Grid => {}
            }
        }
    }
}

fn draw_line_label(
    painter: &egui::Painter,
    position: Pos2,
    text: &str,
    palette: &Palette,
    accent: Color32,
) {
    let galley = painter.layout_no_wrap(
        text.to_owned(),
        FontId::new(10.0, FontFamily::Monospace),
        palette.ink,
    );
    let size = Vec2::new(galley.size().x + 8.0, 16.0);
    let rect = Rect::from_min_size(position, size);
    painter.rect(
        rect,
        CornerRadius::same(4),
        palette.surface,
        Stroke::new(1.0_f32, accent),
        StrokeKind::Inside,
    );
    painter.galley(rect.center() - galley.size() / 2.0, galley, palette.ink);
}

fn draw_boxes_note(
    painter: &egui::Painter,
    state: &ImageSplitState,
    palette: &Palette,
    lang: Language,
) {
    let view = state.view;
    if view.scale <= 0.0 || !view.image.is_positive() {
        return;
    }
    let text = pick(
        lang,
        "文字框位置来自 OCR，宿主尚未提供",
        "Text boxes come from OCR; the host provides none yet",
    );
    let galley = painter.layout_no_wrap(
        text.to_owned(),
        FontId::new(11.0, FontFamily::Proportional),
        palette.muted,
    );
    let size = galley.size() + Vec2::new(16.0, 8.0);
    let rect = Rect::from_min_size(
        egui::pos2(
            view.canvas.left() + 12.0,
            (view.canvas.bottom() - size.y - 12.0).max(view.canvas.top() + 12.0),
        ),
        size,
    );
    painter.rect(
        rect,
        CornerRadius::same(6),
        palette.surface,
        Stroke::new(1.0_f32, palette.line_2),
        StrokeKind::Inside,
    );
    painter.galley(rect.center() - galley.size() / 2.0, galley, palette.muted);
}

fn draw_ocr_boxes(painter: &egui::Painter, state: &ImageSplitState, palette: &Palette) {
    let view = state.view;
    if view.scale <= 0.0 || !view.image.is_positive() {
        return;
    }
    let clip = painter.clip_rect();
    for item in &state.ocr_boxes {
        let rect = Rect::from_min_max(
            view.image.min + Vec2::new(item.x0 as f32 * view.scale, item.y0 as f32 * view.scale),
            view.image.min + Vec2::new(item.x1 as f32 * view.scale, item.y1 as f32 * view.scale),
        );
        if !rect.intersects(clip) || !view.image.intersects(rect) {
            continue;
        }
        painter.rect_filled(
            rect,
            CornerRadius::same(1),
            palette.primary.gamma_multiply(0.10),
        );
        painter.rect_stroke(
            rect,
            CornerRadius::same(1),
            Stroke::new(1.0_f32, palette.primary.gamma_multiply(0.75)),
            StrokeKind::Inside,
        );
    }
}

fn canvas_placeholder(
    ui: &mut Ui,
    ctx: &mut ImageSplitCtx<'_>,
    rect: Rect,
    icon: Icon,
    title: &str,
    body: &str,
    tone: Color32,
) {
    let palette = ctx.palette;
    let mut child = ui.new_child(
        UiBuilder::new()
            .max_rect(rect)
            .layout(Layout::top_down(Align::Center)),
    );
    child.spacing_mut().item_spacing = Vec2::splat(6.0);
    child.add_space(((rect.height() - 120.0) / 2.0).max(12.0));
    let _ = ctx.icons.show(&mut child, icon, palette.faint, 30.0);
    child
        .add(Label::new(RichText::new(title).size(14.0).color(tone)).wrap_mode(TextWrapMode::Wrap));
    child.add(
        Label::new(RichText::new(body).size(12.0).color(palette.muted))
            .wrap_mode(TextWrapMode::Wrap),
    );
}

// ---------------------------------------------------------------------------
// Side panel
// ---------------------------------------------------------------------------

fn side_panel(
    ui: &mut Ui,
    payload: &ImageSplitPayload,
    state: &mut ImageSplitState,
    ctx: &mut ImageSplitCtx<'_>,
    action: &mut ImageSplitAction,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let rect = ui.max_rect();
    if rect.width() <= 8.0 || rect.height() <= 8.0 {
        return;
    }
    let painter = ui.painter();
    painter.rect_filled(rect, CornerRadius::same(0), palette.surface);
    painter.vline(
        rect.left() + 0.5,
        rect.y_range(),
        Stroke::new(1.0_f32, palette.line),
    );

    let content = rect.shrink2(Vec2::new(16.0, 12.0));
    let mut panel = ui.new_child(
        UiBuilder::new()
            .max_rect(content)
            .layout(Layout::top_down(Align::Min)),
    );
    panel.spacing_mut().item_spacing = Vec2::new(0.0, 6.0);
    egui::ScrollArea::vertical()
        .id_salt("image-split-side-scroll")
        .auto_shrink([false, false])
        .show(&mut panel, |ui| {
            ui.set_width(content.width().max(1.0));
            ui.spacing_mut().item_spacing = Vec2::new(0.0, 6.0);

            section_label(ui, palette, t(lang, "image-split.axis.label"));
            let gap = 4.0;
            let cell = ((ui.available_width() - gap * 2.0) / 3.0).max(1.0);
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = gap;
                for axis in [
                    SplitAxis::Vertical,
                    SplitAxis::Horizontal,
                    SplitAxis::Grid,
                ] {
                    let response = choice_button(
                        ui,
                        palette,
                        axis.label(lang),
                        state.axis == axis,
                        Vec2::new(cell, BUTTON_HEIGHT),
                    )
                    .on_hover_text(axis.tooltip(lang));
                    if response.clicked() {
                        state.set_axis(axis);
                    }
                }
            });

            ui.add_space(4.0);
            section_label(ui, palette, t(lang, "image-split.params.label"));

            field_row(ui, palette, t(lang, "image-split.params.count"), |ui| {
                let mut count = state.count;
                let response = ui.add_enabled(
                    state.mode != SplitMode::Precise,
                    egui::DragValue::new(&mut count)
                        .range(1..=MAX_BLOCKS)
                        .speed(1.0)
                        .update_while_editing(false),
                );
                if response.changed() {
                    state.set_count(count);
                }
            });
            hint(ui, palette, t(lang, "image-split.params.count-hint"));

            field_row(ui, palette, t(lang, "image-split.params.unit"), |ui| {
                ui.spacing_mut().item_spacing.x = 4.0;
                for unit in [SplitUnit::Percent, SplitUnit::Pixels] {
                    let width = 58.0;
                    if choice_button(
                        ui,
                        palette,
                        unit.label(lang),
                        state.unit == unit,
                        Vec2::new(width, 26.0),
                    )
                    .clicked()
                    {
                        state.set_unit(unit);
                    }
                }
            });

            field_row(ui, palette, t(lang, "image-split.params.step"), |ui| {
                let maximum = if state.unit == SplitUnit::Percent {
                    100
                } else {
                    MAX_EDGE
                };
                let mut step = state.step;
                let response = ui.add_enabled(
                    state.mode == SplitMode::Precise,
                    egui::DragValue::new(&mut step)
                        .range(1..=maximum)
                        .speed(1.0)
                        .update_while_editing(false),
                );
                if response.changed() {
                    state.set_step(step);
                }
            });
            if state.mode == SplitMode::Precise && state.unit == SplitUnit::Percent {
                let length = state.axis_length(state.primary_axis());
                let pixels = (u64::from(length) * u64::from(state.step.clamp(1, 100)) + 50) / 100;
                hint(
                    ui,
                    palette,
                    &format!(
                        "{}% ≈ {} px",
                        state.step,
                        pixels.min(u64::from(length))
                    ),
                );
            } else if state.mode == SplitMode::Precise {
                hint(
                    ui,
                    palette,
                    pick(
                        lang,
                        "按步长生成切线，最后一块可小于步长",
                        "Cuts follow the step; the last block may be smaller",
                    ),
                );
            } else {
                hint(
                    ui,
                    palette,
                    pick(
                        lang,
                        "按份数均匀分割，余像素依序分给前几块",
                        "Even split by block count; remainder pixels go to the first blocks",
                    ),
                );
            }

            ui.add_space(4.0);
            section_label(ui, palette, t(lang, "image-split.params.position"));
            let selected = state.selected_line();
            let enabled = selected.is_some();
            let mut apply = false;
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 6.0;
                let input_width = (ui.available_width() - 56.0).max(60.0);
                let response = ui.add_enabled(
                    enabled,
                    egui::TextEdit::singleline(&mut state.position_input)
                        .id_salt("image-split-position")
                        .desired_width(input_width)
                        .hint_text("300")
                        .font(FontId::new(13.0, FontFamily::Monospace))
                        .vertical_align(Align::Center),
                );
                let enter = response.lost_focus()
                    && ui.input(|input| input.key_pressed(egui::Key::Enter));
                if ui
                    .add_enabled(
                        enabled,
                        egui::Button::new(
                            RichText::new(t(lang, "image-split.params.apply"))
                                .size(12.0)
                                .color(if enabled {
                                    palette.ink
                                } else {
                                    palette.faint
                                }),
                        )
                        .fill(palette.surface_3)
                        .stroke(Stroke::new(1.0_f32, palette.line_2))
                        .corner_radius(CornerRadius::same(palette.radius_sm))
                        .min_size(Vec2::new(48.0, 26.0)),
                    )
                    .clicked()
                    || enter
                {
                    apply = true;
                }
            });
            if apply {
                state.apply_position_input();
            }
            if let Some(line) = selected {
                let axis = if line.axis == "vertical" {
                    SplitAxis::Vertical
                } else {
                    SplitAxis::Horizontal
                };
                hint(
                    ui,
                    palette,
                    &format!("{} · {} px", axis.label(lang), line.at),
                );
            } else {
                hint(
                    ui,
                    palette,
                    pick(
                        lang,
                        "点击画布上的切线以选择",
                        "Click a cut line on the canvas to select it",
                    ),
                );
            }

            ui.add_space(4.0);
            section_label(ui, palette, pick(lang, "操作", "Actions"));
            let button_gap = 4.0;
            let button_width = ((ui.available_width() - button_gap * 2.0) / 3.0).max(1.0);
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = button_gap;
                if action_button(
                    ui,
                    palette,
                    t(lang, "image-split.action.undo"),
                    Vec2::new(button_width, BUTTON_HEIGHT),
                    state.can_undo(),
                )
                .clicked()
                    && action_is_free(action)
                    && state.undo()
                {
                    *action = ImageSplitAction::Undo;
                }
                if action_button(
                    ui,
                    palette,
                    t(lang, "image-split.action.redo"),
                    Vec2::new(button_width, BUTTON_HEIGHT),
                    state.can_redo(),
                )
                .clicked()
                    && action_is_free(action)
                    && state.redo()
                {
                    *action = ImageSplitAction::Redo;
                }
                if action_button(
                    ui,
                    palette,
                    t(lang, "image-split.action.reset"),
                    Vec2::new(button_width, BUTTON_HEIGHT),
                    true,
                )
                .clicked()
                    && action_is_free(action)
                {
                    state.reset();
                    *action = ImageSplitAction::Reset;
                }
            });
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = button_gap;
                if action_button(
                    ui,
                    palette,
                    t(lang, "image-split.action.restore-equal"),
                    Vec2::new(button_width, BUTTON_HEIGHT),
                    true,
                )
                .clicked()
                {
                    state.restore_equal();
                }
                if action_button(
                    ui,
                    palette,
                    t(lang, "image-split.action.adopt"),
                    Vec2::new(button_width, BUTTON_HEIGHT),
                    state.selected.is_some(),
                )
                .clicked()
                    && action_is_free(action)
                {
                    if let Some(line) = state.selected_line() {
                        state.adopt_selected();
                        *action = ImageSplitAction::AdoptLine(line.at);
                    }
                }
                let boxes_label = if state.show_boxes {
                    t(lang, "image-split.action.hide-boxes")
                } else {
                    t(lang, "image-split.action.show-boxes")
                };
                if action_button(
                    ui,
                    palette,
                    boxes_label,
                    Vec2::new(button_width, BUTTON_HEIGHT),
                    true,
                )
                .clicked()
                {
                    state.toggle_text_boxes();
                }
            });

            if state.mode == SplitMode::Smart {
                hint(
                    ui,
                    palette,
                    pick(
                        lang,
                        "智能模式使用等分预览；文本/空白避让未接入。",
                        "Smart mode previews an equal split; text/blank avoidance is not connected.",
                    ),
                );
            }
            if state.show_boxes {
                hint(
                    ui,
                    palette,
                    pick(
                        lang,
                        "文字框叠加需要 OCR 识别结果，当前宿主未提供；此开关只保留布局。",
                        "Text-box overlays need OCR results from the host; the switch only keeps the layout.",
                    ),
                );
            }
            if state.axis == SplitAxis::Grid && state.count > MAX_GRID_BLOCKS {
                let note = if lang.is_english() {
                    format!(
                        "Grid preview caps each axis at {MAX_GRID_BLOCKS} blocks ({MAX_SPLIT_LINES} cut lines)."
                    )
                } else {
                    format!(
                        "网格预览每轴最多 {MAX_GRID_BLOCKS} 份（{MAX_SPLIT_LINES} 条切线上限）。"
                    )
                };
                hint(ui, palette, &note);
            }
            if let Some((issue, value)) = state.issue {
                ui.add(
                    Label::new(
                        RichText::new(issue.text(lang, value))
                            .size(11.5)
                            .color(palette.danger),
                    )
                    .wrap_mode(TextWrapMode::Wrap),
                );
            }
            if let Some(error) = payload
                .error
                .as_deref()
                .map(str::trim)
                .filter(|message| !message.is_empty())
            {
                ui.add(
                    Label::new(RichText::new(error).size(11.5).color(palette.danger))
                        .wrap_mode(TextWrapMode::Wrap),
                );
            }
        });
}

impl ImageSplitState {
    fn adopt_selected(&mut self) -> bool {
        let Some((axis, index)) = self.selected else {
            return false;
        };
        let Some(cut) = self.cuts(axis).get(index) else {
            return false;
        };
        if cut.confirmed && cut.manual {
            return false;
        }
        self.push_history();
        let cut = &mut self.cuts_mut(axis)[index];
        cut.confirmed = true;
        cut.manual = true;
        self.issue = None;
        true
    }
}

fn section_label(ui: &mut Ui, palette: &Palette, text: &str) {
    ui.label(RichText::new(text).size(11.0).color(palette.muted).strong());
}

fn hint(ui: &mut Ui, palette: &Palette, text: &str) {
    ui.add(
        Label::new(RichText::new(text).size(11.0).color(palette.faint))
            .wrap_mode(TextWrapMode::Wrap),
    );
}

fn field_row(ui: &mut Ui, palette: &Palette, label: &str, control: impl FnOnce(&mut Ui)) {
    let width = ui.available_width();
    ui.allocate_ui_with_layout(
        Vec2::new(width, 30.0),
        Layout::left_to_right(Align::Center),
        |ui| {
            ui.label(RichText::new(label).size(12.5).color(palette.muted));
            ui.with_layout(Layout::right_to_left(Align::Center), control);
        },
    );
}

fn choice_button(
    ui: &mut Ui,
    palette: &Palette,
    label: &str,
    selected: bool,
    size: Vec2,
) -> Response {
    let (fill, stroke, text) = if selected {
        (palette.primary_soft, palette.primary, palette.ink)
    } else {
        (palette.surface_3, palette.line_2, palette.ink_2)
    };
    ui.add_sized(
        size,
        egui::Button::new(RichText::new(label).size(12.0).color(text))
            .fill(fill)
            .stroke(Stroke::new(1.0_f32, stroke))
            .corner_radius(CornerRadius::same(palette.radius_sm)),
    )
}

fn action_button(
    ui: &mut Ui,
    palette: &Palette,
    label: &str,
    size: Vec2,
    enabled: bool,
) -> Response {
    let (fill, stroke, text) = if enabled {
        (palette.surface_3, palette.line_2, palette.ink)
    } else {
        (palette.surface_2, palette.line, palette.faint)
    };
    ui.add_enabled(
        enabled,
        egui::Button::new(RichText::new(label).size(11.5).color(text))
            .fill(fill)
            .stroke(Stroke::new(1.0_f32, stroke))
            .corner_radius(CornerRadius::same(palette.radius_sm))
            .min_size(size),
    )
}

// ---------------------------------------------------------------------------
// Status bar
// ---------------------------------------------------------------------------

fn status_bar(
    ui: &mut Ui,
    payload: &ImageSplitPayload,
    state: &mut ImageSplitState,
    ctx: &mut ImageSplitCtx<'_>,
    action: &mut ImageSplitAction,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let width = ui.available_width();
    let height = STATUS_HEIGHT.min(ui.available_height().max(0.0));
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, height), Sense::hover());
    if rect.height() <= 1.0 {
        return;
    }
    let painter = ui.painter();
    painter.rect_filled(rect, CornerRadius::same(0), palette.surface);
    painter.hline(
        rect.x_range(),
        rect.top() + 0.5,
        Stroke::new(1.0_f32, palette.line),
    );

    let button_width = 176.0_f32
        .min((rect.width() * 0.38).max(120.0))
        .min((rect.width() - 64.0).max(40.0));
    let summary_right = (rect.right() - button_width - 36.0).max(rect.left() + 18.0);
    let summary_rect = Rect::from_min_max(
        rect.min + Vec2::new(18.0, 0.0),
        egui::pos2(summary_right, rect.bottom()),
    );
    let mut summary = ui.new_child(
        UiBuilder::new()
            .max_rect(summary_rect)
            .layout(Layout::top_down(Align::Min)),
    );
    summary.spacing_mut().item_spacing = Vec2::new(4.0, 1.0);
    summary.add_space(7.0);
    let algorithm = if state.mode == SplitMode::Smart {
        format!(
            "{}: {} ({})",
            pick(lang, "算法", "Algorithm"),
            state.mode.label(lang),
            pick(lang, "等分预览", "equal preview")
        )
    } else {
        format!(
            "{}: {}",
            pick(lang, "算法", "Algorithm"),
            state.mode.label(lang)
        )
    };
    summary.add(Label::new(RichText::new(algorithm).size(11.5).color(palette.muted)).truncate());
    summary.add(
        Label::new(
            RichText::new(format!(
                "{}: {}",
                pick(lang, "预计块数", "Blocks"),
                state.block_count()
            ))
            .size(11.5)
            .color(palette.muted),
        )
        .truncate(),
    );

    let (status, tone) = status_text(payload, state, lang, palette);
    if summary_rect.width() > 40.0 {
        let mut status_ui = ui.new_child(
            UiBuilder::new()
                .max_rect(Rect::from_min_max(
                    egui::pos2(summary_rect.left(), rect.top() + 31.0),
                    egui::pos2(summary_rect.right(), rect.bottom() - 4.0),
                ))
                .layout(Layout::left_to_right(Align::Center)),
        );
        status_ui.add(
            Label::new(RichText::new(status).size(11.0).color(tone))
                .truncate()
                .wrap_mode(TextWrapMode::Truncate),
        );
    }

    let button_rect = Rect::from_min_max(
        egui::pos2(
            rect.right() - button_width - 16.0,
            rect.top() + (height - BUTTON_HEIGHT) / 2.0,
        ),
        egui::pos2(
            rect.right() - 16.0,
            rect.top() + (height + BUTTON_HEIGHT) / 2.0,
        ),
    );
    let plan = state.export_plan();
    let enabled = payload
        .image
        .as_deref()
        .is_some_and(|bytes| !bytes.is_empty())
        && payload.error.is_none()
        && !state.decode_failed
        && payload.width >= 2
        && payload.height >= 2
        && !plan.is_empty();
    let mut button_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(button_rect)
            .layout(Layout::centered_and_justified(egui::Direction::LeftToRight)),
    );
    let response = button_ui.add_enabled(
        enabled,
        egui::Button::new(
            RichText::new(pick(lang, "导出拆分图片", "Export split images"))
                .size(13.0)
                .strong()
                .color(palette.on_primary),
        )
        .fill(palette.primary)
        .stroke(Stroke::new(1.0_f32, palette.primary))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .min_size(Vec2::new(button_width, BUTTON_HEIGHT)),
    );
    if response.clicked() && action_is_free(action) {
        *action = ImageSplitAction::Export(plan);
    }
}

fn status_text(
    payload: &ImageSplitPayload,
    state: &ImageSplitState,
    lang: Language,
    palette: &Palette,
) -> (String, Color32) {
    if let Some(error) = payload
        .error
        .as_deref()
        .map(str::trim)
        .filter(|message| !message.is_empty())
    {
        return (error.to_owned(), palette.danger);
    }
    if let Some((issue, value)) = state.issue {
        return (issue.text(lang, value), palette.danger);
    }
    if payload
        .image
        .as_deref()
        .is_none_or(|bytes| bytes.is_empty())
    {
        return (
            t(lang, "image-split.empty.no-image").to_owned(),
            palette.warn,
        );
    }
    if payload.width < 2 || payload.height < 2 {
        return (
            t(lang, "image-split.error.invalid-size").to_owned(),
            palette.danger,
        );
    }
    if state.decode_failed {
        return (
            t(lang, "image-split.error.decode-failed").to_owned(),
            palette.danger,
        );
    }
    if matches!(state.mode, SplitMode::Smart | SplitMode::Equal) {
        let length = if state.axis == SplitAxis::Grid {
            state.width.min(state.height)
        } else {
            state.axis_length(state.primary_axis())
        };
        if state.count > length {
            return (
                t(lang, "image-split.error.count-exceeds-pixels").to_owned(),
                palette.warn,
            );
        }
    }
    if state.export_plan().is_empty() {
        return (
            t(lang, "image-split.error.plan-not-ready").to_owned(),
            palette.warn,
        );
    }
    if state.mode == SplitMode::Smart {
        return (
            pick(
                lang,
                "智能模式使用等分预览；文本/空白避让未接入。",
                "Smart mode previews an equal split; text/blank avoidance is not connected.",
            )
            .to_owned(),
            palette.muted,
        );
    }
    (
        t(lang, "image-split.status.ready").to_owned(),
        palette.muted,
    )
}

// ---------------------------------------------------------------------------
// Base64
// ---------------------------------------------------------------------------

fn decode_image(value: &str) -> Option<Vec<u8>> {
    let value = value.trim();
    let encoded = if let Some(rest) = value.strip_prefix("data:") {
        rest.split_once(',').map(|(_, data)| data)?
    } else {
        value
    };
    let bytes = decode_base64(encoded)?;
    (!bytes.is_empty()).then_some(bytes)
}

/// Private standard-base64 decoder (RFC 4648 alphabet with the URL-safe
/// variants accepted). Whitespace is ignored, an optional data-URI prefix is
/// stripped by the caller, and any other byte rejects the payload.
fn decode_base64(value: &str) -> Option<Vec<u8>> {
    let mut values = Vec::with_capacity(value.len() * 6 / 8 + 4);
    let mut padding = 0usize;
    let mut seen_padding = false;
    for byte in value.bytes() {
        let digit = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => {
                seen_padding = true;
                padding += 1;
                continue;
            }
            b'\r' | b'\n' | b' ' | b'\t' => continue,
            _ => return None,
        };
        if seen_padding {
            return None;
        }
        values.push(digit);
    }
    if padding > 2 || values.len() % 4 == 1 {
        return None;
    }
    let remainder = values.len() % 4;
    if (padding == 1 && remainder != 3) || (padding == 2 && remainder != 2) {
        return None;
    }
    let mut output = Vec::with_capacity(values.len() * 3 / 4);
    for chunk in values.chunks(4) {
        let first = u32::from(chunk[0]);
        let second = u32::from(*chunk.get(1)?);
        match chunk.len() {
            2 => output.push(((first << 2) | (second >> 4)) as u8),
            3 => {
                let third = u32::from(chunk[2]);
                output.push(((first << 2) | (second >> 4)) as u8);
                output.push((((second & 0x0f) << 4) | (third >> 2)) as u8);
            }
            4 => {
                let third = u32::from(chunk[2]);
                let fourth = u32::from(chunk[3]);
                output.push(((first << 2) | (second >> 4)) as u8);
                output.push((((second & 0x0f) << 4) | (third >> 2)) as u8);
                output.push((((third & 0x03) << 6) | fourth) as u8);
            }
            _ => return None,
        }
    }
    Some(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payload(width: u32, height: u32, mode: &str, axis: &str, count: u32) -> ImageSplitPayload {
        ImageSplitPayload {
            image: None,
            width,
            height,
            mode: mode.to_owned(),
            axis: axis.to_owned(),
            count,
            step: 300,
            positions: Vec::new(),
            ocr_boxes: Vec::new(),
            error: None,
        }
    }

    #[test]
    fn equal_cuts_match_the_shared_geometry() {
        assert_eq!(equal_cuts(900, 4), vec![225, 450, 675]);
        assert_eq!(equal_cuts(10, 3), vec![4, 7]);
        assert_eq!(equal_cuts(2, 2), vec![1]);
        assert_eq!(equal_cuts(10, 1), Vec::<u32>::new());
        assert_eq!(equal_cuts(1, 3), Vec::<u32>::new());
    }

    #[test]
    fn percent_cuts_are_rounded_per_ordinal() {
        assert_eq!(
            precise_cuts(1001, 25, SplitUnit::Percent),
            vec![250, 501, 751]
        );
        assert_eq!(precise_cuts(20, 33, SplitUnit::Percent), vec![7, 13]);
        assert_eq!(precise_cuts(20, 6, SplitUnit::Pixels), vec![6, 12, 18]);
        assert_eq!(precise_cuts(20, 0, SplitUnit::Pixels).len(), 19);
    }

    #[test]
    fn grid_and_line_budget() {
        let state = ImageSplitState::new(&payload(2400, 1800, "equal", "grid", 3));
        let lines = state.lines();
        assert_eq!(lines.len(), 4);
        assert_eq!(state.block_count(), 9);
        assert!(lines.iter().all(|line| {
            let length = if line.axis == "vertical" { 2400 } else { 1800 };
            line.at >= 1 && line.at < length
        }));
        assert_eq!(
            lines
                .iter()
                .filter(|line| line.axis == "vertical")
                .map(|line| line.at)
                .collect::<Vec<_>>(),
            vec![800, 1600]
        );
        assert_eq!(
            lines
                .iter()
                .filter(|line| line.axis == "horizontal")
                .map(|line| line.at)
                .collect::<Vec<_>>(),
            vec![600, 1200]
        );

        let capped = ImageSplitState::new(&payload(3000, 3000, "equal", "grid", 100));
        assert_eq!(capped.lines().len(), MAX_SPLIT_LINES);
        assert!(capped.lines().len() <= MAX_SPLIT_LINES);
        assert!(capped
            .lines()
            .iter()
            .all(|line| line.at >= 1 && line.at < 3000));
    }
}
