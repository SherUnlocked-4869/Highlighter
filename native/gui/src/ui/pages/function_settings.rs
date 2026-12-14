//! 功能设置 (Function settings): capture/output, text recognition and the
//! recording defaults.
//!
//! Mirrors the `settings-function` route in `config/routes/settings.js`: the
//! same three tabs in the same order, the same form rows and the WebView's 48px
//! rhythm. Every control writes back on the WebView "onchange" boundary through
//! the loopback bridge (`settings.update` with `{ patch }`), so this page has no
//! Save button and never shows the old GUI-preview toast. The directory pickers
//! ask the main process (`app.choose-directory`), the OCR card re-probes
//! `ocr.status` whenever the tab is entered, and a disabled OCR module offers
//! the same "turn it on" card as the WebView.
//!
//! The shell already draws the status rail for this route, so the page starts
//! directly with its header.

use std::time::Duration;

use egui::{
    Align, Color32, CornerRadius, FontId, Frame, Label, Layout, Margin, Rect, Response, RichText,
    Sense, Stroke, TextEdit, TextWrapMode, Ui, UiBuilder, Vec2, WidgetInfo, WidgetType,
};
use serde_json::{json, Value};

use crate::bridge::Reply;
use crate::data::settings::{
    OcrSettings, PinnedSettings, RecordSettings, ScreenshotSettings, Settings, WatermarkSettings,
};
use crate::data::Workspace;
use crate::i18n::{pick, t, Language};
use crate::theme::{Palette, FORM_ROW_HEIGHT};
use crate::ui::widgets::{self, ButtonKind};
use crate::ui::{PageCtx, Route};

/// Bridge replies are polled on this interval while a request is in flight.
const POLL_INTERVAL: Duration = Duration::from_millis(50);
/// Frame rates the recording workbench accepts; anything else renders as 24.
const FRAME_RATES: [u32; 5] = [5, 16, 24, 30, 60];
/// Countdown choices: off, three seconds, five seconds.
const COUNTDOWNS: [u32; 3] = [0, 3, 5];
/// Pin zoom steps offered as whole percents; stored as a fraction.
const ZOOM_PERCENTS: [u32; 6] = [5, 10, 15, 20, 25, 50];
const HISTORY_LIMIT_MIN: u32 = 10;
const HISTORY_LIMIT_MAX: u32 = 1000;
const OCR_PROFILE: &str = "ppocr-v4-ch";
const SWITCH_WIDTH: f32 = 38.0;

/// The tab selected inside the function-settings page. The choice lives in
/// [`FunctionSettingsState`], so leaving the route and coming back restores it,
/// exactly like the WebView module-level `functionTab`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum FunctionTab {
    #[default]
    Capture,
    Ocr,
    Record,
}

impl FunctionTab {
    pub const ALL: [Self; 3] = [Self::Capture, Self::Ocr, Self::Record];

    pub fn index(self) -> usize {
        match self {
            Self::Capture => 0,
            Self::Ocr => 1,
            Self::Record => 2,
        }
    }

    pub fn from_index(index: usize) -> Self {
        Self::ALL.get(index).copied().unwrap_or(Self::Capture)
    }

    /// Stable key used by tests and diagnostics.
    pub fn key(self) -> &'static str {
        match self {
            Self::Capture => "capture",
            Self::Ocr => "ocr",
            Self::Record => "record",
        }
    }

    fn label(self, lang: Language) -> &'static str {
        match self {
            Self::Capture => t(lang, "config.function-settings.output-section"),
            Self::Ocr => t(lang, "config.function-settings.ocr-section"),
            Self::Record => t(lang, "config.function-tabs.record"),
        }
    }
}

/// What the last `ocr.status` probe said. The card shows the checking copy
/// before the first reply and "检查失败" when the bridge cannot answer.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum OcrStatus {
    #[default]
    Idle,
    Checking,
    Ready(OcrReport),
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OcrReport {
    pub available: bool,
    pub ready: bool,
    pub missing: Vec<String>,
}

impl OcrReport {
    fn parse(value: &Value) -> Self {
        let missing = value
            .get("missingFiles")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        Self {
            available: value
                .get("available")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            ready: value.get("ready").and_then(Value::as_bool).unwrap_or(false),
            missing,
        }
    }
}

#[derive(Default)]
pub struct FunctionSettingsState {
    /// Active tab; kept across route changes like the WebView module state.
    pub tab: FunctionTab,
    pub ocr_status: OcrStatus,
    /// `None` reads `settings.plugins.ocr`; `Some(true)` is the local result of
    /// the inline "turn the module on" action.
    pub plugin_ocr: Option<bool>,
    draft: Option<Draft>,
    pending: Vec<Pending>,
    /// The tab drawn last frame, so re-entering OCR re-runs the status probe.
    seen_tab: Option<FunctionTab>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ChooseTarget {
    CaptureSave,
    History,
    Record,
}

#[derive(Clone, Copy, Debug)]
enum Kind {
    Save { success: Option<&'static str> },
    EnableOcr,
    OcrStatus,
    Choose(ChooseTarget),
    OpenDataDirectory,
}

impl Kind {
    fn is_choose(self) -> bool {
        matches!(self, Self::Choose(_))
    }
}

struct Pending {
    id: u64,
    kind: Kind,
}

/// What a single frame's edits ask the page to do after drawing: at most one
/// settings patch plus an optional toast, picker or shell action.
#[derive(Default)]
struct Edit {
    patch: Option<Value>,
    success: Option<&'static str>,
    enable_ocr: bool,
    choose: Option<ChooseTarget>,
    open_data: bool,
    notice: Option<String>,
}

impl Edit {
    fn save(&mut self, patch: Value) {
        self.patch = Some(patch);
    }

    fn save_with_toast(&mut self, patch: Value, success: &'static str) {
        self.patch = Some(patch);
        self.success = Some(success);
    }

    fn enable_ocr_module(&mut self) {
        self.patch = Some(json!({ "plugins": { "ocr": true } }));
        self.enable_ocr = true;
    }

    fn pick_directory(&mut self, target: ChooseTarget) {
        self.choose = Some(target);
    }

    fn open_data_directory(&mut self) {
        self.open_data = true;
    }

    fn notice(&mut self, message: impl Into<String>) {
        self.notice = Some(message.into());
    }
}

struct TabView<'a> {
    palette: &'a Palette,
    lang: Language,
    /// A directory dialog is already open: the choose buttons are disabled.
    choosing: bool,
}

#[derive(Clone, Debug)]
struct Draft {
    capture: CaptureDraft,
    ocr: OcrDraft,
    record: RecordDraft,
    pinned: PinnedDraft,
    /// The watermark fields this page does not expose ride along on every
    /// watermark write so the capture editor's colour/spacing survive.
    watermark: WatermarkSettings,
}

impl Draft {
    fn from_settings(settings: &Settings) -> Self {
        Self {
            capture: CaptureDraft::from_settings(&settings.screenshot),
            ocr: OcrDraft::from_settings(&settings.ocr),
            record: RecordDraft::from_settings(&settings.record),
            pinned: PinnedDraft::from_settings(&settings.pinned),
            watermark: settings.screenshot.watermark.clone(),
        }
    }
}

#[derive(Clone, Debug)]
struct CaptureDraft {
    auto_save_on_copy: bool,
    fast_save: bool,
    shutter_sound: bool,
    capture_cursor: bool,
    hide_main_window_on_capture: bool,
    long_capture_direction: String,
    save_directory: String,
    name_template: String,
    keep_serial_across_captures: bool,
    history_enabled: bool,
    history_limit: u32,
    history_limit_text: String,
    history_directory: String,
    history_directory_text: String,
    selection_mask: String,
    watermark_content: String,
    watermark_opacity: u32,
    watermark_opacity_text: String,
    watermark_date_suffix: bool,
    double_click_copy: bool,
    show_color_picker: bool,
}

impl CaptureDraft {
    fn from_settings(settings: &ScreenshotSettings) -> Self {
        let history_limit = settings
            .history_limit
            .clamp(HISTORY_LIMIT_MIN, HISTORY_LIMIT_MAX);
        let watermark_opacity = settings.watermark.opacity.min(100);
        Self {
            auto_save_on_copy: settings.auto_save_on_copy,
            fast_save: settings.fast_save,
            shutter_sound: settings.shutter_sound,
            capture_cursor: settings.capture_cursor,
            hide_main_window_on_capture: settings.hide_main_window_on_capture,
            long_capture_direction: long_capture_value(&settings.long_capture_direction).to_owned(),
            save_directory: settings.save_directory.clone(),
            name_template: settings.name_template.clone(),
            keep_serial_across_captures: settings.keep_serial_across_captures,
            history_enabled: settings.history_enabled,
            history_limit,
            history_limit_text: history_limit.to_string(),
            history_directory: settings.history_directory.clone(),
            history_directory_text: settings.history_directory.clone(),
            selection_mask: settings.selection_mask.clone(),
            watermark_content: settings.watermark.content.clone(),
            watermark_opacity,
            watermark_opacity_text: watermark_opacity.to_string(),
            watermark_date_suffix: settings.watermark.date_suffix,
            double_click_copy: settings.double_click_copy,
            show_color_picker: settings.show_color_picker,
        }
    }
}

#[derive(Clone, Debug)]
struct OcrDraft {
    model_profile: String,
    detect_angle: bool,
    hot_start: bool,
    min_confidence: f32,
    min_confidence_text: String,
    after_action: String,
}

impl OcrDraft {
    fn from_settings(settings: &OcrSettings) -> Self {
        let min_confidence = settings.min_confidence.clamp(0.0, 1.0);
        Self {
            model_profile: if settings.model_profile.trim().is_empty() {
                OCR_PROFILE.to_owned()
            } else {
                settings.model_profile.clone()
            },
            detect_angle: settings.detect_angle,
            hot_start: settings.hot_start,
            min_confidence,
            min_confidence_text: format_confidence(min_confidence),
            after_action: ocr_after_action(&settings.after_action).to_owned(),
        }
    }
}

#[derive(Clone, Debug)]
struct RecordDraft {
    frame_rate: u32,
    quality: String,
    countdown: u32,
    audio_system: bool,
    audio_microphone: bool,
    save_directory: String,
    /// Displayed read-only: the native window cannot enumerate microphones.
    microphone_device_id: String,
}

impl RecordDraft {
    fn from_settings(settings: &RecordSettings) -> Self {
        Self {
            frame_rate: supported_frame_rate(settings.frame_rate),
            quality: record_quality(&settings.quality).to_owned(),
            countdown: supported_countdown(settings.countdown),
            audio_system: settings.audio_system,
            audio_microphone: settings.audio_microphone,
            save_directory: settings.save_directory.clone(),
            microphone_device_id: settings.audio_microphone_device_id.clone(),
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct PinnedDraft {
    click_through: bool,
    zoom_percent: u32,
}

impl PinnedDraft {
    fn from_settings(settings: &PinnedSettings) -> Self {
        Self {
            click_through: settings.click_through,
            zoom_percent: zoom_percent(settings.zoom_step),
        }
    }
}

pub fn render(ui: &mut Ui, data: &Workspace, state: &mut FunctionSettingsState, ctx: &mut PageCtx) {
    poll_requests(state, ctx);
    let lang = ctx.lang;
    let palette = ctx.palette;

    if state.draft.is_none() {
        state.draft = Some(Draft::from_settings(&data.settings));
    }

    widgets::page_header(
        ui,
        palette,
        Route::SettingsFunction.title(lang),
        t(lang, "config.function-settings.description"),
        |_ui| {},
    );

    let labels = [
        FunctionTab::Capture.label(lang),
        FunctionTab::Ocr.label(lang),
        FunctionTab::Record.label(lang),
    ];
    let mut selected = state.tab.index();
    if widgets::tabs(ui, palette, &labels, &mut selected) {
        state.tab = FunctionTab::from_index(selected);
    }
    ui.add_space(16.0);

    probe_ocr_on_entry(state, ctx);
    let view = TabView {
        palette,
        lang,
        choosing: state.pending.iter().any(|pending| pending.kind.is_choose()),
    };
    let tab = state.tab;
    let ocr_status = state.ocr_status.clone();
    let ocr_enabled = state.plugin_ocr.unwrap_or(data.settings.plugins.ocr);

    let mut edit = Edit::default();
    {
        let Some(draft) = state.draft.as_mut() else {
            return;
        };
        match tab {
            FunctionTab::Capture => {
                capture_tab(ui, &view, &mut draft.capture, &draft.watermark, &mut edit)
            }
            FunctionTab::Ocr => ocr_tab(
                ui,
                &view,
                &mut draft.ocr,
                &ocr_status,
                ocr_enabled,
                &mut edit,
            ),
            FunctionTab::Record => {
                record_tab(ui, &view, &mut draft.record, &mut draft.pinned, &mut edit)
            }
        }
    }
    apply_edit(state, ctx, edit);

    if !state.pending.is_empty() {
        ui.ctx().request_repaint_after(POLL_INTERVAL);
    }
}

fn capture_tab(
    ui: &mut Ui,
    view: &TabView<'_>,
    draft: &mut CaptureDraft,
    watermark: &WatermarkSettings,
    edit: &mut Edit,
) {
    let palette = view.palette;
    let lang = view.lang;
    widgets::form_card(ui, palette, |ui| {
        if switch_row(
            ui,
            palette,
            t(lang, "config.function-settings.auto-save-on-copy"),
            None,
            &mut draft.auto_save_on_copy,
        ) {
            edit.save(json!({ "screenshot": { "autoSaveOnCopy": draft.auto_save_on_copy } }));
        }
        if switch_row(
            ui,
            palette,
            t(lang, "config.function-settings.fast-save"),
            None,
            &mut draft.fast_save,
        ) {
            edit.save(json!({ "screenshot": { "fastSave": draft.fast_save } }));
        }
        if switch_row(
            ui,
            palette,
            t(lang, "config.function-settings.shutter-sound"),
            Some(t(lang, "config.function-settings.shutter-sound-hint")),
            &mut draft.shutter_sound,
        ) {
            edit.save(json!({ "screenshot": { "shutterSound": draft.shutter_sound } }));
        }
        if switch_row(
            ui,
            palette,
            t(lang, "config.function-settings.capture-cursor"),
            Some(t(lang, "config.function-settings.capture-cursor-hint")),
            &mut draft.capture_cursor,
        ) {
            edit.save(json!({ "screenshot": { "captureCursor": draft.capture_cursor } }));
        }
        if switch_row(
            ui,
            palette,
            t(lang, "config.function-settings.hide-main-window-on-capture"),
            Some(t(
                lang,
                "config.function-settings.hide-main-window-on-capture-hint",
            )),
            &mut draft.hide_main_window_on_capture,
        ) {
            edit.save(
                json!({ "screenshot": { "hideMainWindowOnCapture": draft.hide_main_window_on_capture } }),
            );
        }

        let vertical = t(lang, "config.function-settings.vertical");
        let horizontal = t(lang, "config.function-settings.horizontal");
        let current = if draft.long_capture_direction == "horizontal" {
            horizontal
        } else {
            vertical
        };
        row(
            ui,
            palette,
            t(lang, "config.function-settings.long-capture-direction"),
            None,
            200.0,
            |ui| {
                if let Some(index) = widgets::select_box(
                    ui,
                    palette,
                    200.0,
                    current,
                    &[vertical, horizontal],
                    "function-long-capture",
                ) {
                    draft.long_capture_direction =
                        if index == 1 { "horizontal" } else { "vertical" }.to_owned();
                    edit.save(
                        json!({ "screenshot": { "longCaptureDirection": draft.long_capture_direction } }),
                    );
                }
            },
        );

        let (commit, choose) = path_row(
            ui,
            palette,
            lang,
            PathRow {
                label: t(lang, "config.function-settings.save-directory"),
                hint: None,
                value: &mut draft.save_directory,
                placeholder: r"D:\Pictures\Highlighter",
                input_width: 340.0,
                disabled: view.choosing,
            },
        );
        if commit {
            let value = draft.save_directory.trim().to_owned();
            draft.save_directory = value.clone();
            edit.save(json!({ "screenshot": { "saveDirectory": value } }));
        }
        if choose {
            edit.pick_directory(ChooseTarget::CaptureSave);
        }

        let name_hint = plain(t(lang, "config.function-settings.name-template-hint"));
        if input_row(
            ui,
            palette,
            t(lang, "config.function-settings.name-template"),
            Some(&name_hint),
            &mut draft.name_template,
            t(lang, "config.function-settings.name-template-placeholder"),
            320.0,
        ) {
            let value = draft.name_template.trim().to_owned();
            draft.name_template = value.clone();
            edit.save(json!({ "screenshot": { "nameTemplate": value } }));
        }

        if switch_row(
            ui,
            palette,
            t(lang, "config.function-settings.keep-serial"),
            Some(t(lang, "config.function-settings.keep-serial-hint")),
            &mut draft.keep_serial_across_captures,
        ) {
            edit.save(
                json!({ "screenshot": { "keepSerialAcrossCaptures": draft.keep_serial_across_captures } }),
            );
        }
        if switch_row(
            ui,
            palette,
            t(lang, "config.function-settings.history-enabled"),
            None,
            &mut draft.history_enabled,
        ) {
            edit.save(json!({ "screenshot": { "historyEnabled": draft.history_enabled } }));
        }

        if input_row(
            ui,
            palette,
            t(lang, "config.function-settings.history-limit"),
            None,
            &mut draft.history_limit_text,
            "200",
            120.0,
        ) {
            let value = draft
                .history_limit_text
                .trim()
                .parse::<i64>()
                .map(|value| {
                    value.clamp(i64::from(HISTORY_LIMIT_MIN), i64::from(HISTORY_LIMIT_MAX)) as u32
                })
                .unwrap_or(draft.history_limit);
            draft.history_limit = value;
            draft.history_limit_text = value.to_string();
            edit.save(json!({ "screenshot": { "historyLimit": value } }));
        }

        let (commit, choose) = path_row(
            ui,
            palette,
            lang,
            PathRow {
                label: t(lang, "config.settings-system.history-directory"),
                hint: Some(t(lang, "config.settings-system.history-directory-hint")),
                value: &mut draft.history_directory_text,
                placeholder: r"D:\Pictures\Highlighter\history",
                input_width: 300.0,
                disabled: view.choosing,
            },
        );
        if commit {
            let value = draft.history_directory_text.trim().to_owned();
            if value.is_empty() {
                draft.history_directory_text = draft.history_directory.clone();
                edit.notice(t(lang, "config.settings-system.history-directory-required"));
            } else {
                draft.history_directory = value.clone();
                draft.history_directory_text = value.clone();
                edit.save_with_toast(
                    json!({ "screenshot": { "historyDirectory": value } }),
                    t(lang, "config.settings-system.history-directory-updated"),
                );
            }
        }
        if choose {
            edit.pick_directory(ChooseTarget::History);
        }

        if input_row(
            ui,
            palette,
            t(lang, "config.settings-general.selection-mask"),
            None,
            &mut draft.selection_mask,
            "rgba(0,0,0,.46)",
            220.0,
        ) {
            let value = draft.selection_mask.trim().to_owned();
            draft.selection_mask = value.clone();
            edit.save(json!({ "screenshot": { "selectionMask": value } }));
        }

        if input_row(
            ui,
            palette,
            t(lang, "config.function-settings.watermark-content"),
            Some(t(lang, "config.function-settings.watermark-content-hint")),
            &mut draft.watermark_content,
            "",
            320.0,
        ) {
            let value = draft.watermark_content.trim().to_owned();
            draft.watermark_content = value;
            edit.save(watermark_patch(draft, watermark));
        }

        if input_row(
            ui,
            palette,
            t(lang, "config.function-settings.watermark-opacity"),
            None,
            &mut draft.watermark_opacity_text,
            "80",
            96.0,
        ) {
            let value = draft
                .watermark_opacity_text
                .trim()
                .parse::<i64>()
                .map(|value| value.clamp(0, 100) as u32)
                .unwrap_or(draft.watermark_opacity);
            draft.watermark_opacity = value;
            draft.watermark_opacity_text = value.to_string();
            edit.save(watermark_patch(draft, watermark));
        }

        if switch_row(
            ui,
            palette,
            t(lang, "config.function-settings.watermark-date-suffix"),
            None,
            &mut draft.watermark_date_suffix,
        ) {
            edit.save(watermark_patch(draft, watermark));
        }
        if switch_row(
            ui,
            palette,
            t(lang, "config.settings-general.double-click-copy"),
            None,
            &mut draft.double_click_copy,
        ) {
            edit.save(json!({ "screenshot": { "doubleClickCopy": draft.double_click_copy } }));
        }
        if switch_row(
            ui,
            palette,
            t(lang, "config.settings-general.show-color-picker"),
            None,
            &mut draft.show_color_picker,
        ) {
            edit.save(json!({ "screenshot": { "showColorPicker": draft.show_color_picker } }));
        }
    });
}

fn ocr_tab(
    ui: &mut Ui,
    view: &TabView<'_>,
    draft: &mut OcrDraft,
    status: &OcrStatus,
    ocr_enabled: bool,
    edit: &mut Edit,
) {
    let palette = view.palette;
    let lang = view.lang;
    if !ocr_enabled {
        widgets::form_card(ui, palette, |ui| {
            row(
                ui,
                palette,
                t(lang, "config.function-tabs.ocr-module-off"),
                None,
                100.0,
                |ui| {
                    if widgets::button(
                        ui,
                        palette,
                        t(lang, "config.function-tabs.enable-module"),
                        ButtonKind::Primary,
                    )
                    .clicked()
                    {
                        edit.enable_ocr_module();
                    }
                },
            );
        });
        ui.add_space(16.0);
    }

    widgets::form_card(ui, palette, |ui| {
        let option = t(lang, "config.function-settings.ocr-model-option");
        row(
            ui,
            palette,
            t(lang, "config.function-settings.ocr-model"),
            Some(t(lang, "config.function-settings.ocr-model-hint")),
            260.0,
            |ui| {
                if let Some(index) =
                    widgets::select_box(ui, palette, 260.0, option, &[option], "function-ocr-model")
                {
                    draft.model_profile = [OCR_PROFILE][index].to_owned();
                    edit.save(json!({ "ocr": { "modelProfile": draft.model_profile } }));
                }
            },
        );

        let status_view = ocr_status_view(lang, status);
        row(
            ui,
            palette,
            t(lang, "config.function-settings.ocr-status"),
            status_view.detail.as_deref(),
            120.0,
            |ui| {
                ui.label(
                    RichText::new(status_view.label)
                        .size(13.0)
                        .color(tone_color(palette, status_view.tone)),
                );
            },
        );

        if switch_row(
            ui,
            palette,
            t(lang, "config.function-settings.ocr-detect-angle"),
            Some(t(lang, "config.function-settings.ocr-detect-angle-hint")),
            &mut draft.detect_angle,
        ) {
            edit.save(json!({ "ocr": { "detectAngle": draft.detect_angle } }));
        }
        if switch_row(
            ui,
            palette,
            t(lang, "config.function-settings.ocr-hot-start"),
            Some(t(lang, "config.function-settings.ocr-hot-start-hint")),
            &mut draft.hot_start,
        ) {
            edit.save(json!({ "ocr": { "hotStart": draft.hot_start } }));
        }

        if input_row(
            ui,
            palette,
            t(lang, "config.function-settings.ocr-min-confidence"),
            Some(t(lang, "config.function-settings.ocr-min-confidence-hint")),
            &mut draft.min_confidence_text,
            "0.3",
            96.0,
        ) {
            let value = draft
                .min_confidence_text
                .trim()
                .parse::<f32>()
                .map(|value| value.clamp(0.0, 1.0))
                .unwrap_or(draft.min_confidence);
            draft.min_confidence = value;
            draft.min_confidence_text = format_confidence(value);
            edit.save(json!({ "ocr": { "minConfidence": value } }));
        }

        let show = t(lang, "config.function-settings.ocr-after-show");
        let copy = t(lang, "config.function-settings.ocr-after-copy");
        let copy_close = t(lang, "config.function-settings.ocr-after-copy-close");
        let current = match draft.after_action.as_str() {
            "copy" => copy,
            "copy-and-close" => copy_close,
            _ => show,
        };
        row(
            ui,
            palette,
            t(lang, "config.function-settings.ocr-after-action"),
            None,
            220.0,
            |ui| {
                if let Some(index) = widgets::select_box(
                    ui,
                    palette,
                    220.0,
                    current,
                    &[show, copy, copy_close],
                    "function-ocr-after",
                ) {
                    draft.after_action = ["none", "copy", "copy-and-close"][index].to_owned();
                    edit.save(json!({ "ocr": { "afterAction": draft.after_action } }));
                }
            },
        );
    });
}

fn record_tab(
    ui: &mut Ui,
    view: &TabView<'_>,
    draft: &mut RecordDraft,
    pinned: &mut PinnedDraft,
    edit: &mut Edit,
) {
    let palette = view.palette;
    let lang = view.lang;

    // Card one: the defaults every new recording starts from.
    widgets::form_card(ui, palette, |ui| {
        let fps: Vec<String> = FRAME_RATES
            .iter()
            .map(|value| format!("{value} FPS"))
            .collect();
        let fps_labels: Vec<&str> = fps.iter().map(String::as_str).collect();
        let current = format!("{} FPS", draft.frame_rate);
        row(
            ui,
            palette,
            t(lang, "config.function-settings.record-frame-rate"),
            Some(t(lang, "config.function-settings.record-frame-rate-hint")),
            160.0,
            |ui| {
                if let Some(index) = widgets::select_box(
                    ui,
                    palette,
                    160.0,
                    &current,
                    &fps_labels,
                    "function-frame-rate",
                ) {
                    draft.frame_rate = FRAME_RATES[index];
                    edit.save(json!({ "record": { "frameRate": draft.frame_rate } }));
                }
            },
        );

        let standard = t(lang, "config.function-settings.record-quality-standard");
        let high = t(lang, "config.function-settings.record-quality-high");
        let ultra = t(lang, "config.function-settings.record-quality-ultra");
        let current = match draft.quality.as_str() {
            "high" => high,
            "ultra" => ultra,
            _ => standard,
        };
        row(
            ui,
            palette,
            t(lang, "config.function-settings.record-quality"),
            Some(t(lang, "config.function-settings.record-quality-hint")),
            160.0,
            |ui| {
                if let Some(index) = widgets::select_box(
                    ui,
                    palette,
                    160.0,
                    current,
                    &[standard, high, ultra],
                    "function-record-quality",
                ) {
                    draft.quality = ["standard", "high", "ultra"][index].to_owned();
                    edit.save(json!({ "record": { "quality": draft.quality } }));
                }
            },
        );

        let countdown: Vec<String> = COUNTDOWNS
            .iter()
            .map(|seconds| countdown_label(lang, *seconds))
            .collect();
        let countdown_labels: Vec<&str> = countdown.iter().map(String::as_str).collect();
        let current = countdown_labels[COUNTDOWNS
            .iter()
            .position(|value| *value == draft.countdown)
            .unwrap_or(1)];
        row(
            ui,
            palette,
            t(lang, "config.function-settings.record-countdown"),
            Some(t(lang, "config.function-settings.record-countdown-hint")),
            160.0,
            |ui| {
                if let Some(index) = widgets::select_box(
                    ui,
                    palette,
                    160.0,
                    current,
                    &countdown_labels,
                    "function-record-countdown",
                ) {
                    draft.countdown = COUNTDOWNS[index];
                    edit.save(json!({ "record": { "countdown": draft.countdown } }));
                }
            },
        );

        if switch_row(
            ui,
            palette,
            t(lang, "config.function-settings.record-audio-system"),
            Some(t(lang, "config.function-settings.record-audio-system-hint")),
            &mut draft.audio_system,
        ) {
            edit.save(json!({ "record": { "audioSystem": draft.audio_system } }));
        }
        if switch_row(
            ui,
            palette,
            t(lang, "config.function-settings.record-microphone"),
            Some(t(lang, "config.function-settings.record-microphone-hint")),
            &mut draft.audio_microphone,
        ) {
            edit.save(json!({ "record": { "audioMicrophone": draft.audio_microphone } }));
        }

        let device = if draft.microphone_device_id.trim().is_empty() {
            t(lang, "config.function-settings.record-microphone-default").to_owned()
        } else {
            draft.microphone_device_id.clone()
        };
        let hint = format!(
            "{device}\n{}",
            t(
                lang,
                "config.function-settings.record-microphone-device-hint"
            )
        );
        row(
            ui,
            palette,
            t(lang, "config.function-settings.record-microphone-device"),
            Some(&hint),
            0.0,
            |_ui| {},
        );
    });

    ui.add_space(8.0);
    widgets::section_note(
        ui,
        palette,
        pick(
            lang,
            "原生窗口暂不能枚举麦克风设备，这里显示已保存的设备 id；录制工作台里仍可临时更换。",
            "The native window cannot list microphones yet, so the saved device id is shown here; the recording workbench can still override it.",
        ),
    );
    ui.add_space(14.0);

    // Card two: where recordings land and the pinned-image defaults.
    widgets::form_card(ui, palette, |ui| {
        let (commit, choose) = path_row(
            ui,
            palette,
            lang,
            PathRow {
                label: t(lang, "config.function-settings.record-directory"),
                hint: Some(t(lang, "config.function-settings.record-directory-hint")),
                value: &mut draft.save_directory,
                placeholder: r"D:\Videos\Highlighter",
                input_width: 320.0,
                disabled: view.choosing,
            },
        );
        if commit {
            let value = draft.save_directory.trim().to_owned();
            draft.save_directory = value.clone();
            edit.save(json!({ "record": { "saveDirectory": value } }));
        }
        if choose {
            edit.pick_directory(ChooseTarget::Record);
        }

        row(
            ui,
            palette,
            t(lang, "config.function-settings.record-storage-section"),
            None,
            130.0,
            |ui| {
                if widgets::button(
                    ui,
                    palette,
                    t(lang, "config.function-settings.record-open-data"),
                    ButtonKind::Default,
                )
                .clicked()
                {
                    edit.open_data_directory();
                }
            },
        );

        if switch_row(
            ui,
            palette,
            t(lang, "config.function-settings.pin-click-through"),
            Some(t(lang, "config.function-settings.pin-click-through-hint")),
            &mut pinned.click_through,
        ) {
            edit.save(json!({ "pinned": { "clickThrough": pinned.click_through } }));
        }

        let zoom: Vec<String> = ZOOM_PERCENTS
            .iter()
            .map(|percent| {
                t(lang, "config.function-settings.pin-zoom-step-value")
                    .replace("{percent}", &percent.to_string())
            })
            .collect();
        let zoom_labels: Vec<&str> = zoom.iter().map(String::as_str).collect();
        let current = zoom_labels[ZOOM_PERCENTS
            .iter()
            .position(|value| *value == pinned.zoom_percent)
            .unwrap_or(1)];
        row(
            ui,
            palette,
            t(lang, "config.function-settings.pin-zoom-step"),
            Some(t(lang, "config.function-settings.pin-zoom-step-hint")),
            140.0,
            |ui| {
                if let Some(index) = widgets::select_box(
                    ui,
                    palette,
                    140.0,
                    current,
                    &zoom_labels,
                    "function-zoom-step",
                ) {
                    pinned.zoom_percent = ZOOM_PERCENTS[index];
                    edit.save(
                        json!({ "pinned": { "zoomStep": f64::from(pinned.zoom_percent) / 100.0 } }),
                    );
                }
            },
        );

        row(
            ui,
            palette,
            t(lang, "config.function-settings.pin-opacity"),
            Some(t(lang, "config.function-settings.pin-opacity-hint")),
            0.0,
            |_ui| {},
        );
    });

    ui.add_space(12.0);
    widgets::section_note(
        ui,
        palette,
        t(lang, "config.function-settings.record-defaults-hint"),
    );
}

/// A form row with the WebView's 48px rhythm that grows when the hint or the
/// label needs more than one line, so long copy is never clipped.
fn row(
    ui: &mut Ui,
    palette: &Palette,
    label: &str,
    hint: Option<&str>,
    control_width: f32,
    control: impl FnOnce(&mut Ui),
) {
    let width = ui.available_width();
    let card_width = (width - widgets::CARD_MARGIN_X * 2.0).max(0.0);
    let label_width = (card_width - control_width - 16.0).max(140.0);
    let label_height = text_height(ui, label, 14.0, label_width);
    let hint_height = hint.map_or(0.0, |text| text_height(ui, text, 12.0, label_width) + 4.0);
    let content_height = label_height + hint_height;
    let height = (content_height + 24.0).max(FORM_ROW_HEIGHT);
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, height), Sense::hover());
    let left = rect.left() + widgets::CARD_MARGIN_X;
    let right = rect.right() - widgets::CARD_MARGIN_X;

    let mut labels = ui.new_child(
        UiBuilder::new()
            .max_rect(Rect::from_min_max(
                egui::pos2(left, rect.top()),
                egui::pos2(left + label_width, rect.bottom()),
            ))
            .layout(Layout::top_down(Align::Min)),
    );
    labels.set_width(label_width);
    labels.add_space(((height - content_height) / 2.0).max(0.0));
    labels.label(RichText::new(label).size(14.0).color(palette.ink));
    if let Some(hint) = hint {
        labels.add_space(4.0);
        labels.add(
            Label::new(RichText::new(hint).size(12.0).color(palette.muted))
                .wrap_mode(TextWrapMode::Wrap),
        );
    }

    if control_width > 0.0 {
        let mut controls = ui.new_child(
            UiBuilder::new()
                .max_rect(Rect::from_min_max(
                    egui::pos2(right - control_width, rect.top()),
                    egui::pos2(right, rect.bottom()),
                ))
                .layout(Layout::right_to_left(Align::Center)),
        );
        controls.set_width(control_width);
        control(&mut controls);
    }
    widgets::divider(ui, palette);
}

/// A labelled switch. Returns `true` on the frame it is toggled so the caller
/// can write the new value back. The accessibility node carries the label and
/// the checked state, so the row is reachable with Tab and screen readers.
fn switch_row(
    ui: &mut Ui,
    palette: &Palette,
    label: &str,
    hint: Option<&str>,
    value: &mut bool,
) -> bool {
    let mut changed = false;
    row(ui, palette, label, hint, SWITCH_WIDTH, |ui| {
        let response = widgets::switch(ui, palette, value);
        let selected = *value;
        response
            .widget_info(move || WidgetInfo::selected(WidgetType::Checkbox, true, selected, label));
        if response.clicked() {
            changed = true;
        }
    });
    changed
}

/// A single-line text row that commits on blur or Enter, matching the WebView's
/// `onchange`, instead of writing on every keystroke.
fn input_row(
    ui: &mut Ui,
    palette: &Palette,
    label: &str,
    hint: Option<&str>,
    value: &mut String,
    placeholder: &str,
    width: f32,
) -> bool {
    let mut commit = false;
    row(ui, palette, label, hint, width, |ui| {
        let response = text_input(ui, palette, value, placeholder, width);
        commit = commit_on_blur(ui, &response);
    });
    commit
}

struct PathRow<'a> {
    label: &'a str,
    hint: Option<&'a str>,
    value: &'a mut String,
    placeholder: &'a str,
    input_width: f32,
    disabled: bool,
}

/// A text row followed by the WebView's "选择" button.
fn path_row(ui: &mut Ui, palette: &Palette, lang: Language, spec: PathRow<'_>) -> (bool, bool) {
    let choose_label = t(lang, "config.function-settings.choose");
    let control_width = spec.input_width + 8.0 + button_width(ui, choose_label);
    let mut commit = false;
    let mut choose = false;
    row(ui, palette, spec.label, spec.hint, control_width, |ui| {
        ui.add_enabled_ui(!spec.disabled, |ui| {
            if widgets::button(ui, palette, choose_label, ButtonKind::Default).clicked() {
                choose = true;
            }
        });
        let response = text_input(ui, palette, spec.value, spec.placeholder, spec.input_width);
        commit = commit_on_blur(ui, &response);
    });
    (commit, choose)
}

fn text_input(
    ui: &mut Ui,
    palette: &Palette,
    value: &mut String,
    placeholder: &str,
    width: f32,
) -> Response {
    let inner = (width - 18.0).max(48.0);
    Frame::new()
        .fill(palette.surface_3)
        .stroke(Stroke::new(1.0_f32, palette.line_2))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .inner_margin(Margin::symmetric(9, 4))
        .show(ui, |ui| {
            ui.add_sized(
                Vec2::new(inner, 22.0),
                TextEdit::singleline(value)
                    .frame(false)
                    .hint_text(RichText::new(placeholder).size(12.5).color(palette.faint))
                    .text_color(palette.ink)
                    .font(FontId::new(13.0, egui::FontFamily::Proportional))
                    .vertical_align(Align::Center),
            )
        })
        .inner
}

/// `onchange` semantics for a text field: remember that it was edited and only
/// report a commit once it loses focus or Enter is pressed.
fn commit_on_blur(ui: &Ui, response: &Response) -> bool {
    let dirty_id = response.id.with("edited");
    if response.changed() {
        ui.data_mut(|data| data.insert_temp(dirty_id, true));
    }
    let dirty = ui.data(|data| data.get_temp::<bool>(dirty_id).unwrap_or(false));
    let enter = response.has_focus() && ui.input(|input| input.key_pressed(egui::Key::Enter));
    if dirty && (response.lost_focus() || enter) {
        ui.data_mut(|data| data.remove_temp::<bool>(dirty_id));
        return true;
    }
    false
}

fn text_height(ui: &Ui, text: &str, size: f32, wrap_width: f32) -> f32 {
    ui.painter()
        .layout(
            text.to_owned(),
            FontId::new(size, egui::FontFamily::Proportional),
            Color32::PLACEHOLDER,
            wrap_width,
        )
        .size()
        .y
}

fn button_width(ui: &Ui, label: &str) -> f32 {
    ui.painter()
        .layout_no_wrap(
            label.to_owned(),
            FontId::new(13.0, egui::FontFamily::Proportional),
            Color32::PLACEHOLDER,
        )
        .size()
        .x
        + 22.0
}

fn watermark_patch(draft: &CaptureDraft, base: &WatermarkSettings) -> Value {
    json!({
        "screenshot": {
            "watermark": {
                "content": draft.watermark_content,
                "opacity": draft.watermark_opacity,
                "color": base.color,
                "spacing": base.spacing,
                "fontSize": base.font_size,
                "rotation": base.rotation,
                "dateSuffix": draft.watermark_date_suffix,
            }
        }
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum StatusTone {
    Ok,
    Warn,
    Danger,
    Muted,
}

struct StatusView {
    label: &'static str,
    detail: Option<String>,
    tone: StatusTone,
}

fn ocr_status_view(lang: Language, status: &OcrStatus) -> StatusView {
    match status {
        OcrStatus::Idle | OcrStatus::Checking => StatusView {
            label: t(lang, "config.function-settings.ocr-status-checking-label"),
            detail: Some(t(lang, "config.function-settings.ocr-status-checking").to_owned()),
            tone: StatusTone::Muted,
        },
        OcrStatus::Failed => StatusView {
            label: t(lang, "config.function-settings.ocr-check-failed"),
            detail: None,
            tone: StatusTone::Danger,
        },
        OcrStatus::Ready(report) => {
            let label = if !report.available {
                t(lang, "config.function-settings.ocr-unavailable")
            } else if report.ready {
                t(lang, "config.function-settings.ocr-ready")
            } else {
                t(lang, "config.function-settings.ocr-available")
            };
            let detail = if report.available {
                t(lang, "config.function-settings.ocr-models-installed").to_owned()
            } else {
                let files = if report.missing.is_empty() {
                    t(lang, "config.function-settings.ocr-component").to_owned()
                } else {
                    report.missing.join(t(lang, "config.common.list-separator"))
                };
                t(lang, "config.function-settings.ocr-missing").replace("{files}", &files)
            };
            StatusView {
                label,
                detail: Some(detail),
                tone: if report.available {
                    StatusTone::Ok
                } else {
                    StatusTone::Warn
                },
            }
        }
    }
}

fn tone_color(palette: &Palette, tone: StatusTone) -> Color32 {
    match tone {
        StatusTone::Ok => palette.ok,
        StatusTone::Warn => palette.warn,
        StatusTone::Danger => palette.danger,
        StatusTone::Muted => palette.muted,
    }
}

/// Re-probe `ocr.status` whenever the OCR tab is entered, matching the WebView
/// `bindFunctionOcrTab`, and keep the last answer visible while it stays open.
fn probe_ocr_on_entry(state: &mut FunctionSettingsState, ctx: &PageCtx) {
    if state.tab != FunctionTab::Ocr {
        state.seen_tab = Some(state.tab);
        return;
    }
    if state.seen_tab != Some(FunctionTab::Ocr) {
        state.ocr_status = OcrStatus::Idle;
    }
    state.seen_tab = Some(FunctionTab::Ocr);
    if matches!(state.ocr_status, OcrStatus::Idle) {
        state.ocr_status = OcrStatus::Checking;
        let id = ctx.bridge.call("ocr.status", json!({}));
        state.pending.push(Pending {
            id,
            kind: Kind::OcrStatus,
        });
    }
}

fn apply_edit(state: &mut FunctionSettingsState, ctx: &mut PageCtx, edit: Edit) {
    if let Some(message) = edit.notice {
        ctx.toast(message);
    }
    if let Some(target) = edit.choose {
        let id = ctx.bridge.call("app.choose-directory", json!({}));
        state.pending.push(Pending {
            id,
            kind: Kind::Choose(target),
        });
    }
    if edit.open_data {
        let id = ctx.bridge.call("app.open-data-directory", json!({}));
        state.pending.push(Pending {
            id,
            kind: Kind::OpenDataDirectory,
        });
    }
    if let Some(patch) = edit.patch {
        let kind = if edit.enable_ocr {
            Kind::EnableOcr
        } else {
            Kind::Save {
                success: edit.success,
            }
        };
        let id = ctx
            .bridge
            .call("settings.update", json!({ "patch": patch }));
        state.pending.push(Pending { id, kind });
    }
}

fn poll_requests(state: &mut FunctionSettingsState, ctx: &mut PageCtx) {
    let mut remaining = Vec::new();
    for pending in std::mem::take(&mut state.pending) {
        match ctx.bridge.take(pending.id) {
            Some(Reply::Ok(value)) => handle_ok(state, ctx, pending.kind, &value),
            Some(Reply::Err(message)) => handle_err(state, ctx, pending.kind, message),
            None => remaining.push(pending),
        }
    }
    state.pending.extend(remaining);
}

fn handle_ok(state: &mut FunctionSettingsState, ctx: &mut PageCtx, kind: Kind, value: &Value) {
    match kind {
        Kind::OcrStatus => state.ocr_status = OcrStatus::Ready(OcrReport::parse(value)),
        Kind::Save { success } => {
            if let Some(message) = success {
                ctx.toast(message);
            }
        }
        Kind::EnableOcr => state.plugin_ocr = Some(true),
        Kind::Choose(target) => {
            if let Some(path) = chosen_path(value) {
                apply_directory(state, ctx, target, path);
            }
        }
        Kind::OpenDataDirectory => {
            // shell.openPath resolves with an error string (empty on success).
            if let Some(message) = value.as_str().map(str::trim) {
                if !message.is_empty() {
                    ctx.toast(message.to_owned());
                }
            }
        }
    }
}

fn handle_err(state: &mut FunctionSettingsState, ctx: &mut PageCtx, kind: Kind, message: String) {
    if matches!(kind, Kind::OcrStatus) {
        state.ocr_status = OcrStatus::Failed;
        return;
    }
    ctx.toast(message);
}

fn apply_directory(
    state: &mut FunctionSettingsState,
    ctx: &mut PageCtx,
    target: ChooseTarget,
    path: String,
) {
    let patch = {
        let Some(draft) = state.draft.as_mut() else {
            return;
        };
        match target {
            ChooseTarget::CaptureSave => {
                draft.capture.save_directory = path.clone();
                json!({ "screenshot": { "saveDirectory": path } })
            }
            ChooseTarget::History => {
                draft.capture.history_directory = path.clone();
                draft.capture.history_directory_text = path.clone();
                json!({ "screenshot": { "historyDirectory": path } })
            }
            ChooseTarget::Record => {
                draft.record.save_directory = path.clone();
                json!({ "record": { "saveDirectory": path } })
            }
        }
    };
    let success = match target {
        ChooseTarget::History => Some(t(
            ctx.lang,
            "config.settings-system.history-directory-updated",
        )),
        ChooseTarget::CaptureSave | ChooseTarget::Record => None,
    };
    let id = ctx
        .bridge
        .call("settings.update", json!({ "patch": patch }));
    state.pending.push(Pending {
        id,
        kind: Kind::Save { success },
    });
}

fn chosen_path(value: &Value) -> Option<String> {
    let path = value.as_str()?.trim();
    if path.is_empty() {
        None
    } else {
        Some(path.to_owned())
    }
}

fn long_capture_value(value: &str) -> &'static str {
    if value == "horizontal" {
        "horizontal"
    } else {
        "vertical"
    }
}

fn record_quality(value: &str) -> &'static str {
    match value {
        "high" => "high",
        "ultra" => "ultra",
        _ => "standard",
    }
}

fn ocr_after_action(value: &str) -> &'static str {
    match value {
        "copy" => "copy",
        "copy-and-close" => "copy-and-close",
        _ => "none",
    }
}

fn supported_frame_rate(value: u32) -> u32 {
    if FRAME_RATES.contains(&value) {
        value
    } else {
        24
    }
}

fn supported_countdown(value: u32) -> u32 {
    if COUNTDOWNS.contains(&value) {
        value
    } else {
        3
    }
}

fn zoom_percent(value: f32) -> u32 {
    let percent = (value * 100.0).round();
    let mut best = 10;
    let mut distance = f32::MAX;
    for candidate in ZOOM_PERCENTS {
        let candidate_distance = (candidate as f32 - percent).abs();
        if candidate_distance < distance {
            distance = candidate_distance;
            best = candidate;
        }
    }
    best
}

fn format_confidence(value: f32) -> String {
    let text = format!("{value:.2}");
    let trimmed = text.trim_end_matches('0').trim_end_matches('.');
    if trimmed.is_empty() {
        "0".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// The shared locale table is written for the WebView's `innerHTML`, so the
/// name-template hint carries escaped angle brackets. Native labels must show
/// the plain text.
fn plain(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
}

fn countdown_label(lang: Language, seconds: u32) -> String {
    if seconds == 0 {
        t(lang, "config.function-settings.record-countdown-off").to_owned()
    } else {
        t(lang, "config.function-settings.record-countdown-seconds")
            .replace("{seconds}", &seconds.to_string())
    }
}
