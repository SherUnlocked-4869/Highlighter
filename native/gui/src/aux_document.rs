//! Document-recognition result window for the native
//! `--window document-recognition` process.
//!
//! The Electron host prepares one JSON payload after the recognizer finishes and
//! passes its path through `--payload`. This module only turns that payload into
//! pixels: it never reads files, talks to the bridge or mutates the clipboard.
//! Anything that changes the outside world is returned as a [`DocumentAction`]
//! for the host to execute after the frame is finished. That includes saving the
//! Markdown/figure, copying an image and retrying a failed region.
//!
//! The window mirrors the WebView result view (`recognition/recognition-document.js`):
//! a 45% source pane with the numbered regions and block frames, and a 55%
//! result pane with editable heading/paragraph/caption blocks, formula source,
//! figures and per-region warnings. The footer owns the Markdown copy/export
//! actions and the block-list/Markdown-preview switch.
//!
//! The rendering entry point is [`render`], which is independent of `AppState`
//! and of the auxiliary-window shell so the page can be tested headlessly and
//! mounted by any host that can supply a [`DocumentCtx`].

use std::collections::{HashMap, HashSet};

use egui::{
    Align, Align2, Color32, CornerRadius, FontFamily, FontId, Frame, Label, Layout, Margin, Pos2,
    Rect, RichText, Sense, Stroke, StrokeKind, TextWrapMode, Ui, UiBuilder, Vec2,
};
use serde_json::Value;

use crate::i18n::{pick, t, Language};
use crate::icons::{Icon, IconCache};
use crate::theme::{blend, display_font, with_alpha, Palette, TITLEBAR_HEIGHT};
use crate::ui::images::ImageCache;
use crate::ui::widgets::{self, ButtonKind};

/// Maximum number of regions kept from one payload.
pub const MAX_REGIONS: usize = 12;
/// Maximum number of blocks kept from one payload.
pub const MAX_BLOCKS: usize = 200;
/// Maximum number of figures kept from one payload.
pub const MAX_FIGURES: usize = 50;
/// Maximum number of warnings kept from one payload.
pub const MAX_WARNINGS: usize = 50;
/// Maximum number of characters kept from one block's text.
pub const MAX_TEXT_CHARS: usize = 20_000;
/// Maximum number of characters kept from one formula's LaTeX source.
pub const MAX_LATEX_CHARS: usize = 4_000;
/// Maximum number of characters kept from the host's pre-composed Markdown.
pub const MAX_MARKDOWN_CHARS: usize = 200_000;
/// Maximum decoded size of one PNG embedded in base64.
pub const MAX_IMAGE_BYTES: usize = 24 * 1024 * 1024;
/// Largest page dimension accepted from the recognizer.
pub const MAX_PAGE_DIMENSION: u32 = 100_000;

const FOOTER_HEIGHT: f32 = 64.0;
const PANE_HEAD_HEIGHT: f32 = 30.0;
const COPIED_SECONDS: f64 = 1.8;
const IMAGE_TEXTURE_SIDE: u32 = 1600;
const FIGURE_TEXTURE_SIDE: u32 = 1200;
const DOCUMENT_IMAGE_DIRECTORY: &str = "document_images";

/// The kind of one recognised block.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BlockKind {
    Heading,
    Paragraph,
    Formula,
    Figure,
    Caption,
}

impl BlockKind {
    fn parse(value: Option<&Value>) -> Self {
        match value
            .and_then(Value::as_str)
            .map(str::trim)
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("heading") => Self::Heading,
            Some("formula") => Self::Formula,
            Some("figure") => Self::Figure,
            Some("caption") => Self::Caption,
            _ => Self::Paragraph,
        }
    }

    /// Locale key used by the block type chip.
    fn locale_key(self) -> &'static str {
        match self {
            Self::Heading => "recognition.document.type.heading",
            Self::Paragraph => "recognition.document.type.paragraph",
            Self::Formula => "recognition.document.type.formula",
            Self::Figure => "recognition.document.type.figure",
            Self::Caption => "recognition.document.type.caption",
        }
    }

    pub fn label(self, lang: Language) -> &'static str {
        t(lang, self.locale_key())
    }
}

/// The recognizer state of one local figure capture.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FigureStatus {
    Pending,
    Ok,
    Failed,
}

impl FigureStatus {
    fn parse(value: Option<&Value>) -> Self {
        match value
            .and_then(Value::as_str)
            .map(str::trim)
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("ok") | Some("ready") | Some("done") => Self::Ok,
            Some("failed") | Some("error") => Self::Failed,
            _ => Self::Pending,
        }
    }
}

/// A source-pixel rectangle from the layout answer.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DocumentBox {
    pub x0: f32,
    pub y0: f32,
    pub x1: f32,
    pub y1: f32,
}

impl DocumentBox {
    /// Read `{x0,y0,x1,y1}`; reversed corners are normalised and empty boxes
    /// are discarded so a malformed answer never draws an inside-out frame.
    pub fn parse(value: Option<&Value>) -> Option<Self> {
        let value = value?.as_object()?;
        let x0 = number(value.get("x0"))?;
        let y0 = number(value.get("y0"))?;
        let x1 = number(value.get("x1"))?;
        let y1 = number(value.get("y1"))?;
        let boxed = Self {
            x0: x0.min(x1),
            y0: y0.min(y1),
            x1: x0.max(x1),
            y1: y0.max(y1),
        };
        boxed.is_valid().then_some(boxed)
    }

    pub fn from_array(value: [f32; 4]) -> Option<Self> {
        if !value.iter().all(|item| item.is_finite()) {
            return None;
        }
        let boxed = Self {
            x0: value[0].min(value[2]),
            y0: value[1].min(value[3]),
            x1: value[0].max(value[2]),
            y1: value[1].max(value[3]),
        };
        boxed.is_valid().then_some(boxed)
    }

    pub fn is_valid(&self) -> bool {
        [self.x0, self.y0, self.x1, self.y1]
            .iter()
            .all(|value| value.is_finite())
            && self.x1 > self.x0
            && self.y1 > self.y0
    }

    pub fn width(&self) -> f32 {
        (self.x1 - self.x0).max(0.0)
    }

    pub fn height(&self) -> f32 {
        (self.y1 - self.y0).max(0.0)
    }

    pub fn to_array(self) -> [f32; 4] {
        [self.x0, self.y0, self.x1, self.y1]
    }
}

/// One source selection (a page or a crop of a page).
#[derive(Clone, Debug, PartialEq)]
pub struct DocumentRegion {
    pub id: String,
    pub label: String,
    pub width: u32,
    pub height: u32,
}

/// One ordered block of the recognised document.
#[derive(Clone, Debug, PartialEq)]
pub struct DocumentBlock {
    pub id: String,
    /// Zero-based position in the displayed/exported order.
    pub order: usize,
    pub region_id: String,
    pub kind: BlockKind,
    pub text: String,
    pub latex: String,
    pub linear_text: String,
    /// Heading level, clamped to `1..=6`.
    pub level: u8,
    /// `true` for a display formula, `false` for an inline one.
    pub display: bool,
    pub figure_id: Option<String>,
    pub bbox: Option<DocumentBox>,
    pub issues: Vec<String>,
    pub edited: bool,
}

/// One figure capture linked to a figure block.
#[derive(Clone, Debug, PartialEq)]
pub struct DocumentFigure {
    pub id: String,
    pub block_id: String,
    pub region_id: String,
    pub bbox: Option<DocumentBox>,
    /// Recognizer reference (URL or opaque id), shown as metadata only.
    pub reference: String,
    pub file_name: String,
    pub status: FigureStatus,
    pub issue: String,
    pub width: u32,
    pub height: u32,
    /// Decoded PNG bytes of the local crop, when the host delivered one.
    pub image_png: Option<Vec<u8>>,
}

/// One recognizer warning, scoped to a region when possible.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DocumentWarning {
    pub region_id: String,
    pub code: String,
}

/// One document recognition result, normalised for the native window.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct DocumentPayload {
    pub request_id: String,
    /// Decoded PNG bytes for the page preview, when the payload carries one.
    pub image_png: Option<Vec<u8>>,
    pub page_width: u32,
    pub page_height: u32,
    pub regions: Vec<DocumentRegion>,
    pub blocks: Vec<DocumentBlock>,
    pub figures: Vec<DocumentFigure>,
    pub warnings: Vec<DocumentWarning>,
    /// Markdown the host composed before opening the window. Used only when the
    /// payload has no blocks to compose from.
    pub host_markdown: String,
    pub error: Option<String>,
}

impl DocumentPayload {
    /// Read the host payload shape. Unknown or wrongly typed fields fall back to
    /// their empty value instead of failing the whole window.
    pub fn parse(json: &Value) -> Self {
        let request_id = truncate_chars(string_field(json, "requestId").trim(), 160);
        let image_png = json
            .get("imageBase64")
            .and_then(Value::as_str)
            .and_then(|value| decode_image(value, MAX_IMAGE_BYTES));
        let page_width = dimension_field(json, "pageWidth");
        let page_height = dimension_field(json, "pageHeight");
        let regions = parse_regions(json.get("regions"));
        let blocks = parse_blocks(json.get("blocks"));
        let figures = parse_figures(json.get("figures"));
        let warnings = parse_warnings(json.get("warnings"));
        let host_markdown = truncate_chars(&string_field(json, "markdown"), MAX_MARKDOWN_CHARS);
        let error = json
            .get("error")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|message| !message.is_empty())
            .map(|message| truncate_chars(message, MAX_TEXT_CHARS));
        Self {
            request_id,
            image_png,
            page_width,
            page_height,
            regions,
            blocks,
            figures,
            warnings,
            host_markdown,
            error,
        }
    }

    /// Parse the JSON text read from the host's `--payload` file.
    pub fn from_json_text(text: &str) -> Result<Self, String> {
        let json: Value = serde_json::from_str(text)
            .map_err(|error| format!("invalid document payload: {error}"))?;
        if !json.is_object() {
            return Err("document payload must be a JSON object".to_owned());
        }
        Ok(Self::parse(&json))
    }

    /// Compose the Markdown document from the blocks, in block order.
    ///
    /// This intentionally mirrors `composeMarkdown()` in
    /// `shared/document-recognition.js` instead of parsing Markdown: headings use
    /// their level, formulas use `$$` fences (or `$` when inline), framed figures
    /// become image references and unframed figures stay a pending comment. The
    /// host markdown is returned only when there are no blocks to compose from.
    pub fn markdown(&self) -> String {
        compose_markdown(
            &self.blocks,
            &self.figures,
            &self.host_markdown,
            |block| block.text.clone(),
            |block| block.latex.clone(),
        )
    }

    pub fn region(&self, region_id: &str) -> Option<&DocumentRegion> {
        self.regions.iter().find(|region| region.id == region_id)
    }

    pub fn has_markdown(&self) -> bool {
        self.blocks.iter().any(|block| {
            block.kind == BlockKind::Figure
                || !block.text.trim().is_empty()
                || !block.latex.trim().is_empty()
        }) || !self.host_markdown.trim().is_empty()
    }
}

/// Per-window state that survives between frames.
///
/// Drafts are kept per block so typing is not lost when the host re-renders the
/// same payload. A draft is dropped as soon as the payload carries the same text
/// (the host applied the edit), and every draft is dropped when `requestId`
/// changes (a new recognition run).
#[derive(Clone, Debug, Default)]
pub struct DocumentState {
    request_id: String,
    active_region: Option<String>,
    show_markdown: bool,
    copied_until: Option<f64>,
    drafts: HashMap<String, String>,
    formula_drafts: HashMap<String, String>,
    submitted: HashMap<String, String>,
    framing: Option<FrameTarget>,
    frame_start: Option<Pos2>,
    frame_current: Option<Pos2>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FrameTarget {
    figure_id: String,
    block_id: String,
    region_id: String,
}

impl DocumentState {
    pub fn active_region(&self) -> Option<&str> {
        self.active_region.as_deref()
    }

    pub fn markdown_preview(&self) -> bool {
        self.show_markdown
    }

    pub fn is_framing(&self) -> bool {
        self.framing.is_some()
    }

    fn start_framing(&mut self, figure_id: String, block_id: String, region_id: String) {
        let activate = !region_id.is_empty();
        self.framing = Some(FrameTarget {
            figure_id,
            block_id,
            region_id,
        });
        self.frame_start = None;
        self.frame_current = None;
        if activate {
            self.active_region = self.framing.as_ref().map(|target| target.region_id.clone());
        }
    }

    fn cancel_framing(&mut self) {
        self.framing = None;
        self.frame_start = None;
        self.frame_current = None;
    }

    /// The Markdown currently shown by the window, including uncommitted text
    /// drafts. The host can use this for the copy action so a copied document
    /// never misses edits that are still being typed.
    pub fn current_markdown(&self, payload: &DocumentPayload) -> String {
        compose_markdown(
            &payload.blocks,
            &payload.figures,
            &payload.host_markdown,
            |block| {
                self.drafts
                    .get(&block.id)
                    .cloned()
                    .unwrap_or_else(|| block.text.clone())
            },
            |block| {
                self.formula_drafts
                    .get(&block.id)
                    .cloned()
                    .unwrap_or_else(|| default_formula_source(block))
            },
        )
    }

    fn sync(&mut self, payload: &DocumentPayload) {
        if self.request_id != payload.request_id {
            self.request_id = payload.request_id.clone();
            self.drafts.clear();
            self.formula_drafts.clear();
            self.submitted.clear();
            self.active_region = None;
            self.show_markdown = false;
        }
        let active_valid = self
            .active_region
            .as_deref()
            .is_some_and(|id| payload.regions.iter().any(|region| region.id == id));
        if !active_valid {
            self.active_region = payload.regions.first().map(|region| region.id.clone());
        }

        let known: HashSet<&str> = payload
            .blocks
            .iter()
            .map(|block| block.id.as_str())
            .collect();
        self.drafts.retain(|id, draft| {
            known.contains(id.as_str())
                && payload
                    .blocks
                    .iter()
                    .find(|block| &block.id == id)
                    .is_some_and(|block| block.text != *draft)
        });
        self.formula_drafts.retain(|id, draft| {
            known.contains(id.as_str())
                && payload
                    .blocks
                    .iter()
                    .find(|block| &block.id == id)
                    .is_some_and(|block| default_formula_source(block) != *draft)
        });
        self.submitted.retain(|id, text| {
            known.contains(id.as_str())
                && payload
                    .blocks
                    .iter()
                    .find(|block| &block.id == id)
                    .is_some_and(|block| {
                        block.text != *text && default_formula_source(block) != *text
                    })
        });
    }

    fn text_draft(&self, block: &DocumentBlock) -> String {
        self.drafts
            .get(&block.id)
            .cloned()
            .unwrap_or_else(|| block.text.clone())
    }

    fn formula_draft(&self, block: &DocumentBlock) -> String {
        self.formula_drafts
            .get(&block.id)
            .cloned()
            .unwrap_or_else(|| default_formula_source(block))
    }

    fn mark_copied(&mut self, now: f64) {
        self.copied_until = Some(now + COPIED_SECONDS);
    }

    fn copied_visible(&self, now: f64) -> bool {
        self.copied_until.is_some_and(|until| now < until)
    }

    /// Record an outgoing edit and report whether the host has already been
    /// told about this exact value (a second blur without a change must not
    /// enqueue a duplicate action).
    fn accept_edit(&mut self, block_id: &str, value: &str) -> bool {
        if self
            .submitted
            .get(block_id)
            .is_some_and(|previous| previous == value)
        {
            return false;
        }
        self.submitted.insert(block_id.to_owned(), value.to_owned());
        true
    }
}

/// The side effect the host should perform after rendering.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum DocumentAction {
    #[default]
    None,
    Close,
    /// The host copies the current Markdown to the clipboard. It composes the
    /// text with [`DocumentPayload::markdown`] or, to include edits that are
    /// still being typed, [`DocumentState::current_markdown`].
    CopyMarkdown,
    /// The host writes the current Markdown to a file. Same composition rule as
    /// [`DocumentAction::CopyMarkdown`].
    ExportMarkdown,
    /// Persist edited text for one text block.
    EditBlock {
        block_id: String,
        text: String,
    },
    /// Re-run recognition for one region.
    RetryRegion {
        region_id: String,
    },
    /// Move a block to `target_index` (zero-based position).
    MoveBlock {
        block_id: String,
        target_index: usize,
    },
    /// Persist the edited LaTeX source of one formula block.
    SetFormula {
        block_id: String,
        latex: String,
    },
    /// Ask the host to enter figure framing mode. `box_` is `None` when the
    /// user wants to draw a new frame from the source image.
    FrameFigure {
        figure_id: String,
        block_id: String,
        box_: Option<[f32; 4]>,
    },
    ExportFigure {
        figure_id: String,
    },
    CopyFigure {
        figure_id: String,
    },
}

/// Borrowed host services needed by [`render`].
pub struct DocumentCtx<'a> {
    pub palette: &'a Palette,
    pub lang: Language,
    pub icons: &'a mut IconCache,
    pub images: &'a mut ImageCache,
}

/// Draw one frame of the document recognition window.
///
/// The UI fills the whole available rectangle of `ui`; the host only needs to
/// place it inside its window (a `CentralPanel` or a bare `Ui` both work).
pub fn render(
    ui: &mut Ui,
    payload: &DocumentPayload,
    state: &mut DocumentState,
    ctx: &mut DocumentCtx<'_>,
) -> DocumentAction {
    state.sync(payload);
    let now = ui.input(|input| input.time);
    let mut action = DocumentAction::None;

    ui.spacing_mut().item_spacing = Vec2::ZERO;
    ui.painter()
        .rect_filled(ui.max_rect(), CornerRadius::same(0), ctx.palette.bg);

    if ui.input(|input| input.key_pressed(egui::Key::Escape)) {
        if state.is_framing() {
            state.cancel_framing();
        } else {
            action = DocumentAction::Close;
        }
    }

    title_bar(ui, ctx, payload, &mut action);

    let body_height = (ui.available_height() - FOOTER_HEIGHT).max(0.0);
    let width = ui.available_width();
    let (body_rect, _) = ui.allocate_exact_size(Vec2::new(width, body_height), Sense::hover());
    body(ui, body_rect, payload, state, ctx, &mut action);

    footer(ui, payload, state, ctx, now, &mut action);

    if state.copied_visible(now) {
        let remaining = state
            .copied_until
            .map_or(0.0, |until| (until - now).clamp(0.0, COPIED_SECONDS));
        if remaining > 0.0 {
            ui.ctx()
                .request_repaint_after(std::time::Duration::from_secs_f64(remaining));
        }
    }
    action
}

fn body(
    ui: &mut Ui,
    rect: Rect,
    payload: &DocumentPayload,
    state: &mut DocumentState,
    ctx: &mut DocumentCtx<'_>,
    action: &mut DocumentAction,
) {
    if rect.width() <= 2.0 || rect.height() <= 2.0 {
        return;
    }
    let area = rect.shrink2(Vec2::new(14.0, 12.0));
    if area.width() <= 40.0 || area.height() <= 40.0 {
        return;
    }
    let gap = 10.0;
    let left_width = ((area.width() - gap) * 0.45)
        .max(160.0)
        .min((area.width() - 140.0).max(160.0));
    let left = Rect::from_min_size(area.min, Vec2::new(left_width, area.height()));
    let right = Rect::from_min_max(egui::pos2(left.right() + gap, area.top()), area.max);
    let mut left_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(left)
            .layout(Layout::top_down(Align::Min)),
    );
    left_ui.spacing_mut().item_spacing = Vec2::ZERO;
    source_pane(&mut left_ui, left, payload, state, ctx, action);
    let mut right_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(right)
            .layout(Layout::top_down(Align::Min)),
    );
    right_ui.spacing_mut().item_spacing = Vec2::ZERO;
    result_pane(&mut right_ui, right, payload, state, ctx, action);
}

// ---------------------------------------------------------------------------
// Title bar
// ---------------------------------------------------------------------------

fn title_bar(
    ui: &mut Ui,
    ctx: &mut DocumentCtx<'_>,
    payload: &DocumentPayload,
    action: &mut DocumentAction,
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

    let mut left = ui.new_child(
        UiBuilder::new()
            .max_rect(Rect::from_min_max(
                rect.min + Vec2::new(16.0, 0.0),
                egui::pos2(rect.right() - 48.0, rect.bottom()),
            ))
            .layout(Layout::left_to_right(Align::Center)),
    );
    left.spacing_mut().item_spacing.x = 8.0;
    left.label(
        RichText::new(t(lang, "recognition.document.title"))
            .font(display_or_default(ui.ctx(), 16.0))
            .color(palette.ink),
    );
    let tone = if payload.error.is_some() {
        palette.danger
    } else {
        palette.primary_text
    };
    status_badge(
        &mut left,
        palette,
        t(lang, "recognition.document.badge.vision"),
        tone,
    );

    let mut right = ui.new_child(
        UiBuilder::new()
            .max_rect(Rect::from_min_max(
                egui::pos2(rect.right() - 44.0, rect.top()),
                rect.right_bottom(),
            ))
            .layout(Layout::right_to_left(Align::Center)),
    );
    if close_button(&mut right, ctx) {
        *action = DocumentAction::Close;
    }
}

fn close_button(ui: &mut Ui, ctx: &mut DocumentCtx<'_>) -> bool {
    let palette = ctx.palette;
    let tooltip = t(ctx.lang, "recognition.header.close");
    let (rect, response) = ui.allocate_exact_size(Vec2::splat(30.0), Sense::click());
    if response.hovered() || response.has_focus() {
        ui.painter().rect_filled(
            rect,
            CornerRadius::same(palette.radius_sm),
            palette.surface_2,
        );
    }
    if response.has_focus() {
        ui.painter().rect_stroke(
            rect,
            CornerRadius::same(palette.radius_sm),
            Stroke::new(1.0_f32, palette.primary_text),
            StrokeKind::Inside,
        );
    }
    let mut child = ui.new_child(
        UiBuilder::new()
            .max_rect(Rect::from_center_size(rect.center(), Vec2::splat(13.0)))
            .layout(Layout::centered_and_justified(egui::Direction::LeftToRight)),
    );
    let _ = ctx.icons.show(&mut child, Icon::Close, palette.muted, 13.0);
    let enabled = ui.is_enabled();
    let response = response.on_hover_text(tooltip);
    response.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, enabled, tooltip));
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    response.clicked()
}

/// Display copy normally uses the semibold face installed by [`crate::fonts`].
/// A host that renders before installing fonts still gets a proportional
/// fallback instead of egui panicking over an unbound font family.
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

/// A quiet chip whose only colour accent is a small dot, so the label stays
/// legible on both the light and the dark surface.
fn status_badge(ui: &mut Ui, palette: &Palette, text: &str, tone: Color32) {
    let galley = ui.painter().layout_no_wrap(
        text.to_owned(),
        FontId::new(11.0, FontFamily::Proportional),
        palette.ink_2,
    );
    let size = Vec2::new(galley.size().x + 28.0, 22.0);
    let (rect, response) = ui.allocate_exact_size(size, Sense::hover());
    ui.painter().rect(
        rect,
        CornerRadius::same(11),
        palette.surface_2,
        Stroke::new(1.0_f32, palette.line),
        StrokeKind::Inside,
    );
    ui.painter()
        .circle_filled(egui::pos2(rect.left() + 12.0, rect.center().y), 3.0, tone);
    ui.painter().galley(
        egui::pos2(rect.left() + 20.0, rect.center().y - galley.size().y / 2.0),
        galley,
        palette.ink_2,
    );
    let enabled = ui.is_enabled();
    response.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Label, enabled, text));
}

// ---------------------------------------------------------------------------
// Source pane
// ---------------------------------------------------------------------------

fn source_pane(
    ui: &mut Ui,
    rect: Rect,
    payload: &DocumentPayload,
    state: &mut DocumentState,
    ctx: &mut DocumentCtx<'_>,
    action: &mut DocumentAction,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    if rect.width() <= 24.0 || rect.height() <= 24.0 {
        return;
    }
    ui.painter().rect(
        rect,
        CornerRadius::same(palette.radius),
        palette.surface,
        Stroke::new(1.0_f32, palette.line),
        StrokeKind::Inside,
    );
    let head = Rect::from_min_size(rect.min, Vec2::new(rect.width(), PANE_HEAD_HEIGHT));
    ui.painter()
        .rect_filled(head, CornerRadius::same(palette.radius), palette.surface_2);
    ui.painter().hline(
        head.x_range(),
        head.bottom() - 0.5,
        Stroke::new(1.0_f32, palette.line),
    );

    let mut head_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(head.shrink2(Vec2::new(10.0, 0.0)))
            .layout(Layout::left_to_right(Align::Center)),
    );
    head_ui.spacing_mut().item_spacing.x = 8.0;
    head_ui.label(
        RichText::new(t(lang, "recognition.document.source.label"))
            .font(FontId::new(10.5, FontFamily::Monospace))
            .color(palette.muted),
    );
    let meta = region_meta(payload, state, lang);
    if !meta.is_empty() {
        head_ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            ui.add(
                Label::new(
                    RichText::new(meta)
                        .font(FontId::new(10.0, FontFamily::Monospace))
                        .color(palette.muted),
                )
                .truncate(),
            );
        });
    }

    let regions_height = if payload.regions.is_empty() {
        0.0
    } else {
        38.0
    };
    let stage = Rect::from_min_max(
        egui::pos2(rect.left() + 10.0, rect.top() + PANE_HEAD_HEIGHT + 8.0),
        egui::pos2(
            rect.right() - 10.0,
            (rect.bottom() - regions_height - 8.0).max(rect.top() + PANE_HEAD_HEIGHT + 12.0),
        ),
    );
    if stage.width() > 4.0 && stage.height() > 4.0 {
        ui.painter().rect(
            stage,
            CornerRadius::same(palette.radius_sm),
            palette.surface_2,
            Stroke::new(1.0_f32, palette.line),
            StrokeKind::Inside,
        );
        let mut stage_ui = ui.new_child(
            UiBuilder::new()
                .max_rect(stage)
                .layout(Layout::top_down(Align::Min)),
        );
        stage_ui.spacing_mut().item_spacing = Vec2::ZERO;
        if let Some(image_rect) = draw_source_image(&mut stage_ui, stage, payload, ctx) {
            draw_frames(&stage_ui, payload, state, image_rect, palette);
            if state.is_framing() && image_rect.is_positive() {
                let response = stage_ui.interact(
                    image_rect,
                    stage_ui.id().with("document-frame-draw"),
                    Sense::drag(),
                );
                let region = payload
                    .region(state.active_region().unwrap_or_default())
                    .filter(|region| region.width > 0 && region.height > 0);
                let to_source = |point: Pos2| -> Option<Pos2> {
                    let region = region?;
                    Some(egui::pos2(
                        ((point.x - image_rect.left()) / image_rect.width() * region.width as f32)
                            .clamp(0.0, region.width as f32),
                        ((point.y - image_rect.top()) / image_rect.height() * region.height as f32)
                            .clamp(0.0, region.height as f32),
                    ))
                };
                if response.drag_started() {
                    state.frame_start = response.interact_pointer_pos().and_then(to_source);
                    state.frame_current = state.frame_start;
                }
                if response.dragged() {
                    if let Some(point) = response.interact_pointer_pos().and_then(to_source) {
                        state.frame_current = Some(point);
                    }
                }
                if let (Some(start), Some(current)) = (state.frame_start, state.frame_current) {
                    let preview = Rect::from_two_pos(
                        image_rect.min
                            + Vec2::new(
                                start.x / region.map_or(1.0, |region| region.width as f32)
                                    * image_rect.width(),
                                start.y / region.map_or(1.0, |region| region.height as f32)
                                    * image_rect.height(),
                            ),
                        image_rect.min
                            + Vec2::new(
                                current.x / region.map_or(1.0, |region| region.width as f32)
                                    * image_rect.width(),
                                current.y / region.map_or(1.0, |region| region.height as f32)
                                    * image_rect.height(),
                            ),
                    );
                    stage_ui.painter().rect_stroke(
                        preview,
                        CornerRadius::same(1),
                        Stroke::new(1.5_f32, palette.primary),
                        StrokeKind::Inside,
                    );
                }
                if response.drag_stopped() {
                    if let (Some(start), Some(current)) = (state.frame_start, state.frame_current) {
                        let box_ = [
                            start.x.min(current.x),
                            start.y.min(current.y),
                            start.x.max(current.x),
                            start.y.max(current.y),
                        ];
                        if box_[2] - box_[0] >= 4.0 && box_[3] - box_[1] >= 4.0 {
                            if let Some(target) = state.framing.clone() {
                                *action = DocumentAction::FrameFigure {
                                    figure_id: target.figure_id,
                                    block_id: target.block_id,
                                    box_: Some(box_),
                                };
                                state.cancel_framing();
                            }
                        } else {
                            state.frame_start = None;
                            state.frame_current = None;
                        }
                    }
                }
            }
        }
    }

    if !payload.regions.is_empty() {
        let list_rect = Rect::from_min_max(
            egui::pos2(rect.left() + 10.0, rect.bottom() - regions_height),
            egui::pos2(rect.right() - 10.0, rect.bottom() - 6.0),
        );
        region_list(ui, list_rect, payload, state, ctx);
    }
}

fn region_meta(payload: &DocumentPayload, state: &DocumentState, lang: Language) -> String {
    let Some(region) = active_region(payload, state) else {
        return if payload.page_width > 0 && payload.page_height > 0 {
            format!("{} × {}", payload.page_width, payload.page_height)
        } else {
            String::new()
        };
    };
    let number = payload
        .regions
        .iter()
        .position(|item| item.id == region.id)
        .map_or(1, |index| index + 1);
    let label = if region.label.trim().is_empty() {
        t(lang, "recognition.document.source.region-option")
            .replace("{number}", &number.to_string())
    } else {
        region.label.clone()
    };
    if region.width > 0 && region.height > 0 {
        format!("{label} · {} × {}", region.width, region.height)
    } else {
        label
    }
}

fn active_region<'a>(
    payload: &'a DocumentPayload,
    state: &DocumentState,
) -> Option<&'a DocumentRegion> {
    if let Some(id) = state.active_region.as_deref() {
        if let Some(region) = payload.regions.iter().find(|region| region.id == id) {
            return Some(region);
        }
    }
    payload.regions.first()
}

fn draw_source_image(
    ui: &mut Ui,
    stage: Rect,
    payload: &DocumentPayload,
    ctx: &mut DocumentCtx<'_>,
) -> Option<Rect> {
    let lang = ctx.lang;
    let content = stage.shrink(10.0);
    if content.width() <= 2.0 || content.height() <= 2.0 {
        return None;
    }
    let Some(bytes) = payload
        .image_png
        .as_deref()
        .filter(|bytes| !bytes.is_empty())
    else {
        image_placeholder(ui, ctx, content, pick(lang, "没有源图", "No source image"));
        return None;
    };
    if !has_png_signature(bytes) {
        image_placeholder(
            ui,
            ctx,
            content,
            pick(
                lang,
                "源图无法显示",
                "The source image could not be displayed",
            ),
        );
        return None;
    }
    let key = format!("document-source-{:x}", fnv1a(bytes));
    let Some(texture) = ctx
        .images
        .texture_bytes(ui.ctx(), &key, bytes, IMAGE_TEXTURE_SIDE)
    else {
        image_placeholder(
            ui,
            ctx,
            content,
            pick(
                lang,
                "源图无法显示",
                "The source image could not be displayed",
            ),
        );
        return None;
    };
    let natural = texture.size_vec2();
    if natural.x <= 0.0 || natural.y <= 0.0 {
        image_placeholder(
            ui,
            ctx,
            content,
            pick(
                lang,
                "源图无法显示",
                "The source image could not be displayed",
            ),
        );
        return None;
    }
    let fit = (content.width() / natural.x)
        .min(content.height() / natural.y)
        .max(0.0);
    let size = (natural * fit).min(content.size()).max(Vec2::splat(1.0));
    let image_rect = Rect::from_center_size(content.center(), size);
    let response = ui.put(
        image_rect,
        egui::Image::from_texture(egui::load::SizedTexture::from_handle(&texture))
            .fit_to_exact_size(size),
    );
    let enabled = ui.is_enabled();
    response.widget_info(|| {
        egui::WidgetInfo::labeled(
            egui::WidgetType::Image,
            enabled,
            t(lang, "recognition.document.source.label"),
        )
    });
    Some(image_rect)
}

fn image_placeholder(ui: &mut Ui, ctx: &mut DocumentCtx<'_>, rect: Rect, message: &str) {
    let palette = ctx.palette;
    let mut child = ui.new_child(
        UiBuilder::new()
            .max_rect(rect)
            .layout(Layout::top_down(Align::Center)),
    );
    child.add_space(((rect.height() - 70.0) / 2.0).max(8.0));
    let _ = ctx.icons.show(&mut child, Icon::Image, palette.faint, 28.0);
    child.add_space(8.0);
    child.add(
        Label::new(RichText::new(message).size(12.0).color(palette.muted))
            .wrap_mode(TextWrapMode::Wrap),
    );
}

fn draw_frames(
    ui: &Ui,
    payload: &DocumentPayload,
    state: &DocumentState,
    image_rect: Rect,
    palette: &Palette,
) {
    let Some(region) = active_region(payload, state) else {
        return;
    };
    let width = region.width as f32;
    let height = region.height as f32;
    if width <= 0.0 || height <= 0.0 || image_rect.width() <= 1.0 {
        return;
    }
    let painter = ui.painter().with_clip_rect(image_rect);
    for block in payload
        .blocks
        .iter()
        .filter(|block| block.region_id == region.id)
    {
        let Some(bbox) = block.bbox else {
            continue;
        };
        let x0 = image_rect.left() + (bbox.x0 / width).clamp(0.0, 1.0) * image_rect.width();
        let y0 = image_rect.top() + (bbox.y0 / height).clamp(0.0, 1.0) * image_rect.height();
        let x1 = image_rect.left() + (bbox.x1 / width).clamp(0.0, 1.0) * image_rect.width();
        let y1 = image_rect.top() + (bbox.y1 / height).clamp(0.0, 1.0) * image_rect.height();
        let frame = Rect::from_min_max(egui::pos2(x0, y0), egui::pos2(x1, y1));
        if !frame.is_positive() {
            continue;
        }
        let is_figure = block.kind == BlockKind::Figure;
        if is_figure {
            painter.rect_filled(
                frame,
                CornerRadius::same(2),
                with_alpha(palette.primary, 22),
            );
        }
        painter.rect_stroke(
            frame,
            CornerRadius::same(2),
            Stroke::new(
                if is_figure { 1.5_f32 } else { 1.0_f32 },
                if is_figure {
                    palette.primary
                } else {
                    palette.line_2
                },
            ),
            StrokeKind::Inside,
        );
        if frame.height() > 26.0 {
            painter.text(
                frame.left_top() + Vec2::new(3.0, 2.0),
                Align2::LEFT_TOP,
                format!("#{}", block.order + 1),
                FontId::new(9.0, FontFamily::Monospace),
                if is_figure {
                    palette.primary_text
                } else {
                    palette.muted
                },
            );
        }
    }
}

fn region_list(
    ui: &mut Ui,
    rect: Rect,
    payload: &DocumentPayload,
    state: &mut DocumentState,
    ctx: &mut DocumentCtx<'_>,
) {
    if rect.width() <= 8.0 || rect.height() <= 8.0 {
        return;
    }
    let palette = ctx.palette;
    let lang = ctx.lang;
    let mut list_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(rect)
            .layout(Layout::top_down(Align::Min)),
    );
    list_ui.spacing_mut().item_spacing = Vec2::ZERO;
    let active = active_region(payload, state).map(|region| region.id.clone());
    egui::ScrollArea::horizontal()
        .id_salt("document-region-scroll")
        .max_height(rect.height())
        .auto_shrink([false, true])
        .show(&mut list_ui, |ui| {
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 6.0;
                ui.label(
                    RichText::new(t(lang, "recognition.document.source.region-label"))
                        .font(FontId::new(10.0, FontFamily::Monospace))
                        .color(palette.muted),
                );
                for (index, region) in payload.regions.iter().enumerate() {
                    let selected = active.as_deref() == Some(region.id.as_str());
                    let label = if region.label.trim().is_empty() {
                        t(lang, "recognition.document.source.region-option")
                            .replace("{number}", &(index + 1).to_string())
                    } else {
                        region.label.clone()
                    };
                    let response = ui.add(
                        egui::Button::new(RichText::new(label).size(11.0).color(if selected {
                            palette.on_primary
                        } else {
                            palette.ink_2
                        }))
                        .fill(if selected {
                            palette.primary
                        } else {
                            palette.surface_3
                        })
                        .stroke(Stroke::new(
                            1.0_f32,
                            if selected {
                                palette.primary
                            } else {
                                palette.line_2
                            },
                        ))
                        .corner_radius(CornerRadius::same(11))
                        .min_size(Vec2::new(0.0, 24.0)),
                    );
                    if response.clicked() {
                        state.active_region = Some(region.id.clone());
                    }
                }
            });
        });
}

// ---------------------------------------------------------------------------
// Result pane
// ---------------------------------------------------------------------------

fn result_pane(
    ui: &mut Ui,
    rect: Rect,
    payload: &DocumentPayload,
    state: &mut DocumentState,
    ctx: &mut DocumentCtx<'_>,
    action: &mut DocumentAction,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    if rect.width() <= 24.0 || rect.height() <= 24.0 {
        return;
    }
    ui.painter().rect(
        rect,
        CornerRadius::same(palette.radius),
        palette.surface,
        Stroke::new(1.0_f32, palette.line),
        StrokeKind::Inside,
    );
    let head = Rect::from_min_size(rect.min, Vec2::new(rect.width(), PANE_HEAD_HEIGHT));
    ui.painter()
        .rect_filled(head, CornerRadius::same(palette.radius), palette.surface_2);
    ui.painter().hline(
        head.x_range(),
        head.bottom() - 0.5,
        Stroke::new(1.0_f32, palette.line),
    );

    let mut head_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(head.shrink2(Vec2::new(10.0, 0.0)))
            .layout(Layout::left_to_right(Align::Center)),
    );
    head_ui.spacing_mut().item_spacing.x = 8.0;
    head_ui.label(
        RichText::new(t(lang, "recognition.document.result.label"))
            .font(FontId::new(10.5, FontFamily::Monospace))
            .color(palette.muted),
    );
    let summary = summary_text(payload, lang);
    head_ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
        ui.add(
            Label::new(
                RichText::new(summary)
                    .font(FontId::new(10.0, FontFamily::Monospace))
                    .color(if payload.warnings.is_empty() {
                        palette.muted
                    } else {
                        palette.warn
                    }),
            )
            .truncate(),
        );
    });

    let content = Rect::from_min_max(
        egui::pos2(rect.left() + 12.0, rect.top() + PANE_HEAD_HEIGHT + 8.0),
        egui::pos2(rect.right() - 12.0, rect.bottom() - 10.0),
    );
    if content.width() <= 8.0 || content.height() <= 8.0 {
        return;
    }
    let mut content_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(content)
            .layout(Layout::top_down(Align::Min)),
    );
    content_ui.spacing_mut().item_spacing = Vec2::new(0.0, 8.0);

    if let Some(error) = payload.error.as_deref() {
        error_banner(&mut content_ui, palette, error);
    }

    if state.show_markdown {
        markdown_view(&mut content_ui, payload, state, palette, lang);
    } else {
        blocks_view(&mut content_ui, payload, state, ctx, action);
    }
}

fn summary_text(payload: &DocumentPayload, lang: Language) -> String {
    let template = if payload.warnings.is_empty() {
        t(lang, "recognition.document.summary.blocks")
    } else {
        t(lang, "recognition.document.summary.warnings")
    };
    template
        .replace("{blocks}", &payload.blocks.len().to_string())
        .replace("{figures}", &payload.figures.len().to_string())
        .replace("{warnings}", &payload.warnings.len().to_string())
}

fn error_banner(ui: &mut Ui, palette: &Palette, error: &str) {
    Frame::new()
        .fill(blend(palette.surface, palette.danger, 0.10))
        .stroke(Stroke::new(1.0_f32, palette.danger))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .inner_margin(Margin::symmetric(10, 8))
        .show(ui, |ui| {
            ui.add(
                Label::new(RichText::new(error).size(11.5).color(palette.danger))
                    .wrap_mode(TextWrapMode::Wrap),
            );
        });
}

fn markdown_view(
    ui: &mut Ui,
    payload: &DocumentPayload,
    state: &DocumentState,
    palette: &Palette,
    lang: Language,
) {
    let markdown = state.current_markdown(payload);
    egui::ScrollArea::vertical()
        .id_salt("document-markdown-scroll")
        .auto_shrink([false, false])
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            if markdown.trim().is_empty() {
                ui.add_space(18.0);
                ui.add(
                    Label::new(
                        RichText::new(t(lang, "recognition.document.result.empty"))
                            .size(12.5)
                            .color(palette.muted),
                    )
                    .wrap_mode(TextWrapMode::Wrap),
                );
                return;
            }
            ui.add(
                Label::new(
                    RichText::new(markdown)
                        .size(12.5)
                        .font(FontId::new(12.5, FontFamily::Monospace))
                        .color(palette.ink),
                )
                .selectable(true)
                .wrap_mode(TextWrapMode::Wrap),
            );
        });
}

fn blocks_view(
    ui: &mut Ui,
    payload: &DocumentPayload,
    state: &mut DocumentState,
    ctx: &mut DocumentCtx<'_>,
    action: &mut DocumentAction,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    egui::ScrollArea::vertical()
        .id_salt("document-blocks-scroll")
        .auto_shrink([false, false])
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.spacing_mut().item_spacing = Vec2::new(0.0, 8.0);

            warnings_banner(ui, payload, palette, lang, action);

            if payload.blocks.is_empty() {
                ui.add_space(18.0);
                ui.add(
                    Label::new(
                        RichText::new(t(lang, "recognition.document.result.empty"))
                            .size(12.5)
                            .color(palette.muted),
                    )
                    .wrap_mode(TextWrapMode::Wrap),
                );
                return;
            }
            for (index, block) in payload.blocks.iter().enumerate() {
                block_card(ui, payload, state, ctx, block, index, action);
            }
            ui.add_space(10.0);
        });
}

fn warnings_banner(
    ui: &mut Ui,
    payload: &DocumentPayload,
    palette: &Palette,
    lang: Language,
    action: &mut DocumentAction,
) {
    let mut seen: Vec<(&str, &str)> = Vec::new();
    let mut shown = 0usize;
    for warning in &payload.warnings {
        if seen
            .iter()
            .any(|(region, code)| *region == warning.region_id && *code == warning.code)
        {
            continue;
        }
        seen.push((&warning.region_id, &warning.code));
        if shown >= 3 {
            break;
        }
        shown += 1;
        Frame::new()
            .fill(blend(palette.surface, palette.danger, 0.08))
            .stroke(Stroke::new(1.0_f32, palette.danger))
            .corner_radius(CornerRadius::same(palette.radius_sm))
            .inner_margin(Margin::symmetric(9, 6))
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    ui.spacing_mut().item_spacing.x = 8.0;
                    ui.add(
                        Label::new(
                            RichText::new(
                                t(lang, "recognition.document.block.region-error")
                                    .replace("{code}", &warning.code),
                            )
                            .size(11.0)
                            .font(FontId::new(11.0, FontFamily::Monospace))
                            .color(palette.danger),
                        )
                        .truncate(),
                    );
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        let enabled = !warning.region_id.is_empty();
                        let response = action_button(
                            ui,
                            palette,
                            t(lang, "recognition.document.block.retry"),
                            ButtonKind::Danger,
                            enabled,
                        );
                        if response.clicked() && enabled {
                            offer(
                                action,
                                DocumentAction::RetryRegion {
                                    region_id: warning.region_id.clone(),
                                },
                            );
                        }
                    });
                });
            });
        ui.add_space(2.0);
    }
    if payload.warnings.len() > shown {
        ui.label(
            RichText::new(format!("+{}", payload.warnings.len().saturating_sub(shown)))
                .size(10.0)
                .font(FontId::new(10.0, FontFamily::Monospace))
                .color(palette.muted),
        );
    }
}

fn block_card(
    ui: &mut Ui,
    payload: &DocumentPayload,
    state: &mut DocumentState,
    ctx: &mut DocumentCtx<'_>,
    block: &DocumentBlock,
    index: usize,
    action: &mut DocumentAction,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    Frame::new()
        .fill(palette.surface)
        .stroke(Stroke::new(1.0_f32, palette.line))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .inner_margin(Margin::symmetric(12, 8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());

            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 6.0;
                type_chip(ui, palette, block.kind.label(lang));
                ui.label(
                    RichText::new(format!("#{}", block.order + 1))
                        .font(FontId::new(10.0, FontFamily::Monospace))
                        .color(palette.muted),
                );
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    ui.spacing_mut().item_spacing.x = 4.0;
                    let total = payload.blocks.len();
                    let can_down = index + 1 < total;
                    if mini_button(
                        ui,
                        palette,
                        t(lang, "recognition.document.block.move-down"),
                        can_down,
                    )
                    .clicked()
                        && can_down
                    {
                        offer(
                            action,
                            DocumentAction::MoveBlock {
                                block_id: block.id.clone(),
                                target_index: index + 1,
                            },
                        );
                    }
                    let can_up = index > 0;
                    if mini_button(
                        ui,
                        palette,
                        t(lang, "recognition.document.block.move-up"),
                        can_up,
                    )
                    .clicked()
                        && can_up
                    {
                        offer(
                            action,
                            DocumentAction::MoveBlock {
                                block_id: block.id.clone(),
                                target_index: index - 1,
                            },
                        );
                    }
                });
            });

            ui.add_space(4.0);
            match block.kind {
                BlockKind::Heading => text_block(
                    ui,
                    state,
                    block,
                    action,
                    display_or_default(ui.ctx(), 15.0),
                    palette.ink,
                    1,
                ),
                BlockKind::Paragraph => text_block(
                    ui,
                    state,
                    block,
                    action,
                    FontId::new(13.5, FontFamily::Proportional),
                    palette.ink,
                    2,
                ),
                BlockKind::Caption => text_block(
                    ui,
                    state,
                    block,
                    action,
                    FontId::new(12.0, FontFamily::Proportional),
                    palette.muted,
                    1,
                ),
                BlockKind::Formula => formula_block(ui, state, block, action, palette, lang),
                BlockKind::Figure => figure_block(ui, payload, block, state, action, ctx),
            }

            if !block.issues.is_empty() {
                ui.add_space(4.0);
                let text = block
                    .issues
                    .iter()
                    .map(|code| issue_text(code, lang))
                    .collect::<Vec<_>>()
                    .join(" · ");
                ui.add(
                    Label::new(
                        RichText::new(text)
                            .size(10.0)
                            .font(FontId::new(10.0, FontFamily::Monospace))
                            .color(palette.warn),
                    )
                    .wrap_mode(TextWrapMode::Wrap),
                );
            }
        });
}

fn type_chip(ui: &mut Ui, palette: &Palette, text: &str) {
    Frame::new()
        .fill(palette.surface_2)
        .corner_radius(CornerRadius::same(9))
        .inner_margin(Margin::symmetric(7, 2))
        .show(ui, |ui| {
            ui.label(RichText::new(text).size(10.5).color(palette.muted));
        });
}

fn text_block(
    ui: &mut Ui,
    state: &mut DocumentState,
    block: &DocumentBlock,
    action: &mut DocumentAction,
    font: FontId,
    color: Color32,
    rows: usize,
) {
    let id = egui::Id::new(("document-block-edit", block.id.as_str()));
    let mut draft = state.text_draft(block);
    let editing = ui.memory(|memory| memory.has_focus(id));
    let committed_by_enter = editing && take_enter_key(ui);
    let response = ui.add(
        egui::TextEdit::multiline(&mut draft)
            .id(id)
            .desired_width(f32::INFINITY)
            .desired_rows(rows)
            .font(font)
            .text_color(color)
            .char_limit(MAX_TEXT_CHARS)
            .frame(false)
            .margin(Margin::symmetric(0, 2)),
    );
    if response.changed() {
        state.drafts.insert(block.id.clone(), draft.clone());
    }
    if (response.lost_focus() || committed_by_enter)
        && draft != block.text
        && state.accept_edit(&block.id, &draft)
    {
        offer(
            action,
            DocumentAction::EditBlock {
                block_id: block.id.clone(),
                text: draft,
            },
        );
    }
}

fn formula_block(
    ui: &mut Ui,
    state: &mut DocumentState,
    block: &DocumentBlock,
    action: &mut DocumentAction,
    palette: &Palette,
    lang: Language,
) {
    ui.label(
        RichText::new(t(lang, "recognition.document.formula.edit-label"))
            .font(FontId::new(9.5, FontFamily::Monospace))
            .color(palette.muted),
    );
    ui.add_space(3.0);

    let id = egui::Id::new(("document-formula-edit", block.id.as_str()));
    let mut draft = state.formula_draft(block);
    let editing = ui.memory(|memory| memory.has_focus(id));
    let committed_by_enter = editing && take_enter_key(ui);
    let response = ui.add(
        egui::TextEdit::multiline(&mut draft)
            .id(id)
            .desired_width(f32::INFINITY)
            .desired_rows(2)
            .font(FontId::new(13.0, FontFamily::Monospace))
            .text_color(palette.ink)
            .background_color(palette.surface_2)
            .char_limit(MAX_LATEX_CHARS)
            .margin(Margin::symmetric(7, 5)),
    );
    if response.changed() {
        state.formula_drafts.insert(block.id.clone(), draft.clone());
    }
    if (response.lost_focus() || committed_by_enter)
        && draft != default_formula_source(block)
        && state.accept_edit(&block.id, &draft)
    {
        offer(
            action,
            DocumentAction::SetFormula {
                block_id: block.id.clone(),
                latex: draft,
            },
        );
    }

    ui.add_space(5.0);
    ui.label(
        RichText::new(pick(lang, "线性文本", "Linear text"))
            .font(FontId::new(9.5, FontFamily::Monospace))
            .color(palette.muted),
    );
    ui.add_space(2.0);
    if block.linear_text.trim().is_empty() {
        ui.label(
            RichText::new(pick(lang, "没有线性文本", "No linear text"))
                .size(11.0)
                .color(palette.faint),
        );
    } else {
        ui.add(
            Label::new(
                RichText::new(block.linear_text.as_str())
                    .size(11.0)
                    .font(FontId::new(11.0, FontFamily::Monospace))
                    .color(palette.ink_2),
            )
            .selectable(true)
            .wrap_mode(TextWrapMode::Wrap),
        );
    }
}

fn figure_block(
    ui: &mut Ui,
    payload: &DocumentPayload,
    block: &DocumentBlock,
    state: &mut DocumentState,
    action: &mut DocumentAction,
    ctx: &mut DocumentCtx<'_>,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let figure = figure_for_block(payload, block);

    let (status_text, status_tone) = figure.map_or(
        (
            pick(lang, "缺少插图数据", "Missing figure data"),
            palette.warn,
        ),
        |figure| match figure.status {
            FigureStatus::Ok => (pick(lang, "已就绪", "Ready"), palette.ok),
            FigureStatus::Failed => (pick(lang, "识别失败", "Failed"), palette.danger),
            FigureStatus::Pending => (t(lang, "recognition.document.figure.pending"), palette.warn),
        },
    );
    status_badge(ui, palette, status_text, status_tone);
    ui.add_space(5.0);

    let bbox = block.bbox.or_else(|| figure.and_then(|figure| figure.bbox));
    match bbox {
        Some(bbox) => ui.label(
            RichText::new(format!(
                "{:.0},{:.0} → {:.0},{:.0}",
                bbox.x0, bbox.y0, bbox.x1, bbox.y1
            ))
            .font(FontId::new(10.0, FontFamily::Monospace))
            .color(palette.muted),
        ),
        None => ui.label(
            RichText::new(pick(
                lang,
                "尚未框选范围，请先框选图表",
                "No frame yet; frame the figure first",
            ))
            .size(10.5)
            .color(palette.warn),
        ),
    };
    if let Some(figure) = figure {
        if figure.width > 0 && figure.height > 0 {
            ui.add_space(2.0);
            ui.label(
                RichText::new(
                    t(lang, "recognition.document.figure.size")
                        .replace("{width}", &figure.width.to_string())
                        .replace("{height}", &figure.height.to_string()),
                )
                .font(FontId::new(10.0, FontFamily::Monospace))
                .color(palette.muted),
            );
        }
    }

    if let Some(figure) = figure {
        if let Some(bytes) = figure
            .image_png
            .as_deref()
            .filter(|bytes| !bytes.is_empty())
        {
            if has_png_signature(bytes) {
                if let Some(texture) = ctx.images.texture_bytes(
                    ui.ctx(),
                    &format!("document-figure-{:x}", fnv1a(bytes)),
                    bytes,
                    FIGURE_TEXTURE_SIDE,
                ) {
                    let natural = texture.size_vec2();
                    if natural.x > 0.0 && natural.y > 0.0 {
                        ui.add_space(6.0);
                        let max_width = ui.available_width().max(1.0);
                        let scale = (max_width / natural.x).min(220.0 / natural.y).max(0.01);
                        let size = (natural * scale).max(Vec2::splat(1.0));
                        let response = ui.add(
                            egui::Image::from_texture(egui::load::SizedTexture::from_handle(
                                &texture,
                            ))
                            .fit_to_exact_size(size),
                        );
                        let enabled = ui.is_enabled();
                        let label = block.text.trim();
                        let label = if label.is_empty() {
                            t(lang, "recognition.document.type.figure")
                        } else {
                            label
                        };
                        response.widget_info(|| {
                            egui::WidgetInfo::labeled(egui::WidgetType::Image, enabled, label)
                        });
                    }
                }
            }
        } else {
            pending_figure_box(
                ui,
                ctx,
                pick(lang, "没有可显示的插图", "The figure image is unavailable"),
            );
        }
        if !figure.issue.trim().is_empty() {
            ui.add_space(4.0);
            ui.add(
                Label::new(
                    RichText::new(figure.issue.as_str())
                        .size(10.0)
                        .color(palette.danger),
                )
                .wrap_mode(TextWrapMode::Wrap),
            );
        }
    } else {
        pending_figure_box(ui, ctx, pick(lang, "缺少插图数据", "Missing figure data"));
    }

    ui.add_space(6.0);
    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 6.0;
        let frame_enabled = figure.is_some();
        if action_button(
            ui,
            palette,
            pick(lang, "框选图表", "Frame figure"),
            ButtonKind::Default,
            frame_enabled,
        )
        .clicked()
            && frame_enabled
        {
            if let Some(figure) = figure {
                state.start_framing(figure.id.clone(), block.id.clone(), block.region_id.clone());
            }
        }
        let export_enabled = figure.is_some_and(|figure| figure.status == FigureStatus::Ok);
        if action_button(
            ui,
            palette,
            pick(lang, "导出图", "Export figure"),
            ButtonKind::Default,
            export_enabled,
        )
        .clicked()
            && export_enabled
        {
            if let Some(figure) = figure {
                offer(
                    action,
                    DocumentAction::ExportFigure {
                        figure_id: figure.id.clone(),
                    },
                );
            }
        }
        if action_button(
            ui,
            palette,
            pick(lang, "复制图", "Copy figure"),
            ButtonKind::Subtle,
            export_enabled,
        )
        .clicked()
            && export_enabled
        {
            if let Some(figure) = figure {
                offer(
                    action,
                    DocumentAction::CopyFigure {
                        figure_id: figure.id.clone(),
                    },
                );
            }
        }
    });
}

fn pending_figure_box(ui: &mut Ui, ctx: &mut DocumentCtx<'_>, message: &str) {
    let palette = ctx.palette;
    Frame::new()
        .fill(palette.surface_2)
        .stroke(Stroke::new(1.0_f32, palette.warn))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .inner_margin(Margin::symmetric(10, 8))
        .show(ui, |ui| {
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                let _ = ctx.icons.show(ui, Icon::Image, palette.warn, 16.0);
                ui.add(
                    Label::new(RichText::new(message).size(11.0).color(palette.muted))
                        .wrap_mode(TextWrapMode::Wrap),
                );
            });
        });
}

fn mini_button(ui: &mut Ui, palette: &Palette, label: &str, enabled: bool) -> egui::Response {
    let color = if enabled {
        palette.ink_2
    } else {
        palette.faint
    };
    ui.add_enabled(
        enabled,
        egui::Button::new(RichText::new(label).size(10.5).color(color))
            .fill(palette.surface_2)
            .stroke(Stroke::new(1.0_f32, palette.line))
            .corner_radius(CornerRadius::same(palette.radius_sm))
            .min_size(Vec2::new(0.0, 21.0)),
    )
}

fn action_button(
    ui: &mut Ui,
    palette: &Palette,
    label: &str,
    kind: ButtonKind,
    enabled: bool,
) -> egui::Response {
    let response = ui
        .add_enabled_ui(enabled, |ui| widgets::button(ui, palette, label, kind))
        .inner;
    if response.has_focus() {
        ui.painter().rect_stroke(
            response.rect,
            CornerRadius::same(palette.radius_sm),
            Stroke::new(1.0_f32, palette.primary_text),
            StrokeKind::Inside,
        );
    }
    response
}

// ---------------------------------------------------------------------------
// Footer
// ---------------------------------------------------------------------------

fn footer(
    ui: &mut Ui,
    payload: &DocumentPayload,
    state: &mut DocumentState,
    ctx: &mut DocumentCtx<'_>,
    now: f64,
    action: &mut DocumentAction,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let width = ui.available_width();
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, FOOTER_HEIGHT), Sense::hover());
    if rect.width() <= 1.0 {
        return;
    }
    let painter = ui.painter();
    painter.rect_filled(rect, CornerRadius::same(0), palette.surface);
    painter.hline(
        rect.x_range(),
        rect.top() + 0.5,
        Stroke::new(1.0_f32, palette.line),
    );

    let button_area = (rect.width() * 0.62).clamp(240.0, 420.0);
    let summary_rect = Rect::from_min_max(
        rect.min + Vec2::new(18.0, 0.0),
        egui::pos2(
            (rect.right() - button_area).max(rect.left() + 40.0),
            rect.bottom(),
        ),
    );
    let mut summary = ui.new_child(
        UiBuilder::new()
            .max_rect(summary_rect)
            .layout(Layout::left_to_right(Align::Center)),
    );
    summary.spacing_mut().item_spacing.x = 8.0;
    if let Some(error) = payload.error.as_deref() {
        status_badge(
            &mut summary,
            palette,
            &short_text(error, 64),
            palette.danger,
        );
    } else {
        summary.add(
            Label::new(RichText::new(summary_text(payload, lang)).size(11.5).color(
                if payload.warnings.is_empty() {
                    palette.muted
                } else {
                    palette.warn
                },
            ))
            .truncate(),
        );
        if state.copied_visible(now) {
            status_badge(
                &mut summary,
                palette,
                t(lang, "recognition.document.action.copied"),
                palette.ok,
            );
        }
    }

    let buttons_rect = Rect::from_min_max(
        egui::pos2(
            (rect.right() - button_area).max(rect.left() + 40.0),
            rect.top(),
        ),
        rect.max - Vec2::new(18.0, 0.0),
    );
    let mut buttons = ui.new_child(
        UiBuilder::new()
            .max_rect(buttons_rect)
            .layout(Layout::right_to_left(Align::Center)),
    );
    buttons.spacing_mut().item_spacing.x = 8.0;

    let markdown_ready = payload.has_markdown();
    if action_button(
        &mut buttons,
        palette,
        t(lang, "recognition.document.action.export-markdown"),
        ButtonKind::Primary,
        markdown_ready,
    )
    .clicked()
        && markdown_ready
    {
        offer(action, DocumentAction::ExportMarkdown);
    }
    if action_button(
        &mut buttons,
        palette,
        t(lang, "recognition.document.action.copy-markdown"),
        ButtonKind::Default,
        markdown_ready,
    )
    .clicked()
        && markdown_ready
    {
        state.mark_copied(now);
        offer(action, DocumentAction::CopyMarkdown);
    }
    let toggle_label = if state.show_markdown {
        pick(lang, "块列表", "Block list")
    } else {
        pick(lang, "Markdown 预览", "Markdown preview")
    };
    if action_button(
        &mut buttons,
        palette,
        toggle_label,
        ButtonKind::Subtle,
        true,
    )
    .clicked()
    {
        state.show_markdown = !state.show_markdown;
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn offer(action: &mut DocumentAction, next: DocumentAction) {
    if matches!(action, DocumentAction::None) {
        *action = next;
    }
}

/// Consume a plain Enter press so a multiline editor commits instead of
/// inserting a newline; Shift+Enter keeps the newline behaviour.
fn take_enter_key(ui: &Ui) -> bool {
    let pressed = ui.input(|input| input.key_pressed(egui::Key::Enter) && !input.modifiers.shift);
    if pressed {
        ui.input_mut(|input| {
            input.events.retain(|event| {
                !matches!(
                    event,
                    egui::Event::Key {
                        key: egui::Key::Enter,
                        pressed: true,
                        ..
                    }
                )
            });
        });
    }
    pressed
}

fn figure_for_block<'a>(
    payload: &'a DocumentPayload,
    block: &DocumentBlock,
) -> Option<&'a DocumentFigure> {
    figure_in(&payload.figures, block)
}

fn figure_in<'a>(
    figures: &'a [DocumentFigure],
    block: &DocumentBlock,
) -> Option<&'a DocumentFigure> {
    if let Some(id) = block.figure_id.as_deref() {
        if let Some(figure) = figures.iter().find(|figure| figure.id == id) {
            return Some(figure);
        }
    }
    figures.iter().find(|figure| figure.block_id == block.id)
}

fn default_formula_source(block: &DocumentBlock) -> String {
    if block.latex.trim().is_empty() {
        block.text.clone()
    } else {
        block.latex.clone()
    }
}

fn issue_text(code: &str, lang: Language) -> String {
    let key: Option<&'static str> = match code {
        "text-only" => Some("recognition.document.warning.text-only"),
        "inferred-coord-space" => Some("recognition.document.warning.inferred-coord-space"),
        "page-size-fallback" => Some("recognition.document.warning.page-size-fallback"),
        "unclosed-formula" => Some("recognition.document.warning.unclosed-formula"),
        "text-as-latex" => Some("recognition.document.warning.text-as-latex"),
        "missing-latex" => Some("recognition.document.warning.missing-latex"),
        "no-vision" => Some("recognition.document.error.no-vision"),
        "vision-failed" => Some("recognition.document.error.vision-failed"),
        "invalid-latex" => Some("recognition.document.error.invalid-latex"),
        "unframed-figure" => Some("recognition.document.error.unframed-figure"),
        "write-failed" => Some("recognition.document.error.write-failed"),
        "invalid-image" => Some("recognition.document.error.invalid-image"),
        "invalid-request" => Some("recognition.document.error.invalid-request"),
        "unavailable" => Some("recognition.document.error.unavailable"),
        _ => None,
    };
    match key {
        Some(key) => t(lang, key).to_owned(),
        None => code.to_owned(),
    }
}

fn short_text(value: &str, maximum: usize) -> String {
    let text = single_line(value);
    if text.chars().count() <= maximum {
        text
    } else {
        let mut shortened: String = text.chars().take(maximum).collect();
        shortened.push('…');
        shortened
    }
}

fn single_line(text: &str) -> String {
    let mut output = String::with_capacity(text.len());
    let mut previous_space = false;
    for character in text.chars() {
        let character = if character.is_control() {
            ' '
        } else {
            character
        };
        if character == ' ' && previous_space {
            continue;
        }
        output.push(character);
        previous_space = character == ' ';
    }
    output.trim().to_owned()
}

fn number(value: Option<&Value>) -> Option<f32> {
    value
        .and_then(Value::as_f64)
        .map(|value| value as f32)
        .filter(|value| value.is_finite())
}

fn string_field(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

fn dimension_field(value: &Value, key: &str) -> u32 {
    value
        .get(key)
        .and_then(Value::as_u64)
        .map_or(0, |value| value.min(u64::from(MAX_PAGE_DIMENSION)) as u32)
}

fn truncate_chars(value: &str, maximum: usize) -> String {
    if value.chars().count() <= maximum {
        value.to_owned()
    } else {
        value.chars().take(maximum).collect()
    }
}

fn parse_regions(value: Option<&Value>) -> Vec<DocumentRegion> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut regions = Vec::with_capacity(items.len().min(MAX_REGIONS));
    for (index, item) in items.iter().take(MAX_REGIONS).enumerate() {
        let id = string_field(item, "id");
        let id = if id.trim().is_empty() {
            format!("region-{}", index + 1)
        } else {
            truncate_chars(id.trim(), 120)
        };
        regions.push(DocumentRegion {
            id,
            label: truncate_chars(string_field(item, "label").trim(), 120),
            width: dimension_field(item, "width"),
            height: dimension_field(item, "height"),
        });
    }
    regions
}

fn parse_blocks(value: Option<&Value>) -> Vec<DocumentBlock> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut ordered: Vec<(i64, DocumentBlock)> = Vec::with_capacity(items.len().min(MAX_BLOCKS));
    for (index, item) in items.iter().take(MAX_BLOCKS).enumerate() {
        let source_order = item
            .get("order")
            .and_then(Value::as_i64)
            .unwrap_or(index as i64);
        let id = string_field(item, "id");
        let id = if id.trim().is_empty() {
            format!("block-{}", index + 1)
        } else {
            truncate_chars(id.trim(), 120)
        };
        let figure_id = string_field(item, "figureId");
        let figure_id = {
            let trimmed = figure_id.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(truncate_chars(trimmed, 120))
            }
        };
        let level = item
            .get("level")
            .and_then(Value::as_u64)
            .map_or(2, |level| level.clamp(1, 6) as u8);
        ordered.push((
            source_order,
            DocumentBlock {
                id,
                order: index,
                region_id: truncate_chars(string_field(item, "regionId").trim(), 120),
                kind: BlockKind::parse(item.get("type")),
                text: truncate_chars(&string_field(item, "text"), MAX_TEXT_CHARS),
                latex: truncate_chars(&string_field(item, "latex"), MAX_LATEX_CHARS),
                linear_text: truncate_chars(&string_field(item, "linearText"), MAX_TEXT_CHARS),
                level,
                display: parse_display(item),
                figure_id,
                bbox: DocumentBox::parse(item.get("bbox")),
                issues: parse_issues(item),
                edited: item.get("edited").and_then(Value::as_bool).unwrap_or(false),
            },
        ));
    }
    ordered.sort_by_key(|(order, _)| *order);
    ordered
        .into_iter()
        .enumerate()
        .map(|(index, (_, mut block))| {
            block.order = index;
            block
        })
        .collect()
}

fn parse_display(value: &Value) -> bool {
    match value.get("display") {
        Some(Value::Bool(display)) => *display,
        Some(Value::String(text)) => !text.trim().eq_ignore_ascii_case("inline"),
        _ => true,
    }
}

fn parse_issues(value: &Value) -> Vec<String> {
    let Some(items) = value.get("issues").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut issues = Vec::new();
    for item in items.iter().take(16) {
        let code = match item {
            Value::String(text) => text.trim().to_owned(),
            other => string_field(other, "code").trim().to_owned(),
        };
        if code.is_empty() {
            continue;
        }
        issues.push(truncate_chars(&code, 80));
    }
    issues
}

fn parse_figures(value: Option<&Value>) -> Vec<DocumentFigure> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut figures = Vec::with_capacity(items.len().min(MAX_FIGURES));
    for (index, item) in items.iter().take(MAX_FIGURES).enumerate() {
        let id = string_field(item, "id");
        let id = if id.trim().is_empty() {
            format!("figure-{:03}", index + 1)
        } else {
            truncate_chars(id.trim(), 120)
        };
        let file_name = string_field(item, "fileName");
        let file_name = if file_name.trim().is_empty() {
            format!("figure-{:03}.png", index + 1)
        } else {
            truncate_chars(file_name.trim(), 160)
        };
        let image_png = item
            .get("imageDataUrl")
            .and_then(Value::as_str)
            .and_then(|value| decode_image(value, MAX_IMAGE_BYTES));
        figures.push(DocumentFigure {
            id,
            block_id: truncate_chars(string_field(item, "blockId").trim(), 120),
            region_id: truncate_chars(string_field(item, "regionId").trim(), 120),
            bbox: DocumentBox::parse(item.get("bbox")),
            reference: truncate_chars(string_field(item, "ref").trim(), 240),
            file_name,
            status: FigureStatus::parse(item.get("status")),
            issue: truncate_chars(string_field(item, "issue").trim(), 400),
            width: dimension_field(item, "width"),
            height: dimension_field(item, "height"),
            image_png,
        });
    }
    figures
}

fn parse_warnings(value: Option<&Value>) -> Vec<DocumentWarning> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut warnings: Vec<DocumentWarning> = Vec::new();
    for item in items.iter().take(MAX_WARNINGS) {
        let region_id = truncate_chars(string_field(item, "regionId").trim(), 120);
        let code = truncate_chars(string_field(item, "code").trim(), 120);
        if code.is_empty() {
            continue;
        }
        if warnings
            .iter()
            .any(|warning| warning.region_id == region_id && warning.code == code)
        {
            continue;
        }
        warnings.push(DocumentWarning { region_id, code });
    }
    warnings
}

fn has_png_signature(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a])
}

fn decode_image(value: &str, limit: usize) -> Option<Vec<u8>> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    let encoded = value
        .strip_prefix("data:")
        .and_then(|rest| rest.split_once(',').map(|(_, data)| data))
        .unwrap_or(value)
        .trim();
    if encoded.is_empty() || encoded.len() > limit.saturating_mul(2) {
        return None;
    }
    let bytes = decode_base64(encoded, limit)?;
    (!bytes.is_empty()).then_some(bytes)
}

/// Private standard-base64 decoder (RFC 4648 alphabet, optional data-URI prefix
/// stripped by the caller, URL-safe characters accepted). Whitespace is ignored
/// so wrapped payloads still work and decoding stops at `limit` bytes.
fn decode_base64(value: &str, limit: usize) -> Option<Vec<u8>> {
    let mut output = Vec::with_capacity(value.len() * 3 / 4);
    let mut buffer = 0u32;
    let mut bits = 0u8;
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
        if bits >= 8 {
            bits -= 8;
            output.push((buffer >> bits) as u8);
            buffer &= (1 << bits) - 1;
            if output.len() > limit {
                return None;
            }
        }
    }
    Some(output)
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
// Markdown composition
// ---------------------------------------------------------------------------

fn compose_markdown(
    blocks: &[DocumentBlock],
    figures: &[DocumentFigure],
    fallback: &str,
    text_of: impl Fn(&DocumentBlock) -> String,
    latex_of: impl Fn(&DocumentBlock) -> String,
) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut figure_index = 0usize;
    for block in blocks {
        match block.kind {
            BlockKind::Heading => {
                let text = text_of(block).trim().to_owned();
                if text.is_empty() {
                    continue;
                }
                let level = block.level.clamp(1, 6) as usize;
                parts.push(format!("{} {}", "#".repeat(level), text));
            }
            BlockKind::Paragraph | BlockKind::Caption => {
                let text = text_of(block).trim().to_owned();
                if !text.is_empty() {
                    parts.push(text);
                }
            }
            BlockKind::Formula => {
                let source = latex_of(block);
                let latex = if source.trim().is_empty() {
                    text_of(block).trim().to_owned()
                } else {
                    source.trim().to_owned()
                };
                if latex.is_empty() {
                    continue;
                }
                if block.display {
                    parts.push(format!("$$\n{latex}\n$$"));
                } else {
                    parts.push(format!("${latex}$"));
                }
            }
            BlockKind::Figure => {
                figure_index += 1;
                let figure = figure_in(figures, block);
                let bbox = block.bbox.or_else(|| figure.and_then(|figure| figure.bbox));
                if bbox.is_none() {
                    parts.push("<!-- figure pending -->".to_owned());
                    continue;
                }
                let file_name = figure
                    .map(|figure| figure.file_name.trim())
                    .filter(|name| !name.is_empty())
                    .map(sanitize_asset_name)
                    .filter(|name| !name.is_empty())
                    .or_else(|| {
                        block
                            .figure_id
                            .as_deref()
                            .filter(|id| is_asset_figure_id(id))
                            .map(|id| format!("{id}.png"))
                    })
                    .unwrap_or_else(|| format!("figure-{figure_index:03}.png"));
                let fallback_alt = block
                    .figure_id
                    .as_deref()
                    .or_else(|| figure.map(|figure| figure.id.as_str()))
                    .unwrap_or("figure");
                let alt = markdown_alt(&text_of(block), fallback_alt);
                parts.push(format!("![{alt}]({DOCUMENT_IMAGE_DIRECTORY}/{file_name})"));
            }
        }
    }
    if parts.is_empty() {
        return fallback.to_owned();
    }
    let mut output = parts.join("\n\n");
    output.push('\n');
    output
}

fn markdown_alt(text: &str, fallback: &str) -> String {
    let text = single_line(text).replace(['[', ']'], " ");
    let text = text.trim();
    if text.is_empty() {
        fallback.to_owned()
    } else {
        text.to_owned()
    }
}

fn is_asset_figure_id(id: &str) -> bool {
    id.strip_prefix("figure-").is_some_and(|rest| {
        rest.len() >= 3 && rest.chars().all(|character| character.is_ascii_digit())
    })
}

fn sanitize_asset_name(value: &str) -> String {
    let cleaned: String = value
        .chars()
        .map(|character| {
            if matches!(
                character,
                '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
            ) {
                '_'
            } else {
                character
            }
        })
        .collect();
    cleaned.trim().trim_start_matches('.').trim().to_owned()
}
