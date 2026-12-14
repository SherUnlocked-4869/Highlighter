//! 翻译 (Translation): the two-panel translator ported from
//! `config/routes/translation.js`.
//!
//! The WebView information architecture is kept: the source panel owns the
//! language picker, the swap action, the editable text, clear and translate;
//! the target panel owns its own picker and a read-only result with a copy
//! action. The page never writes the data root: `ai.translate` travels over the
//! loopback bridge and the reply is polled on later frames.

use std::time::Duration;

use egui::{
    Align, CornerRadius, FontFamily, FontId, Frame, Id, Label, Layout, Margin, RichText, Stroke,
    TextEdit, TextWrapMode, Ui, Vec2,
};
use serde_json::{json, Value};

use crate::bridge::Reply;
use crate::data::Workspace;
use crate::i18n::{pick, t, Language};
use crate::theme::Palette;
use crate::ui::widgets::{self, ButtonKind};
use crate::ui::{PageCtx, Route};

/// Gap between the two cards when the window is wide enough for two columns.
const PANEL_GAP: f32 = 14.0;
/// Below this per-column width the page stacks the two panels vertically, which
/// keeps the source text and the result usable in the 880px minimum window.
const MIN_PANEL_WIDTH: f32 = 320.0;
const PANEL_PADDING: f32 = 16.0;
/// The text area is 204px of content plus the frame's 8px top/bottom padding,
/// matching the ~220px textarea of the WebView build.
const TEXT_AREA_INNER_HEIGHT: f32 = 204.0;
const POLL_INTERVAL: Duration = Duration::from_millis(50);

/// Source languages offered by the WebView select. `Auto` is not a valid target.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SourceLanguage {
    #[default]
    Auto,
    Chinese,
    English,
    Japanese,
    Korean,
}

impl SourceLanguage {
    pub const ALL: [Self; 5] = [
        Self::Auto,
        Self::Chinese,
        Self::English,
        Self::Japanese,
        Self::Korean,
    ];

    /// Value sent over the bridge, copied from the WebView `<option value>`.
    pub fn value(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Chinese => "中文",
            Self::English => "英文",
            Self::Japanese => "日文",
            Self::Korean => "韩文",
        }
    }

    fn label(self, lang: Language) -> &'static str {
        match self {
            Self::Auto => t(lang, "config.translation.source-auto"),
            Self::Chinese => t(lang, "config.language.zh"),
            Self::English => t(lang, "config.language.en"),
            Self::Japanese => t(lang, "config.language.ja"),
            Self::Korean => t(lang, "config.language.ko"),
        }
    }

    /// A target can become the source, except Traditional Chinese, which the
    /// source selector never offered; that fallback is `Auto` (the WebView
    /// leaves the select empty in the same situation).
    fn from_target(target: TargetLanguage) -> Self {
        match target {
            TargetLanguage::Chinese => Self::Chinese,
            TargetLanguage::English => Self::English,
            TargetLanguage::Japanese => Self::Japanese,
            TargetLanguage::Korean => Self::Korean,
            TargetLanguage::TraditionalChinese => Self::Auto,
        }
    }
}

/// Target languages offered by the WebView select.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum TargetLanguage {
    #[default]
    Chinese,
    English,
    Japanese,
    Korean,
    TraditionalChinese,
}

impl TargetLanguage {
    pub const ALL: [Self; 5] = [
        Self::Chinese,
        Self::English,
        Self::Japanese,
        Self::Korean,
        Self::TraditionalChinese,
    ];

    /// Value sent over the bridge, copied from the WebView `<option value>`.
    pub fn value(self) -> &'static str {
        match self {
            Self::Chinese => "中文",
            Self::English => "英文",
            Self::Japanese => "日文",
            Self::Korean => "韩文",
            Self::TraditionalChinese => "繁体中文",
        }
    }

    fn label(self, lang: Language) -> &'static str {
        match self {
            Self::Chinese => t(lang, "config.language.zh"),
            Self::English => t(lang, "config.language.en"),
            Self::Japanese => t(lang, "config.language.ja"),
            Self::Korean => t(lang, "config.language.ko"),
            Self::TraditionalChinese => t(lang, "config.language.zh-hant"),
        }
    }

    /// Resolve the persisted `ai.targetLanguage` value and the canonical values
    /// the WebView wrote; unknown values fall back to the first option.
    fn from_setting(value: &str) -> Option<Self> {
        let normalized = value.trim().to_ascii_lowercase();
        match normalized.as_str() {
            "中文" | "zh" | "zh-cn" | "zh-hans" => Some(Self::Chinese),
            "英文" | "en" | "en-us" | "en-gb" => Some(Self::English),
            "日文" | "ja" | "ja-jp" => Some(Self::Japanese),
            "韩文" | "ko" | "ko-kr" => Some(Self::Korean),
            "繁体中文" | "zh-tw" | "zh-hant" | "zh-hk" => Some(Self::TraditionalChinese),
            _ => None,
        }
    }

    /// Convert a concrete source language into the matching target option.
    fn from_source(source: SourceLanguage) -> Option<Self> {
        match source {
            SourceLanguage::Auto => None,
            SourceLanguage::Chinese => Some(Self::Chinese),
            SourceLanguage::English => Some(Self::English),
            SourceLanguage::Japanese => Some(Self::Japanese),
            SourceLanguage::Korean => Some(Self::Korean),
        }
    }
}

/// One in-flight `ai.translate` request. The source snapshot lets the page drop
/// a reply that arrived after the user cleared or rewrote the text.
struct PendingTranslation {
    request: u64,
    text: String,
    target: TargetLanguage,
}

#[derive(Default)]
pub struct TranslationState {
    pub source_text: String,
    pub translated_text: String,
    pub source_language: SourceLanguage,
    pub target_language: TargetLanguage,
    /// Last failure, shown under the panels and mirrored in a toast.
    pub error: Option<String>,
    pending: Option<PendingTranslation>,
    initialized: bool,
}

impl TranslationState {
    pub fn is_pending(&self) -> bool {
        self.pending.is_some()
    }

    fn ensure_initialized(&mut self, data: &Workspace) {
        if self.initialized {
            return;
        }
        self.initialized = true;
        if let Some(target) = TargetLanguage::from_setting(&data.settings.ai.target_language) {
            self.target_language = target;
        }
    }
}

pub fn render(ui: &mut Ui, data: &Workspace, state: &mut TranslationState, ctx: &mut PageCtx) {
    state.ensure_initialized(data);
    poll_pending(ui, state, ctx);

    let lang = ctx.lang;
    let palette = ctx.palette;
    widgets::page_header(
        ui,
        palette,
        Route::Translation.title(lang),
        t(lang, "config.translation.description"),
        |_ui| {},
    );

    let width = ui.available_width();
    let column_width = (width - PANEL_GAP) / 2.0;
    if column_width >= MIN_PANEL_WIDTH {
        ui.columns(2, |columns| {
            source_panel(&mut columns[0], palette, state, ctx);
            target_panel(&mut columns[1], palette, state, ctx);
        });
    } else {
        source_panel(ui, palette, state, ctx);
        ui.add_space(PANEL_GAP);
        target_panel(ui, palette, state, ctx);
    }

    status_line(ui, palette, state, lang);
    if state.is_pending() {
        ui.ctx().request_repaint_after(POLL_INTERVAL);
    }
}

fn source_panel(ui: &mut Ui, palette: &Palette, state: &mut TranslationState, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    widgets::card(ui, palette, |ui| {
        ui.add_space(14.0);
        padded(ui, |ui| {
            ui.horizontal(|ui| {
                ui.label(
                    RichText::new(t(lang, "config.translation.source-language"))
                        .size(12.0)
                        .color(palette.muted),
                );
                ui.add_space(6.0);
                let labels: Vec<&str> = SourceLanguage::ALL
                    .iter()
                    .map(|language| language.label(lang))
                    .collect();
                if let Some(language) = widgets::select_box(
                    ui,
                    palette,
                    150.0,
                    state.source_language.label(lang),
                    &labels,
                    "translation-source-language",
                )
                .and_then(|index| SourceLanguage::ALL.get(index).copied())
                {
                    state.source_language = language;
                }
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if widgets::button(ui, palette, "↔", ButtonKind::Subtle)
                        .on_hover_text(t(lang, "config.translation.swap-text"))
                        .clicked()
                    {
                        swap(state);
                    }
                });
            });
            ui.add_space(8.0);
            source_editor(
                ui,
                palette,
                &mut state.source_text,
                t(lang, "config.translation.source-placeholder"),
            );
            ui.add_space(10.0);
            ui.horizontal(|ui| {
                if widgets::button(
                    ui,
                    palette,
                    t(lang, "config.translation.clear"),
                    ButtonKind::Subtle,
                )
                .clicked()
                {
                    clear(state);
                }
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let pending = state.is_pending();
                    let label = if pending {
                        t(lang, "config.translation.translating")
                    } else {
                        t(lang, "config.translation.translate")
                    };
                    let enabled = !pending && !state.source_text.trim().is_empty();
                    let clicked = ui
                        .add_enabled_ui(enabled, |ui| {
                            widgets::button(ui, palette, label, ButtonKind::Primary)
                        })
                        .inner
                        .clicked();
                    if clicked {
                        translate(state, ctx);
                    }
                });
            });
        });
        ui.add_space(14.0);
    });
}

fn target_panel(ui: &mut Ui, palette: &Palette, state: &mut TranslationState, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    widgets::card(ui, palette, |ui| {
        ui.add_space(14.0);
        padded(ui, |ui| {
            ui.horizontal(|ui| {
                ui.label(
                    RichText::new(t(lang, "config.translation.target-language"))
                        .size(12.0)
                        .color(palette.muted),
                );
                ui.add_space(6.0);
                let labels: Vec<&str> = TargetLanguage::ALL
                    .iter()
                    .map(|language| language.label(lang))
                    .collect();
                if let Some(language) = widgets::select_box(
                    ui,
                    palette,
                    150.0,
                    state.target_language.label(lang),
                    &labels,
                    "translation-target-language",
                )
                .and_then(|index| TargetLanguage::ALL.get(index).copied())
                {
                    state.target_language = language;
                }
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let _ = widgets::pill(
                        ui,
                        palette,
                        pick(lang, "只读", "Read-only"),
                        widgets::PillTone::Muted,
                    );
                });
            });
            ui.add_space(8.0);
            translation_view(
                ui,
                palette,
                &state.translated_text,
                t(lang, "config.translation.result-placeholder"),
            );
            ui.add_space(10.0);
            ui.horizontal(|ui| {
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let enabled = !state.translated_text.trim().is_empty();
                    let clicked = ui
                        .add_enabled_ui(enabled, |ui| {
                            widgets::button(
                                ui,
                                palette,
                                t(lang, "config.translation.copy-result"),
                                ButtonKind::Default,
                            )
                        })
                        .inner
                        .clicked();
                    if clicked {
                        ui.ctx().copy_text(state.translated_text.clone());
                        ctx.toast(t(lang, "config.translation.copied"));
                    }
                });
            });
        });
        ui.add_space(14.0);
    });
}

fn status_line(ui: &mut Ui, palette: &Palette, state: &TranslationState, lang: Language) {
    if state.is_pending() {
        ui.add_space(10.0);
        ui.horizontal(|ui| {
            ui.add(egui::Spinner::new().size(12.0).color(palette.primary_text));
            ui.add_space(4.0);
            ui.label(
                RichText::new(t(lang, "config.translation.translating"))
                    .size(12.0)
                    .color(palette.muted),
            );
        });
    } else if let Some(error) = &state.error {
        ui.add_space(10.0);
        ui.add(
            Label::new(RichText::new(error).size(12.0).color(palette.danger))
                .wrap_mode(TextWrapMode::Wrap),
        );
    } else if state.source_text.trim().is_empty() && state.translated_text.trim().is_empty() {
        ui.add_space(10.0);
        ui.add(
            Label::new(
                RichText::new(pick(
                    lang,
                    "输入或粘贴文本，然后点击“翻译”。",
                    "Type or paste text, then choose Translate.",
                ))
                .size(12.0)
                .color(palette.muted),
            )
            .wrap_mode(TextWrapMode::Wrap),
        );
    }
}

/// Editable source area: multiline, wrapping, fixed height and hint text.
fn source_editor(ui: &mut Ui, palette: &Palette, text: &mut String, hint: &str) {
    Frame::new()
        .fill(palette.surface_3)
        .stroke(Stroke::new(1.0_f32, palette.line_2))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .inner_margin(Margin::symmetric(10, 8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            let width = ui.available_width();
            ui.set_height(TEXT_AREA_INNER_HEIGHT);
            egui::ScrollArea::vertical()
                .id_salt("translation-source-scroll")
                .auto_shrink([false, false])
                .max_height(TEXT_AREA_INNER_HEIGHT)
                .show(ui, |ui| {
                    ui.set_width((width - 10.0).max(0.0));
                    ui.add(
                        TextEdit::multiline(text)
                            .id(Id::new("translation-source-text"))
                            .frame(false)
                            .hint_text(RichText::new(hint).size(12.5).color(palette.faint))
                            .text_color(palette.ink)
                            .font(FontId::new(13.5, FontFamily::Proportional))
                            .desired_width(ui.available_width())
                            .min_size(Vec2::new(ui.available_width(), TEXT_AREA_INNER_HEIGHT))
                            .margin(Margin::ZERO),
                    );
                });
        });
}

/// Read-only result: the text wraps in a scroll area so a long translation
/// never grows the card or clips without a way to reach the rest.
fn translation_view(ui: &mut Ui, palette: &Palette, text: &str, hint: &str) {
    Frame::new()
        .fill(palette.surface_3)
        .stroke(Stroke::new(1.0_f32, palette.line_2))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .inner_margin(Margin::symmetric(10, 8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            let width = ui.available_width();
            ui.set_height(TEXT_AREA_INNER_HEIGHT);
            egui::ScrollArea::vertical()
                .id_salt("translation-result-scroll")
                .auto_shrink([false, false])
                .max_height(TEXT_AREA_INNER_HEIGHT)
                .show(ui, |ui| {
                    ui.set_width((width - 10.0).max(0.0));
                    if text.trim().is_empty() {
                        ui.add(
                            Label::new(RichText::new(hint).size(12.5).color(palette.faint))
                                .wrap_mode(TextWrapMode::Wrap),
                        );
                    } else {
                        ui.add(
                            Label::new(RichText::new(text).size(13.5).color(palette.ink))
                                .wrap_mode(TextWrapMode::Wrap)
                                .selectable(true),
                        );
                    }
                });
        });
}

/// The WebView swap: exchange the texts, then flip the language pair. `auto`
/// cannot become a target, so a detected source keeps the previous target; a
/// Traditional Chinese target falls back to `auto` as the new source.
fn swap(state: &mut TranslationState) {
    if !state.translated_text.trim().is_empty() {
        std::mem::swap(&mut state.source_text, &mut state.translated_text);
    }
    let previous_source = state.source_language;
    let previous_target = state.target_language;
    state.source_language = SourceLanguage::from_target(previous_target);
    state.target_language = match previous_source {
        SourceLanguage::Auto => previous_target,
        source => TargetLanguage::from_source(source).unwrap_or(previous_target),
    };
    state.error = None;
}

fn clear(state: &mut TranslationState) {
    state.source_text.clear();
    state.translated_text.clear();
    state.error = None;
}

fn translate(state: &mut TranslationState, ctx: &mut PageCtx) {
    let text = state.source_text.trim().to_owned();
    if text.is_empty() || state.is_pending() {
        return;
    }
    state.error = None;
    if ctx.bridge.endpoint().is_none() {
        let message = pick(
            ctx.lang,
            "未连接 Highlighter 主进程，无法翻译。",
            "Not connected to the Highlighter main process; translation is unavailable.",
        );
        state.error = Some(message.to_owned());
        ctx.toast(message);
        return;
    }
    let target = state.target_language;
    let request = ctx.bridge.call(
        "ai.translate",
        json!({
            "text": text.clone(),
            "sourceLanguage": state.source_language.value(),
            "targetLanguage": target.value(),
        }),
    );
    state.pending = Some(PendingTranslation {
        request,
        text,
        target,
    });
}

fn poll_pending(ui: &mut Ui, state: &mut TranslationState, ctx: &mut PageCtx) {
    let Some(pending) = state.pending.take() else {
        return;
    };
    match ctx.bridge.take(pending.request) {
        Some(Reply::Ok(value)) => {
            let text = reply_text(&value);
            if text.trim().is_empty() {
                let message = pick(
                    ctx.lang,
                    "翻译服务返回了空结果。",
                    "The translation service returned an empty result.",
                );
                state.error = Some(message.to_owned());
                ctx.toast(message);
            } else if pending.text == state.source_text.trim()
                && pending.target == state.target_language
            {
                state.translated_text = text;
            }
        }
        Some(Reply::Err(message)) => {
            state.error = Some(message.clone());
            ctx.toast(message);
        }
        None => {
            state.pending = Some(pending);
            ui.ctx().request_repaint_after(POLL_INTERVAL);
        }
    }
}

/// `ai.translate` returns a plain string; accept an object with a `text`,
/// `translation` or `content` field in case the bridge grows a richer reply.
fn reply_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => String::new(),
        Value::Object(map) => map
            .get("text")
            .or_else(|| map.get("translation"))
            .or_else(|| map.get("content"))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| value.to_string()),
        other => other.to_string(),
    }
}

/// Horizontal padding inside a card. The card itself owns the width, so the
/// vertical content is inset without a wrapping `Frame` changing the column.
fn padded(ui: &mut Ui, add: impl FnOnce(&mut Ui)) {
    let width = ui.available_width();
    ui.horizontal(|ui| {
        ui.add_space(PANEL_PADDING);
        ui.vertical(|ui| {
            ui.set_width((width - PANEL_PADDING * 2.0).max(0.0));
            add(ui);
        });
    });
}
