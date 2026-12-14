//! 录制工作台 (Recording workbench).
//!
//! Mirrors `config/routes/recording.js`: mode cards, target picker, audio/params,
//! storage, recent/all project records and the active-recording banner. The
//! Electron record domain remains the engine; this page drives it through the
//! GUI bridge, so a native window never opens a second recorder.

use std::time::Duration;

use egui::{Align, Label, Layout, RichText, Ui};
use serde_json::{json, Value};

use crate::bridge::Reply;
use crate::data::Workspace;
use crate::i18n::{pick, t, Language};
use crate::theme::{display_font, Palette};
use crate::ui::widgets::{self, ButtonKind, PillTone};
use crate::ui::{PageCtx, Route};

const RECORD_PAGE_SIZE: u64 = 20;

#[derive(Default)]
pub struct RecordingState {
    workbench: Option<Value>,
    choices: Option<Choices>,
    error: Option<String>,
    tab: RecordsTab,
    projects: Vec<Value>,
    total: u64,
    offset: u64,
    loading_records: bool,
    windows: Vec<Value>,
    windows_loading: bool,
    busy: bool,
    rename: Option<(String, String)>,
    confirm_delete: Option<String>,
    requested: bool,
    pending: Vec<(u64, Pending)>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum RecordsTab {
    #[default]
    Recent,
    All,
}

#[derive(Clone, Debug)]
struct Choices {
    mode: String,
    display_id: String,
    window_token: String,
    frame_rate: u32,
    quality: String,
    countdown: u32,
    audio_system: bool,
    audio_microphone: bool,
    microphone_device_id: String,
    save_directory: String,
}

impl Default for Choices {
    fn default() -> Self {
        Self {
            mode: "display".to_owned(),
            display_id: String::new(),
            window_token: String::new(),
            frame_rate: 30,
            quality: "standard".to_owned(),
            countdown: 3,
            audio_system: true,
            audio_microphone: false,
            microphone_device_id: String::new(),
            save_directory: String::new(),
        }
    }
}

impl Choices {
    fn from_config(config: &Value) -> Self {
        let mut choices = Self::default();
        if let Some(mode) = config.get("mode").and_then(Value::as_str) {
            if matches!(mode, "display" | "region" | "window") {
                choices.mode = mode.to_owned();
            }
        }
        choices.display_id = text(config, "displayId");
        choices.frame_rate = (config
            .get("frameRate")
            .and_then(Value::as_u64)
            .unwrap_or(30) as u32)
            .clamp(5, 60);
        choices.quality = {
            let value = text(config, "quality");
            if matches!(value.as_str(), "standard" | "high" | "ultra") {
                value
            } else {
                "standard".to_owned()
            }
        };
        choices.countdown = config
            .get("countdown")
            .and_then(Value::as_u64)
            .map(|value| value as u32)
            .filter(|value| [0, 3, 5].contains(value))
            .unwrap_or(3);
        choices.audio_system = config
            .get("audioSystem")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        choices.audio_microphone = config
            .get("audioMicrophone")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        choices.microphone_device_id = text(config, "audioMicrophoneDeviceId");
        choices.save_directory = text(config, "saveDirectory");
        choices
    }

    fn payload(&self) -> Value {
        let display_id = if self.mode == "display" {
            self.display_id.clone()
        } else {
            String::new()
        };
        let window_token = if self.mode == "window" {
            self.window_token.clone()
        } else {
            String::new()
        };
        let mut payload = json!({
            "mode": self.mode,
            "config": {
                "mode": self.mode,
                "displayId": display_id,
                "frameRate": self.frame_rate,
                "quality": self.quality,
                "countdown": self.countdown,
                "audioSystem": self.audio_system,
                "audioMicrophone": self.audio_microphone,
                "audioMicrophoneDeviceId": self.microphone_device_id,
                "saveDirectory": self.save_directory,
                "demoEnhance": false,
                "demoKeystrokes": false
            }
        });
        if !display_id.is_empty() {
            payload["displayId"] = Value::String(display_id);
        }
        if !window_token.is_empty() {
            payload["windowToken"] = Value::String(window_token);
        }
        payload
    }
}

enum Pending {
    LoadWorkbench,
    Start,
    Windows,
    Records,
    Action(String),
}

pub fn render(ui: &mut Ui, _data: &Workspace, state: &mut RecordingState, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    poll(state, ctx);

    if !state.requested {
        state.requested = true;
        request(
            state,
            ctx,
            "record.workbench-state",
            json!({}),
            Pending::LoadWorkbench,
        );
    }
    if !state.pending.is_empty() {
        ui.ctx().request_repaint_after(Duration::from_millis(120));
    }

    widgets::page_header(
        ui,
        palette,
        Route::Recording.title(lang),
        Route::Recording.description(lang),
        |ui| {
            if widgets::button(
                ui,
                palette,
                pick(lang, "刷新", "Refresh"),
                ButtonKind::Subtle,
            )
            .clicked()
            {
                request(
                    state,
                    ctx,
                    "record.workbench-state",
                    json!({}),
                    Pending::LoadWorkbench,
                );
                if state.tab == RecordsTab::All {
                    request_records(state, ctx, 0);
                }
            }
        },
    );

    if let Some(error) = state.error.clone() {
        error_card(ui, palette, &error, state, ctx);
    }

    let Some(workbench) = state.workbench.clone() else {
        widgets::empty_state(
            ui,
            palette,
            ctx.icons,
            crate::icons::Icon::Record,
            pick(lang, "正在读取录制状态", "Loading recording state"),
            pick(
                lang,
                "录制引擎由 Electron 主进程提供；连接后这里会显示显示器、窗口和项目。",
                "The recording engine lives in the Electron main process; displays, windows and projects appear once connected.",
            ),
        );
        return;
    };

    if let Some(active) = workbench.get("active").filter(|value| !value.is_null()) {
        active_banner(ui, palette, active, state, ctx);
        ui.add_space(14.0);
    }

    if state.choices.is_none() {
        state.choices = Some(Choices::from_config(
            workbench.get("config").unwrap_or(&Value::Null),
        ));
    }
    let displays: Vec<Value> = workbench
        .get("displays")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut choices = state.choices.clone().unwrap_or_default();
    if choices.display_id.is_empty() {
        if let Some(first) = displays
            .iter()
            .find(|display| display.get("primary").and_then(Value::as_bool) == Some(true))
            .or_else(|| displays.first())
        {
            choices.display_id = text(first, "id");
        }
    }

    mode_section(ui, palette, lang, &mut choices);
    ui.add_space(14.0);
    target_section(ui, palette, lang, &mut choices, &displays, state, ctx);
    ui.add_space(14.0);
    parameters_section(ui, palette, lang, &mut choices, state, ctx);
    ui.add_space(14.0);
    start_section(ui, palette, lang, &choices, &workbench, state, ctx);
    state.choices = Some(choices);
    ui.add_space(20.0);
    records_section(ui, palette, lang, &workbench, state, ctx);
}

fn request(
    state: &mut RecordingState,
    ctx: &mut PageCtx,
    method: &str,
    params: Value,
    pending: Pending,
) {
    let id = ctx.bridge.call(method, params);
    state.pending.push((id, pending));
}

fn request_records(state: &mut RecordingState, ctx: &mut PageCtx, offset: u64) {
    state.loading_records = true;
    state.offset = offset;
    let params = json!({ "offset": offset, "limit": RECORD_PAGE_SIZE });
    request(state, ctx, "record.project-list", params, Pending::Records);
}

fn poll(state: &mut RecordingState, ctx: &mut PageCtx) {
    let mut remaining = Vec::new();
    for (id, pending) in std::mem::take(&mut state.pending) {
        match ctx.bridge.take(id) {
            Some(Reply::Ok(value)) => match pending {
                Pending::LoadWorkbench => {
                    state.error = None;
                    state.workbench = Some(value);
                    state.busy = false;
                }
                Pending::Start => {
                    state.busy = false;
                    if value.get("ok").and_then(Value::as_bool) == Some(false) {
                        let code = text(&value, "code");
                        ctx.toast(format!(
                            "{} · {}",
                            pick(ctx.lang, "无法开始录制", "Could not start recording"),
                            project_error_text(ctx.lang, &code)
                        ));
                    } else {
                        request(
                            state,
                            ctx,
                            "record.workbench-state",
                            json!({}),
                            Pending::LoadWorkbench,
                        );
                    }
                }
                Pending::Windows => {
                    state.windows_loading = false;
                    state.windows = value
                        .get("windows")
                        .or_else(|| value.get("items"))
                        .and_then(Value::as_array)
                        .cloned()
                        .or_else(|| value.as_array().cloned())
                        .unwrap_or_default();
                }
                Pending::Records => {
                    state.loading_records = false;
                    state.projects = value
                        .get("items")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    state.total = value.get("total").and_then(Value::as_u64).unwrap_or(0);
                }
                Pending::Action(success) => ctx.toast(success),
            },
            Some(Reply::Err(message)) => match pending {
                Pending::LoadWorkbench => {
                    state.error = Some(message);
                }
                Pending::Records => {
                    state.loading_records = false;
                    ctx.toast(message);
                }
                Pending::Windows => {
                    state.windows_loading = false;
                    ctx.toast(message);
                }
                Pending::Start => {
                    state.busy = false;
                    ctx.toast(message);
                }
                _ => ctx.toast(message),
            },
            None => remaining.push((id, pending)),
        }
    }
    state.pending = remaining;
}

fn error_card(
    ui: &mut Ui,
    palette: &Palette,
    error: &str,
    state: &mut RecordingState,
    ctx: &mut PageCtx,
) {
    widgets::card(ui, palette, |ui| {
        ui.add_space(14.0);
        ui.horizontal(|ui| {
            ui.add_space(18.0);
            ui.vertical(|ui| {
                ui.label(
                    RichText::new(pick(ctx.lang, "工作台加载失败", "Workbench failed to load"))
                        .size(14.0)
                        .strong()
                        .color(palette.danger),
                );
                ui.add(
                    Label::new(RichText::new(error).size(12.0).color(palette.muted))
                        .wrap_mode(egui::TextWrapMode::Wrap),
                );
            });
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.add_space(18.0);
                if widgets::button(
                    ui,
                    palette,
                    pick(ctx.lang, "重试", "Retry"),
                    ButtonKind::Default,
                )
                .clicked()
                {
                    state.error = None;
                    request(
                        state,
                        ctx,
                        "record.workbench-state",
                        json!({}),
                        Pending::LoadWorkbench,
                    );
                }
            });
        });
        ui.add_space(14.0);
    });
    ui.add_space(14.0);
}

fn active_banner(
    ui: &mut Ui,
    palette: &Palette,
    active: &Value,
    state: &mut RecordingState,
    ctx: &mut PageCtx,
) {
    let lang = ctx.lang;
    widgets::card(ui, palette, |ui| {
        let width = ui.available_width();
        let (rect, _) = ui.allocate_exact_size(egui::Vec2::new(width, 54.0), egui::Sense::hover());
        ui.painter().circle_filled(
            egui::pos2(rect.left() + 24.0, rect.center().y),
            5.0,
            palette.danger,
        );
        let mut text_ui = ui.new_child(
            egui::UiBuilder::new()
                .max_rect(egui::Rect::from_min_max(
                    egui::pos2(rect.left() + 40.0, rect.top()),
                    egui::pos2(rect.right() - 170.0, rect.bottom()),
                ))
                .layout(Layout::left_to_right(Align::Center)),
        );
        text_ui.label(
            RichText::new(pick(lang, "正在录制", "Recording in progress"))
                .size(14.0)
                .strong()
                .color(palette.ink),
        );
        let status = text(active, "status");
        let elapsed = active.get("elapsedMs").and_then(Value::as_u64).unwrap_or(0);
        text_ui.label(
            RichText::new(format!(
                "{} · {}",
                status_label(lang, &status),
                format_duration(elapsed)
            ))
            .size(12.0)
            .color(palette.muted),
        );
        let mut actions = ui.new_child(
            egui::UiBuilder::new()
                .max_rect(egui::Rect::from_min_max(
                    egui::pos2(rect.right() - 170.0, rect.top()),
                    rect.right_bottom(),
                ))
                .layout(Layout::right_to_left(Align::Center)),
        );
        actions.add_space(18.0);
        if widgets::button(
            &mut actions,
            palette,
            pick(lang, "打开控制条", "Open control bar"),
            ButtonKind::Default,
        )
        .clicked()
        {
            request(
                state,
                ctx,
                "record.workbench-focus",
                json!({}),
                Pending::Action(
                    pick(lang, "已切换到录制控制条", "Focus moved to the control bar").to_owned(),
                ),
            );
        }
    });
}

fn mode_section(ui: &mut Ui, palette: &Palette, lang: Language, choices: &mut Choices) {
    widgets::section_title(ui, palette, t(lang, "recording.workbench.modes-section"));
    let modes = [
        (
            "region",
            t(lang, "recording.workbench.mode-region"),
            t(lang, "recording.workbench.mode-region-hint"),
        ),
        (
            "display",
            t(lang, "recording.workbench.mode-display"),
            t(lang, "recording.workbench.mode-display-hint"),
        ),
        (
            "window",
            t(lang, "recording.workbench.mode-window"),
            t(lang, "recording.workbench.mode-window-hint"),
        ),
    ];
    ui.horizontal(|ui| {
        for (mode, title, hint) in modes {
            let active = choices.mode == mode;
            let width = (ui.available_width() - 16.0) / 3.0;
            let (rect, response) =
                ui.allocate_exact_size(egui::Vec2::new(width, 82.0), egui::Sense::click());
            let fill = if active {
                palette.primary_soft
            } else if response.hovered() {
                palette.surface_2
            } else {
                palette.surface
            };
            ui.painter().rect(
                rect,
                egui::CornerRadius::same(palette.radius),
                fill,
                egui::Stroke::new(
                    if active { 1.5_f32 } else { 1.0_f32 },
                    if active {
                        palette.primary
                    } else {
                        palette.line
                    },
                ),
                egui::StrokeKind::Inside,
            );
            let mut body = ui.new_child(
                egui::UiBuilder::new()
                    .max_rect(rect.shrink2(egui::Vec2::new(14.0, 12.0)))
                    .layout(Layout::top_down(Align::Min)),
            );
            body.label(RichText::new(title).size(13.5).strong().color(if active {
                palette.primary_text
            } else {
                palette.ink
            }));
            body.add_space(3.0);
            body.add(
                Label::new(RichText::new(hint).size(11.5).color(palette.muted))
                    .wrap_mode(egui::TextWrapMode::Wrap),
            );
            if response.clicked() {
                choices.mode = mode.to_owned();
            }
            ui.add_space(8.0);
        }
    });
}

fn target_section(
    ui: &mut Ui,
    palette: &Palette,
    lang: Language,
    choices: &mut Choices,
    displays: &[Value],
    state: &mut RecordingState,
    ctx: &mut PageCtx,
) {
    widgets::section_title(ui, palette, t(lang, "recording.workbench.target-section"));
    widgets::form_card(ui, palette, |ui| match choices.mode.as_str() {
        "window" => {
            ui.add_space(10.0);
            ui.horizontal(|ui| {
                ui.add_space(18.0);
                ui.vertical(|ui| {
                    ui.add(
                        Label::new(
                            RichText::new(t(lang, "recording.workbench.window-note"))
                                .size(12.0)
                                .color(palette.muted),
                        )
                        .wrap_mode(egui::TextWrapMode::Wrap),
                    );
                    ui.add_space(6.0);
                    if state.windows_loading {
                        ui.label(
                            RichText::new(pick(lang, "正在读取窗口…", "Loading windows…"))
                                .size(12.0)
                                .color(palette.muted),
                        );
                    }
                    for window in &state.windows {
                        let token = text(window, "token");
                        let title = text(window, "title");
                        let size = format!(
                            "{}×{}",
                            window.get("width").and_then(Value::as_u64).unwrap_or(0),
                            window.get("height").and_then(Value::as_u64).unwrap_or(0)
                        );
                        let selected = choices.window_token == token;
                        if ui
                            .selectable_label(
                                selected,
                                RichText::new(format!("{title} · {size}"))
                                    .size(12.5)
                                    .color(if selected { palette.ink } else { palette.ink_2 }),
                            )
                            .clicked()
                        {
                            choices.window_token = token;
                        }
                    }
                    if state.windows.is_empty() && !state.windows_loading {
                        ui.label(
                            RichText::new(t(lang, "recording.workbench.windows-empty"))
                                .size(12.0)
                                .color(palette.muted),
                        );
                    }
                    ui.add_space(6.0);
                    if widgets::button(
                        ui,
                        palette,
                        t(lang, "recording.workbench.refresh-windows"),
                        ButtonKind::Subtle,
                    )
                    .clicked()
                    {
                        state.windows_loading = true;
                        request(
                            state,
                            ctx,
                            "record.workbench-windows",
                            json!({}),
                            Pending::Windows,
                        );
                    }
                });
            });
            ui.add_space(12.0);
        }
        "region" => {
            ui.add_space(12.0);
            ui.horizontal(|ui| {
                ui.add_space(18.0);
                ui.add(
                    Label::new(
                        RichText::new(t(lang, "recording.workbench.target-region-note"))
                            .size(12.5)
                            .color(palette.muted),
                    )
                    .wrap_mode(egui::TextWrapMode::Wrap),
                );
            });
            ui.add_space(12.0);
        }
        _ => {
            ui.add_space(8.0);
            if displays.is_empty() {
                ui.horizontal(|ui| {
                    ui.add_space(18.0);
                    ui.label(
                        RichText::new(t(lang, "recording.workbench.displays-empty"))
                            .size(12.0)
                            .color(palette.muted),
                    );
                });
            }
            for display in displays {
                let id = text(display, "id");
                let name = text(display, "name");
                let label = format!(
                    "{} · {}×{}",
                    if name.is_empty() { id.clone() } else { name },
                    display.get("width").and_then(Value::as_u64).unwrap_or(0),
                    display.get("height").and_then(Value::as_u64).unwrap_or(0)
                );
                let selected = choices.display_id == id;
                widgets::form_row(
                    ui,
                    palette,
                    &label,
                    if display.get("primary").and_then(Value::as_bool) == Some(true) {
                        Some(pick(lang, "主显示器", "Primary display"))
                    } else {
                        None
                    },
                    |ui| {
                        if ui.radio(selected, RichText::new("").size(1.0)).clicked() {
                            choices.display_id = id;
                        }
                    },
                );
            }
            ui.add_space(8.0);
        }
    });
}

fn parameters_section(
    ui: &mut Ui,
    palette: &Palette,
    lang: Language,
    choices: &mut Choices,
    state: &mut RecordingState,
    ctx: &mut PageCtx,
) {
    widgets::section_title(ui, palette, t(lang, "recording.workbench.params-section"));
    widgets::form_card(ui, palette, |ui| {
        let rates = ["30", "60", "5", "16", "24"];
        let current = choices.frame_rate.to_string();
        widgets::form_row(
            ui,
            palette,
            t(lang, "recording.workbench.frame-rate"),
            None,
            |ui| {
                if let Some(index) = widgets::select_box(
                    ui,
                    palette,
                    160.0,
                    &current,
                    &rates,
                    "recording-frame-rate",
                ) {
                    choices.frame_rate = rates[index].parse().unwrap_or(30);
                }
            },
        );
        let qualities = [
            t(lang, "recording.quality.standard"),
            t(lang, "recording.quality.high"),
            t(lang, "recording.quality.ultra"),
        ];
        let quality_index = match choices.quality.as_str() {
            "high" => 1,
            "ultra" => 2,
            _ => 0,
        };
        widgets::form_row(
            ui,
            palette,
            t(lang, "recording.workbench.quality"),
            None,
            |ui| {
                if let Some(index) = widgets::select_box(
                    ui,
                    palette,
                    160.0,
                    qualities[quality_index],
                    &qualities,
                    "recording-quality",
                ) {
                    choices.quality = ["standard", "high", "ultra"][index].to_owned();
                }
            },
        );
        let countdowns = [
            t(lang, "recording.countdown.off"),
            t(lang, "recording.countdown.three"),
            t(lang, "recording.countdown.five"),
        ];
        let countdown_index = match choices.countdown {
            0 => 0,
            5 => 2,
            _ => 1,
        };
        widgets::form_row(
            ui,
            palette,
            t(lang, "recording.workbench.countdown"),
            None,
            |ui| {
                if let Some(index) = widgets::select_box(
                    ui,
                    palette,
                    160.0,
                    countdowns[countdown_index],
                    &countdowns,
                    "recording-countdown",
                ) {
                    choices.countdown = [0, 3, 5][index];
                }
            },
        );
        let _ = switch(
            ui,
            palette,
            t(lang, "recording.workbench.audio-system"),
            &mut choices.audio_system,
        );
        let _ = switch(
            ui,
            palette,
            t(lang, "recording.workbench.audio-microphone"),
            &mut choices.audio_microphone,
        );
        widgets::form_row(
            ui,
            palette,
            t(lang, "recording.workbench.save-directory"),
            None,
            |ui| {
                ui.add(
                    egui::TextEdit::singleline(&mut choices.save_directory)
                        .desired_width(300.0)
                        .hint_text(pick(lang, "默认：视频文件夹", "Default: Videos")),
                );
                if widgets::button(
                    ui,
                    palette,
                    pick(lang, "选择", "Choose"),
                    ButtonKind::Subtle,
                )
                .clicked()
                {
                    let id = ctx.bridge.call("app.choose-directory", json!({}));
                    state.pending.push((
                        id,
                        Pending::Action(
                            pick(lang, "已选择保存目录", "Save directory selected").to_owned(),
                        ),
                    ));
                }
            },
        );
    });
}

fn switch(ui: &mut Ui, palette: &Palette, label: &str, value: &mut bool) -> bool {
    let mut clicked = false;
    widgets::form_row(ui, palette, label, None, |ui| {
        if widgets::switch(ui, palette, value).clicked() {
            clicked = true;
        }
    });
    clicked
}

fn start_section(
    ui: &mut Ui,
    palette: &Palette,
    lang: Language,
    choices: &Choices,
    workbench: &Value,
    state: &mut RecordingState,
    ctx: &mut PageCtx,
) {
    let active = workbench
        .get("active")
        .is_some_and(|value| !value.is_null());
    let target_missing = match choices.mode.as_str() {
        "window" => choices.window_token.is_empty(),
        "display" => choices.display_id.is_empty(),
        _ => false,
    };
    let enabled = !state.busy && !target_missing && !active;
    widgets::card(ui, palette, |ui| {
        ui.add_space(14.0);
        ui.horizontal(|ui| {
            ui.add_space(18.0);
            ui.vertical(|ui| {
                ui.label(
                    RichText::new(pick(lang, "本次录制", "This take"))
                        .font(display_font(15.0))
                        .color(palette.ink),
                );
                ui.add_space(2.0);
                ui.add(
                    Label::new(
                        RichText::new(format!(
                            "{} · {} · {} FPS · {}",
                            mode_label(lang, &choices.mode),
                            display_or_window_label(lang, choices, workbench),
                            choices.frame_rate,
                            quality_label(lang, &choices.quality)
                        ))
                        .size(12.0)
                        .color(palette.muted),
                    )
                    .wrap_mode(egui::TextWrapMode::Wrap),
                );
            });
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.add_space(18.0);
                ui.add_enabled_ui(enabled, |ui| {
                    if widgets::button(
                        ui,
                        palette,
                        if state.busy {
                            t(lang, "recording.workbench.starting")
                        } else {
                            match choices.mode.as_str() {
                                "region" => t(lang, "recording.workbench.start-region"),
                                "window" => t(lang, "recording.workbench.start-window"),
                                _ => t(lang, "recording.workbench.start-display"),
                            }
                        },
                        ButtonKind::Primary,
                    )
                    .clicked()
                    {
                        state.busy = true;
                        request(
                            state,
                            ctx,
                            "record.workbench-start",
                            choices.payload(),
                            Pending::Start,
                        );
                    }
                });
            });
        });
        if target_missing {
            ui.add_space(4.0);
            ui.horizontal(|ui| {
                ui.add_space(18.0);
                widgets::section_note(
                    ui,
                    palette,
                    if choices.mode == "window" {
                        t(lang, "recording.workbench.window-required")
                    } else {
                        t(lang, "recording.workbench.display-missing")
                    },
                );
            });
        }
        if active {
            ui.add_space(4.0);
            ui.horizontal(|ui| {
                ui.add_space(18.0);
                widgets::section_note(
                    ui,
                    palette,
                    pick(
                        lang,
                        "已有录制在进行；请先在控制条完成或取消。",
                        "A recording is already running; finish or cancel it from the control bar.",
                    ),
                );
            });
        }
        ui.add_space(14.0);
    });
}

fn display_or_window_label(lang: Language, choices: &Choices, workbench: &Value) -> String {
    if choices.mode == "window" {
        return pick(lang, "窗口", "Window").to_owned();
    }
    if choices.mode == "region" {
        return pick(lang, "区域", "Region").to_owned();
    }
    workbench
        .get("displays")
        .and_then(Value::as_array)
        .and_then(|displays| {
            displays
                .iter()
                .find(|display| text(display, "id") == choices.display_id)
        })
        .map(|display| {
            let name = text(display, "name");
            if name.is_empty() {
                text(display, "id")
            } else {
                name
            }
        })
        .unwrap_or_else(|| pick(lang, "显示器", "Display").to_owned())
}

fn records_section(
    ui: &mut Ui,
    palette: &Palette,
    lang: Language,
    workbench: &Value,
    state: &mut RecordingState,
    ctx: &mut PageCtx,
) {
    ui.horizontal(|ui| {
        widgets::section_title(ui, palette, t(lang, "recording.workbench.records-section"));
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            let all = state.tab == RecordsTab::All;
            if ui
                .selectable_label(
                    !all,
                    RichText::new(t(lang, "recording.workbench.tab-recent")).size(12.5),
                )
                .clicked()
            {
                state.tab = RecordsTab::Recent;
                state.projects = workbench
                    .get("recent")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
            }
            if ui
                .selectable_label(
                    all,
                    RichText::new(t(lang, "recording.workbench.tab-all")).size(12.5),
                )
                .clicked()
            {
                state.tab = RecordsTab::All;
                request_records(state, ctx, 0);
            }
        });
    });

    let projects = if state.tab == RecordsTab::Recent {
        workbench
            .get("recent")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    } else {
        state.projects.clone()
    };

    if projects.is_empty() {
        widgets::empty_state(
            ui,
            palette,
            ctx.icons,
            crate::icons::Icon::Record,
            pick(lang, "还没有录制项目", "No recordings yet"),
            pick(
                lang,
                "完成一次录制后会出现在这里；可以打开编辑器、重命名或定位文件。",
                "A finished recording appears here and can be edited, renamed or revealed.",
            ),
        );
        return;
    }

    for project in &projects {
        project_card(ui, palette, lang, project, state, ctx);
        ui.add_space(10.0);
    }
    if state.tab == RecordsTab::All
        && state.total > state.offset + RECORD_PAGE_SIZE
        && widgets::button(
            ui,
            palette,
            t(lang, "recording.workbench.load-more"),
            ButtonKind::Default,
        )
        .clicked()
    {
        request_records(state, ctx, state.offset + RECORD_PAGE_SIZE);
    }
}

fn project_card(
    ui: &mut Ui,
    palette: &Palette,
    lang: Language,
    project: &Value,
    state: &mut RecordingState,
    ctx: &mut PageCtx,
) {
    let id = text(project, "id");
    let name = {
        let value = text(project, "name");
        if value.is_empty() {
            id.clone()
        } else {
            value
        }
    };
    let state_text = text(project, "state");
    let duration = project
        .get("durationMs")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let size = project.get("bytes").and_then(Value::as_u64).unwrap_or(0);
    widgets::card(ui, palette, |ui| {
        ui.add_space(12.0);
        ui.horizontal(|ui| {
            ui.add_space(18.0);
            ui.vertical(|ui| {
                ui.label(RichText::new(&name).size(14.0).strong().color(palette.ink));
                ui.add_space(2.0);
                ui.label(
                    RichText::new(format!(
                        "{} · {} · {} · {}×{}",
                        project_mode_label(lang, &text(project, "mode")),
                        format_duration(duration),
                        widgets::format_bytes(size),
                        project.get("width").and_then(Value::as_u64).unwrap_or(0),
                        project.get("height").and_then(Value::as_u64).unwrap_or(0)
                    ))
                    .size(11.5)
                    .color(palette.muted),
                );
            });
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.add_space(18.0);
                let _ = widgets::pill(
                    ui,
                    palette,
                    project_state_label(lang, &state_text),
                    if state_text == "ready" {
                        PillTone::Ok
                    } else if state_text == "recoverable" {
                        PillTone::Warn
                    } else {
                        PillTone::Neutral
                    },
                );
            });
        });
        ui.add_space(10.0);
        ui.horizontal(|ui| {
            ui.add_space(18.0);
            if widgets::button(
                ui,
                palette,
                pick(lang, "打开编辑器", "Open editor"),
                ButtonKind::Primary,
            )
            .clicked()
            {
                request(
                    state,
                    ctx,
                    "record.project-open",
                    json!({ "projectId": id }),
                    Pending::Action(pick(lang, "编辑器已打开", "Editor opened").to_owned()),
                );
            }
            if widgets::button(
                ui,
                palette,
                pick(lang, "重命名", "Rename"),
                ButtonKind::Subtle,
            )
            .clicked()
            {
                state.rename = Some((id.clone(), name.clone()));
            }
            if widgets::button(
                ui,
                palette,
                pick(lang, "定位", "Reveal"),
                ButtonKind::Subtle,
            )
            .clicked()
            {
                request(
                    state,
                    ctx,
                    "record.project-reveal",
                    json!({ "projectId": id }),
                    Pending::Action(
                        pick(lang, "已在资源管理器中定位", "Revealed in Explorer").to_owned(),
                    ),
                );
            }
            if state_text == "recoverable"
                && widgets::button(
                    ui,
                    palette,
                    pick(lang, "尝试修复", "Try salvage"),
                    ButtonKind::Default,
                )
                .clicked()
            {
                request(
                    state,
                    ctx,
                    "record.project-salvage",
                    json!({ "projectId": id }),
                    Pending::Action(pick(lang, "修复任务已开始", "Salvage started").to_owned()),
                );
            }
            if widgets::button(
                ui,
                palette,
                pick(lang, "删除", "Delete"),
                ButtonKind::Danger,
            )
            .clicked()
            {
                state.confirm_delete = Some(id.clone());
            }
        });
        if state
            .rename
            .as_ref()
            .is_some_and(|(project_id, _)| project_id == &id)
        {
            ui.add_space(8.0);
            ui.horizontal(|ui| {
                ui.add_space(18.0);
                if let Some((_, draft)) = state.rename.as_mut() {
                    ui.add(
                        egui::TextEdit::singleline(draft)
                            .desired_width(260.0)
                            .hint_text(pick(lang, "项目名称", "Project name")),
                    );
                }
                if widgets::button(ui, palette, pick(lang, "保存", "Save"), ButtonKind::Primary)
                    .clicked()
                {
                    if let Some((project_id, draft)) = state.rename.clone() {
                        request(
                            state,
                            ctx,
                            "record.project-rename",
                            json!({ "projectId": project_id, "name": draft }),
                            Pending::Action(pick(lang, "已重命名", "Renamed").to_owned()),
                        );
                    }
                    state.rename = None;
                }
                if widgets::button(
                    ui,
                    palette,
                    pick(lang, "取消", "Cancel"),
                    ButtonKind::Subtle,
                )
                .clicked()
                {
                    state.rename = None;
                }
            });
        }
        if state.confirm_delete.as_deref() == Some(id.as_str()) {
            ui.add_space(8.0);
            ui.horizontal(|ui| {
                ui.add_space(18.0);
                widgets::section_note(
                    ui,
                    palette,
                    pick(
                        lang,
                        "确定删除这个录制项目？源文件和导出记录都会被删除。",
                        "Delete this recording? The source file and export records are removed.",
                    ),
                );
                if widgets::button(
                    ui,
                    palette,
                    pick(lang, "确认删除", "Delete"),
                    ButtonKind::Danger,
                )
                .clicked()
                {
                    request(
                        state,
                        ctx,
                        "record.project-delete",
                        json!({ "projectId": id }),
                        Pending::Action(
                            pick(lang, "录制项目已删除", "Recording deleted").to_owned(),
                        ),
                    );
                    state.confirm_delete = None;
                }
                if widgets::button(
                    ui,
                    palette,
                    pick(lang, "取消", "Cancel"),
                    ButtonKind::Subtle,
                )
                .clicked()
                {
                    state.confirm_delete = None;
                }
            });
        }
        ui.add_space(12.0);
    });
}

fn text(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned()
}

fn format_duration(milliseconds: u64) -> String {
    let seconds = milliseconds / 1000;
    format!("{:02}:{:02}", seconds / 60, seconds % 60)
}

fn mode_label(lang: Language, mode: &str) -> &'static str {
    match mode {
        "region" => t(lang, "recording.workbench.mode-region"),
        "window" => t(lang, "recording.workbench.mode-window"),
        _ => t(lang, "recording.workbench.mode-display"),
    }
}

fn project_mode_label(lang: Language, mode: &str) -> &'static str {
    match mode {
        "region" => pick(lang, "区域", "Region"),
        "window" => pick(lang, "窗口", "Window"),
        _ => pick(lang, "显示器", "Display"),
    }
}

fn quality_label(lang: Language, quality: &str) -> &'static str {
    match quality {
        "high" => t(lang, "recording.quality.high"),
        "ultra" => t(lang, "recording.quality.ultra"),
        _ => t(lang, "recording.quality.standard"),
    }
}

fn status_label(lang: Language, status: &str) -> &'static str {
    match status {
        "paused" => pick(lang, "已暂停", "Paused"),
        "stopping" => pick(lang, "正在完成", "Finishing"),
        "countdown" => pick(lang, "倒计时", "Countdown"),
        _ => pick(lang, "录制中", "Recording"),
    }
}

fn project_state_label(lang: Language, state: &str) -> &'static str {
    match state {
        "ready" => pick(lang, "可编辑", "Ready"),
        "recoverable" => pick(lang, "可修复", "Recoverable"),
        "capturing" => pick(lang, "录制中", "Capturing"),
        "failed" => pick(lang, "失败", "Failed"),
        _ => pick(lang, "未知", "Unknown"),
    }
}

fn project_error_text(lang: Language, code: &str) -> String {
    match code {
        "window-unavailable" => pick(
            lang,
            "窗口已不可用，请刷新窗口列表",
            "That window is no longer available; refresh the list",
        )
        .to_owned(),
        "window-required" => pick(lang, "请选择一个窗口", "Choose a window first").to_owned(),
        "display-required" | "display-missing" => {
            pick(lang, "请选择一个显示器", "Choose a display first").to_owned()
        }
        "busy" | "active" => {
            pick(lang, "已有录制在进行", "A recording is already running").to_owned()
        }
        "game-mode" => pick(
            lang,
            "游戏模式下无法录制",
            "Recording is disabled in game mode",
        )
        .to_owned(),
        "selection-failed" => {
            pick(lang, "区域选择被取消", "Region selection was cancelled").to_owned()
        }
        other if !other.is_empty() => other.to_owned(),
        _ => pick(
            lang,
            "主进程拒绝了本次录制",
            "The main process refused this take",
        )
        .to_owned(),
    }
}
