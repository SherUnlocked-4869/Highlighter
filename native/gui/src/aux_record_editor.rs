//! Native recording-editor window (`--window record-editor`), first slice.
//!
//! The editor's full timeline/export UI is still in the WebView `record/editor.html`.
//! This module is the native renderer seed for it: project summary (duration /
//! resolution / fps / audio), a trim range the user can drag and an Export action.
//! It is deliberately payload-driven so the host can later feed the same
//! `editorInitPayload` shape and poll a native editor state.

use egui::{
    Align, Color32, CornerRadius, FontFamily, FontId, Label, Layout, Rect, RichText, Sense, Stroke,
    StrokeKind, Ui, UiBuilder, Vec2,
};

use crate::aux_record_control::format_elapsed;
use crate::i18n::{pick, t, Language};
use crate::theme::{display_font, Palette};
use crate::ui::widgets::{self, ButtonKind};

/// Shortest selectable trim range in milliseconds.
pub const MIN_TRIM_MS: u64 = 100;

/// Static project summary as sent by the record domain's `editorInitPayload`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RecordEditorPayload {
    pub project_id: String,
    pub name: String,
    /// `ready` or `recoverable`.
    pub recovery: String,
    pub duration_ms: u64,
    pub width: u32,
    pub height: u32,
    pub frame_rate: u32,
    pub audio_tracks: u32,
    pub audio_codec: String,
}

impl RecordEditorPayload {
    pub fn parse(json: &serde_json::Value) -> Self {
        let number = |value: Option<&serde_json::Value>| -> u64 {
            value.and_then(serde_json::Value::as_u64).unwrap_or(0)
        };
        let project = json.get("project");
        let metadata = json.get("metadata");
        let video = metadata.and_then(|value| value.get("video"));
        let audio = metadata.and_then(|value| value.get("audio"));
        let string = |value: Option<&serde_json::Value>| -> String {
            value
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_owned()
        };
        Self {
            project_id: string(project.and_then(|value| value.get("id"))),
            name: string(project.and_then(|value| value.get("name"))),
            recovery: string(json.get("recovery").and_then(|value| value.get("state"))),
            duration_ms: number(metadata.and_then(|value| value.get("durationMs"))),
            width: number(video.and_then(|value| value.get("width"))) as u32,
            height: number(video.and_then(|value| value.get("height"))) as u32,
            frame_rate: number(video.and_then(|value| value.get("frameRate"))) as u32,
            audio_tracks: number(audio.and_then(|value| value.get("tracks"))) as u32,
            audio_codec: string(audio.and_then(|value| value.get("codec"))),
        }
    }

    pub fn from_json_text(text: &str) -> Result<Self, String> {
        let json: serde_json::Value = serde_json::from_str(text)
            .map_err(|error| format!("invalid record editor payload: {error}"))?;
        if !json.is_object() {
            return Err("record editor payload must be a JSON object".to_owned());
        }
        Ok(Self::parse(&json))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TrimEdge {
    Start,
    End,
}

/// Export container choices of the editor.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ExportFormat {
    #[default]
    Mp4,
    Gif,
    Webm,
}

impl ExportFormat {
    pub fn all() -> [ExportFormat; 3] {
        [Self::Mp4, Self::Gif, Self::Webm]
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Mp4 => "mp4",
            Self::Gif => "gif",
            Self::Webm => "webm",
        }
    }
    pub fn label_key(self) -> &'static str {
        match self {
            Self::Mp4 => "recording.editor.format.mp4",
            Self::Gif => "recording.editor.format.gif",
            Self::Webm => "recording.editor.format.webm",
        }
    }
}

/// Export resolution cap choices.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ExportResolution {
    #[default]
    Source,
    P1080,
    P720,
    P480,
}

impl ExportResolution {
    pub fn all() -> [ExportResolution; 4] {
        [Self::Source, Self::P1080, Self::P720, Self::P480]
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Source => "source",
            Self::P1080 => "1080p",
            Self::P720 => "720p",
            Self::P480 => "480p",
        }
    }
    pub fn label_key(self) -> &'static str {
        match self {
            Self::Source => "recording.editor.resolution.source",
            Self::P1080 => "recording.editor.resolution.p1080",
            Self::P720 => "recording.editor.resolution.p720",
            Self::P480 => "recording.editor.resolution.p480",
        }
    }
}

/// Export quality choices.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ExportQuality {
    #[default]
    Standard,
    High,
    Ultra,
}

impl ExportQuality {
    pub fn all() -> [ExportQuality; 3] {
        [Self::Standard, Self::High, Self::Ultra]
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Standard => "standard",
            Self::High => "high",
            Self::Ultra => "ultra",
        }
    }
    pub fn label_key(self) -> &'static str {
        match self {
            Self::Standard => "recording.editor.quality.standard",
            Self::High => "recording.editor.quality.high",
            Self::Ultra => "recording.editor.quality.ultra",
        }
    }
}

/// Outcome state of the editor's export task (fed by the host's status polling).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ExportStatus {
    #[default]
    Idle,
    Queued,
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

impl ExportStatus {
    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "queued" => Self::Queued,
            "running" => Self::Running,
            "succeeded" => Self::Succeeded,
            "failed" => Self::Failed,
            "cancelled" => Self::Cancelled,
            _ => Self::Idle,
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Succeeded | Self::Failed | Self::Cancelled)
    }
}

/// Per-window editor state: the trim selection the user is editing.
#[derive(Clone, Debug, PartialEq)]
pub struct RecordEditorState {
    pub trim_start_ms: u64,
    pub trim_end_ms: u64,
    pub format: ExportFormat,
    pub resolution: ExportResolution,
    pub quality: ExportQuality,
    pub export_status: ExportStatus,
    pub export_detail: String,
    dragging: Option<TrimEdge>,
    drag_pointer_x: f32,
}

impl RecordEditorState {
    pub fn new(payload: &RecordEditorPayload) -> Self {
        Self {
            trim_start_ms: 0,
            trim_end_ms: payload.duration_ms,
            format: ExportFormat::default(),
            resolution: ExportResolution::default(),
            quality: ExportQuality::default(),
            export_status: ExportStatus::default(),
            export_detail: String::new(),
            dragging: None,
            drag_pointer_x: 0.0,
        }
    }

    pub fn duration_ms(&self) -> u64 {
        self.trim_end_ms.saturating_sub(self.trim_start_ms)
    }

    pub fn reset_range(&mut self, payload: &RecordEditorPayload) {
        self.trim_start_ms = 0;
        self.trim_end_ms = payload.duration_ms;
    }

    /// True while a trim handle is being dragged (the host delays preview refreshes).
    pub fn is_dragging(&self) -> bool {
        self.dragging.is_some()
    }
}

/// What the host should forward to the recording domain.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum RecordEditorAction {
    #[default]
    None,
    Close,
    Reload,
    Export {
        start_ms: u64,
        end_ms: u64,
        format: ExportFormat,
        resolution: ExportResolution,
        quality: ExportQuality,
    },
}

/// Borrowed host services needed by [`render`].
pub struct RecordEditorCtx<'a> {
    pub palette: &'a Palette,
    pub lang: Language,
    /// Optional still frame for the stage (fetched from `record.editor-thumbnail`).
    pub preview: Option<&'a egui::TextureHandle>,
}

fn format_time(ms: u64) -> String {
    format_elapsed(ms)
}

fn meta_line(payload: &RecordEditorPayload, lang: Language) -> String {
    let mut parts: Vec<String> = Vec::new();
    if payload.duration_ms > 0 {
        parts.push(format!(
            "{} {}",
            t(lang, "recording.editor.final-size"),
            format_time(payload.duration_ms)
        ));
    }
    if payload.width > 0 && payload.height > 0 {
        parts.push(format!("{}×{}", payload.width, payload.height));
    }
    if payload.frame_rate > 0 {
        parts.push(format!("{} fps", payload.frame_rate));
    }
    if payload.audio_tracks > 0 {
        let codec = if payload.audio_codec.is_empty() {
            String::new()
        } else {
            format!(" ({})", payload.audio_codec)
        };
        parts.push(format!(
            "{}×{}{}",
            payload.audio_tracks,
            t(lang, "record.volume.system"),
            codec
        ));
    }
    parts.join(" · ")
}

fn trim_from_x(x: f32, track: Rect, duration_ms: u64) -> u64 {
    if track.width() <= 0.0 || duration_ms == 0 {
        return 0;
    }
    let ratio = ((x - track.left()) / track.width()).clamp(0.0, 1.0);
    (ratio as f64 * duration_ms as f64).round() as u64
}

/// Draw one frame of the native record editor seed.
pub fn render(
    ui: &mut Ui,
    payload: &RecordEditorPayload,
    state: &mut RecordEditorState,
    ctx: &RecordEditorCtx<'_>,
) -> RecordEditorAction {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let mut action = RecordEditorAction::None;
    let viewport = ui.max_rect();
    ui.painter()
        .rect_filled(viewport, CornerRadius::same(0), palette.bg);
    let margin = 18.0;
    let mut body = ui.new_child(
        UiBuilder::new()
            .max_rect(viewport.shrink(margin))
            .layout(Layout::top_down(Align::Min)),
    );
    body.spacing_mut().item_spacing = Vec2::new(8.0, 12.0);

    body.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 8.0;
        ui.add(
            Label::new(
                RichText::new(t(lang, "recording.editor.title"))
                    .font(display_font(19.0))
                    .color(palette.ink),
            )
            .truncate(),
        );
        let title = if payload.name.is_empty() {
            payload.project_id.as_str()
        } else {
            payload.name.as_str()
        };
        if !title.is_empty() {
            ui.add(Label::new(RichText::new(title).size(13.0).color(palette.muted)).truncate());
        }
        if payload.recovery == "recoverable" {
            ui.add(
                Label::new(
                    RichText::new(t(lang, "recording.editor.save.conflict"))
                        .size(11.0)
                        .color(palette.warn),
                )
                .truncate(),
            );
        }
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if widgets::button(
                ui,
                palette,
                t(lang, "recording.editor.window-close"),
                ButtonKind::Subtle,
            )
            .clicked()
            {
                action = RecordEditorAction::Close;
            }
            if widgets::button(
                ui,
                palette,
                pick(lang, "重新载入", "Reload"),
                ButtonKind::Subtle,
            )
            .clicked()
            {
                action = RecordEditorAction::Reload;
            }
        });
    });

    let meta = meta_line(payload, lang);
    if !meta.is_empty() {
        body.add(Label::new(
            RichText::new(meta).size(12.0).color(palette.muted),
        ));
    }

    // Stage placeholder: video playback stays in the WebView editor for now.
    let stage_height = (body.available_height() - 245.0).max(120.0);
    let (stage_rect, _) = body.allocate_exact_size(
        Vec2::new(body.available_width(), stage_height),
        Sense::hover(),
    );
    body.painter().rect(
        stage_rect,
        CornerRadius::same(palette.radius_lg),
        palette.surface,
        Stroke::new(1.0_f32, palette.line_2),
        StrokeKind::Inside,
    );
    let mut drawn_preview = false;
    if let Some(preview) = ctx.preview {
        let size = preview.size_vec2();
        if size.x > 0.0 && size.y > 0.0 {
            let scale = (stage_rect.width() / size.x).min(stage_rect.height() / size.y);
            let fitted = Rect::from_center_size(stage_rect.center(), size * scale);
            body.painter().image(
                preview.id(),
                fitted,
                Rect::from_min_max(egui::pos2(0.0, 0.0), egui::pos2(1.0, 1.0)),
                Color32::WHITE,
            );
            drawn_preview = true;
        }
    }
    if !drawn_preview {
        let stage_center = stage_rect.center();
        body.painter().text(
            stage_center,
            egui::Align2::CENTER_CENTER,
            format!(
                "{} · {}",
                format_time(state.trim_start_ms),
                format_time(state.trim_end_ms)
            ),
            FontId::new(18.0, FontFamily::Monospace),
            palette.ink,
        );
    }

    let duration = payload.duration_ms.max(1);
    let track_height = 34.0;
    let (track, track_response) = body.allocate_exact_size(
        Vec2::new(body.available_width(), track_height),
        Sense::click_and_drag(),
    );
    body.painter().rect(
        track,
        CornerRadius::same(palette.radius_sm),
        palette.surface_3,
        Stroke::new(1.0_f32, palette.line_2),
        StrokeKind::Inside,
    );
    let start_x = track.left() + track.width() * (state.trim_start_ms as f32 / duration as f32);
    let end_x = track.left() + track.width() * (state.trim_end_ms as f32 / duration as f32);
    let selection = Rect::from_min_max(
        egui::pos2(start_x, track.top()),
        egui::pos2(end_x.max(start_x + 2.0), track.bottom()),
    );
    body.painter()
        .rect_filled(selection, CornerRadius::same(2), palette.primary_soft);
    for (x, color) in [(start_x, palette.primary), (end_x, palette.primary)] {
        let handle = Rect::from_center_size(
            egui::pos2(x, track.center().y),
            Vec2::new(4.0, track_height),
        );
        body.painter()
            .rect_filled(handle, CornerRadius::same(2), color);
    }

    if track_response.drag_started() {
        let press = body
            .ctx()
            .input(|input| input.pointer.press_origin())
            .or(track_response.interact_pointer_pos());
        if let Some(origin) = press {
            let d_start = (origin.x - start_x).abs();
            let d_end = (origin.x - end_x).abs();
            state.dragging = if d_start <= 12.0 && d_start <= d_end {
                Some(TrimEdge::Start)
            } else if d_end <= 12.0 {
                Some(TrimEdge::End)
            } else {
                None
            };
            state.drag_pointer_x = origin.x;
        }
    }
    if track_response.dragged() {
        if let (Some(edge), Some(pointer)) = (state.dragging, track_response.interact_pointer_pos())
        {
            state.drag_pointer_x = pointer.x;
            let value = trim_from_x(pointer.x, track, duration);
            match edge {
                TrimEdge::Start => {
                    state.trim_start_ms = value.min(state.trim_end_ms.saturating_sub(MIN_TRIM_MS));
                }
                TrimEdge::End => {
                    state.trim_end_ms =
                        value.max((state.trim_start_ms + MIN_TRIM_MS).min(duration));
                }
            }
        }
    }
    if track_response.drag_stopped() {
        state.dragging = None;
    }

    let selection_text = format!(
        "{} – {} · {}",
        format_time(state.trim_start_ms),
        format_time(state.trim_end_ms),
        format_time(state.duration_ms())
    );
    body.add(Label::new(
        RichText::new(selection_text).size(12.0).color(palette.ink),
    ));
    body.add(
        Label::new(
            RichText::new(t(lang, "recording.editor.hint"))
                .size(11.0)
                .color(palette.muted),
        )
        .wrap_mode(egui::TextWrapMode::Wrap),
    );

    body.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing.x = 4.0;
        ui.add(Label::new(
            RichText::new(t(lang, "recording.editor.format"))
                .size(11.0)
                .color(palette.muted),
        ));
        for format in ExportFormat::all() {
            let selected = state.format == format;
            if widgets::button(
                ui,
                palette,
                t(lang, format.label_key()),
                if selected {
                    ButtonKind::Primary
                } else {
                    ButtonKind::Subtle
                },
            )
            .clicked()
            {
                state.format = format;
            }
        }
        ui.add_space(8.0);
        ui.add(Label::new(
            RichText::new(t(lang, "recording.editor.resolution"))
                .size(11.0)
                .color(palette.muted),
        ));
        for resolution in ExportResolution::all() {
            let selected = state.resolution == resolution;
            if widgets::button(
                ui,
                palette,
                t(lang, resolution.label_key()),
                if selected {
                    ButtonKind::Primary
                } else {
                    ButtonKind::Subtle
                },
            )
            .clicked()
            {
                state.resolution = resolution;
            }
        }
        ui.add_space(8.0);
        ui.add(Label::new(
            RichText::new(t(lang, "recording.editor.quality"))
                .size(11.0)
                .color(palette.muted),
        ));
        for quality in ExportQuality::all() {
            let selected = state.quality == quality;
            if widgets::button(
                ui,
                palette,
                t(lang, quality.label_key()),
                if selected {
                    ButtonKind::Primary
                } else {
                    ButtonKind::Subtle
                },
            )
            .clicked()
            {
                state.quality = quality;
            }
        }
    });

    if state.export_status != ExportStatus::Idle {
        let (message, color) = match state.export_status {
            ExportStatus::Queued => (
                pick(lang, "导出排队中…", "Queued for export…").to_owned(),
                palette.muted,
            ),
            ExportStatus::Running => (
                pick(lang, "正在导出…", "Exporting…").to_owned(),
                palette.primary,
            ),
            ExportStatus::Succeeded => (
                format!(
                    "{} {}",
                    pick(lang, "导出完成", "Export finished"),
                    state.export_detail
                ),
                palette.ok,
            ),
            ExportStatus::Failed => (
                format!(
                    "{} {}",
                    pick(lang, "导出失败", "Export failed"),
                    state.export_detail
                ),
                palette.danger,
            ),
            ExportStatus::Cancelled => (
                pick(lang, "导出已取消", "Export cancelled").to_owned(),
                palette.muted,
            ),
            ExportStatus::Idle => (String::new(), palette.muted),
        };
        body.add(Label::new(RichText::new(message).size(11.5).color(color)).truncate());
    }

    body.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 8.0;
        if widgets::button(
            ui,
            palette,
            t(lang, "recording.editor.timeline.full-range"),
            ButtonKind::Subtle,
        )
        .clicked()
        {
            state.reset_range(payload);
        }
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            let export = widgets::button(
                ui,
                palette,
                t(lang, "recording.editor.export"),
                ButtonKind::Primary,
            );
            if export.clicked() && state.trim_end_ms > state.trim_start_ms {
                action = RecordEditorAction::Export {
                    start_ms: state.trim_start_ms,
                    end_ms: state.trim_end_ms,
                    format: state.format,
                    resolution: state.resolution,
                    quality: state.quality,
                };
            }
        });
    });

    action
}

/// Minimal standard-base64 decoder for the editor's preview frame payload.
pub fn decode_base64(text: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let mut buffer = 0u32;
    let mut bits = 0u32;
    for &byte in text.as_bytes() {
        if matches!(byte, b'=' | b'\n' | b'\r' | b' ') {
            continue;
        }
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        buffer = (buffer << 6) | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buffer >> bits) & 0xff) as u8);
        }
    }
    Some(out)
}
