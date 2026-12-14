//! Native recording control bar (`--window record-control`).
//!
//! The recording engine (getDisplayMedia + MediaRecorder + audio mixing) stays in
//! the existing WebView control window because `getDisplayMedia` needs that
//! window's user gesture. This module draws the compact bar the user sees while
//! a take is active: status, timer, pause/resume, finish and microphone mute.
//!
//! The host feeds it `record.control-state` pushes from the main process (the
//! same normalized state the tray uses) and sends the returned action back with
//! `record.control-action`. The module itself never touches a recorder.

use egui::{
    Align, Color32, CornerRadius, FontFamily, FontId, Label, Layout, RichText, Sense, Stroke,
    StrokeKind, Ui, UiBuilder, Vec2,
};

use crate::i18n::{pick, t, Language};
use crate::icons::IconCache;
use crate::theme::{display_font, Palette};
use crate::ui::widgets::{self, ButtonKind};

/// Recording states reported by the WebView control window.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum RecordStatus {
    #[default]
    Idle,
    Preparing,
    Countdown,
    Recording,
    Paused,
    Finalizing,
}

impl RecordStatus {
    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "preparing" => Self::Preparing,
            "countdown" => Self::Countdown,
            "recording" => Self::Recording,
            "paused" => Self::Paused,
            "finalizing" => Self::Finalizing,
            _ => Self::Idle,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Preparing => "preparing",
            Self::Countdown => "countdown",
            Self::Recording => "recording",
            Self::Paused => "paused",
            Self::Finalizing => "finalizing",
        }
    }

    /// The i18n key of the status line (the exact string the WebView bar uses).
    pub fn i18n_key(self) -> &'static str {
        match self {
            Self::Idle => "record.status.idle",
            Self::Preparing => "record.status.preparing",
            Self::Countdown => "record.status.countdown",
            Self::Recording => "record.status.recording",
            Self::Paused => "record.status.paused",
            Self::Finalizing => "record.status.finalizing",
        }
    }

    /// Whether the take is still running and can be paused or finished.
    pub fn active(self) -> bool {
        matches!(self, Self::Recording | Self::Paused)
    }

    /// Whether the bar belongs on screen at all: `finalizing` keeps the bar up
    /// until the main process closes the native window.
    pub fn visible(self) -> bool {
        self != Self::Idle
    }
}

/// Static capabilities of one native control bar, prepared by the host.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RecordControlPayload {
    /// The WebView control window's session id (informational).
    pub session_id: String,
    /// `display`, `region` or `window`.
    pub mode: String,
    /// Captured window title, shown in window mode when present.
    pub title: String,
    /// Whether the take captures a microphone (the mute toggle is meaningful).
    pub microphone: bool,
    /// Whether the take captures the system audio loopback.
    pub system_audio: bool,
}

impl RecordControlPayload {
    pub fn parse(json: &serde_json::Value) -> Self {
        let string = |key: &str| {
            json.get(key)
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_owned()
        };
        let title = {
            let direct = string("title");
            if direct.is_empty() {
                string("windowTitle")
            } else {
                direct
            }
        };
        Self {
            session_id: string("sessionId"),
            mode: string("mode").to_ascii_lowercase(),
            title,
            microphone: json
                .get("microphone")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false),
            system_audio: json
                .get("systemAudio")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false),
        }
    }

    pub fn from_json_text(text: &str) -> Result<Self, String> {
        let json: serde_json::Value = serde_json::from_str(text)
            .map_err(|error| format!("invalid record payload: {error}"))?;
        if !json.is_object() {
            return Err("record payload must be a JSON object".to_owned());
        }
        Ok(Self::parse(&json))
    }
}

/// One normalized recording state snapshot (status / timer / mic / version).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecordControlState {
    pub status: RecordStatus,
    pub elapsed_ms: u64,
    pub microphone_muted: bool,
    pub state_version: u64,
    /// Error text shown by the WebView bar (empty when fine).
    pub error: String,
    /// Progress line shown while sealing/finalizing (empty otherwise).
    pub save_progress: String,
}

impl Default for RecordControlState {
    fn default() -> Self {
        Self {
            status: RecordStatus::Idle,
            elapsed_ms: 0,
            microphone_muted: false,
            state_version: 0,
            error: String::new(),
            save_progress: String::new(),
        }
    }
}

impl RecordControlState {
    pub fn parse(json: &serde_json::Value) -> Self {
        Self {
            status: RecordStatus::parse(
                json.get("status")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default(),
            ),
            elapsed_ms: json
                .get("elapsedMs")
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0),
            microphone_muted: json
                .get("microphoneMuted")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false),
            state_version: json
                .get("stateVersion")
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0),
            error: json
                .get("error")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            save_progress: json
                .get("saveProgress")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_owned(),
        }
    }

    /// Adopt a polled snapshot only when its version is not older than ours.
    pub fn adopt(&mut self, next: RecordControlState) -> bool {
        if next.state_version < self.state_version {
            return false;
        }
        *self = next;
        true
    }
}

/// What the user asked for. The host forwards these to the WebView control window.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum RecordControlAction {
    #[default]
    None,
    Pause,
    Resume,
    Stop,
    SetMicrophoneMuted(bool),
    /// Hand the bar back to the WebView control window (the full "more" panel:
    /// annotation tools, volume sliders, discard, close).
    ShowMore,
}

/// Borrowed host services needed by [`render`].
pub struct RecordControlCtx<'a> {
    pub palette: &'a Palette,
    pub lang: Language,
    pub icons: &'a mut IconCache,
}

/// `mm:ss` below one hour, `h:mm:ss` above it.
pub fn format_elapsed(elapsed_ms: u64) -> String {
    let total = elapsed_ms / 1000;
    let seconds = total % 60;
    let minutes = (total / 60) % 60;
    let hours = total / 3600;
    if hours > 0 {
        format!("{hours}:{minutes:02}:{seconds:02}")
    } else {
        format!("{minutes:02}:{seconds:02}")
    }
}

fn status_color(status: RecordStatus, palette: &Palette) -> Color32 {
    match status {
        RecordStatus::Recording | RecordStatus::Finalizing => palette.danger,
        RecordStatus::Paused => palette.warn,
        RecordStatus::Countdown => palette.primary,
        _ => palette.muted,
    }
}

/// Draw one frame of the native recording control bar.
pub fn render(
    ui: &mut Ui,
    payload: &RecordControlPayload,
    state: &RecordControlState,
    ctx: &mut RecordControlCtx<'_>,
) -> RecordControlAction {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let mut action = RecordControlAction::None;
    let viewport = ui.max_rect();
    ui.spacing_mut().item_spacing = Vec2::ZERO;
    ui.painter()
        .rect_filled(viewport, CornerRadius::same(0), palette.bg);

    let card = viewport.shrink(8.0);
    if card.width() < 80.0 || card.height() < 40.0 {
        return action;
    }
    ui.painter().rect(
        card,
        CornerRadius::same(palette.radius_lg),
        palette.surface,
        Stroke::new(1.0_f32, palette.line_2),
        StrokeKind::Inside,
    );
    let inner = card.shrink2(Vec2::new(12.0, 9.0));
    let mut body = ui.new_child(
        UiBuilder::new()
            .max_rect(inner)
            .layout(Layout::top_down(Align::Min)),
    );
    body.spacing_mut().item_spacing = Vec2::new(8.0, 9.0);

    body.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 8.0;
        let (dot_rect, _) = ui.allocate_exact_size(Vec2::splat(12.0), Sense::hover());
        let color = status_color(state.status, palette);
        ui.painter().circle_filled(dot_rect.center(), 5.0, color);
        if state.status == RecordStatus::Recording {
            ui.painter().circle_stroke(
                dot_rect.center(),
                7.5,
                Stroke::new(1.0_f32, color.gamma_multiply(0.35)),
            );
        }
        ui.add(
            Label::new(
                RichText::new(t(lang, state.status.i18n_key()))
                    .font(display_font(15.0))
                    .color(palette.ink),
            )
            .truncate(),
        );
        ui.add(
            Label::new(
                RichText::new(format_elapsed(state.elapsed_ms))
                    .font(FontId::new(20.0, FontFamily::Monospace))
                    .color(palette.ink),
            )
            .selectable(false),
        );
        let mode_label = match payload.mode.as_str() {
            "region" => Some(pick(lang, "区域", "Region")),
            "window" => Some(pick(lang, "窗口", "Window")),
            "display" => Some(pick(lang, "全屏", "Display")),
            _ => None,
        };
        if let Some(label) = mode_label {
            ui.add(Label::new(
                RichText::new(label).size(11.0).color(palette.muted),
            ));
        }
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if !state.error.is_empty() {
                ui.add(
                    Label::new(
                        RichText::new(state.error.as_str())
                            .size(11.0)
                            .color(palette.danger),
                    )
                    .truncate(),
                );
            } else if !state.save_progress.is_empty() {
                ui.add(
                    Label::new(
                        RichText::new(state.save_progress.as_str())
                            .size(11.0)
                            .color(palette.muted),
                    )
                    .truncate(),
                );
            } else if !payload.title.is_empty() {
                ui.add(
                    Label::new(
                        RichText::new(payload.title.as_str())
                            .size(11.0)
                            .color(palette.muted),
                    )
                    .truncate(),
                );
            } else if payload.mode == "window" {
                ui.add(
                    Label::new(
                        RichText::new(t(lang, "record.status.window-idle"))
                            .size(11.0)
                            .color(palette.muted),
                    )
                    .truncate(),
                );
            }
        });
    });

    body.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 6.0;
        let active = state.status.active();
        if state.status == RecordStatus::Paused {
            if widgets::button(
                ui,
                palette,
                t(lang, "record.control.resume"),
                ButtonKind::Primary,
            )
            .clicked()
            {
                action = RecordControlAction::Resume;
            }
        } else {
            let pause = widgets::button(
                ui,
                palette,
                t(lang, "record.control.pause"),
                ButtonKind::Primary,
            );
            if pause.clicked() && state.status == RecordStatus::Recording {
                action = RecordControlAction::Pause;
            }
        }
        let finish = widgets::button(
            ui,
            palette,
            t(lang, "record.control.finish"),
            ButtonKind::Default,
        );
        if finish.clicked() && active {
            action = RecordControlAction::Stop;
        }
        if payload.microphone {
            let label = if state.microphone_muted {
                t(lang, "record.control.mic-unmute")
            } else {
                t(lang, "record.control.mic-mute")
            };
            let mute = widgets::button(
                ui,
                palette,
                label,
                if state.microphone_muted {
                    ButtonKind::Danger
                } else {
                    ButtonKind::Subtle
                },
            );
            if mute.clicked() && active {
                action = RecordControlAction::SetMicrophoneMuted(!state.microphone_muted);
            }
        }
        if payload.system_audio {
            ui.add(Label::new(
                RichText::new(pick(lang, "系统音", "System audio"))
                    .size(11.0)
                    .color(palette.muted),
            ));
        }
        let more = widgets::button(
            ui,
            palette,
            t(lang, "record.control.more"),
            ButtonKind::Subtle,
        );
        if more.clicked() {
            action = RecordControlAction::ShowMore;
        }
    });
    action
}
