//! Paragraph review / bilingual comparison window for the native
//! `--window paragraph-review` process.
//!
//! This module is the native replacement for the `recognition/paragraph-review`
//! WebView window. It draws the compact 380×660 comparison panel: a header with
//! the three bulk-copy actions and the close button, and one scrollable card per
//! recognised paragraph with its source text, its translation (or the pending
//! placeholder), a status badge and the per-paragraph actions.
//!
//! The module only turns its payload into pixels. It never reads files, talks to
//! the bridge, writes the clipboard or opens a network connection: everything
//! that changes the outside world is returned as a [`ParagraphAction`] for the
//! host to execute after the frame is finished.
//!
//! # Host contract
//!
//! * The host parses the `--payload` JSON with [`ParagraphPayload::from_json_text`]
//!   (or [`ParagraphPayload::parse`]) and keeps one [`ParagraphState`] per window.
//! * The host calls [`render`] for every frame. When a `paragraph.poll` event
//!   delivers a new payload it simply parses it and requests a repaint: [`render`]
//!   reloads the state when `reviewId` changes and keeps the inline edit draft
//!   while the id stays the same.
//! * The host executes the returned action after the frame. [`ParagraphAction::Edit`]
//!   carries the trimmed draft; [`ParagraphPayload::copy_text`] builds the
//!   clipboard text for [`ParagraphAction::CopyAll`] with the same layout the
//!   Electron window used.
//!
//! # Interaction
//!
//! The header stays fixed at [`HEADER_HEIGHT`] points. The card list scrolls and
//! automatically reveals a paragraph when the payload selects a new `active` id.
//! Clicking a paragraph number (or the card background) returns
//! [`ParagraphAction::Focus`], the pencil button opens an inline multiline
//! editor, `Ctrl+Enter` saves it and `Esc` first cancels the edit and otherwise
//! closes the window. A busy paragraph shows its progress pill and disables the
//! edit/retry/restore actions.

use std::collections::HashSet;

use egui::{
    Align, CornerRadius, FontFamily, FontId, Frame, Label, Layout, Margin, Rect, RichText, Sense,
    Stroke, StrokeKind, TextWrapMode, Ui, UiBuilder, Vec2,
};
use serde_json::Value;

use crate::i18n::{pick, t, Language};
use crate::icons::{Icon, IconCache};
use crate::theme::{blend, display_font, Palette};
use crate::ui::images::ImageCache;
use crate::ui::widgets::{self, PillTone};

/// Width of the WebView comparison window this module replaces.
pub const WINDOW_WIDTH: f32 = 380.0;
/// Height of the WebView comparison window this module replaces.
pub const WINDOW_HEIGHT: f32 = 660.0;
/// Narrowest viewport the card list still lays out without horizontal clipping.
pub const MIN_WINDOW_WIDTH: f32 = 300.0;
/// Header height: title, bulk-copy buttons and the close button.
pub const HEADER_HEIGHT: f32 = 42.0;
/// Maximum number of paragraphs kept from one payload.
pub const MAX_PARAGRAPHS: usize = 200;
/// Maximum number of characters kept from one paragraph's source text.
pub const MAX_SOURCE_CHARS: usize = 24_000;
/// Maximum number of characters kept from one paragraph's translation, and the
/// character limit of the inline editor.
pub const MAX_TRANSLATION_CHARS: usize = 24_000;
/// Character limit of the inline editor (kept separate for readability).
pub const MAX_EDITOR_CHARS: usize = MAX_TRANSLATION_CHARS;
/// Maximum number of characters kept from a paragraph or review id.
pub const MAX_ID_CHARS: usize = 160;
/// Maximum number of characters kept from the payload error banner.
pub const MAX_ERROR_CHARS: usize = 1_000;
/// Lines of the source text shown while a long paragraph is folded.
pub const SOURCE_COLLAPSED_LINES: usize = 8;

const BODY_PAD: f32 = 10.0;
const CARD_GAP: f32 = 8.0;
const CARD_PAD_X: f32 = 12.0;
const CARD_PAD_Y: f32 = 10.0;
const NUMBER_SIZE: f32 = 22.0;
const EDITOR_MAX_HEIGHT: f32 = 150.0;
const LIST_ID: &str = "highlighter-paragraph-review-list";

// ---------------------------------------------------------------------------
// Payload
// ---------------------------------------------------------------------------

/// Lifecycle of one reviewed paragraph.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ParagraphStatus {
    /// The translation completed normally.
    Done,
    /// The translator rejected this paragraph.
    Failed,
    /// The translation was replaced by a manual edit.
    Edited,
    /// The paragraph has not been translated yet.
    #[default]
    Pending,
}

impl ParagraphStatus {
    /// Read a payload status. Unknown values fall back to [`Self::Pending`].
    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "done" | "ok" | "ready" => Self::Done,
            "failed" | "error" => Self::Failed,
            "edited" => Self::Edited,
            _ => Self::Pending,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Done => "done",
            Self::Failed => "failed",
            Self::Edited => "edited",
            Self::Pending => "pending",
        }
    }

    /// Badge copy and tone, or `None` for [`Self::Pending`] (the translation
    /// area already says "待翻译" / "Awaiting translation").
    fn badge(self, lang: Language) -> Option<(&'static str, PillTone)> {
        Some(match self {
            Self::Done => (pick(lang, "完成", "Done"), PillTone::Ok),
            Self::Failed => (pick(lang, "失败", "Failed"), PillTone::Danger),
            Self::Edited => (pick(lang, "已编辑", "Edited"), PillTone::Accent),
            Self::Pending => return None,
        })
    }
}

/// One reviewed paragraph, normalised for the native window.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Paragraph {
    pub id: String,
    pub source_text: String,
    pub translation: String,
    pub status: ParagraphStatus,
    /// The host keeps the manual translation of this paragraph and offers a
    /// restore action for it.
    pub restorable: bool,
    /// A retry is currently running for this paragraph.
    pub busy: bool,
}

impl Paragraph {
    /// Read one entry of the `paragraphs` array. Non-objects are skipped; a
    /// missing id gets a stable positional fallback so the card still renders.
    fn parse(value: &Value, index: usize) -> Option<Self> {
        let object = value.as_object()?;
        let raw_id = object
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        let id = if raw_id.is_empty() {
            format!("p{}", index + 1)
        } else {
            truncate_chars(raw_id, MAX_ID_CHARS)
        };
        let source_text = object
            .get("sourceText")
            .or_else(|| object.get("source_text"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        let translation = object
            .get("translation")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let status = object
            .get("status")
            .and_then(Value::as_str)
            .map(ParagraphStatus::parse)
            .unwrap_or_default();
        Some(Self {
            id,
            source_text: truncate_chars(source_text.trim(), MAX_SOURCE_CHARS),
            translation: truncate_chars(translation.trim(), MAX_TRANSLATION_CHARS),
            status,
            restorable: object
                .get("restorable")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            busy: object.get("busy").and_then(Value::as_bool).unwrap_or(false),
        })
    }

    /// Whether the paragraph has a translation to show/copy.
    pub fn has_translation(&self) -> bool {
        !self.translation.trim().is_empty()
    }

    /// Whether the retry action applies to this paragraph.
    pub fn can_retry(&self) -> bool {
        matches!(
            self.status,
            ParagraphStatus::Failed | ParagraphStatus::Edited
        )
    }
}

/// The JSON payload the host prepares before opening `--window paragraph-review`
/// and delivers again on every `paragraph.poll` event.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ParagraphPayload {
    /// Identity of one review session. A changed id resets [`ParagraphState`].
    pub review_id: String,
    pub paragraphs: Vec<Paragraph>,
    /// The paragraph the host wants highlighted and scrolled into view.
    pub active: String,
    /// Language code from the host (`zh-CN`, `en-US`, ...), kept for the host's
    /// own use; the window copy comes from [`ParagraphCtx::lang`].
    pub language: String,
    /// A user-facing failure reported by the host, if any.
    pub error: Option<String>,
}

impl ParagraphPayload {
    /// Read the host payload shape. Unknown or wrongly typed fields fall back to
    /// their empty value instead of failing the whole window.
    pub fn parse(json: &Value) -> Self {
        let review_id = truncate_chars(string_field(json, "reviewId").trim(), MAX_ID_CHARS);
        let language = truncate_chars(string_field(json, "language").trim(), 32);
        let error = json
            .get("error")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|message| !message.is_empty())
            .map(|message| truncate_chars(message, MAX_ERROR_CHARS));
        let mut paragraphs = Vec::new();
        let mut seen = HashSet::new();
        if let Some(items) = json.get("paragraphs").and_then(Value::as_array) {
            for (index, item) in items.iter().take(MAX_PARAGRAPHS).enumerate() {
                let Some(paragraph) = Paragraph::parse(item, index) else {
                    continue;
                };
                // Duplicate ids would break the inline editor and the host's
                // lookup, so only the first occurrence is kept.
                if seen.insert(paragraph.id.clone()) {
                    paragraphs.push(paragraph);
                }
            }
        }
        let requested = truncate_chars(string_field(json, "active").trim(), MAX_ID_CHARS);
        let active = if paragraphs.iter().any(|paragraph| paragraph.id == requested) {
            requested
        } else {
            paragraphs
                .first()
                .map(|paragraph| paragraph.id.clone())
                .unwrap_or_default()
        };
        Self {
            review_id,
            paragraphs,
            active,
            language,
            error,
        }
    }

    /// Parse the JSON text read from the host's `--payload` file.
    pub fn from_json_text(text: &str) -> Result<Self, String> {
        let json: Value = serde_json::from_str(text)
            .map_err(|error| format!("invalid paragraph payload: {error}"))?;
        if !json.is_object() {
            return Err("paragraph payload must be a JSON object".to_owned());
        }
        Ok(Self::parse(&json))
    }

    /// One paragraph by id.
    pub fn paragraph(&self, id: &str) -> Option<&Paragraph> {
        self.paragraphs.iter().find(|paragraph| paragraph.id == id)
    }

    /// Build the clipboard text for a bulk copy action.
    ///
    /// This mirrors `main/services/paragraph-review.js`: paragraphs are joined
    /// with a blank line, empty translations are dropped from the translation
    /// copy and replaced by the pending label in the bilingual copy.
    pub fn copy_text(&self, kind: CopyKind, lang: Language) -> String {
        let pending = pick(lang, "待翻译", "Awaiting translation");
        let blocks = self
            .paragraphs
            .iter()
            .filter_map(|paragraph| {
                let source = paragraph.source_text.trim();
                let translation = paragraph.translation.trim();
                let block = match kind {
                    CopyKind::Source => source.to_owned(),
                    CopyKind::Translation => translation.to_owned(),
                    CopyKind::Both => match (source.is_empty(), translation.is_empty()) {
                        (true, true) => String::new(),
                        (true, false) => translation.to_owned(),
                        (false, true) => format!("{source}\n{pending}"),
                        (false, false) => format!("{source}\n{translation}"),
                    },
                };
                (!block.is_empty()).then_some(block)
            })
            .collect::<Vec<_>>();
        blocks.join("\n\n")
    }
}

fn string_field(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/// The inline edit draft of one paragraph.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParagraphEdit {
    pub id: String,
    pub draft: String,
}

/// Host-owned state that survives between frames of one comparison window.
///
/// [`ParagraphState::load`] resets it for a new review; while the payload keeps
/// the same `reviewId` only the `active` selection is followed, so a polling
/// update never discards what the user is typing.
#[derive(Clone, Debug, Default)]
pub struct ParagraphState {
    /// The paragraph highlighted as current. It follows the payload's `active`
    /// and is updated eagerly when the user clicks a card.
    pub active: String,
    /// The inline editor, when one is open.
    pub editing: Option<ParagraphEdit>,
    /// Paragraph ids whose long source text was expanded by the user.
    pub expanded: HashSet<String>,
    /// Paragraph id that should be scrolled into view on the next pass. The
    /// renderer clears it once the card was drawn.
    pub scroll_to: Option<String>,
    seen_active: Option<String>,
    identity: Option<String>,
    focus_editor: bool,
}

impl ParagraphState {
    /// Reset the state for a new payload snapshot (called automatically when the
    /// `reviewId` changes; the host may also call it directly).
    pub fn load(&mut self, payload: &ParagraphPayload) {
        self.active = payload.active.clone();
        self.editing = None;
        self.expanded.clear();
        self.scroll_to = (!payload.active.is_empty()).then(|| payload.active.clone());
        self.seen_active = Some(payload.active.clone());
        self.identity = Some(payload.review_id.clone());
        self.focus_editor = false;
    }

    /// Whether `id` currently has an open inline editor.
    pub fn is_editing(&self, id: &str) -> bool {
        self.editing.as_ref().is_some_and(|edit| edit.id == id)
    }

    /// Open the inline editor with the current translation as its draft.
    pub fn begin_edit(&mut self, id: &str, translation: &str) {
        self.editing = Some(ParagraphEdit {
            id: truncate_chars(id, MAX_ID_CHARS),
            draft: truncate_chars(translation, MAX_EDITOR_CHARS),
        });
        self.focus_editor = true;
    }

    /// Close the inline editor and discard its draft.
    pub fn cancel_edit(&mut self) {
        self.editing = None;
        self.focus_editor = false;
    }

    fn sync(&mut self, payload: &ParagraphPayload) {
        if self.identity.as_deref() != Some(payload.review_id.as_str()) {
            self.load(payload);
            return;
        }
        // Follow the host-selected paragraph only when the payload actually
        // changes it; a local click must not be undone by the next poll that
        // still carries the previous active id.
        let host_active_changed = self.seen_active.as_deref() != Some(payload.active.as_str());
        if host_active_changed {
            self.seen_active = Some(payload.active.clone());
            if !payload.active.is_empty() {
                self.active = payload.active.clone();
                self.scroll_to = Some(payload.active.clone());
            }
        }
        let cancel_edit = self.editing.as_ref().is_some_and(|edit| {
            payload
                .paragraphs
                .iter()
                .find(|paragraph| paragraph.id == edit.id)
                .is_none_or(|paragraph| paragraph.busy)
        });
        if cancel_edit {
            self.cancel_edit();
        }
    }
}

// ---------------------------------------------------------------------------
// Actions and host context
// ---------------------------------------------------------------------------

/// What a bulk copy action should copy.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CopyKind {
    Source,
    Translation,
    Both,
}

/// The side effect the host should perform after rendering.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum ParagraphAction {
    #[default]
    None,
    /// Close the comparison window.
    Close,
    /// Copy the payload's paragraphs; use [`ParagraphPayload::copy_text`] with
    /// the current language to build the clipboard text.
    CopyAll { kind: CopyKind },
    /// The user selected a paragraph (number button or card background).
    Focus { id: String },
    /// Copy one paragraph's source text.
    CopySource { id: String },
    /// Copy one paragraph's translation. Never emitted for an empty translation.
    CopyTranslation { id: String },
    /// Save the inline editor. `value` is trimmed and capped to
    /// [`MAX_TRANSLATION_CHARS`]; it is never empty.
    Edit { id: String, value: String },
    /// Ask the host to translate this paragraph again (failed/edited only).
    Retry { id: String },
    /// Ask the host to restore the paragraph's manual translation.
    Restore { id: String },
}

/// Borrowed host services needed by [`render`].
pub struct ParagraphCtx<'a> {
    pub palette: &'a Palette,
    pub lang: Language,
    pub icons: &'a mut IconCache,
    /// Reserved for host-supplied paragraph imagery; this window only needs
    /// [`IconCache`] today. Kept in the signature so the host context matches
    /// the other auxiliary windows.
    pub images: &'a mut ImageCache,
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

/// Draw one frame of the paragraph comparison window.
///
/// The UI fills the whole available rectangle of `ui`; the host only needs to
/// place it inside a 380×660 window (a `CentralPanel` or a bare `Ui` both
/// work).
pub fn render(
    ui: &mut Ui,
    payload: &ParagraphPayload,
    state: &mut ParagraphState,
    ctx: &mut ParagraphCtx<'_>,
) -> ParagraphAction {
    state.sync(payload);
    let mut action = ParagraphAction::None;

    ui.spacing_mut().item_spacing = Vec2::ZERO;
    ui.painter()
        .rect_filled(ui.max_rect(), CornerRadius::same(0), ctx.palette.bg);

    // Escape first closes the inline editor, then the window.
    if ui.input(|input| input.key_pressed(egui::Key::Escape)) {
        if state.editing.is_some() {
            state.cancel_edit();
        } else {
            offer(&mut action, ParagraphAction::Close);
        }
    }

    header(ui, payload, ctx, &mut action);

    let width = ui.available_width();
    let height = ui.available_height();
    if width > 2.0 && height > 2.0 {
        let (rect, _) = ui.allocate_exact_size(Vec2::new(width, height), Sense::hover());
        body(ui, rect, payload, state, ctx, &mut action);
    }

    action
}

fn header(
    ui: &mut Ui,
    payload: &ParagraphPayload,
    ctx: &mut ParagraphCtx<'_>,
    action: &mut ParagraphAction,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let width = ui.available_width();
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, HEADER_HEIGHT), Sense::hover());
    if rect.width() <= 2.0 {
        return;
    }
    let painter = ui.painter();
    painter.rect_filled(rect, CornerRadius::same(0), palette.titlebar);
    painter.hline(
        rect.x_range(),
        rect.bottom() - 0.5,
        Stroke::new(1.0_f32, palette.line),
    );

    let mut bar = ui.new_child(
        UiBuilder::new()
            .max_rect(rect.shrink2(Vec2::new(10.0, 0.0)))
            .layout(Layout::left_to_right(Align::Center)),
    );
    bar.spacing_mut().item_spacing.x = 6.0;
    let _ = ctx
        .icons
        .show(&mut bar, Icon::TextStyle, palette.primary_text, 15.0);
    bar.add(
        Label::new(
            RichText::new(pick(lang, "段落对照", "Paragraph comparison"))
                .font(display_or_default(ui.ctx(), 14.5))
                .color(palette.ink),
        )
        .truncate(),
    );
    let has_paragraphs = !payload.paragraphs.is_empty();
    bar.with_layout(Layout::right_to_left(Align::Center), |ui| {
        if icon_button(ui, ctx, Icon::Close, t(lang, "recognition.paragraph.close")) {
            offer(action, ParagraphAction::Close);
        }
        if mini_button(
            ui,
            palette,
            t(lang, "recognition.paragraph.both"),
            has_paragraphs,
        ) {
            offer(
                action,
                ParagraphAction::CopyAll {
                    kind: CopyKind::Both,
                },
            );
        }
        if mini_button(
            ui,
            palette,
            t(lang, "recognition.paragraph.all-translation"),
            has_paragraphs,
        ) {
            offer(
                action,
                ParagraphAction::CopyAll {
                    kind: CopyKind::Translation,
                },
            );
        }
        if mini_button(
            ui,
            palette,
            t(lang, "recognition.paragraph.all-source"),
            has_paragraphs,
        ) {
            offer(
                action,
                ParagraphAction::CopyAll {
                    kind: CopyKind::Source,
                },
            );
        }
    });
}

fn body(
    ui: &mut Ui,
    rect: Rect,
    payload: &ParagraphPayload,
    state: &mut ParagraphState,
    ctx: &mut ParagraphCtx<'_>,
    action: &mut ParagraphAction,
) {
    let mut area = ui.new_child(
        UiBuilder::new()
            .max_rect(rect)
            .layout(Layout::top_down(Align::Min)),
    );
    area.spacing_mut().item_spacing = Vec2::ZERO;
    egui::ScrollArea::vertical()
        .id_salt(LIST_ID)
        .auto_shrink([false, false])
        .show(&mut area, |ui| {
            ui.add_space(BODY_PAD);
            if let Some(error) = &payload.error {
                error_banner(ui, error, ctx);
                ui.add_space(CARD_GAP);
            }
            if payload.paragraphs.is_empty() {
                empty_state(ui, ctx);
                return;
            }
            for (index, paragraph) in payload.paragraphs.iter().enumerate() {
                card(ui, index, paragraph, state, ctx, action);
                ui.add_space(CARD_GAP);
            }
            ui.add_space(BODY_PAD);
        });
}

fn card(
    ui: &mut Ui,
    index: usize,
    paragraph: &Paragraph,
    state: &mut ParagraphState,
    ctx: &mut ParagraphCtx<'_>,
    action: &mut ParagraphAction,
) {
    let palette = ctx.palette;
    let active = state.active == paragraph.id;
    let editing = state.is_editing(&paragraph.id);
    let failed = paragraph.status == ParagraphStatus::Failed;
    let fill = if active {
        blend(palette.surface, palette.primary, 0.07)
    } else if failed {
        blend(palette.surface, palette.danger, 0.05)
    } else {
        palette.surface
    };
    let stroke = if active {
        palette.primary
    } else if failed {
        blend(palette.danger, palette.line, 0.4)
    } else {
        palette.line
    };

    // The card background is registered before the card content, so the buttons,
    // number chip and editor inside the card keep priority. Its height is only
    // known after layout, so the rectangle measured last frame is stored in the
    // egui memory; the pointer check below rejects a stale rectangle after a
    // scroll moved the card.
    let card_id = ui
        .id()
        .with(("highlighter-paragraph-card", paragraph.id.as_str()));
    let rect_id = card_id.with("rect");
    let cached_rect = ui
        .ctx()
        .data(|data| data.get_temp::<Rect>(rect_id))
        .filter(|rect| rect.is_positive() && rect.is_finite())
        .unwrap_or(Rect::NOTHING);
    let background = ui.interact(cached_rect, card_id, Sense::CLICK);

    let frame = Frame::new()
        .fill(fill)
        .stroke(Stroke::new(if active { 1.5_f32 } else { 1.0_f32 }, stroke))
        .corner_radius(CornerRadius::same(palette.radius_lg))
        .outer_margin(Margin::symmetric(BODY_PAD as i8, 0))
        .inner_margin(Margin::symmetric(CARD_PAD_X as i8, CARD_PAD_Y as i8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            card_content(ui, index, paragraph, state, ctx, active, editing, action);
        });
    let card_rect = frame.response.rect;
    ui.ctx()
        .data_mut(|data| data.insert_temp(rect_id, card_rect));

    if !editing
        && background.clicked()
        && background
            .interact_pointer_pos()
            .is_some_and(|pos| card_rect.contains(pos))
    {
        state.active = paragraph.id.clone();
        offer(
            action,
            ParagraphAction::Focus {
                id: paragraph.id.clone(),
            },
        );
    }

    if state.scroll_to.as_deref() == Some(paragraph.id.as_str()) {
        ui.scroll_to_rect(card_rect, Some(Align::Center));
        state.scroll_to = None;
    }
}

#[allow(clippy::too_many_arguments)]
fn card_content(
    ui: &mut Ui,
    index: usize,
    paragraph: &Paragraph,
    state: &mut ParagraphState,
    ctx: &mut ParagraphCtx<'_>,
    active: bool,
    editing: bool,
    action: &mut ParagraphAction,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let source_font = FontId::new(12.5, FontFamily::Proportional);
    let wrap_width = ui.available_width().max(80.0);
    let source = paragraph.source_text.as_str();
    let galley = ui.painter().layout(
        source.to_owned(),
        source_font.clone(),
        palette.ink_2,
        wrap_width,
    );
    let row_height = ui.fonts(|fonts| fonts.row_height(&source_font));
    let collapsed_height = (row_height * SOURCE_COLLAPSED_LINES as f32).max(row_height);
    let long = galley.size().y > collapsed_height + 0.5;
    let expanded = state.expanded.contains(&paragraph.id);

    // Header row: paragraph number, status badge and the source expand toggle.
    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 6.0;
        if number_button(ui, index, active, lang, palette) {
            state.active = paragraph.id.clone();
            offer(
                action,
                ParagraphAction::Focus {
                    id: paragraph.id.clone(),
                },
            );
        }
        if paragraph.busy {
            status_pill(
                ui,
                palette,
                pick(lang, "生成中", "Generating"),
                PillTone::Accent,
            );
            ui.add(egui::Spinner::new().size(12.0).color(palette.primary_text));
        } else if let Some((label, tone)) = paragraph.status.badge(lang) {
            status_pill(ui, palette, label, tone);
        }
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if long {
                let toggle = if expanded {
                    pick(lang, "收起", "Collapse")
                } else {
                    pick(lang, "展开全文", "Show all")
                };
                if mini_button(ui, palette, toggle, true) {
                    if expanded {
                        state.expanded.remove(&paragraph.id);
                    } else {
                        state.expanded.insert(paragraph.id.clone());
                    }
                }
            }
        });
    });
    ui.add_space(5.0);

    // Source text, folded to eight lines unless expanded.
    if !source.is_empty() {
        if expanded {
            ui.add(
                Label::new(
                    RichText::new(source)
                        .font(source_font.clone())
                        .color(palette.ink_2),
                )
                .selectable(false)
                .wrap_mode(TextWrapMode::Wrap),
            );
        } else if long {
            let (rect, _) =
                ui.allocate_exact_size(Vec2::new(wrap_width, collapsed_height), Sense::hover());
            let mut child = ui.new_child(
                UiBuilder::new()
                    .max_rect(rect)
                    .layout(Layout::top_down(Align::Min)),
            );
            child.set_clip_rect(rect.intersect(ui.clip_rect()));
            child.add(
                Label::new(
                    RichText::new(source)
                        .font(source_font.clone())
                        .color(palette.ink_2),
                )
                .selectable(false)
                .wrap_mode(TextWrapMode::Wrap),
            );
            // A quiet rule marks that the source continues below.
            ui.painter().hline(
                rect.x_range(),
                rect.bottom() - 0.5,
                Stroke::new(1.0_f32, palette.line),
            );
        } else {
            ui.add(
                Label::new(RichText::new(source).font(source_font).color(palette.ink_2))
                    .selectable(false)
                    .wrap_mode(TextWrapMode::Wrap),
            );
        }
    }

    ui.add_space(6.0);
    let divider_width = ui.available_width();
    let (divider, _) = ui.allocate_exact_size(Vec2::new(divider_width, 1.0), Sense::hover());
    ui.painter().hline(
        divider.x_range(),
        divider.center().y,
        Stroke::new(1.0_f32, palette.line),
    );
    ui.add_space(6.0);

    if editing {
        editor(ui, paragraph, state, ctx, action);
        return;
    }

    let translation = paragraph.translation.trim();
    if translation.is_empty() {
        let (text, color) = if paragraph.status == ParagraphStatus::Failed {
            (pick(lang, "翻译失败", "Translation failed"), palette.danger)
        } else {
            (pick(lang, "待翻译", "Awaiting translation"), palette.faint)
        };
        ui.add(
            Label::new(RichText::new(text).size(13.0).color(color))
                .selectable(false)
                .wrap_mode(TextWrapMode::Wrap),
        );
    } else {
        let color = if paragraph.status == ParagraphStatus::Failed {
            palette.danger
        } else {
            palette.ink
        };
        ui.add(
            Label::new(RichText::new(translation).size(13.0).color(color))
                .selectable(false)
                .wrap_mode(TextWrapMode::Wrap),
        );
    }

    ui.add_space(8.0);
    actions_row(ui, paragraph, state, ctx, action);
}

fn actions_row(
    ui: &mut Ui,
    paragraph: &Paragraph,
    state: &mut ParagraphState,
    ctx: &mut ParagraphCtx<'_>,
    action: &mut ParagraphAction,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let busy = paragraph.busy;
    let has_translation = paragraph.has_translation();
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing.x = 4.0;
        ui.spacing_mut().item_spacing.y = 2.0;
        if mini_button(ui, palette, t(lang, "recognition.paragraph.source"), true) {
            offer(
                action,
                ParagraphAction::CopySource {
                    id: paragraph.id.clone(),
                },
            );
        }
        if mini_button(
            ui,
            palette,
            t(lang, "recognition.paragraph.translation"),
            has_translation,
        ) {
            offer(
                action,
                ParagraphAction::CopyTranslation {
                    id: paragraph.id.clone(),
                },
            );
        }
        if mini_button(ui, palette, pick(lang, "编辑", "Edit"), !busy) {
            // The editor is local-only until the user saves it.
            state.begin_edit(&paragraph.id, &paragraph.translation);
        }
        if paragraph.can_retry() && mini_button(ui, palette, pick(lang, "重试", "Retry"), !busy) {
            offer(
                action,
                ParagraphAction::Retry {
                    id: paragraph.id.clone(),
                },
            );
        }
        if paragraph.restorable && mini_button(ui, palette, pick(lang, "恢复", "Restore"), !busy)
        {
            offer(
                action,
                ParagraphAction::Restore {
                    id: paragraph.id.clone(),
                },
            );
        }
    });
}

fn editor(
    ui: &mut Ui,
    paragraph: &Paragraph,
    state: &mut ParagraphState,
    ctx: &mut ParagraphCtx<'_>,
    action: &mut ParagraphAction,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    if !state.is_editing(&paragraph.id) {
        return;
    }
    let editor_id = ui
        .id()
        .with(("highlighter-paragraph-editor", paragraph.id.as_str()));
    let save_shortcut = take_ctrl_enter(ui);
    let request_focus = std::mem::take(&mut state.focus_editor);
    let mut outcome = EditorOutcome::None;

    {
        let Some(edit) = state.editing.as_mut() else {
            return;
        };
        if edit.id != paragraph.id {
            return;
        }
        if edit.draft.chars().count() > MAX_EDITOR_CHARS {
            edit.draft = edit.draft.chars().take(MAX_EDITOR_CHARS).collect();
        }
        Frame::new()
            .fill(palette.surface_3)
            .stroke(Stroke::new(1.0_f32, palette.line_2))
            .corner_radius(CornerRadius::same(palette.radius))
            .inner_margin(Margin::symmetric(8, 6))
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                egui::ScrollArea::vertical()
                    .id_salt(("highlighter-paragraph-editor-scroll", paragraph.id.as_str()))
                    .max_height(EDITOR_MAX_HEIGHT)
                    .auto_shrink([false, true])
                    .show(ui, |ui| {
                        let response = ui.add(
                            egui::TextEdit::multiline(&mut edit.draft)
                                .id(editor_id)
                                .frame(false)
                                .margin(Margin::same(0))
                                .desired_width(ui.available_width())
                                .desired_rows(4)
                                .char_limit(MAX_EDITOR_CHARS)
                                .font(FontId::new(13.0, FontFamily::Proportional))
                                .text_color(palette.ink)
                                .hint_text(
                                    RichText::new(pick(lang, "输入译文…", "Type a translation…"))
                                        .size(13.0)
                                        .color(palette.faint),
                                ),
                        );
                        if request_focus {
                            response.request_focus();
                        }
                    });
            });
    }

    let (draft_len, can_save, value) = state
        .editing
        .as_ref()
        .filter(|edit| edit.id == paragraph.id)
        .map(|edit| {
            (
                edit.draft.chars().count(),
                !edit.draft.trim().is_empty(),
                edit.draft.trim().to_owned(),
            )
        })
        .unwrap_or((0, false, String::new()));

    ui.add_space(4.0);
    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 6.0;
        ui.label(
            RichText::new(format!("{draft_len}/{MAX_EDITOR_CHARS}"))
                .font(FontId::new(10.5, FontFamily::Monospace))
                .color(if draft_len >= MAX_EDITOR_CHARS {
                    palette.danger
                } else {
                    palette.faint
                }),
        );
        widgets::keycap(ui, palette, "Ctrl + Enter");
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if mini_button(ui, palette, t(lang, "recognition.paragraph.cancel"), true) {
                outcome = EditorOutcome::Cancel;
            }
            if mini_button(ui, palette, t(lang, "recognition.paragraph.save"), can_save) {
                outcome = EditorOutcome::Save(value.clone());
            }
        });
    });

    if save_shortcut && can_save && outcome == EditorOutcome::None {
        outcome = EditorOutcome::Save(value);
    }

    match outcome {
        EditorOutcome::Save(value) => {
            state.cancel_edit();
            offer(
                action,
                ParagraphAction::Edit {
                    id: paragraph.id.clone(),
                    value,
                },
            );
        }
        EditorOutcome::Cancel => state.cancel_edit(),
        EditorOutcome::None => {}
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum EditorOutcome {
    None,
    Save(String),
    Cancel,
}

fn number_button(
    ui: &mut Ui,
    index: usize,
    active: bool,
    lang: Language,
    palette: &Palette,
) -> bool {
    let (rect, response) = ui.allocate_exact_size(Vec2::splat(NUMBER_SIZE), Sense::click());
    let (fill, stroke, color) = if active {
        (palette.primary, palette.primary, palette.on_primary)
    } else if response.hovered() || response.has_focus() {
        (palette.surface_2, palette.line_2, palette.ink)
    } else {
        (palette.surface_2, palette.line, palette.muted)
    };
    let radius = CornerRadius::same((NUMBER_SIZE as u8) / 2);
    ui.painter().rect(
        rect,
        radius,
        fill,
        Stroke::new(1.0_f32, stroke),
        StrokeKind::Inside,
    );
    if response.has_focus() {
        ui.painter().rect_stroke(
            rect,
            radius,
            Stroke::new(1.0_f32, palette.primary_text),
            StrokeKind::Inside,
        );
    }
    let number = index + 1;
    ui.painter().text(
        rect.center(),
        egui::Align2::CENTER_CENTER,
        number.to_string(),
        FontId::new(11.0, FontFamily::Monospace),
        color,
    );
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    let accessible = t(lang, "recognition.paragraph.open").replace("{number}", &number.to_string());
    response.widget_info(|| {
        egui::WidgetInfo::labeled(egui::WidgetType::Button, true, accessible.as_str())
    });
    response.clicked()
        || (response.has_focus()
            && ui.input(|input| {
                input.key_pressed(egui::Key::Space)
                    || (input.key_pressed(egui::Key::Enter)
                        && !input.modifiers.ctrl
                        && !input.modifiers.command)
            }))
}

fn error_banner(ui: &mut Ui, error: &str, ctx: &mut ParagraphCtx<'_>) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let message = if error.trim().is_empty() {
        pick(lang, "操作失败", "Action failed")
    } else {
        error.trim()
    };
    Frame::new()
        .fill(blend(palette.surface, palette.danger, 0.08))
        .stroke(Stroke::new(1.0_f32, palette.danger))
        .corner_radius(CornerRadius::same(palette.radius))
        .inner_margin(Margin::symmetric(10, 8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                let _ = ctx.icons.show(ui, Icon::Info, palette.danger, 14.0);
                ui.add(
                    Label::new(RichText::new(message).size(12.0).color(palette.danger))
                        .wrap_mode(TextWrapMode::Wrap),
                );
            });
        });
}

fn empty_state(ui: &mut Ui, ctx: &mut ParagraphCtx<'_>) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    ui.add_space(38.0);
    ui.vertical_centered(|ui| {
        let _ = ctx.icons.show(ui, Icon::List, palette.faint, 26.0);
        ui.add_space(10.0);
        ui.label(
            RichText::new(pick(lang, "没有可审阅的段落", "No paragraphs to review"))
                .font(display_or_default(ui.ctx(), 14.0))
                .color(palette.ink),
        );
        ui.add_space(4.0);
        ui.add(
            Label::new(
                RichText::new(pick(
                    lang,
                    "翻译完成后会在这里逐段显示对照。",
                    "Reviewed paragraphs appear here once translation finishes.",
                ))
                .size(12.0)
                .color(palette.muted),
            )
            .wrap_mode(TextWrapMode::Wrap),
        );
    });
    ui.add_space(38.0);
}

// ---------------------------------------------------------------------------
// Small widgets
// ---------------------------------------------------------------------------

fn mini_button(ui: &mut Ui, palette: &Palette, label: &str, enabled: bool) -> bool {
    let color = if enabled {
        palette.muted
    } else {
        palette.faint
    };
    let galley = ui.painter().layout_no_wrap(
        label.to_owned(),
        FontId::new(11.5, FontFamily::Proportional),
        color,
    );
    let size = Vec2::new(galley.size().x + 14.0, 22.0);
    let (rect, response) = ui.allocate_exact_size(
        size,
        if enabled {
            Sense::click()
        } else {
            Sense::hover()
        },
    );
    if enabled && (response.hovered() || response.has_focus()) {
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
    ui.painter()
        .galley(rect.center() - galley.size() / 2.0, galley, color);
    if enabled && response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    response.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, enabled, label));
    let keyboard = enabled
        && response.has_focus()
        && ui.input(|input| {
            input.key_pressed(egui::Key::Space)
                || (input.key_pressed(egui::Key::Enter)
                    && !input.modifiers.ctrl
                    && !input.modifiers.command)
        });
    enabled && (response.clicked() || keyboard)
}

/// The shared [`widgets::pill`] tints its fill with the tone colour itself, which
/// leaves the same-colour text unreadable on the small comparison cards. The
/// badge is painted here instead so the fill is a quiet tint of the surface and
/// the copy keeps the status colour. The response is registered as a label so
/// the badge text stays visible to screen readers and tests.
fn status_pill(ui: &mut Ui, palette: &Palette, label: &str, tone: PillTone) {
    let (fill, color) = match tone {
        PillTone::Neutral => (palette.surface_2, palette.ink_2),
        PillTone::Accent => (
            blend(palette.surface, palette.primary, 0.12),
            palette.primary_text,
        ),
        PillTone::Ok => (blend(palette.surface, palette.ok, 0.12), palette.ok),
        PillTone::Warn => (blend(palette.surface, palette.warn, 0.14), palette.warn),
        PillTone::Danger => (blend(palette.surface, palette.danger, 0.10), palette.danger),
        PillTone::Muted => (palette.surface_2, palette.faint),
    };
    let galley = ui.painter().layout_no_wrap(
        label.to_owned(),
        FontId::new(11.0, FontFamily::Proportional),
        color,
    );
    let size = Vec2::new(galley.size().x + 16.0, 22.0);
    let (rect, response) = ui.allocate_exact_size(size, Sense::hover());
    ui.painter().rect_filled(rect, CornerRadius::same(11), fill);
    ui.painter()
        .galley(rect.center() - galley.size() / 2.0, galley, color);
    response.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Label, true, label));
}

fn icon_button(ui: &mut Ui, ctx: &mut ParagraphCtx<'_>, icon: Icon, tooltip: &str) -> bool {
    let palette = ctx.palette;
    let (rect, response) = ui.allocate_exact_size(Vec2::splat(28.0), Sense::click());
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
            .max_rect(Rect::from_center_size(rect.center(), Vec2::splat(14.0)))
            .layout(Layout::centered_and_justified(egui::Direction::LeftToRight)),
    );
    let _ = ctx.icons.show(&mut child, icon, palette.muted, 14.0);
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    response.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, true, tooltip));
    let response = response.on_hover_text(tooltip);
    let keyboard = response.has_focus()
        && ui.input(|input| {
            input.key_pressed(egui::Key::Space)
                || (input.key_pressed(egui::Key::Enter)
                    && !input.modifiers.ctrl
                    && !input.modifiers.command)
        });
    response.clicked() || keyboard
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn offer(action: &mut ParagraphAction, next: ParagraphAction) {
    if *action == ParagraphAction::None {
        *action = next;
    }
}

/// Consume Ctrl+Enter so the multiline editor never inserts a newline for the
/// save shortcut. Plain Enter keeps editing the draft.
fn take_ctrl_enter(ui: &Ui) -> bool {
    let pressed = ui.input(|input| {
        (input.modifiers.ctrl || input.modifiers.command)
            && !input.modifiers.alt
            && !input.modifiers.shift
            && input.key_pressed(egui::Key::Enter)
    });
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

/// Display copy normally uses the semibold face installed by [`crate::fonts`].
/// A host that renders before installing fonts still gets a proportional
/// fallback instead of egui panicking over an unbound font family.
fn display_or_default(ctx: &egui::Context, size: f32) -> FontId {
    let installed = ctx.fonts(|fonts| {
        fonts.families().iter().any(
            |family| matches!(family, egui::FontFamily::Name(name) if name.as_ref() == "display"),
        )
    });
    if installed {
        display_font(size)
    } else {
        FontId::new(size, FontFamily::Proportional)
    }
}

fn truncate_chars(value: &str, maximum: usize) -> String {
    if value.chars().count() <= maximum {
        value.to_owned()
    } else {
        value.chars().take(maximum).collect()
    }
}
