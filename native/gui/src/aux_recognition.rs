//! Recognition result window for the native `--window recognition` process.
//!
//! The Electron host prepares one JSON payload before the window opens and
//! passes its path through `--payload`. This module only turns that payload into
//! pixels: it never reads files, talks to the bridge or mutates the clipboard.
//! Anything that changes the outside world is returned as a [`RecognitionAction`]
//! for the host to execute after the frame is finished.
//!
//! The rendering entry point is [`render`], which is independent of `AppState`
//! and of the auxiliary-window shell so the page can be tested headlessly and
//! mounted by any host that can supply a [`RecognitionCtx`].

use std::sync::Arc;
use std::time::Duration;

use egui::{
    Align, Color32, CornerRadius, FontFamily, FontId, Frame, Label, Layout, Margin, Rect, RichText,
    Sense, Stroke, StrokeKind, TextWrapMode, Ui, UiBuilder, Vec2,
};

use crate::i18n::{pick, t, Language};
use crate::icons::{Icon, IconCache};
use crate::theme::{display_font, Palette, TITLEBAR_HEIGHT};
use crate::ui::images::ImageCache;
use crate::ui::widgets::{self, ButtonKind};

/// Maximum number of table rows kept from one payload.
pub const MAX_TABLE_ROWS: usize = 200;
/// Maximum number of columns kept from one payload.
pub const MAX_TABLE_COLUMNS: usize = 50;
/// Maximum number of characters kept from one table cell.
pub const MAX_CELL_CHARS: usize = 2000;

const FOOTER_HEIGHT: f32 = 64.0;
const COPIED_SECONDS: f64 = 1.8;
const SOURCE_TEXTURE_KEY: &str = "recognition-source";

/// One recognition result, normalised for the native window.
#[derive(Clone, Debug, PartialEq)]
pub struct RecognitionPayload {
    /// `table`, `qr`, `document`, or an empty string while the host is loading.
    pub kind: String,
    /// Decoded PNG bytes for the source image, when the payload carries one.
    pub image_png: Option<Vec<u8>>,
    /// Display scale of the source image (`1.0` on a 100% display).
    pub scale_factor: f32,
    pub table: Option<TableResult>,
    pub qr: Option<QrResult>,
    pub document: Option<DocumentResult>,
    /// A user-facing failure reported by the recognizer, if any.
    pub error: Option<String>,
}

impl Default for RecognitionPayload {
    fn default() -> Self {
        Self {
            kind: String::new(),
            image_png: None,
            scale_factor: 1.0,
            table: None,
            qr: None,
            document: None,
            error: None,
        }
    }
}

impl RecognitionPayload {
    /// Read the Electron payload shape. Unknown or wrongly typed fields fall
    /// back to their empty value instead of failing the whole window.
    pub fn parse(json: &serde_json::Value) -> Self {
        let kind = json
            .get("type")
            .or_else(|| json.get("kind"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        let image_png = json
            .get("imagePngBase64")
            .and_then(serde_json::Value::as_str)
            .and_then(decode_image);
        let scale_factor = json
            .get("scaleFactor")
            .and_then(serde_json::Value::as_f64)
            .map(|value| value as f32)
            .filter(|value| value.is_finite() && *value > 0.0)
            .unwrap_or(1.0)
            .clamp(0.5, 4.0);
        let table = json
            .get("table")
            .filter(|value| value.is_object())
            .map(TableResult::parse);
        let qr = json
            .get("qr")
            .filter(|value| value.is_object())
            .map(QrResult::parse);
        let document = json
            .get("document")
            .filter(|value| value.is_object())
            .map(DocumentResult::parse);
        let error = json
            .get("error")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|message| !message.is_empty())
            .map(ToOwned::to_owned);
        Self {
            kind,
            image_png,
            scale_factor,
            table,
            qr,
            document,
            error,
        }
    }

    /// Parse the JSON text read from the host's `--payload` file.
    pub fn from_json_text(text: &str) -> Result<Self, String> {
        let json: serde_json::Value = serde_json::from_str(text)
            .map_err(|error| format!("invalid recognition payload: {error}"))?;
        if !json.is_object() {
            return Err("recognition payload must be a JSON object".to_owned());
        }
        Ok(Self::parse(&json))
    }

    /// The text the copy actions and Ctrl+C should place on the clipboard.
    ///
    /// Tables are copied as TSV (the format the WebView window used by default),
    /// QR results as their decoded text, documents as their Markdown source.
    pub fn copyable_text(&self) -> String {
        match self.kind.as_str() {
            "table" => self
                .table
                .as_ref()
                .map(TableResult::to_tsv)
                .unwrap_or_default(),
            "qr" => self
                .qr
                .as_ref()
                .map(|qr| {
                    if qr.text.is_empty() {
                        qr.url.clone().unwrap_or_default()
                    } else {
                        qr.text.clone()
                    }
                })
                .unwrap_or_default(),
            "document" => self
                .document
                .as_ref()
                .map(|document| document.markdown.clone())
                .unwrap_or_default(),
            _ => String::new(),
        }
    }
}

/// A table recognition result.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TableResult {
    pub rows: Vec<Vec<String>>,
    pub row_count: usize,
    pub column_count: usize,
}

impl TableResult {
    fn parse(value: &serde_json::Value) -> Self {
        let mut rows = Vec::new();
        if let Some(source_rows) = value.get("rows").and_then(serde_json::Value::as_array) {
            for row in source_rows.iter().take(MAX_TABLE_ROWS) {
                let mut cells = Vec::new();
                if let Some(source_cells) = row.as_array() {
                    for cell in source_cells.iter().take(MAX_TABLE_COLUMNS) {
                        cells.push(cell_text(cell));
                    }
                } else if !row.is_null() {
                    cells.push(cell_text(row));
                }
                rows.push(cells);
            }
        }
        let widest = rows.iter().map(Vec::len).max().unwrap_or(0);
        let declared_rows = count_field(value, "rowCount").min(MAX_TABLE_ROWS);
        let declared_columns = count_field(value, "columnCount").min(MAX_TABLE_COLUMNS);
        let row_count = if rows.is_empty() {
            declared_rows
        } else {
            rows.len()
        };
        let column_count = if widest == 0 {
            declared_columns
        } else {
            widest.max(declared_columns).min(MAX_TABLE_COLUMNS)
        };
        Self {
            rows,
            row_count,
            column_count,
        }
    }

    fn to_tsv(&self) -> String {
        let mut output = String::new();
        for (row_index, row) in self.rows.iter().enumerate() {
            if row_index > 0 {
                output.push('\n');
            }
            for (column_index, cell) in row.iter().enumerate() {
                if column_index > 0 {
                    output.push('\t');
                }
                output.push_str(&cell.replace(['\t', '\r', '\n'], " "));
            }
        }
        output
    }
}

/// A QR-code recognition result.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct QrResult {
    pub text: String,
    pub url: Option<String>,
}

impl QrResult {
    fn parse(value: &serde_json::Value) -> Self {
        let text = value
            .get("text")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let url = value
            .get("url")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|url| !url.is_empty())
            .map(ToOwned::to_owned);
        Self { text, url }
    }

    /// The link the "Open link" action may hand to the OS shell.
    ///
    /// Only `http://` and `https://` URLs are accepted. When the payload has no
    /// explicit `url`, a URL-shaped `text` is used instead.
    pub fn safe_url(&self) -> Option<&str> {
        match self.url.as_deref() {
            Some(url) => is_http_url(url).then(|| url.trim()),
            None => is_http_url(&self.text).then(|| self.text.trim()),
        }
    }
}

/// A document recognition result.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DocumentResult {
    pub markdown: String,
    pub title: String,
}

impl DocumentResult {
    fn parse(value: &serde_json::Value) -> Self {
        let markdown = value
            .get("markdown")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let title = value
            .get("title")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_owned();
        Self { markdown, title }
    }
}

/// Host-owned state that survives between frames of one recognition window.
#[derive(Clone, Debug, Default)]
pub struct RecognitionState {
    /// The host sets this while the payload is still being produced.
    pub loading: bool,
    copied_until: Option<f64>,
}

impl RecognitionState {
    /// A state that opens straight into the loading view.
    pub fn loading() -> Self {
        Self {
            loading: true,
            ..Self::default()
        }
    }

    fn mark_copied(&mut self, now: f64) {
        self.copied_until = Some(now + COPIED_SECONDS);
    }

    fn copied_visible(&self, now: f64) -> bool {
        self.copied_until.is_some_and(|until| now < until)
    }
}

/// The side effect the host should perform after rendering.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum RecognitionAction {
    #[default]
    None,
    Close,
    CopyText(String),
    OpenUrl(String),
    SaveMarkdown,
    ExportTable,
}

/// Borrowed host services needed by [`render`].
pub struct RecognitionCtx<'a> {
    pub palette: &'a Palette,
    pub lang: Language,
    pub icons: &'a mut IconCache,
    pub images: &'a mut ImageCache,
}

/// Draw one frame of the recognition result window.
///
/// The UI fills the whole available rectangle of `ui`; the host only needs to
/// place it inside its window (a `CentralPanel` or a bare `Ui` both work).
pub fn render(
    ui: &mut Ui,
    payload: &RecognitionPayload,
    state: &mut RecognitionState,
    ctx: &mut RecognitionCtx<'_>,
) -> RecognitionAction {
    let now = ui.input(|input| input.time);
    let mut action = RecognitionAction::None;
    ui.spacing_mut().item_spacing = Vec2::ZERO;
    ui.painter()
        .rect_filled(ui.max_rect(), CornerRadius::same(0), ctx.palette.bg);

    if ui.input(|input| input.key_pressed(egui::Key::Escape)) {
        action = RecognitionAction::Close;
    }

    // `Event::Copy` is what eframe emits for Ctrl+C / Ctrl+Insert; the key
    // variant keeps the shortcut testable without a window manager.
    let copy_shortcut = ui.input(|input| {
        input
            .events
            .iter()
            .any(|event| matches!(event, egui::Event::Copy))
            || ((input.modifiers.command || input.modifiers.ctrl)
                && input.key_pressed(egui::Key::C))
    });
    let label_selection = egui::text_selection::LabelSelectionState::load(ui.ctx()).has_selection();
    if action == RecognitionAction::None && copy_shortcut && !label_selection {
        let text = payload.copyable_text();
        if !text.is_empty() {
            state.mark_copied(now);
            action = RecognitionAction::CopyText(text);
        }
    }

    title_bar(ui, ctx, payload, &mut action);

    let with_footer = footer_visible(payload, state);
    let body_height =
        (ui.available_height() - if with_footer { FOOTER_HEIGHT } else { 0.0 }).max(0.0);
    let width = ui.available_width();
    let (body_rect, _) = ui.allocate_exact_size(Vec2::new(width, body_height), Sense::hover());
    let mut body_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(body_rect)
            .layout(Layout::top_down(Align::Min)),
    );
    body_ui.spacing_mut().item_spacing = Vec2::ZERO;
    body(&mut body_ui, payload, state, ctx, &mut action);
    if with_footer {
        footer(ui, ctx, payload, state, now, &mut action);
    }

    if state.copied_visible(now) {
        let remaining = state
            .copied_until
            .map_or(0.0, |until| (until - now).clamp(0.0, COPIED_SECONDS));
        if remaining > 0.0 {
            ui.ctx()
                .request_repaint_after(Duration::from_secs_f64(remaining));
        }
    }
    action
}

fn title_bar(
    ui: &mut Ui,
    ctx: &mut RecognitionCtx<'_>,
    payload: &RecognitionPayload,
    action: &mut RecognitionAction,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let width = ui.available_width();
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, TITLEBAR_HEIGHT), Sense::hover());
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
        RichText::new(title_for(payload, lang))
            .font(display_or_default(ui.ctx(), 16.0))
            .color(palette.ink),
    );
    let tone = if error_text(payload).is_some() {
        palette.danger
    } else if payload.kind == "document" {
        palette.primary_text
    } else {
        palette.ok
    };
    status_badge(&mut left, palette, badge_for(payload, lang), tone);

    let mut right = ui.new_child(
        UiBuilder::new()
            .max_rect(Rect::from_min_max(
                egui::pos2(rect.right() - 44.0, rect.top()),
                rect.right_bottom(),
            ))
            .layout(Layout::right_to_left(Align::Center)),
    );
    if close_button(&mut right, ctx) {
        *action = RecognitionAction::Close;
    }
}

fn close_button(ui: &mut Ui, ctx: &mut RecognitionCtx<'_>) -> bool {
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

/// The source/status badge: a quiet chip whose only colour accent is a small
/// dot, so the label stays legible on both the light and the dark surface.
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

fn body(
    ui: &mut Ui,
    payload: &RecognitionPayload,
    state: &RecognitionState,
    ctx: &mut RecognitionCtx<'_>,
    action: &mut RecognitionAction,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    ui.painter()
        .rect_filled(ui.max_rect(), CornerRadius::same(0), palette.bg);

    if let Some(error) = error_text(payload) {
        error_body(ui, ctx, error, action);
        return;
    }
    if state.loading || payload.kind.is_empty() || payload.kind == "loading" {
        loading_body(ui, ctx);
        return;
    }

    match payload.kind.as_str() {
        "table" => match payload.table.as_ref() {
            Some(table) if !table.rows.is_empty() && table.column_count > 0 => {
                table_body(ui, ctx, table);
            }
            _ => empty_body(
                ui,
                ctx,
                Icon::Table,
                pick(lang, "表格为空", "The table is empty"),
                pick(
                    lang,
                    "识别结果没有返回表格数据。",
                    "The recognition result returned no table data.",
                ),
            ),
        },
        "qr" => match payload.qr.as_ref() {
            Some(qr) if !qr.text.is_empty() || qr.safe_url().is_some() => {
                qr_body(ui, ctx, qr);
            }
            _ => empty_body(
                ui,
                ctx,
                Icon::Qr,
                pick(lang, "没有二维码内容", "No QR content"),
                pick(
                    lang,
                    "识别结果没有返回二维码内容。",
                    "The recognition result returned no QR content.",
                ),
            ),
        },
        "document" => match payload.document.as_ref() {
            Some(document) if !document.markdown.is_empty() || payload.image_png.is_some() => {
                document_body(ui, ctx, payload, document);
            }
            _ => empty_body(
                ui,
                ctx,
                Icon::Image,
                pick(lang, "文档为空", "The document is empty"),
                t(lang, "recognition.document.result.empty"),
            ),
        },
        _ => empty_body(
            ui,
            ctx,
            Icon::Info,
            pick(lang, "无法显示结果", "Cannot show the result"),
            pick(
                lang,
                "未知的识别结果类型。",
                "Unknown recognition result type.",
            ),
        ),
    }
}

fn table_body(ui: &mut Ui, ctx: &mut RecognitionCtx<'_>, table: &TableResult) {
    let palette = ctx.palette;
    let area = ui.max_rect().shrink2(Vec2::new(16.0, 12.0));
    if area.width() <= 2.0 || area.height() <= 2.0 {
        return;
    }
    ui.painter().rect(
        area,
        CornerRadius::same(palette.radius),
        palette.surface_2,
        Stroke::new(1.0_f32, palette.line),
        StrokeKind::Inside,
    );
    let mut table_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(area.shrink(1.0))
            .layout(Layout::top_down(Align::Min)),
    );
    table_ui.spacing_mut().item_spacing = Vec2::ZERO;
    let viewport_width = table_ui.available_width();
    egui::ScrollArea::both()
        .id_salt("recognition-table-scroll")
        .auto_shrink([false, false])
        .show(&mut table_ui, |ui| {
            paint_table(ui, palette, table, viewport_width);
        });
}

fn paint_table(ui: &mut Ui, palette: &Palette, table: &TableResult, viewport_width: f32) {
    let rows = &table.rows;
    if rows.is_empty() {
        return;
    }
    let columns = table.column_count.clamp(1, MAX_TABLE_COLUMNS);
    let body_font = FontId::new(13.0, FontFamily::Proportional);
    let header_font = display_or_default(ui.ctx(), 13.0);
    let mut widths = table_column_widths(ui, palette, rows, columns);
    let mut total_width: f32 = widths.iter().sum();
    if total_width < viewport_width {
        let extra = (viewport_width - total_width) / columns as f32;
        for width in &mut widths {
            *width += extra;
        }
        total_width = viewport_width;
    }
    let row_height = 32.0;
    let total_height = row_height * rows.len() as f32;
    let (rect, _) = ui.allocate_exact_size(
        Vec2::new(total_width.max(1.0), total_height.max(1.0)),
        Sense::hover(),
    );
    let painter = ui.painter();
    let clip = painter.clip_rect().intersect(rect);
    if !clip.is_positive() {
        return;
    }
    let first =
        (((clip.top() - rect.top()) / row_height).floor().max(0.0) as usize).min(rows.len());
    let last =
        (((clip.bottom() - rect.top()) / row_height).ceil().max(0.0) as usize).min(rows.len());
    if last <= first {
        return;
    }

    for (index, row) in rows.iter().enumerate().skip(first).take(last - first) {
        let top = rect.top() + index as f32 * row_height;
        let row_rect = Rect::from_min_size(
            egui::pos2(rect.left(), top),
            Vec2::new(rect.width(), row_height),
        );
        let fill = if index == 0 {
            palette.surface_3
        } else if index % 2 == 1 {
            palette.surface
        } else {
            palette.surface_2
        };
        painter.rect_filled(row_rect, CornerRadius::same(0), fill);
        let mut x = rect.left();
        for (column, width) in widths.iter().enumerate() {
            let text = row.get(column).map(String::as_str).unwrap_or_default();
            let text = single_line(text);
            if !text.is_empty() {
                let (font, color) = if index == 0 {
                    (&header_font, palette.ink)
                } else {
                    (&body_font, palette.ink_2)
                };
                let galley = elide(painter, &text, font, color, (width - 20.0).max(8.0));
                let cell = Rect::from_min_size(egui::pos2(x, top), Vec2::new(*width, row_height));
                painter.with_clip_rect(cell.shrink(1.0)).galley(
                    egui::pos2(x + 10.0, top + (row_height - galley.size().y) / 2.0),
                    galley,
                    color,
                );
            }
            x += width;
        }
    }

    let mut x = rect.left();
    for width in &widths {
        painter.vline(x, rect.y_range(), Stroke::new(1.0_f32, palette.line));
        x += width;
    }
    painter.vline(
        rect.right() - 0.5,
        rect.y_range(),
        Stroke::new(1.0_f32, palette.line),
    );
    for index in first..=last {
        let y = rect.top() + index as f32 * row_height;
        painter.hline(rect.x_range(), y, Stroke::new(1.0_f32, palette.line));
    }
}

fn table_column_widths(
    ui: &Ui,
    palette: &Palette,
    rows: &[Vec<String>],
    columns: usize,
) -> Vec<f32> {
    let body_font = FontId::new(13.0, FontFamily::Proportional);
    let header_font = display_or_default(ui.ctx(), 13.0);
    let mut widths = vec![96.0_f32; columns];
    for (row_index, row) in rows.iter().take(24).enumerate() {
        let font = if row_index == 0 {
            &header_font
        } else {
            &body_font
        };
        for (column, cell) in row.iter().take(columns).enumerate() {
            let text = single_line(cell);
            if text.is_empty() {
                continue;
            }
            let width = ui
                .painter()
                .layout_no_wrap(text, font.clone(), palette.ink)
                .size()
                .x
                + 20.0;
            widths[column] = widths[column].max(width.min(260.0));
        }
    }
    widths
}

fn qr_body(ui: &mut Ui, ctx: &mut RecognitionCtx<'_>, qr: &QrResult) {
    let palette = ctx.palette;
    let area = ui.max_rect().shrink2(Vec2::new(18.0, 14.0));
    if area.width() <= 20.0 || area.height() <= 20.0 {
        return;
    }
    let link = qr.safe_url();
    let link_height = if link.is_some() { 26.0 } else { 0.0 };
    let card = Rect::from_min_max(
        area.min,
        egui::pos2(
            area.right(),
            (area.bottom() - link_height).max(area.top() + 1.0),
        ),
    );
    ui.painter().rect(
        card,
        CornerRadius::same(palette.radius),
        palette.surface,
        Stroke::new(1.0_f32, palette.line_2),
        StrokeKind::Inside,
    );
    let mut content_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(card.shrink(14.0))
            .layout(Layout::top_down(Align::Min)),
    );
    content_ui.spacing_mut().item_spacing = Vec2::ZERO;
    egui::ScrollArea::vertical()
        .id_salt("recognition-qr-text")
        .auto_shrink([false, false])
        .show(&mut content_ui, |ui| {
            if qr.text.is_empty() {
                ui.add(
                    Label::new(
                        RichText::new(t(ctx.lang, "recognition.qr.summary-text"))
                            .size(13.0)
                            .color(palette.muted),
                    )
                    .wrap_mode(TextWrapMode::Wrap),
                );
            } else {
                ui.add(
                    Label::new(
                        RichText::new(qr.text.as_str())
                            .font(FontId::new(15.0, FontFamily::Monospace))
                            .color(palette.ink),
                    )
                    .selectable(true)
                    .wrap_mode(TextWrapMode::Wrap),
                );
            }
        });
    if let Some(link) = link {
        let link_rect = Rect::from_min_max(egui::pos2(area.left(), card.bottom() + 6.0), area.max);
        let mut link_ui = ui.new_child(
            UiBuilder::new()
                .max_rect(link_rect)
                .layout(Layout::left_to_right(Align::Center)),
        );
        link_ui.spacing_mut().item_spacing.x = 6.0;
        let _ = ctx
            .icons
            .show(&mut link_ui, Icon::External, palette.primary_text, 13.0);
        link_ui
            .add(Label::new(RichText::new(link).size(12.0).color(palette.primary_text)).truncate());
    }
}

fn document_body(
    ui: &mut Ui,
    ctx: &mut RecognitionCtx<'_>,
    payload: &RecognitionPayload,
    document: &DocumentResult,
) {
    let area = ui.max_rect().shrink2(Vec2::new(16.0, 12.0));
    if area.width() <= 24.0 || area.height() <= 24.0 {
        return;
    }
    let gap = 10.0;
    let left_width = ((area.width() - gap) * 0.45).max(120.0);
    let left = Rect::from_min_size(area.min, Vec2::new(left_width, area.height()));
    let right = Rect::from_min_max(egui::pos2(left.right() + gap, area.top()), area.max);
    source_pane(ui, ctx, left, payload);
    result_pane(ui, ctx, right, document);
}

fn source_pane(
    ui: &mut Ui,
    ctx: &mut RecognitionCtx<'_>,
    rect: Rect,
    payload: &RecognitionPayload,
) {
    let palette = ctx.palette;
    let head_height = 30.0;
    ui.painter().rect(
        rect,
        CornerRadius::same(palette.radius),
        palette.surface,
        Stroke::new(1.0_f32, palette.line),
        StrokeKind::Inside,
    );
    let head = Rect::from_min_size(rect.min, Vec2::new(rect.width(), head_height));
    ui.painter()
        .rect_filled(head, CornerRadius::same(palette.radius), palette.surface_2);
    let mut head_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(head.shrink2(Vec2::new(10.0, 0.0)))
            .layout(Layout::left_to_right(Align::Center)),
    );
    head_ui.label(
        RichText::new(t(ctx.lang, "recognition.document.source.label"))
            .font(FontId::new(10.5, FontFamily::Monospace))
            .color(palette.muted),
    );
    let stage = Rect::from_min_max(
        egui::pos2(rect.left() + 10.0, rect.top() + head_height + 8.0),
        egui::pos2(rect.right() - 10.0, rect.bottom() - 10.0),
    );
    if stage.width() <= 2.0 || stage.height() <= 2.0 {
        return;
    }
    ui.painter().rect(
        stage,
        CornerRadius::same(palette.radius_sm),
        palette.surface_2,
        Stroke::new(1.0_f32, palette.line),
        StrokeKind::Inside,
    );
    draw_source_image(ui, ctx, stage, payload);
}

fn draw_source_image(
    ui: &mut Ui,
    ctx: &mut RecognitionCtx<'_>,
    stage: Rect,
    payload: &RecognitionPayload,
) {
    let lang = ctx.lang;
    let content = stage.shrink(12.0);
    if content.width() <= 1.0 || content.height() <= 1.0 {
        return;
    }
    let Some(bytes) = payload
        .image_png
        .as_deref()
        .filter(|bytes| !bytes.is_empty())
    else {
        image_placeholder(ui, ctx, content, pick(lang, "没有源图", "No source image"));
        return;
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
        return;
    }
    let Some(texture) = ctx
        .images
        .texture_bytes(ui.ctx(), SOURCE_TEXTURE_KEY, bytes, 1600)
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
        return;
    };
    let texture_size = texture.size_vec2();
    if texture_size.x <= 0.0 || texture_size.y <= 0.0 {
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
        return;
    }
    let scale_factor = if payload.scale_factor.is_finite() && payload.scale_factor > 0.0 {
        payload.scale_factor
    } else {
        1.0
    };
    let natural = texture_size / scale_factor;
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
}

fn image_placeholder(ui: &mut Ui, ctx: &mut RecognitionCtx<'_>, rect: Rect, message: &str) {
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

fn result_pane(ui: &mut Ui, ctx: &RecognitionCtx<'_>, rect: Rect, document: &DocumentResult) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let head_height = 30.0;
    ui.painter().rect(
        rect,
        CornerRadius::same(palette.radius),
        palette.surface,
        Stroke::new(1.0_f32, palette.line),
        StrokeKind::Inside,
    );
    let head = Rect::from_min_size(rect.min, Vec2::new(rect.width(), head_height));
    ui.painter()
        .rect_filled(head, CornerRadius::same(palette.radius), palette.surface_2);
    let mut head_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(head.shrink2(Vec2::new(10.0, 0.0)))
            .layout(Layout::left_to_right(Align::Center)),
    );
    head_ui.label(
        RichText::new(t(lang, "recognition.document.result.label"))
            .font(FontId::new(10.5, FontFamily::Monospace))
            .color(palette.muted),
    );
    if !document.title.is_empty() {
        head_ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            ui.add(
                Label::new(
                    RichText::new(document.title.as_str())
                        .size(10.5)
                        .color(palette.faint),
                )
                .truncate(),
            );
        });
    }
    let content = Rect::from_min_max(
        egui::pos2(rect.left() + 14.0, rect.top() + head_height + 8.0),
        egui::pos2(rect.right() - 14.0, rect.bottom() - 12.0),
    );
    if content.width() <= 2.0 || content.height() <= 2.0 {
        return;
    }
    let mut content_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(content)
            .layout(Layout::top_down(Align::Min)),
    );
    content_ui.spacing_mut().item_spacing = Vec2::ZERO;
    if document.markdown.is_empty() {
        content_ui.add(
            Label::new(
                RichText::new(t(lang, "recognition.document.result.empty"))
                    .size(12.5)
                    .color(palette.muted),
            )
            .wrap_mode(TextWrapMode::Wrap),
        );
        return;
    }
    egui::ScrollArea::vertical()
        .id_salt("recognition-document-preview")
        .auto_shrink([false, false])
        .show(&mut content_ui, |ui| {
            ui.add(
                Label::new(
                    RichText::new(document.markdown.as_str())
                        .size(13.0)
                        .color(palette.ink),
                )
                .selectable(true)
                .wrap_mode(TextWrapMode::Wrap),
            );
        });
}

fn empty_body(ui: &mut Ui, ctx: &mut RecognitionCtx<'_>, icon: Icon, title: &str, message: &str) {
    let palette = ctx.palette;
    let rect = ui.max_rect();
    ui.painter()
        .rect_filled(rect, CornerRadius::same(0), palette.bg);
    let mut child = ui.new_child(
        UiBuilder::new()
            .max_rect(rect)
            .layout(Layout::top_down(Align::Center)),
    );
    child.add_space((rect.height() * 0.28).max(24.0));
    let _ = ctx.icons.show(&mut child, icon, palette.faint, 34.0);
    child.add_space(10.0);
    child.label(RichText::new(title).size(15.0).color(palette.ink));
    child.add_space(4.0);
    child.add(
        Label::new(RichText::new(message).size(12.0).color(palette.muted))
            .wrap_mode(TextWrapMode::Wrap),
    );
}

fn loading_body(ui: &mut Ui, ctx: &mut RecognitionCtx<'_>) {
    let palette = ctx.palette;
    let rect = ui.max_rect();
    ui.painter()
        .rect_filled(rect, CornerRadius::same(0), palette.bg);
    let mut child = ui.new_child(
        UiBuilder::new()
            .max_rect(rect)
            .layout(Layout::top_down(Align::Center)),
    );
    child.add_space((rect.height() * 0.4).max(24.0));
    let _ = ctx
        .icons
        .show(&mut child, Icon::Refresh, palette.primary, 26.0);
    child.add_space(10.0);
    child.label(
        RichText::new(t(ctx.lang, "recognition.status.loading"))
            .size(13.5)
            .color(palette.muted),
    );
}

fn error_body(
    ui: &mut Ui,
    ctx: &mut RecognitionCtx<'_>,
    error: &str,
    action: &mut RecognitionAction,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let rect = ui.max_rect();
    ui.painter()
        .rect_filled(rect, CornerRadius::same(0), palette.bg);
    let mut outer = ui.new_child(
        UiBuilder::new()
            .max_rect(rect)
            .layout(Layout::top_down(Align::Center)),
    );
    outer.add_space((rect.height() * 0.22).max(24.0));
    let card_width = (rect.width() - 48.0).clamp(280.0, 560.0);
    Frame::new()
        .fill(palette.surface)
        .stroke(Stroke::new(1.0_f32, palette.danger))
        .corner_radius(CornerRadius::same(palette.radius_lg))
        .inner_margin(Margin::same(22))
        .show(&mut outer, |ui| {
            ui.set_width((card_width - 44.0).max(200.0));
            ui.vertical_centered(|ui| {
                let _ = ctx.icons.show(ui, Icon::Info, palette.danger, 26.0);
                ui.add_space(8.0);
                ui.label(
                    RichText::new(t(lang, "recognition.error.title"))
                        .font(display_or_default(ui.ctx(), 17.0))
                        .color(palette.danger),
                );
                ui.add_space(6.0);
                ui.add(
                    Label::new(RichText::new(error).size(12.5).color(palette.muted))
                        .wrap_mode(TextWrapMode::Wrap),
                );
                ui.add_space(14.0);
                if widgets::button(
                    ui,
                    palette,
                    t(lang, "recognition.header.close"),
                    ButtonKind::Danger,
                )
                .clicked()
                {
                    *action = RecognitionAction::Close;
                }
            });
        });
}

fn footer(
    ui: &mut Ui,
    ctx: &mut RecognitionCtx<'_>,
    payload: &RecognitionPayload,
    state: &mut RecognitionState,
    now: f64,
    action: &mut RecognitionAction,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let width = ui.available_width();
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, FOOTER_HEIGHT), Sense::hover());
    let painter = ui.painter();
    painter.rect_filled(rect, CornerRadius::same(0), palette.surface);
    painter.hline(
        rect.x_range(),
        rect.top() + 0.5,
        Stroke::new(1.0_f32, palette.line),
    );

    let button_area = (rect.width() * 0.62).clamp(220.0, 380.0);
    let summary_rect = Rect::from_min_max(
        rect.min + Vec2::new(22.0, 0.0),
        egui::pos2(rect.right() - button_area, rect.bottom()),
    );
    let mut summary = ui.new_child(
        UiBuilder::new()
            .max_rect(summary_rect)
            .layout(Layout::left_to_right(Align::Center)),
    );
    summary.spacing_mut().item_spacing.x = 8.0;
    let summary_text = footer_summary(payload, lang);
    if !summary_text.is_empty() {
        summary.add(
            Label::new(RichText::new(summary_text).size(11.5).color(palette.muted)).truncate(),
        );
    }
    if state.copied_visible(now) {
        status_badge(
            &mut summary,
            palette,
            t(lang, "recognition.action.copied"),
            palette.ok,
        );
    }

    let buttons_rect = Rect::from_min_max(
        egui::pos2(rect.right() - button_area, rect.top()),
        rect.max - Vec2::new(22.0, 0.0),
    );
    let mut buttons = ui.new_child(
        UiBuilder::new()
            .max_rect(buttons_rect)
            .layout(Layout::right_to_left(Align::Center)),
    );
    buttons.spacing_mut().item_spacing.x = 8.0;

    match payload.kind.as_str() {
        "table" => {
            let copy_enabled = payload
                .table
                .as_ref()
                .is_some_and(|table| !table.rows.is_empty());
            if footer_button(
                &mut buttons,
                ctx,
                t(lang, "recognition.action.copy-table"),
                ButtonKind::Primary,
                copy_enabled,
            )
            .clicked()
                && copy_enabled
                && *action == RecognitionAction::None
            {
                state.mark_copied(now);
                *action = RecognitionAction::CopyText(payload.copyable_text());
            }
            if footer_button(
                &mut buttons,
                ctx,
                t(lang, "recognition.action.export-excel"),
                ButtonKind::Default,
                true,
            )
            .clicked()
                && *action == RecognitionAction::None
            {
                *action = RecognitionAction::ExportTable;
            }
        }
        "qr" => {
            let copy_enabled = payload
                .qr
                .as_ref()
                .is_some_and(|qr| !qr.text.is_empty() || qr.safe_url().is_some());
            if footer_button(
                &mut buttons,
                ctx,
                t(lang, "recognition.action.copy-content"),
                ButtonKind::Primary,
                copy_enabled,
            )
            .clicked()
                && copy_enabled
                && *action == RecognitionAction::None
            {
                state.mark_copied(now);
                *action = RecognitionAction::CopyText(payload.copyable_text());
            }
            let link = payload
                .qr
                .as_ref()
                .and_then(QrResult::safe_url)
                .map(ToOwned::to_owned);
            if footer_button(
                &mut buttons,
                ctx,
                t(lang, "recognition.action.open-link"),
                ButtonKind::Default,
                link.is_some(),
            )
            .clicked()
                && *action == RecognitionAction::None
            {
                if let Some(url) = link {
                    *action = RecognitionAction::OpenUrl(url);
                }
            }
        }
        "document" => {
            let markdown_enabled = payload
                .document
                .as_ref()
                .is_some_and(|document| !document.markdown.is_empty());
            if footer_button(
                &mut buttons,
                ctx,
                t(lang, "recognition.document.action.export-markdown"),
                ButtonKind::Primary,
                markdown_enabled,
            )
            .clicked()
                && *action == RecognitionAction::None
            {
                *action = RecognitionAction::SaveMarkdown;
            }
            if footer_button(
                &mut buttons,
                ctx,
                t(lang, "recognition.document.action.copy-markdown"),
                ButtonKind::Default,
                markdown_enabled,
            )
            .clicked()
                && markdown_enabled
                && *action == RecognitionAction::None
            {
                state.mark_copied(now);
                *action = RecognitionAction::CopyText(
                    payload
                        .document
                        .as_ref()
                        .map(|document| document.markdown.clone())
                        .unwrap_or_default(),
                );
            }
        }
        _ => {}
    }
}

fn footer_button(
    ui: &mut Ui,
    ctx: &mut RecognitionCtx<'_>,
    label: &str,
    kind: ButtonKind,
    enabled: bool,
) -> egui::Response {
    let palette = ctx.palette;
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

fn footer_summary(payload: &RecognitionPayload, lang: Language) -> String {
    match payload.kind.as_str() {
        "table" => {
            let table = payload.table.as_ref();
            let rows = table.map_or(0, |table| table.row_count);
            let columns = table.map_or(0, |table| table.column_count);
            t(lang, "recognition.table.summary")
                .replace("{rows}", &rows.to_string())
                .replace("{columns}", &columns.to_string())
        }
        "qr" => {
            let has_link = payload
                .qr
                .as_ref()
                .is_some_and(|qr| qr.safe_url().is_some());
            if has_link {
                t(lang, "recognition.qr.summary-link").to_owned()
            } else {
                t(lang, "recognition.qr.summary-text").to_owned()
            }
        }
        "document" => payload
            .document
            .as_ref()
            .map(|document| {
                if document.title.is_empty() {
                    t(lang, "recognition.document.result.label").to_owned()
                } else {
                    document.title.clone()
                }
            })
            .unwrap_or_default(),
        _ => String::new(),
    }
}

fn footer_visible(payload: &RecognitionPayload, state: &RecognitionState) -> bool {
    if state.loading || error_text(payload).is_some() {
        return false;
    }
    match payload.kind.as_str() {
        "table" => payload
            .table
            .as_ref()
            .is_some_and(|table| !table.rows.is_empty() && table.column_count > 0),
        "qr" => payload
            .qr
            .as_ref()
            .is_some_and(|qr| !qr.text.is_empty() || qr.safe_url().is_some()),
        "document" => payload
            .document
            .as_ref()
            .is_some_and(|document| !document.markdown.is_empty()),
        _ => false,
    }
}

fn title_for(payload: &RecognitionPayload, lang: Language) -> &'static str {
    match payload.kind.as_str() {
        "table" => t(lang, "recognition.table.title"),
        "qr" => t(lang, "recognition.qr.title"),
        "document" => t(lang, "recognition.document.title"),
        _ => t(lang, "recognition.header.title"),
    }
}

fn badge_for(payload: &RecognitionPayload, lang: Language) -> &'static str {
    if payload.kind == "document" {
        t(lang, "recognition.document.badge.vision")
    } else {
        t(lang, "recognition.badge.local-ocr")
    }
}

fn error_text(payload: &RecognitionPayload) -> Option<&str> {
    payload
        .error
        .as_deref()
        .map(str::trim)
        .filter(|message| !message.is_empty())
}

fn elide(
    painter: &egui::Painter,
    text: &str,
    font: &FontId,
    color: Color32,
    max_width: f32,
) -> Arc<egui::Galley> {
    let galley = painter.layout_no_wrap(text.to_owned(), font.clone(), color);
    if galley.size().x <= max_width {
        return galley;
    }
    let characters: Vec<char> = text.chars().collect();
    let mut low = 0usize;
    let mut high = characters.len();
    while low < high {
        let middle = (low + high).div_ceil(2);
        let candidate: String = characters[..middle].iter().collect::<String>() + "…";
        if painter
            .layout_no_wrap(candidate, font.clone(), color)
            .size()
            .x
            <= max_width
        {
            low = middle;
        } else {
            high = middle - 1;
        }
    }
    let mut candidate: String = characters[..low].iter().collect();
    candidate.push('…');
    painter.layout_no_wrap(candidate, font.clone(), color)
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

fn cell_text(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::String(text) => truncate_chars(text, MAX_CELL_CHARS),
        serde_json::Value::Null => String::new(),
        serde_json::Value::Bool(flag) => flag.to_string(),
        serde_json::Value::Number(number) => number.to_string(),
        other => truncate_chars(&other.to_string(), MAX_CELL_CHARS),
    }
}

fn count_field(value: &serde_json::Value, key: &str) -> usize {
    value
        .get(key)
        .and_then(serde_json::Value::as_u64)
        .map_or(0, |value| usize::try_from(value).unwrap_or(usize::MAX))
}

fn truncate_chars(value: &str, maximum: usize) -> String {
    if value.chars().count() <= maximum {
        value.to_owned()
    } else {
        value.chars().take(maximum).collect()
    }
}

fn is_http_url(value: &str) -> bool {
    let value = value.trim();
    if value
        .chars()
        .any(|character| character.is_control() || character.is_whitespace())
    {
        return false;
    }
    let Some(separator) = value.find("://") else {
        return false;
    };
    let scheme = &value[..separator];
    (scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        && value.len() > separator + 3
}

fn has_png_signature(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a])
}

fn decode_image(value: &str) -> Option<Vec<u8>> {
    let value = value.trim();
    let encoded = value
        .strip_prefix("data:")
        .and_then(|rest| rest.split_once(',').map(|(_, data)| data))
        .unwrap_or(value);
    let bytes = decode_base64(encoded)?;
    (!bytes.is_empty()).then_some(bytes)
}

/// Private standard-base64 decoder (RFC 4648 alphabet, optional data-URI prefix
/// stripped by the caller). Whitespace is ignored so wrapped payloads still work.
fn decode_base64(value: &str) -> Option<Vec<u8>> {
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
        }
    }
    Some(output)
}
