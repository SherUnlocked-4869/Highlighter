//! Native long-capture controller seed (`--window long-capture-controller`).
//!
//! The scrolling-capture engine (video frame reading, matcher worker, strip preview
//! and the stitched result) still lives in the WebView `long-capture/long-capture.js`.
//! This module is the native control panel seed: status, metrics, stitch direction,
//! selection adjust, trim inputs, start/pause and the pin/save/copy actions.

use egui::{
    Align, CornerRadius, FontFamily, FontId, Label, Layout, Rect, RichText, Stroke, StrokeKind,
    TextureHandle, Ui, UiBuilder, Vec2,
};

use crate::aux_long_capture::ScreenRect;
use crate::i18n::{pick, t, Language};
use crate::theme::{display_font, Palette};
use crate::ui::widgets::{self, ButtonKind};

/// Stitch direction.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum StitchAxis {
    #[default]
    Vertical,
    Horizontal,
}

impl StitchAxis {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Vertical => "vertical",
            Self::Horizontal => "horizontal",
        }
    }

    pub fn label_key(self) -> &'static str {
        match self {
            Self::Vertical => "long-capture.direction.vertical-short",
            Self::Horizontal => "long-capture.direction.horizontal-short",
        }
    }
}

/// The controller's status line.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum LongCaptureStatus {
    #[default]
    Preparing,
    Ready,
    Capturing,
    Paused,
}

impl LongCaptureStatus {
    pub fn label_key(self) -> &'static str {
        match self {
            Self::Preparing => "long-capture.status.preparing",
            Self::Ready => "long-capture.status.ready",
            Self::Capturing => "long-capture.status.capturing-continue",
            Self::Paused => "long-capture.status.paused",
        }
    }

    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "ready" => Self::Ready,
            "capturing" => Self::Capturing,
            "paused" => Self::Paused,
            _ => Self::Preparing,
        }
    }
}

/// Init payload (the `long-capture:init` data the WebView controller receives).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct LongCaptureControllerPayload {
    pub display_bounds: ScreenRect,
    pub selection_bounds: ScreenRect,
    pub scale_factor: f32,
}

impl LongCaptureControllerPayload {
    pub fn parse(json: &serde_json::Value) -> Self {
        let scale = json
            .get("scaleFactor")
            .and_then(serde_json::Value::as_f64)
            .filter(|value| value.is_finite() && *value > 0.0)
            .map_or(1.0, |value| value as f32);
        Self {
            display_bounds: ScreenRect::from_json(json.get("displayBounds")),
            selection_bounds: ScreenRect::from_json(json.get("selectionBounds")),
            scale_factor: scale,
        }
    }

    pub fn from_json_text(text: &str) -> Result<Self, String> {
        let json: serde_json::Value = serde_json::from_str(text)
            .map_err(|error| format!("invalid long-capture controller payload: {error}"))?;
        if !json.is_object() {
            return Err("long-capture controller payload must be a JSON object".to_owned());
        }
        Ok(Self::parse(&json))
    }
}

/// Per-window controller state.
#[derive(Clone, Debug, PartialEq)]
pub struct LongCaptureControllerState {
    pub status: LongCaptureStatus,
    pub axis: StitchAxis,
    pub width: u32,
    pub height: u32,
    pub strips: u32,
    /// Match confidence in percent (0 when there is no match yet).
    pub confidence: i32,
    pub has_content: bool,
    pub selection_editing: bool,
    pub trim_start: u32,
    pub trim_end: u32,
    /// Scaled PNG of the trimmed preview reported by the WebView controller (bare
    /// base64), plus the thumbnail's pixel size. Empty until the first report.
    pub preview_base64: String,
    pub preview_width: u32,
    pub preview_height: u32,
    /// Native long-capture engine error from the polled snapshot (empty when none).
    pub error: String,
}

impl Default for LongCaptureControllerState {
    fn default() -> Self {
        Self {
            status: LongCaptureStatus::Preparing,
            axis: StitchAxis::Vertical,
            width: 0,
            height: 0,
            strips: 0,
            confidence: 0,
            has_content: false,
            selection_editing: false,
            trim_start: 0,
            trim_end: 0,
            preview_base64: String::new(),
            preview_width: 0,
            preview_height: 0,
            error: String::new(),
        }
    }
}

impl LongCaptureControllerState {
    pub fn parse(json: &serde_json::Value) -> Self {
        let number = |key: &str| -> u32 {
            json.get(key)
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0) as u32
        };
        Self {
            status: LongCaptureStatus::parse(
                json.get("status")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default(),
            ),
            axis: match json.get("axis").and_then(serde_json::Value::as_str) {
                Some("horizontal") => StitchAxis::Horizontal,
                _ => StitchAxis::Vertical,
            },
            width: number("width"),
            height: number("height"),
            strips: number("strips"),
            confidence: json
                .get("confidence")
                .and_then(serde_json::Value::as_i64)
                .unwrap_or(0) as i32,
            has_content: json
                .get("hasContent")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false),
            selection_editing: json
                .get("selectionEditing")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false),
            trim_start: number("trimStart"),
            trim_end: number("trimEnd"),
            preview_base64: json
                .get("previewBase64")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            preview_width: number("previewWidth"),
            preview_height: number("previewHeight"),
            error: json
                .get("error")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_owned(),
        }
    }

    /// Adopt a snapshot polled from the main process. Returns whether anything
    /// changed so the caller can skip a repaint when the host already agrees.
    pub fn adopt(&mut self, next: LongCaptureControllerState) -> bool {
        if *self == next {
            return false;
        }
        *self = next;
        true
    }
}

/// Whether a polled snapshot may replace the local controller state this frame.
/// `pointer_active` covers an in-progress DragValue drag, `keyboard_active` a
/// focused text edit, and `grace` the short window after a local action whose
/// command the main process has not necessarily processed yet.
pub fn should_adopt_polled(pointer_active: bool, keyboard_active: bool, grace: bool) -> bool {
    !pointer_active && !keyboard_active && !grace
}

/// What the host should forward to the long-capture domain.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum LongCaptureControllerAction {
    #[default]
    None,
    Close,
    ToggleCapture,
    SetAxis(StitchAxis),
    AdjustSelection,
    TrimChanged {
        start: u32,
        end: u32,
    },
    Pin,
    Save,
    FastSave,
    Copy,
}

/// Borrowed host services needed by [`render`].
pub struct LongCaptureControllerCtx<'a> {
    pub palette: &'a Palette,
    pub lang: Language,
    /// Scaled preview of the trimmed capture, decoded from the host snapshot.
    pub preview: Option<&'a TextureHandle>,
}

/// Fit the preview texture inside the preview area (CSS `object-fit: contain`):
/// preserve its aspect ratio and centre it.
pub fn preview_target_rect(area: Rect, size: Vec2) -> Rect {
    if !(size.x > 0.0 && size.y > 0.0) {
        return area;
    }
    let scale = (area.width() / size.x).min(area.height() / size.y);
    Rect::from_center_size(area.center(), size * scale)
}

/// Draw one frame of the native long-capture controller seed.
pub fn render(
    ui: &mut Ui,
    payload: &LongCaptureControllerPayload,
    state: &mut LongCaptureControllerState,
    ctx: &LongCaptureControllerCtx<'_>,
) -> LongCaptureControllerAction {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let mut action = LongCaptureControllerAction::None;
    let viewport = ui.max_rect();
    ui.painter()
        .rect_filled(viewport, CornerRadius::same(0), palette.bg);
    let card = viewport.shrink(8.0);
    if card.width() < 160.0 || card.height() < 120.0 {
        return action;
    }
    ui.painter().rect(
        card,
        CornerRadius::same(palette.radius_lg),
        palette.surface,
        Stroke::new(1.0_f32, palette.line_2),
        StrokeKind::Inside,
    );
    let mut body = ui.new_child(
        UiBuilder::new()
            .max_rect(card.shrink2(Vec2::new(12.0, 10.0)))
            .layout(Layout::top_down(Align::Min)),
    );
    body.spacing_mut().item_spacing = Vec2::new(6.0, 8.0);

    body.horizontal(|ui| {
        ui.add(
            Label::new(
                RichText::new(t(lang, "long-capture.header.title"))
                    .font(display_font(16.0))
                    .color(palette.ink),
            )
            .truncate(),
        );
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if widgets::button(
                ui,
                palette,
                t(lang, "long-capture.header.close"),
                ButtonKind::Subtle,
            )
            .clicked()
            {
                action = LongCaptureControllerAction::Close;
            }
        });
    });

    // Preview: the trimmed capture as a scaled PNG reported by the WebView engine
    // (`previewBase64` in the polled snapshot). Until the first thumbnail arrives
    // the area keeps the dimension placeholder.
    let (preview_rect, _) = body.allocate_exact_size(
        Vec2::new(body.available_width(), 110.0),
        egui::Sense::hover(),
    );
    body.painter().rect(
        preview_rect,
        CornerRadius::same(palette.radius_sm),
        palette.surface_2,
        Stroke::new(1.0_f32, palette.line_2),
        StrokeKind::Inside,
    );
    if let Some(texture) = ctx.preview {
        body.painter().with_clip_rect(preview_rect).image(
            texture.id(),
            preview_target_rect(preview_rect.shrink(1.0), texture.size_vec2()),
            Rect::from_min_max(egui::pos2(0.0, 0.0), egui::pos2(1.0, 1.0)),
            egui::Color32::WHITE,
        );
    } else {
        body.painter().text(
            preview_rect.center(),
            egui::Align2::CENTER_CENTER,
            format!("{} × {}", state.width.max(1), state.height.max(1)),
            FontId::new(14.0, FontFamily::Monospace),
            palette.ink,
        );
    }

    body.add(Label::new(
        RichText::new(t(lang, state.status.label_key()))
            .size(12.5)
            .color(palette.ink),
    ));
    let strips_text = format!("{} {}", state.strips, pick(lang, "段", "strips"));
    let confidence_text = format!("{}%", state.confidence.clamp(0, 100));
    body.add(Label::new(
        RichText::new(format!("{} · {}", strips_text, confidence_text))
            .size(11.0)
            .color(palette.muted),
    ));
    if !state.error.is_empty() {
        body.add(
            Label::new(
                RichText::new(
                    t(lang, "long-capture.status.capture-failed")
                        .replace("{detail}", state.error.trim()),
                )
                .size(11.0)
                .color(palette.danger),
            )
            .wrap_mode(egui::TextWrapMode::Wrap),
        );
    }

    body.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 4.0;
        ui.add(Label::new(
            RichText::new(t(lang, "long-capture.direction.label"))
                .size(11.0)
                .color(palette.muted),
        ));
        for axis in [StitchAxis::Vertical, StitchAxis::Horizontal] {
            let selected = state.axis == axis;
            if widgets::button(
                ui,
                palette,
                t(lang, axis.label_key()),
                if selected {
                    ButtonKind::Primary
                } else {
                    ButtonKind::Subtle
                },
            )
            .clicked()
            {
                state.axis = axis;
                action = LongCaptureControllerAction::SetAxis(axis);
            }
        }
        let adjust_label = if state.selection_editing {
            t(lang, "long-capture.selection.done")
        } else {
            t(lang, "long-capture.selection.short")
        };
        if widgets::button(ui, palette, adjust_label, ButtonKind::Subtle).clicked() {
            state.selection_editing = !state.selection_editing;
            action = LongCaptureControllerAction::AdjustSelection;
        }
    });

    let end_limit = state.trim_end;
    let start_limit = state.trim_start;
    body.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 4.0;
        ui.add(Label::new(
            RichText::new(t(lang, "long-capture.trim.before"))
                .size(11.0)
                .color(palette.muted),
        ));
        if ui
            .add(egui::DragValue::new(&mut state.trim_start).range(0..=end_limit))
            .changed()
        {
            action = LongCaptureControllerAction::TrimChanged {
                start: state.trim_start,
                end: state.trim_end,
            };
        }
        ui.add(Label::new(
            RichText::new(t(lang, "long-capture.trim.after"))
                .size(11.0)
                .color(palette.muted),
        ));
        if ui
            .add(egui::DragValue::new(&mut state.trim_end).range(start_limit..=100_000))
            .changed()
        {
            action = LongCaptureControllerAction::TrimChanged {
                start: state.trim_start,
                end: state.trim_end,
            };
        }
    });

    body.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 6.0;
        let toggle_label = if state.status == LongCaptureStatus::Capturing {
            t(lang, "long-capture.action.pause")
        } else {
            t(lang, "long-capture.action.start")
        };
        if widgets::button(ui, palette, toggle_label, ButtonKind::Primary).clicked() {
            action = LongCaptureControllerAction::ToggleCapture;
        }
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if widgets::button(
                ui,
                palette,
                t(lang, "long-capture.action.pin"),
                ButtonKind::Default,
            )
            .clicked()
            {
                action = LongCaptureControllerAction::Pin;
            }
            if widgets::button(
                ui,
                palette,
                t(lang, "long-capture.action.save"),
                ButtonKind::Default,
            )
            .clicked()
            {
                action = LongCaptureControllerAction::Save;
            }
            if widgets::button(
                ui,
                palette,
                t(lang, "long-capture.action.fast-save"),
                ButtonKind::Default,
            )
            .clicked()
            {
                action = LongCaptureControllerAction::FastSave;
            }
            if widgets::button(
                ui,
                palette,
                t(lang, "long-capture.action.copy"),
                ButtonKind::Subtle,
            )
            .clicked()
                && state.has_content
            {
                action = LongCaptureControllerAction::Copy;
            }
        });
    });

    body.add(Label::new(
        RichText::new(format!(
            "{} × {} · {}×",
            payload.selection_bounds.width, payload.selection_bounds.height, payload.scale_factor
        ))
        .size(10.5)
        .color(palette.faint),
    ));

    action
}
