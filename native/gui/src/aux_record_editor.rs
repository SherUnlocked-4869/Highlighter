//! Native recording-editor window (`--window record-editor`), first slice.
//!
//! The editor's full timeline/export UI is still in the WebView `record/editor.html`.
//! This module is the native renderer for it: project summary (duration /
//! resolution / fps / audio), a trim range the user can drag, a playhead with
//! frame stepping and still-frame playback (driven by egui repaint timing), an
//! Export action, and an escape hatch to the full WebView editor. It is
//! deliberately payload-driven so the host can later feed the same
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

/// Delay after the last trim change before the native editor autosaves its draft
/// (the WebView editor's `SAVE_DEBOUNCE_MS`).
pub const DRAFT_SAVE_DEBOUNCE_MS: u64 = 400;

/// Frame rate used for frame stepping when the payload has no measured value.
pub const DEFAULT_FRAME_RATE: u32 = 30;

/// GIF long-edge choices offered by the WebView export panel.
pub const GIF_EDGE_CHOICES: [u32; 4] = [1280, 960, 640, 480];
/// GIF frame-rate choices offered by the WebView export panel.
pub const GIF_FPS_CHOICES: [u32; 3] = [10, 15, 20];
/// Default GIF frame rate (the WebView's selected default).
pub const DEFAULT_GIF_FPS: u32 = 15;
/// Default GIF long edge.
pub const DEFAULT_GIF_EDGE: u32 = 1280;
/// The GIF budget from shared/recording-export-options.js (60 s / 1200 frames).
pub const GIF_MAX_DURATION_MS: u64 = 60_000;
pub const GIF_MAX_FRAMES: u64 = 1200;

/// One frame at the payload frame rate in milliseconds (30 fps fallback).
pub fn frame_step_ms(payload: &RecordEditorPayload) -> u64 {
    let fps = if payload.frame_rate > 0 {
        payload.frame_rate
    } else {
        DEFAULT_FRAME_RATE
    };
    ((1000.0 / f64::from(fps)).round() as u64).max(1)
}

/// One kept segment of the edited timeline (mirrors `project.edit.keepRanges[]`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KeepRange {
    pub id: String,
    pub start_ms: u64,
    pub end_ms: u64,
}

impl KeepRange {
    pub fn new(id: impl Into<String>, start_ms: u64, end_ms: u64) -> Self {
        Self {
            id: id.into(),
            start_ms,
            end_ms,
        }
    }
}

/// Maximum source-time zoom segments the shared demo normaliser accepts
/// (`ZOOM_LIMITS.maxSegments` in shared/recording-demo.js).
pub const MAX_ZOOM_SEGMENTS: usize = 8;
/// Shortest legal zoom span (`ZOOM_LIMITS.minDurationMs`).
pub const MIN_ZOOM_DURATION_MS: u64 = 600;
/// Span of a zoom added at the playhead (the WebView's `addZoomAt` uses 1.2 s).
pub const ZOOM_ADD_DURATION_MS: u64 = 1200;
/// Range the shared normaliser clamps a zoom scale into.
pub const ZOOM_SCALE_MIN: f64 = 1.25;
pub const ZOOM_SCALE_MAX: f64 = 3.0;
/// Defaults applied to a zoom created at the playhead.
pub const ZOOM_DEFAULT_SCALE: f64 = 2.0;
pub const ZOOM_DEFAULT_FOCUS: f64 = 0.5;
pub const ZOOM_EASING_EASE_IN_OUT: &str = "ease-in-out";
pub const ZOOM_EASING_LINEAR: &str = "linear";

/// One source-time zoom segment (mirrors `project.edit.zoomSegments[]`, normalised
/// by `normalizeZoomSegments` in shared/recording-demo.js).
#[derive(Clone, Debug, PartialEq)]
pub struct ZoomSegment {
    pub id: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub scale: f64,
    pub focus_x: f64,
    pub focus_y: f64,
    pub easing: String,
}

impl ZoomSegment {
    pub fn new(id: impl Into<String>, start_ms: u64, end_ms: u64, scale: f64) -> Self {
        Self {
            id: id.into(),
            start_ms,
            end_ms,
            scale,
            focus_x: ZOOM_DEFAULT_FOCUS,
            focus_y: ZOOM_DEFAULT_FOCUS,
            easing: ZOOM_EASING_EASE_IN_OUT.to_owned(),
        }
    }
}

// Every ZoomSegment built by the parser or `add_zoom_at_cursor` carries a finite scale
// clamped to ZOOM_SCALE_MIN..=ZOOM_SCALE_MAX, so equality stays reflexive like the
// WebView normaliser's canonical output.
impl Eq for ZoomSegment {}

/// Maximum kept segments the export normaliser accepts (`MAX_SEGMENTS`).
pub const MAX_KEEP_RANGES: usize = 20;

/// Maximum snapshot count in the timeline undo/redo stacks (mirrors the WebView
/// trim controller's `HISTORY_LIMIT`).
pub const HISTORY_LIMIT: usize = 50;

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
    /// `project.edit.revision` from the editor init payload; 0 when the payload has none.
    pub edit_revision: u64,
    /// Every `project.edit.keepRanges` entry, normalised (sorted, non-overlapping,
    /// legal entries only). Empty means the whole source.
    pub keep_ranges: Vec<KeepRange>,
    /// Every `project.edit.zoomSegments` entry, normalised like
    /// shared/recording-demo.js (source time, max 8, non-overlapping).
    pub zoom_segments: Vec<ZoomSegment>,
    /// `recovery.errorCode` from the editor init payload; selects the recovery copy.
    pub recovery_error_code: String,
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
        let edit = project.and_then(|value| value.get("edit"));
        let duration_ms = number(metadata.and_then(|value| value.get("durationMs")));
        let keep_ranges =
            parse_keep_ranges(edit.and_then(|value| value.get("keepRanges")), duration_ms);
        let zoom_segments = parse_zoom_segments(edit.and_then(|value| value.get("zoomSegments")));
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
            duration_ms,
            width: number(video.and_then(|value| value.get("width"))) as u32,
            height: number(video.and_then(|value| value.get("height"))) as u32,
            frame_rate: number(video.and_then(|value| value.get("frameRate"))) as u32,
            audio_tracks: number(audio.and_then(|value| value.get("tracks"))) as u32,
            audio_codec: string(audio.and_then(|value| value.get("codec"))),
            edit_revision: number(edit.and_then(|value| value.get("revision"))),
            keep_ranges,
            zoom_segments,
            recovery_error_code: string(
                json.get("recovery")
                    .and_then(|value| value.get("errorCode")),
            ),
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

    /// The kept ranges the editor opens with. An untouched project
    /// (`keepRanges: []`) falls back to one range covering the whole source.
    pub fn initial_keep_ranges(&self) -> Vec<KeepRange> {
        if self.keep_ranges.is_empty() {
            vec![KeepRange::new("keep-1", 0, self.duration_ms)]
        } else {
            self.keep_ranges.clone()
        }
    }

    /// First range of the initial edit (kept for single-range callers).
    pub fn initial_trim_range(&self) -> (u64, u64) {
        match self.keep_ranges.first() {
            Some(range) => (range.start_ms, range.end_ms),
            None => (0, self.duration_ms),
        }
    }
}

/// Conservative `keepRanges` normaliser (mirrors `normalizeKeepRanges` in
/// `shared/recording-project-schema.js`): drop entries that are not provably legal,
/// default their id, then sort and drop overlapping entries.
fn parse_keep_ranges(value: Option<&serde_json::Value>, duration_ms: u64) -> Vec<KeepRange> {
    let Some(entries) = value.and_then(serde_json::Value::as_array) else {
        return Vec::new();
    };
    let mut ranges: Vec<KeepRange> = Vec::new();
    for entry in entries {
        let start_ms = entry
            .get("startMs")
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(0);
        let end_ms = entry
            .get("endMs")
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(0);
        if !(start_ms < end_ms) {
            continue;
        }
        if duration_ms > 0 && end_ms > duration_ms {
            continue;
        }
        let raw_id = entry
            .get("id")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        let id: String = if raw_id.is_empty() {
            format!("keep-{}", ranges.len() + 1)
        } else {
            raw_id.chars().take(64).collect()
        };
        ranges.push(KeepRange {
            id,
            start_ms,
            end_ms,
        });
    }
    ranges.sort_by_key(|range| (range.start_ms, range.end_ms));
    let mut kept: Vec<KeepRange> = Vec::with_capacity(ranges.len());
    for range in ranges {
        if kept
            .last()
            .is_some_and(|previous| range.start_ms < previous.end_ms)
        {
            continue;
        }
        kept.push(range);
    }
    kept
}

/// Mirrors `finiteNumber` in shared/recording-demo.js: numeric strings and
/// JSON null/booleans coerce like `Number(value)`; anything else is not finite.
fn zoom_finite_number(value: Option<&serde_json::Value>) -> Option<f64> {
    match value? {
        serde_json::Value::Number(number) => number.as_f64().filter(|value| value.is_finite()),
        serde_json::Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                Some(0.0)
            } else {
                trimmed
                    .parse::<f64>()
                    .ok()
                    .filter(|value| value.is_finite())
            }
        }
        serde_json::Value::Bool(flag) => Some(if *flag { 1.0 } else { 0.0 }),
        serde_json::Value::Null => Some(0.0),
        _ => None,
    }
}

fn zoom_text(value: Option<&serde_json::Value>) -> String {
    let Some(text) = value.and_then(serde_json::Value::as_str) else {
        return String::new();
    };
    text.chars()
        .filter(|character| !character.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(64)
        .collect()
}

fn zoom_round3(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

/// Conservative `zoomSegments` normaliser (mirrors `normalizeZoomSegments` in
/// shared/recording-demo.js): drop entries that are not provably legal, clamp the
/// display parameters, sort, drop overlapping segments, cap at 8 and default ids.
fn normalize_zoom_list(mut candidates: Vec<ZoomSegment>) -> Vec<ZoomSegment> {
    candidates.sort_by(|left, right| {
        left.start_ms
            .cmp(&right.start_ms)
            .then(left.end_ms.cmp(&right.end_ms))
    });
    let mut result: Vec<ZoomSegment> = Vec::new();
    for candidate in candidates {
        if result
            .last()
            .is_some_and(|previous| candidate.start_ms < previous.end_ms)
        {
            continue;
        }
        result.push(candidate);
        if result.len() >= MAX_ZOOM_SEGMENTS {
            break;
        }
    }
    for (index, segment) in result.iter_mut().enumerate() {
        if segment.id.is_empty() {
            segment.id = format!("zoom-{}", index + 1);
        }
    }
    result
}

fn parse_zoom_segments(value: Option<&serde_json::Value>) -> Vec<ZoomSegment> {
    let Some(entries) = value.and_then(serde_json::Value::as_array) else {
        return Vec::new();
    };
    let mut candidates: Vec<ZoomSegment> = Vec::new();
    for entry in entries.iter().take(64) {
        if !entry.is_object() {
            continue;
        }
        let Some(start) = zoom_finite_number(entry.get("startMs")) else {
            continue;
        };
        let Some(end) = zoom_finite_number(entry.get("endMs")) else {
            continue;
        };
        let start_ms = start.round().max(0.0) as u64;
        let end_ms = end.round().max(0.0) as u64;
        if end_ms <= start_ms || end_ms - start_ms < MIN_ZOOM_DURATION_MS {
            continue;
        }
        let scale = zoom_finite_number(entry.get("scale"))
            .unwrap_or(ZOOM_DEFAULT_SCALE)
            .clamp(ZOOM_SCALE_MIN, ZOOM_SCALE_MAX);
        let focus_x = zoom_round3(
            zoom_finite_number(entry.get("focusX"))
                .unwrap_or(ZOOM_DEFAULT_FOCUS)
                .clamp(0.0, 1.0),
        );
        let focus_y = zoom_round3(
            zoom_finite_number(entry.get("focusY"))
                .unwrap_or(ZOOM_DEFAULT_FOCUS)
                .clamp(0.0, 1.0),
        );
        let easing = match entry.get("easing").and_then(serde_json::Value::as_str) {
            Some("linear") => ZOOM_EASING_LINEAR,
            _ => ZOOM_EASING_EASE_IN_OUT,
        }
        .to_owned();
        candidates.push(ZoomSegment {
            id: zoom_text(entry.get("id")),
            start_ms,
            end_ms,
            scale,
            focus_x,
            focus_y,
            easing,
        });
    }
    normalize_zoom_list(candidates)
}

/// JSON array for the host bridge's `zoomSegments` field (the source-time
/// `project.edit.zoomSegments[]` shape shared with the WebView editor).
pub fn zoom_segments_json(segments: &[ZoomSegment]) -> Vec<serde_json::Value> {
    segments
        .iter()
        .map(|zoom| {
            serde_json::json!({
                "id": zoom.id,
                "startMs": zoom.start_ms,
                "endMs": zoom.end_ms,
                "scale": zoom.scale,
                "focusX": zoom.focus_x,
                "focusY": zoom.focus_y,
                "easing": zoom.easing,
            })
        })
        .collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TrimEdge {
    Start,
    End,
}

/// What a timeline drag is moving: one segment boundary, or both sides of an adjacent cut.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DragTarget {
    Handle { index: usize, edge: TrimEdge },
    Junction { right: usize },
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

/// Video export frame-rate choice (the WebView `export-fps` select).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ExportFps {
    #[default]
    Source,
    Fps30,
    Fps60,
}

impl ExportFps {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Source => "source",
            Self::Fps30 => "30",
            Self::Fps60 => "60",
        }
    }
    /// The WebView's `fpsLabels`: source comes from the locale table, 30/60 are literal.
    pub fn label(self, lang: Language) -> String {
        match self {
            Self::Source => t(lang, "recording.editor.fps.source").to_owned(),
            Self::Fps30 => "30 FPS".to_owned(),
            Self::Fps60 => "60 FPS".to_owned(),
        }
    }
}

/// The frame-rate options the WebView offers for a source rate: source always, then
/// 30/60 only when the source can actually supply that rate (unknown source: source only).
pub fn available_export_fps(source_frame_rate: u32) -> Vec<ExportFps> {
    if source_frame_rate == 0 {
        return vec![ExportFps::Source];
    }
    let mut options = vec![ExportFps::Source];
    if source_frame_rate >= 30 {
        options.push(ExportFps::Fps30);
    }
    if source_frame_rate >= 60 {
        options.push(ExportFps::Fps60);
    }
    options
}

/// Estimated frame count for a GIF export at `fps` (ceil, at least 1).
pub fn gif_frames(duration_ms: u64, fps: u32) -> u64 {
    if duration_ms == 0 {
        return 0;
    }
    let rate = u64::from(fps.max(1));
    duration_ms.saturating_mul(rate).div_ceil(1000).max(1)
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
    Cancelling,
}

impl ExportStatus {
    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "queued" => Self::Queued,
            "running" => Self::Running,
            "succeeded" => Self::Succeeded,
            "failed" => Self::Failed,
            "cancelled" => Self::Cancelled,
            "cancelling" => Self::Cancelling,
            _ => Self::Idle,
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Succeeded | Self::Failed | Self::Cancelled)
    }
}

/// Autosave status of the native trim draft (`record.editor-save-draft`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum DraftStatus {
    #[default]
    Idle,
    Dirty,
    Saving,
    Saved,
    Conflict,
    Failed,
}

/// Outcome of the recovery banner's salvage action (`record.editor-salvage`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SalvageStatus {
    #[default]
    Idle,
    Running,
    Cancelling,
    Done,
    Reused,
    Cancelled,
    DiskFull,
    NoPlayable,
    Unavailable,
    Failed,
    CancelFailed,
}

/// Per-window editor state: the trim selection the user is editing.
#[derive(Clone, Debug, PartialEq)]
pub struct RecordEditorState {
    /// Every kept segment (canonical edit state), sorted and non-overlapping; never empty.
    pub keep_ranges: Vec<KeepRange>,
    /// Index into `keep_ranges` of the segment whose handles are active.
    pub active_range: usize,
    /// Source-time zoom segments loaded from `project.edit.zoomSegments` (the
    /// demo camera plan the export forwards as `request.demo.zooms`).
    pub zoom_segments: Vec<ZoomSegment>,
    pub format: ExportFormat,
    pub resolution: ExportResolution,
    pub quality: ExportQuality,
    /// Video export frame-rate cap (MP4/WebM); GIF uses `gif_fps`.
    pub video_fps: ExportFps,
    /// GIF long edge cap chosen in the export options.
    pub gif_edge: u32,
    /// GIF frame rate chosen in the export options.
    pub gif_fps: u32,
    /// Recovery banner salvage status (recoverable projects only).
    pub salvage_status: SalvageStatus,
    /// Seconds recovered by the last successful salvage (for the done copy).
    pub salvage_seconds: u64,
    pub export_status: ExportStatus,
    pub export_detail: String,
    /// Percent (0–100) from the last export-status poll, when the task reports one.
    pub export_progress: Option<u8>,
    /// Set while a `record.editor-cancel-export` request is in flight.
    pub export_cancel_pending: bool,
    /// Last cancel failure code (e.g. `publish-in-progress`); empty when there is none.
    pub export_cancel_error: String,
    /// `project.edit.revision` at init, then the revision returned by a successful draft save.
    pub revision: u64,
    /// Small autosave status line state for the trim draft.
    pub draft_status: DraftStatus,
    /// Last draft save error code (e.g. `revision-conflict`); empty when there is none.
    pub draft_error: String,
    /// Set while the window must stay open until the queued draft save lands.
    pub close_after_save: bool,
    /// A Back / Rerecord / Open-in-web-editor click while the draft was dirty: the click
    /// queues an immediate save and the render returns this action once the reply lands.
    pub pending_after_save: Option<RecordEditorAction>,
    /// Playhead in source time; independent of `trim_start_ms`.
    pub cursor_ms: u64,
    /// True while the still-frame playback clock is running.
    pub playing: bool,
    /// Set when the host could not hand the window over to the WebView editor.
    pub webview_error: String,
    /// Inline project-name editor opened from the header Rename button.
    pub rename_active: bool,
    pub rename_draft: String,
    pub rename_pending: bool,
    /// Last rename error code (e.g. `invalid-name`); empty when there is none.
    pub rename_error: String,
    /// Last `record.editor-reveal` failure; empty when there is none.
    pub reveal_error: String,
    /// Last record-again / back-to-recordings bridge failure code; empty when there is none.
    pub action_error: String,
    play_clock_s: Option<f64>,
    dragging: Option<DragTarget>,
    drag_pointer_x: f32,
    draft_dirty_since_s: Option<f64>,
    saved_ranges: Vec<KeepRange>,
    inflight_ranges: Option<Vec<KeepRange>>,
    saved_zooms: Vec<ZoomSegment>,
    inflight_zooms: Option<Vec<ZoomSegment>>,
    /// Kept-range snapshots before each edit (bounded by HISTORY_LIMIT).
    undo_stack: Vec<Vec<KeepRange>>,
    redo_stack: Vec<Vec<KeepRange>>,
    /// Snapshot taken at the start of a boundary drag; committed as ONE undo step
    /// when the drag ends (mirrors the WebView trim controller's beginEdit/commitEdit).
    edit_snapshot: Option<Vec<KeepRange>>,
}

impl RecordEditorState {
    pub fn new(payload: &RecordEditorPayload) -> Self {
        let keep_ranges = payload.initial_keep_ranges();
        let saved_ranges = keep_ranges.clone();
        let zoom_segments = payload.zoom_segments.clone();
        let saved_zooms = zoom_segments.clone();
        Self {
            keep_ranges,
            active_range: 0,
            zoom_segments,
            format: ExportFormat::default(),
            resolution: ExportResolution::default(),
            quality: ExportQuality::default(),
            video_fps: ExportFps::default(),
            gif_edge: DEFAULT_GIF_EDGE,
            gif_fps: DEFAULT_GIF_FPS,
            salvage_status: SalvageStatus::default(),
            salvage_seconds: 0,
            export_status: ExportStatus::default(),
            export_detail: String::new(),
            export_progress: None,
            export_cancel_pending: false,
            export_cancel_error: String::new(),
            revision: payload.edit_revision.max(1),
            draft_status: DraftStatus::Idle,
            draft_error: String::new(),
            close_after_save: false,
            pending_after_save: None,
            cursor_ms: 0,
            playing: false,
            webview_error: String::new(),
            rename_active: false,
            rename_draft: String::new(),
            rename_pending: false,
            rename_error: String::new(),
            reveal_error: String::new(),
            action_error: String::new(),
            play_clock_s: None,
            dragging: None,
            drag_pointer_x: 0.0,
            draft_dirty_since_s: None,
            saved_ranges,
            inflight_ranges: None,
            saved_zooms,
            inflight_zooms: None,
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
            edit_snapshot: None,
        }
    }

    /// Total kept duration (the sum of every keep range), used for GIF budgeting.
    pub fn duration_ms(&self) -> u64 {
        self.keep_ranges
            .iter()
            .map(|range| range.end_ms.saturating_sub(range.start_ms))
            .sum()
    }

    pub fn selected_range(&self) -> &KeepRange {
        &self.keep_ranges[self
            .active_range
            .min(self.keep_ranges.len().saturating_sub(1))]
    }

    pub fn trim_start_ms(&self) -> u64 {
        self.selected_range().start_ms
    }

    pub fn trim_end_ms(&self) -> u64 {
        self.selected_range().end_ms
    }

    /// Index of the kept segment containing `ms` (half-open, like keepRanges).
    pub fn range_index_at(&self, ms: u64) -> Option<usize> {
        self.keep_ranges
            .iter()
            .position(|range| ms >= range.start_ms && ms < range.end_ms)
    }

    /// Select a segment (clamped to the list).
    pub fn select_range(&mut self, index: usize) {
        if self.keep_ranges.is_empty() {
            return;
        }
        self.active_range = index.min(self.keep_ranges.len() - 1);
    }

    /// Replace the active segment's bounds (state setup for tests and host replays).
    pub fn set_trim_range(&mut self, start_ms: u64, end_ms: u64) {
        if let Some(range) = self.keep_ranges.get_mut(self.active_range) {
            range.start_ms = start_ms;
            range.end_ms = end_ms;
        }
    }

    /// Move one boundary of segment `index` to `target_ms`, clamped by its neighbours
    /// and the 100 ms minimum (mirrors record/editor-timeline.js moveBoundary).
    pub fn move_boundary(
        &mut self,
        payload: &RecordEditorPayload,
        index: usize,
        edge: TrimEdge,
        target_ms: u64,
    ) {
        let Some(segment) = self.keep_ranges.get(index).cloned() else {
            return;
        };
        let before = self.snapshot_for_edit();
        if edge == TrimEdge::Start {
            let minimum = if index > 0 {
                self.keep_ranges[index - 1].end_ms
            } else {
                0
            };
            let maximum = segment.end_ms.saturating_sub(MIN_TRIM_MS).max(minimum);
            self.keep_ranges[index].start_ms = target_ms.clamp(minimum, maximum);
        } else {
            let minimum = segment.start_ms.saturating_add(MIN_TRIM_MS);
            let maximum = if index + 1 < self.keep_ranges.len() {
                self.keep_ranges[index + 1].start_ms
            } else {
                payload.duration_ms
            }
            .max(minimum);
            self.keep_ranges[index].end_ms = target_ms.clamp(minimum, maximum);
        }
        self.finish_edit_snapshot(before);
    }

    /// A single (non-gesture) boundary move records its own undo step; a drag keeps
    /// the once-per-gesture snapshot taken by `begin_edit` instead.
    fn snapshot_for_edit(&self) -> Option<Vec<KeepRange>> {
        if self.edit_snapshot.is_some() {
            None
        } else {
            Some(self.keep_ranges.clone())
        }
    }

    fn finish_edit_snapshot(&mut self, before: Option<Vec<KeepRange>>) {
        if let Some(before) = before {
            self.push_undo(before);
        }
    }

    /// Push one kept-range snapshot on the undo stack (no-op when nothing changed).
    fn push_undo(&mut self, before: Vec<KeepRange>) {
        if before == self.keep_ranges {
            return;
        }
        self.undo_stack.push(before);
        if self.undo_stack.len() > HISTORY_LIMIT {
            self.undo_stack.remove(0);
        }
        self.redo_stack.clear();
    }

    /// True when a kept-range snapshot is waiting on the undo stack.
    pub fn can_undo(&self) -> bool {
        !self.undo_stack.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo_stack.is_empty()
    }

    /// Begin a multi-step timeline gesture (a boundary drag): every move until
    /// `commit_edit` belongs to one undo step.
    pub fn begin_edit(&mut self) {
        if self.edit_snapshot.is_none() {
            self.edit_snapshot = Some(self.keep_ranges.clone());
        }
    }

    /// Finish the gesture; pushes the snapshot when the ranges actually changed.
    pub fn commit_edit(&mut self) -> bool {
        let Some(before) = self.edit_snapshot.take() else {
            return false;
        };
        if before == self.keep_ranges {
            return false;
        }
        self.undo_stack.push(before);
        if self.undo_stack.len() > HISTORY_LIMIT {
            self.undo_stack.remove(0);
        }
        self.redo_stack.clear();
        true
    }

    /// Undo the newest kept-range edit (Ctrl+Z / the Undo button). The caller
    /// marks the draft dirty so the normal autosave debounce persists it.
    pub fn undo(&mut self) -> bool {
        let Some(previous) = self.undo_stack.pop() else {
            return false;
        };
        self.redo_stack.push(self.keep_ranges.clone());
        self.keep_ranges = previous;
        self.clamp_active_range();
        self.stop_playback();
        true
    }

    /// Re-apply the newest undone kept-range snapshot (Ctrl+Y / Ctrl+Shift+Z).
    pub fn redo(&mut self) -> bool {
        let Some(next) = self.redo_stack.pop() else {
            return false;
        };
        self.undo_stack.push(self.keep_ranges.clone());
        self.keep_ranges = next;
        self.clamp_active_range();
        self.stop_playback();
        true
    }

    fn clamp_active_range(&mut self) {
        self.active_range = self
            .active_range
            .min(self.keep_ranges.len().saturating_sub(1));
    }

    /// When the boundary at `(index, edge)` meets the neighbouring segment exactly (a
    /// cut created by split), dragging it moves both sides together (moveJunction).
    pub fn junction_at(&self, index: usize, edge: TrimEdge) -> Option<usize> {
        match edge {
            TrimEdge::Start
                if index > 0
                    && self.keep_ranges[index - 1].end_ms == self.keep_ranges[index].start_ms =>
            {
                Some(index)
            }
            TrimEdge::End
                if index + 1 < self.keep_ranges.len()
                    && self.keep_ranges[index].end_ms == self.keep_ranges[index + 1].start_ms =>
            {
                Some(index + 1)
            }
            _ => None,
        }
    }

    /// Drag the boundary between two adjacent segments (mirrors moveJunction).
    pub fn move_junction(
        &mut self,
        _payload: &RecordEditorPayload,
        right: usize,
        target_ms: u64,
    ) -> bool {
        if right == 0 || right >= self.keep_ranges.len() {
            return false;
        }
        if self.keep_ranges[right - 1].end_ms != self.keep_ranges[right].start_ms {
            return false;
        }
        let minimum = self.keep_ranges[right - 1].start_ms + MIN_TRIM_MS;
        let maximum = self.keep_ranges[right]
            .end_ms
            .saturating_sub(MIN_TRIM_MS)
            .max(minimum);
        let before = self.snapshot_for_edit();
        let split_ms = target_ms.clamp(minimum, maximum);
        self.keep_ranges[right - 1].end_ms = split_ms;
        self.keep_ranges[right].start_ms = split_ms;
        self.finish_edit_snapshot(before);
        true
    }

    fn next_keep_id(&self) -> String {
        for candidate in 1..=(self.keep_ranges.len() + 1) {
            let id = format!("keep-{candidate}");
            if !self.keep_ranges.iter().any(|range| range.id == id) {
                return id;
            }
        }
        format!("keep-{}", self.keep_ranges.len() + 1)
    }

    /// True when the playhead sits strictly inside a kept segment with at least
    /// MIN_TRIM_MS on both sides and the edit is below the 20-segment export limit.
    pub fn can_split_at_cursor(&self) -> bool {
        self.keep_ranges.len() < MAX_KEEP_RANGES
            && self.range_index_at(self.cursor_ms).is_some_and(|index| {
                let range = &self.keep_ranges[index];
                self.cursor_ms >= range.start_ms + MIN_TRIM_MS
                    && range.end_ms >= self.cursor_ms + MIN_TRIM_MS
            })
    }

    /// Split the segment under the playhead into two adjacent ranges (mirrors splitAt).
    pub fn split_at_cursor(&mut self) -> bool {
        if !self.can_split_at_cursor() {
            return false;
        }
        let Some(index) = self.range_index_at(self.cursor_ms) else {
            return false;
        };
        let at = self.cursor_ms;
        let range = self.keep_ranges[index].clone();
        let right = KeepRange::new(self.next_keep_id(), at, range.end_ms);
        let before = self.keep_ranges.clone();
        self.keep_ranges[index].end_ms = at;
        self.keep_ranges.insert(index + 1, right);
        self.active_range = index + 1;
        self.stop_playback();
        self.push_undo(before);
        true
    }

    /// Remove the active segment when more than one remains. Returns true when removed.
    pub fn delete_active_range(&mut self) -> bool {
        if self.keep_ranges.len() <= 1 {
            return false;
        }
        let index = self.active_range.min(self.keep_ranges.len() - 1);
        let before = self.keep_ranges.clone();
        self.keep_ranges.remove(index);
        self.active_range = index.min(self.keep_ranges.len() - 1);
        self.cursor_ms = self.trim_start_ms();
        self.stop_playback();
        self.push_undo(before);
        true
    }

    /// Time of the still frame the stage should show for the current playhead. Clamped
    /// to the last decodable millisecond so ffmpeg always has an image to return.
    pub fn preview_time_ms(&self, payload: &RecordEditorPayload) -> u64 {
        self.cursor_ms.min(payload.duration_ms.saturating_sub(1))
    }

    pub fn seek_to(&mut self, payload: &RecordEditorPayload, ms: u64) {
        self.cursor_ms = ms.min(payload.duration_ms);
    }

    /// Step the playhead by one frame (stops playback first); clamped to the source range.
    pub fn step_frame(&mut self, payload: &RecordEditorPayload, forward: bool) {
        self.stop_playback();
        let step = frame_step_ms(payload);
        self.cursor_ms = if forward {
            (self.cursor_ms + step).min(payload.duration_ms)
        } else {
            self.cursor_ms.saturating_sub(step)
        };
    }

    pub fn stop_playback(&mut self) {
        self.playing = false;
        self.play_clock_s = None;
    }

    /// Toggle still-frame playback. Playback follows the kept segments in order,
    /// skipping removed gaps, and stops at the end of the last segment.
    pub fn toggle_playback(&mut self, payload: &RecordEditorPayload, now_s: f64) {
        if self.playing {
            self.stop_playback();
            return;
        }
        if payload.duration_ms == 0 || self.duration_ms() == 0 {
            return;
        }
        if self.range_index_at(self.cursor_ms).is_none() {
            // Restart at the next kept start after the cursor, or at the first segment.
            match self
                .keep_ranges
                .iter()
                .position(|range| range.start_ms > self.cursor_ms)
            {
                Some(index) => {
                    self.active_range = index;
                    self.cursor_ms = self.keep_ranges[index].start_ms;
                }
                None => {
                    self.active_range = 0;
                    self.cursor_ms = self.keep_ranges[0].start_ms;
                }
            }
        }
        self.playing = true;
        self.play_clock_s = Some(now_s);
    }

    /// Advance the playhead by one playback tick across the kept segments. Returns
    /// true when this tick reached the end of the last segment and stopped playback.
    pub fn advance_playback(&mut self, delta_ms: f64, payload: &RecordEditorPayload) -> bool {
        if !self.playing {
            return false;
        }
        let mut remaining = delta_ms.max(0.0);
        let mut hops = 0usize;
        loop {
            hops += 1;
            if hops > self.keep_ranges.len() + 1 {
                self.stop_playback();
                return true;
            }
            let Some(index) = self.range_index_at(self.cursor_ms) else {
                // Sitting on a segment's end boundary: hop to the next kept start.
                match self
                    .keep_ranges
                    .iter()
                    .position(|range| range.start_ms >= self.cursor_ms)
                {
                    Some(next) => {
                        self.active_range = next;
                        self.cursor_ms = self.keep_ranges[next].start_ms;
                        continue;
                    }
                    None => {
                        self.stop_playback();
                        return true;
                    }
                }
            };
            let end = self.keep_ranges[index].end_ms;
            let next = self.cursor_ms as f64 + remaining;
            if next < end as f64 {
                self.cursor_ms = next.round() as u64;
                return false;
            }
            remaining = (next - end as f64).max(0.0);
            if let Some(next_index) = (index + 1..self.keep_ranges.len()).find(|&candidate| {
                self.keep_ranges[candidate].end_ms > self.keep_ranges[candidate].start_ms
            }) {
                self.active_range = next_index;
                self.cursor_ms = self.keep_ranges[next_index].start_ms;
                if remaining <= 0.0 {
                    return false;
                }
                continue;
            }
            self.cursor_ms = end.min(payload.duration_ms);
            self.stop_playback();
            return true;
        }
    }

    pub fn reset_range(&mut self, payload: &RecordEditorPayload) {
        let before = self.keep_ranges.clone();
        self.keep_ranges = vec![KeepRange::new("keep-1", 0, payload.duration_ms)];
        self.active_range = 0;
        self.cursor_ms = 0;
        self.stop_playback();
        self.push_undo(before);
    }

    /// True while a source-time zoom can be added: the recording is at least one
    /// minimum span long and the 8-segment cap (shared ZOOM_LIMITS) is not reached.
    pub fn can_add_zoom(&self, payload: &RecordEditorPayload) -> bool {
        payload.duration_ms >= MIN_ZOOM_DURATION_MS && self.zoom_segments.len() < MAX_ZOOM_SEGMENTS
    }

    fn next_zoom_id(&self) -> String {
        for candidate in 1..=(self.zoom_segments.len() + 1) {
            let id = format!("zoom-{candidate}");
            if !self.zoom_segments.iter().any(|zoom| zoom.id == id) {
                return id;
            }
        }
        format!("zoom-{}", self.zoom_segments.len() + 1)
    }

    /// Add a 2.0× zoom (1.2 s, centred focus, ease-in-out) at the playhead, clamped
    /// into the source and around the existing zooms — mirrors `addZoomAt` in
    /// record/trim-controller.js. Returns false when no legal span remains.
    pub fn add_zoom_at_cursor(&mut self, payload: &RecordEditorPayload) -> bool {
        if !self.can_add_zoom(payload) {
            return false;
        }
        let duration = payload.duration_ms;
        let latest_start = duration.saturating_sub(ZOOM_ADD_DURATION_MS);
        let mut start_ms = self.cursor_ms.min(latest_start);
        for zoom in &self.zoom_segments {
            if start_ms < zoom.end_ms && start_ms + ZOOM_ADD_DURATION_MS > zoom.start_ms {
                start_ms = zoom.end_ms;
            }
        }
        start_ms = start_ms.min(latest_start);
        let mut end_ms = duration.min(start_ms + ZOOM_ADD_DURATION_MS);
        if let Some(next) = self
            .zoom_segments
            .iter()
            .find(|zoom| zoom.start_ms >= start_ms && zoom.start_ms < end_ms)
        {
            end_ms = next.start_ms;
        }
        if end_ms < start_ms || end_ms - start_ms < MIN_ZOOM_DURATION_MS {
            return false;
        }
        let zoom = ZoomSegment::new(self.next_zoom_id(), start_ms, end_ms, ZOOM_DEFAULT_SCALE);
        let before = self.zoom_segments.len();
        let mut candidates = self.zoom_segments.clone();
        candidates.push(zoom);
        let normalized = normalize_zoom_list(candidates);
        if normalized.len() <= before {
            return false;
        }
        self.zoom_segments = normalized;
        true
    }

    /// Remove the zoom segment at `index` (out-of-range is a no-op).
    pub fn remove_zoom(&mut self, index: usize) -> bool {
        if index >= self.zoom_segments.len() {
            return false;
        }
        self.zoom_segments.remove(index);
        true
    }

    /// True while a trim handle is being dragged (the host delays preview refreshes).
    pub fn is_dragging(&self) -> bool {
        self.dragging.is_some()
    }

    /// True while the kept ranges or zoom segments differ from the last persisted reply.
    pub fn has_unsaved_trim(&self) -> bool {
        self.keep_ranges != self.saved_ranges || self.zoom_segments != self.saved_zooms
    }

    /// Mark the trim selection edited; the render loop debounces the autosave from here.
    /// `now_s` is the egui input clock.
    pub fn mark_draft_dirty(&mut self, now_s: f64) {
        self.draft_dirty_since_s = Some(now_s);
        if self.draft_status != DraftStatus::Saving {
            self.draft_status = DraftStatus::Dirty;
            self.draft_error.clear();
        }
    }

    /// The host got `{ok:true, revision}` from `record.editor-save-draft`.
    pub fn apply_draft_saved(&mut self, revision: u64) {
        // Ignore a stale reply after a reload replaced the state (no save in flight).
        let Some(ranges) = self.inflight_ranges.take() else {
            return;
        };
        let zooms = self
            .inflight_zooms
            .take()
            .unwrap_or_else(|| self.saved_zooms.clone());
        self.revision = revision.max(1);
        self.draft_error.clear();
        self.saved_ranges = ranges;
        self.saved_zooms = zooms;
        self.draft_status = if self.draft_dirty_since_s.is_some() {
            DraftStatus::Dirty
        } else {
            DraftStatus::Saved
        };
    }

    /// The host got `{ok:false, code}` for the draft write. A revision conflict is shown
    /// separately; any other failure keeps the code in the status line.
    pub fn apply_draft_failed(&mut self, code: &str) {
        self.inflight_ranges = None;
        self.inflight_zooms = None;
        self.draft_dirty_since_s = None;
        self.draft_error = code.to_owned();
        if code == "revision-conflict" {
            self.close_after_save = false;
            self.draft_status = DraftStatus::Conflict;
        } else {
            self.draft_status = DraftStatus::Failed;
        }
    }

    /// The user wants to close the window. When the trim is not persisted yet, queue an
    /// immediate save (the host closes once the reply confirms it) and return false.
    pub fn request_close(&mut self, now_s: f64) -> bool {
        if self.draft_status == DraftStatus::Conflict {
            return true;
        }
        if self.draft_status == DraftStatus::Saving {
            self.close_after_save = true;
            if self.inflight_ranges.as_deref() != Some(self.keep_ranges.as_slice())
                || self.inflight_zooms.as_deref() != Some(self.zoom_segments.as_slice())
            {
                self.draft_dirty_since_s = Some(now_s - (DRAFT_SAVE_DEBOUNCE_MS as f64) / 1000.0);
            }
            return false;
        }
        if self.has_unsaved_trim() {
            self.close_after_save = true;
            self.draft_dirty_since_s = Some(now_s - (DRAFT_SAVE_DEBOUNCE_MS as f64) / 1000.0);
            return false;
        }
        true
    }

    /// After a successful save: true when the queued close may now close the window.
    pub fn take_close_after_save(&mut self) -> bool {
        if self.close_after_save
            && self.draft_dirty_since_s.is_none()
            && !self.has_unsaved_trim()
            && self.draft_status != DraftStatus::Saving
        {
            self.close_after_save = false;
            true
        } else {
            false
        }
    }

    /// Open the inline rename field prefilled with the current project name.
    pub fn begin_rename(&mut self, payload: &RecordEditorPayload) {
        self.rename_active = true;
        self.rename_pending = false;
        self.rename_draft = payload.name.clone();
        self.rename_error.clear();
    }

    /// Close the inline rename field without saving.
    pub fn cancel_rename(&mut self) {
        self.rename_active = false;
        self.rename_pending = false;
        self.rename_draft.clear();
        self.rename_error.clear();
    }

    /// Read the inline rename field. Returns the trimmed name to send, or None when the
    /// field is empty (the error line shows `invalid-name`).
    pub fn submit_rename(&mut self) -> Option<String> {
        if self.rename_pending {
            return None;
        }
        let name = self.rename_draft.trim().to_owned();
        if name.is_empty() {
            self.rename_error = "invalid-name".to_owned();
            return None;
        }
        self.rename_pending = true;
        self.rename_error.clear();
        Some(name)
    }

    /// The host got `{ok:true, project}` from `record.editor-rename`.
    pub fn apply_rename_saved(&mut self, name: &str) {
        self.rename_pending = false;
        self.rename_active = false;
        self.rename_error.clear();
        self.rename_draft = name.to_owned();
    }

    /// The host got `{ok:false, code}` for `record.editor-rename`.
    pub fn apply_rename_failed(&mut self, code: &str) {
        self.rename_pending = false;
        self.rename_error = code.to_owned();
    }

    /// A new export was accepted: reset the progress/cancel line.
    pub fn export_accepted(&mut self, target: String) {
        self.export_status = ExportStatus::Queued;
        self.export_detail = target;
        self.export_progress = None;
        self.export_cancel_pending = false;
        self.export_cancel_error.clear();
    }

    /// Apply one `record.editor-export-status` poll answer.
    pub fn apply_export_status(&mut self, next: ExportStatus, progress: Option<u8>) {
        if next != ExportStatus::Idle {
            self.export_status = next;
        }
        if let Some(percent) = progress {
            self.export_progress = Some(percent.min(100));
        }
        if self.export_status.is_terminal() {
            self.export_cancel_pending = false;
            self.export_cancel_error.clear();
        }
    }

    /// Apply the `record.editor-cancel-export` answer: `{ok, state, code}`.
    pub fn apply_export_cancel_result(&mut self, ok: bool, state: &str, code: &str) {
        self.export_cancel_pending = false;
        if ok {
            let next = ExportStatus::parse(state);
            if next != ExportStatus::Idle {
                self.export_status = next;
            }
            self.export_cancel_error.clear();
        } else {
            self.export_cancel_error = if code.is_empty() {
                "cancel-failed".to_owned()
            } else {
                code.to_owned()
            };
        }
    }

    /// True when the current trim selection fits the GIF budget at the chosen fps.
    pub fn gif_export_allowed(&self) -> bool {
        self.duration_ms() <= GIF_MAX_DURATION_MS
            && gif_frames(self.duration_ms(), self.gif_fps) <= GIF_MAX_FRAMES
    }

    /// The recovery banner's salvage action was clicked.
    pub fn begin_salvage(&mut self) {
        if matches!(
            self.salvage_status,
            SalvageStatus::Running | SalvageStatus::Cancelling
        ) {
            return;
        }
        self.salvage_status = SalvageStatus::Running;
        self.salvage_seconds = 0;
    }

    /// The user cancelled the running salvage (`record.editor-cancel-salvage`).
    pub fn request_salvage_cancel(&mut self) {
        if self.salvage_status == SalvageStatus::Running {
            self.salvage_status = SalvageStatus::Cancelling;
        }
    }

    /// The host got `{ok:true}` from `record.editor-salvage` and adopted the new init payload.
    pub fn apply_salvage_success(&mut self, salvaged: bool, duration_ms: u64) {
        self.salvage_status = if salvaged {
            SalvageStatus::Done
        } else {
            SalvageStatus::Reused
        };
        self.salvage_seconds = (duration_ms + 500) / 1000;
    }

    /// The host got `{ok:false, code, reason}` from `record.editor-salvage`; the reason
    /// maps to the same four answers the WebView's `salvageStatusKeyFor` shows.
    pub fn apply_salvage_failure(&mut self, code: &str) {
        self.salvage_status = match code.trim() {
            "cancelled" | "salvage-cancelled" => SalvageStatus::Cancelled,
            "disk-full" => SalvageStatus::DiskFull,
            "source-empty"
            | "copy-empty"
            | "output-empty"
            | "duration-unavailable"
            | "probe-failed"
            | "output-too-large"
            | "duration-exceeds-limit" => SalvageStatus::NoPlayable,
            "salvage-unavailable" | "project-service-unavailable" => SalvageStatus::Unavailable,
            _ => SalvageStatus::Failed,
        };
    }

    /// The host got the `record.editor-cancel-salvage` answer.
    pub fn apply_salvage_cancel(&mut self, ok: bool) {
        self.salvage_status = if ok {
            SalvageStatus::Cancelled
        } else {
            SalvageStatus::CancelFailed
        };
    }
}

/// Locale key for the recovery banner body (mirrors the WebView `recoveryKey()`).
pub fn recovery_message_key(payload: &RecordEditorPayload) -> &'static str {
    match payload.recovery_error_code.as_str() {
        "probe-failed" => "recording.editor.recovery.probe-failed",
        "interrupted" => "recording.editor.recovery.interrupted",
        "duration-unavailable" => "recording.editor.recovery.duration-unavailable",
        _ if payload.duration_ms == 0 => "recording.editor.recovery.duration-unavailable",
        _ => "recording.editor.recovery.failed",
    }
}

/// The salvage status line copy, with the `{seconds}` placeholder filled for the done states.
pub fn salvage_status_text(lang: Language, status: SalvageStatus, seconds: u64) -> Option<String> {
    let key = match status {
        SalvageStatus::Idle => return None,
        SalvageStatus::Running => "recording.editor.recovery.salvage-running",
        SalvageStatus::Cancelling => "recording.editor.recovery.salvage-cancelling",
        SalvageStatus::Done => "recording.editor.recovery.salvage-done",
        SalvageStatus::Reused => "recording.editor.recovery.salvage-reused",
        SalvageStatus::Cancelled => "recording.editor.recovery.salvage-cancelled",
        SalvageStatus::DiskFull => "recording.editor.recovery.salvage-disk-full",
        SalvageStatus::NoPlayable => "recording.editor.recovery.salvage-no-playable",
        SalvageStatus::Unavailable => "recording.editor.recovery.salvage-unavailable",
        SalvageStatus::Failed => "recording.editor.recovery.salvage-failed",
        SalvageStatus::CancelFailed => "recording.editor.recovery.salvage-cancel-failed",
    };
    Some(t(lang, key).replace("{seconds}", &seconds.to_string()))
}

/// What the host should forward to the recording domain.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum RecordEditorAction {
    #[default]
    None,
    Close,
    Reload,
    /// Hand the same project over to the full WebView editor (the host releases the
    /// native lease and opens `record/editor.html`).
    OpenWebView,
    Export {
        /// Every kept segment in source order (half-open [startMs, endMs)).
        segments: Vec<(u64, u64)>,
        format: ExportFormat,
        resolution: ExportResolution,
        quality: ExportQuality,
        video_fps: ExportFps,
        gif_fps: u32,
        gif_edge: u32,
        /// Source-time zoom segments (`project.edit.zoomSegments` shape) for
        /// `request.demo.zooms` on the export bridge.
        zoom_segments: Vec<ZoomSegment>,
    },
    /// Autosave every kept range and zoom segment through `record.editor-save-draft` (CAS).
    SaveDraft {
        expected_revision: u64,
        ranges: Vec<KeepRange>,
        zoom_segments: Vec<ZoomSegment>,
    },
    /// Persist the renamed project through `record.editor-rename`.
    Rename {
        name: String,
    },
    /// Show the project source in the OS file manager (`record.editor-reveal`).
    Reveal,
    /// Cancel the active export task (`record.editor-cancel-export`).
    CancelExport,
    /// Salvage the playable part of a recoverable source (`record.editor-salvage`).
    Salvage,
    /// Cancel the running salvage (`record.editor-cancel-salvage`).
    CancelSalvage,
    /// Record a new take with the same capture configuration (`record.editor-rerecord`).
    Rerecord,
    /// Close the editor and return to the recordings list (`record.editor-back`).
    Back,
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

/// Back / Rerecord / Open in web editor must not drop an unsaved trim: when the draft
/// is dirty the click flushes it first (the same request_close path as Esc/Close) and
/// the action is returned from render once the save reply lands.
fn defer_action_when_dirty(
    state: &mut RecordEditorState,
    now_s: f64,
    action: RecordEditorAction,
) -> RecordEditorAction {
    if state.pending_after_save.is_some() {
        return RecordEditorAction::None;
    }
    if state.request_close(now_s) {
        action
    } else {
        state.pending_after_save = Some(action);
        RecordEditorAction::None
    }
}

fn undo_shortcut_pressed(ui: &Ui) -> bool {
    ui.input_mut(|input| {
        input.consume_shortcut(&egui::KeyboardShortcut::new(
            egui::Modifiers::COMMAND,
            egui::Key::Z,
        )) || input.consume_shortcut(&egui::KeyboardShortcut::new(
            egui::Modifiers::CTRL,
            egui::Key::Z,
        ))
    })
}

fn redo_shortcut_pressed(ui: &Ui) -> bool {
    ui.input_mut(|input| {
        [
            egui::KeyboardShortcut::new(
                egui::Modifiers::COMMAND | egui::Modifiers::SHIFT,
                egui::Key::Z,
            ),
            egui::KeyboardShortcut::new(
                egui::Modifiers::CTRL | egui::Modifiers::SHIFT,
                egui::Key::Z,
            ),
            egui::KeyboardShortcut::new(egui::Modifiers::COMMAND, egui::Key::Y),
            egui::KeyboardShortcut::new(egui::Modifiers::CTRL, egui::Key::Y),
        ]
        .iter()
        .any(|shortcut| input.consume_shortcut(shortcut))
    })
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
    let now_s = ui.input(|input| input.time);
    // Back / Rerecord / Open in web editor clicked while the draft was dirty: the click
    // queued an immediate save instead of the action. Once the reply confirms the flush,
    // return that deferred action (the window outlives the save either way).
    if state.pending_after_save.is_some()
        && !state.has_unsaved_trim()
        && state.draft_status != DraftStatus::Saving
    {
        return state.pending_after_save.take().unwrap_or_default();
    }
    // Timeline undo/redo (Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z). Never intercepted while the
    // inline rename field is open, so that text field keeps its own undo.
    if !state.rename_active {
        if redo_shortcut_pressed(ui) {
            if state.redo() {
                state.mark_draft_dirty(now_s);
                ui.ctx().request_repaint();
            }
        } else if undo_shortcut_pressed(ui) && state.undo() {
            state.mark_draft_dirty(now_s);
            ui.ctx().request_repaint();
        }
    }
    if state.playing {
        let delta_ms = state
            .play_clock_s
            .map(|last| (now_s - last).max(0.0) * 1000.0)
            .unwrap_or(0.0);
        state.play_clock_s = Some(now_s);
        state.advance_playback(delta_ms, payload);
        if state.playing {
            ui.ctx()
                .request_repaint_after(std::time::Duration::from_millis(16));
        } else {
            // The playback just hit the trim end: repaint once more so the host can
            // request the still frame at the final cursor.
            ui.ctx().request_repaint();
        }
    }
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
        if widgets::button(
            ui,
            palette,
            t(lang, "recording.editor.rename"),
            ButtonKind::Subtle,
        )
        .clicked()
        {
            state.begin_rename(payload);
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
                if state.request_close(now_s) {
                    action = RecordEditorAction::Close;
                } else {
                    // The draft is still being saved: stay open until the reply lands.
                    ui.ctx().request_repaint();
                }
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
            if widgets::button(
                ui,
                palette,
                pick(lang, "在网页编辑器中打开", "Open in web editor"),
                ButtonKind::Default,
            )
            .clicked()
            {
                state.webview_error.clear();
                action = defer_action_when_dirty(state, now_s, RecordEditorAction::OpenWebView);
            }
        });
    });

    if state.rename_active {
        body.horizontal(|ui| {
            ui.spacing_mut().item_spacing.x = 6.0;
            let response = ui.add(
                egui::TextEdit::singleline(&mut state.rename_draft)
                    .desired_width(260.0)
                    .font(FontId::proportional(13.0)),
            );
            let save =
                widgets::button(ui, palette, pick(lang, "保存", "Save"), ButtonKind::Primary)
                    .clicked();
            let cancel = widgets::button(
                ui,
                palette,
                pick(lang, "取消", "Cancel"),
                ButtonKind::Subtle,
            )
            .clicked();
            if cancel {
                state.cancel_rename();
            } else if state.rename_pending {
                ui.spinner();
            } else if save
                || (response.lost_focus() && ui.input(|input| input.key_pressed(egui::Key::Enter)))
            {
                if let Some(name) = state.submit_rename() {
                    action = RecordEditorAction::Rename { name };
                }
            }
        });
        if !state.rename_error.is_empty() {
            body.add(
                Label::new(
                    RichText::new(format!(
                        "{}: {}",
                        t(lang, "recording.editor.error.rename-failed"),
                        state.rename_error
                    ))
                    .size(11.5)
                    .color(palette.danger),
                )
                .truncate(),
            );
        }
    }

    let meta = meta_line(payload, lang);
    if !meta.is_empty() {
        body.add(Label::new(
            RichText::new(meta).size(12.0).color(palette.muted),
        ));
    }

    if payload.recovery == "recoverable" {
        body.add(Label::new(
            RichText::new(t(lang, "recording.editor.recovery.title"))
                .size(13.5)
                .color(palette.warn),
        ));
        body.add(
            Label::new(
                RichText::new(t(lang, recovery_message_key(payload)))
                    .size(11.5)
                    .color(palette.ink),
            )
            .wrap_mode(egui::TextWrapMode::Wrap),
        );
        body.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing.x = 6.0;
            if widgets::button(
                ui,
                palette,
                t(lang, "recording.editor.recovery.retry"),
                ButtonKind::Subtle,
            )
            .clicked()
            {
                action = RecordEditorAction::Reload;
            }
            match state.salvage_status {
                SalvageStatus::Running => {
                    if widgets::button(
                        ui,
                        palette,
                        t(lang, "recording.editor.recovery.salvage-cancel"),
                        ButtonKind::Subtle,
                    )
                    .clicked()
                    {
                        state.request_salvage_cancel();
                        action = RecordEditorAction::CancelSalvage;
                    }
                    ui.spinner();
                }
                SalvageStatus::Cancelling => {
                    ui.spinner();
                }
                _ => {
                    if widgets::button(
                        ui,
                        palette,
                        t(lang, "recording.editor.recovery.salvage"),
                        ButtonKind::Default,
                    )
                    .clicked()
                    {
                        state.begin_salvage();
                        action = RecordEditorAction::Salvage;
                    }
                }
            }
        });
    }

    if let Some(text) = salvage_status_text(lang, state.salvage_status, state.salvage_seconds) {
        let color = match state.salvage_status {
            SalvageStatus::Done | SalvageStatus::Reused => palette.ok,
            SalvageStatus::Failed
            | SalvageStatus::DiskFull
            | SalvageStatus::NoPlayable
            | SalvageStatus::Unavailable
            | SalvageStatus::CancelFailed => palette.danger,
            _ => palette.muted,
        };
        body.add(
            Label::new(RichText::new(text).size(11.5).color(color))
                .wrap_mode(egui::TextWrapMode::Wrap),
        );
    }

    // Still-frame stage: the host refreshes this texture at the playhead cursor.
    let multi_extra = if state.keep_ranges.len() > 1 {
        56.0
    } else {
        0.0
    };
    // The zoom row is always present (add button + count) and one more row lists the
    // segments; reserve their height so the export controls stay on screen.
    let zoom_extra = 50.0
        + if state.zoom_segments.is_empty() {
            0.0
        } else {
            50.0
        };
    let stage_height = (body.available_height() - 345.0 - multi_extra - zoom_extra).max(120.0);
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
                format_time(state.trim_start_ms()),
                format_time(state.trim_end_ms())
            ),
            FontId::new(18.0, FontFamily::Monospace),
            palette.ink,
        );
    }

    body.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing.x = 6.0;
        if widgets::button(
            ui,
            palette,
            pick(lang, "上一帧", "Previous frame"),
            ButtonKind::Subtle,
        )
        .clicked()
        {
            state.step_frame(payload, false);
            ui.ctx().request_repaint();
        }
        let play_label = if state.playing {
            pick(lang, "暂停", "Pause")
        } else {
            pick(lang, "播放", "Play")
        };
        if widgets::button(ui, palette, play_label, ButtonKind::Default).clicked() {
            state.toggle_playback(payload, now_s);
            if state.playing {
                ui.ctx()
                    .request_repaint_after(std::time::Duration::from_millis(16));
            }
        }
        if widgets::button(
            ui,
            palette,
            pick(lang, "下一帧", "Next frame"),
            ButtonKind::Subtle,
        )
        .clicked()
        {
            state.step_frame(payload, true);
            ui.ctx().request_repaint();
        }
        ui.add(Label::new(
            RichText::new(format!(
                "{} {} / {}",
                pick(lang, "播放位置", "Playhead"),
                format_time(state.cursor_ms),
                format_time(payload.duration_ms)
            ))
            .size(12.0)
            .color(palette.ink),
        ));
    });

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
    let x_at = |ms: u64| track.left() + track.width() * (ms.min(duration) as f32 / duration as f32);
    // Every kept segment is a block on the track; the active one gets the primary fill and
    // the two draggable handles. Other blocks are dimmed but clickable (they select).
    let mut handle_hits: Vec<(f32, usize, TrimEdge)> = Vec::new();
    for (index, range) in state.keep_ranges.iter().enumerate() {
        let start_x = x_at(range.start_ms);
        let end_x = x_at(range.end_ms).max(start_x + 2.0);
        let block = Rect::from_min_max(
            egui::pos2(start_x, track.top() + 1.0),
            egui::pos2(end_x, track.bottom() - 1.0),
        );
        let fill = if index == state.active_range {
            palette.primary_soft
        } else {
            palette.surface_2
        };
        body.painter()
            .rect_filled(block, CornerRadius::same(2), fill);
        if index != state.active_range {
            body.painter().rect_stroke(
                block,
                CornerRadius::same(2),
                Stroke::new(1.0_f32, palette.line_2),
                StrokeKind::Inside,
            );
        }
        handle_hits.push((start_x, index, TrimEdge::Start));
        handle_hits.push((x_at(range.end_ms), index, TrimEdge::End));
    }
    // Zoom segments are source-time camera spans: draw an amber band along the bottom
    // of the track for each one (before the handles so they stay draggable above it).
    for zoom in &state.zoom_segments {
        let zoom_start_x = x_at(zoom.start_ms);
        let zoom_end_x = x_at(zoom.end_ms).max(zoom_start_x + 2.0);
        let band = Rect::from_min_max(
            egui::pos2(zoom_start_x, track.bottom() - 12.0),
            egui::pos2(zoom_end_x, track.bottom() - 4.0),
        );
        body.painter()
            .rect_filled(band, CornerRadius::same(2), palette.warn);
        if zoom_end_x - zoom_start_x >= 38.0 {
            body.painter().text(
                band.center(),
                egui::Align2::CENTER_CENTER,
                format!("{:.1}×", zoom.scale),
                FontId::proportional(9.0),
                palette.on_primary,
            );
        }
    }
    let active_start_x = x_at(state.trim_start_ms());
    let active_end_x = x_at(state.trim_end_ms());
    for x in [active_start_x, active_end_x] {
        let handle = Rect::from_center_size(
            egui::pos2(x, track.center().y),
            Vec2::new(4.0, track_height),
        );
        body.painter()
            .rect_filled(handle, CornerRadius::same(2), palette.primary);
    }

    if track_response.drag_started() {
        let press = body
            .ctx()
            .input(|input| input.pointer.press_origin())
            .or(track_response.interact_pointer_pos());
        if let Some(origin) = press {
            let mut hit: Option<(f32, usize, TrimEdge)> = None;
            for &(x, index, edge) in &handle_hits {
                let distance = (origin.x - x).abs();
                if distance <= 12.0 && hit.is_none_or(|(best, ..)| distance < best) {
                    hit = Some((distance, index, edge));
                }
            }
            let target = hit.map(|(_, index, edge)| {
                state.active_range = index;
                match state.junction_at(index, edge) {
                    Some(right) => DragTarget::Junction { right },
                    None => DragTarget::Handle { index, edge },
                }
            });
            state.dragging = target;
            if state.dragging.is_some() {
                state.stop_playback();
                // The whole drag (many boundary moves) is ONE undo step.
                state.begin_edit();
            }
            state.drag_pointer_x = origin.x;
        }
    }
    if track_response.dragged() {
        if let Some(pointer) = track_response.interact_pointer_pos() {
            if let Some(target) = state.dragging {
                state.drag_pointer_x = pointer.x;
                let value = trim_from_x(pointer.x, track, duration);
                match target {
                    DragTarget::Handle { index, edge } => {
                        state.move_boundary(payload, index, edge, value)
                    }
                    DragTarget::Junction { right } => {
                        state.move_junction(payload, right, value);
                    }
                }
            } else {
                // Scrubbing the track only moves the playhead; the trim selection is
                // changed exclusively by its handles.
                state.cursor_ms = trim_from_x(pointer.x, track, duration);
                body.ctx().request_repaint();
            }
        }
    }
    if track_response.clicked() {
        if let Some(pointer) = track_response.interact_pointer_pos() {
            let on_handle = handle_hits
                .iter()
                .any(|(x, ..)| (pointer.x - x).abs() <= 12.0);
            if !on_handle {
                let value = trim_from_x(pointer.x, track, duration);
                if let Some(index) = state.range_index_at(value) {
                    state.active_range = index;
                }
                state.cursor_ms = value;
                body.ctx().request_repaint();
            }
        }
    }
    if track_response.drag_stopped() {
        if state.dragging.is_some() {
            // A finished trim drag previews the new trim start again (the cursor is the
            // preview source now), matching the pre-playhead thumbnail behaviour.
            state.cursor_ms = state.trim_start_ms();
            body.ctx().request_repaint();
            // The drag changed the persisted trim: start the autosave debounce.
            state.mark_draft_dirty(now_s);
            state.commit_edit();
        }
        state.dragging = None;
    }

    let cursor_x =
        track.left() + track.width() * (state.cursor_ms.min(duration) as f32 / duration as f32);
    body.painter().line_segment(
        [
            egui::pos2(cursor_x, track.top() + 2.0),
            egui::pos2(cursor_x, track.bottom() - 2.0),
        ],
        Stroke::new(2.0_f32, palette.ink),
    );

    let selection_text = format!(
        "{} – {} · {}",
        format_time(state.trim_start_ms()),
        format_time(state.trim_end_ms()),
        format_time(state.duration_ms())
    );
    body.add(Label::new(
        RichText::new(selection_text).size(12.0).color(palette.ink),
    ));

    // Zoom segments: source-time camera plan shared with the WebView's demo model.
    // The band above marks each span; this row adds a 2.0× zoom at the playhead or
    // removes one. Draft autosave includes `zoomSegments` and export sends request.demo.
    let mut zoom_added = false;
    body.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing.x = 6.0;
        ui.add(Label::new(
            RichText::new(pick(lang, "缩放段", "Zoom segments"))
                .size(11.0)
                .color(palette.muted),
        ));
        let can_add_zoom = state.can_add_zoom(payload);
        let add_clicked = ui
            .add_enabled_ui(can_add_zoom, |ui| {
                widgets::button(
                    ui,
                    palette,
                    pick(lang, "在播放头添加缩放", "Add zoom at playhead"),
                    ButtonKind::Subtle,
                )
                .clicked()
            })
            .inner;
        if add_clicked {
            zoom_added = true;
        }
        ui.add(Label::new(
            RichText::new(format!(
                "{}/{}",
                state.zoom_segments.len(),
                MAX_ZOOM_SEGMENTS
            ))
            .size(11.0)
            .color(palette.muted),
        ));
    });
    if !state.zoom_segments.is_empty() {
        let mut zoom_removed: Option<usize> = None;
        body.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing.x = 6.0;
            for (index, zoom) in state.zoom_segments.iter().enumerate() {
                ui.add(Label::new(
                    RichText::new(format!(
                        "{} {}: {:.2}× · {}–{}",
                        pick(lang, "缩放", "Zoom"),
                        index + 1,
                        zoom.scale,
                        format_time(zoom.start_ms),
                        format_time(zoom.end_ms)
                    ))
                    .size(11.0)
                    .color(palette.ink),
                ));
                if widgets::button(
                    ui,
                    palette,
                    &format!("{} {}", pick(lang, "移除缩放", "Remove zoom"), index + 1),
                    ButtonKind::Subtle,
                )
                .clicked()
                {
                    zoom_removed = Some(index);
                }
            }
        });
        if let Some(index) = zoom_removed {
            if state.remove_zoom(index) {
                state.mark_draft_dirty(now_s);
                ui.ctx().request_repaint();
            }
        }
    }
    if zoom_added && state.add_zoom_at_cursor(payload) {
        state.mark_draft_dirty(now_s);
        ui.ctx().request_repaint();
    }

    // Multi-range segment chips and the cut controls (split at playhead / delete segment).
    if state.keep_ranges.len() > 1 {
        let kept_text = t(lang, "recording.editor.timeline.kept")
            .replace("{kept}", &format_time(state.duration_ms()))
            .replace("{duration}", &format_time(payload.duration_ms));
        body.add(Label::new(
            RichText::new(kept_text).size(12.0).color(palette.ink),
        ));
        body.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing.x = 4.0;
            ui.add(Label::new(
                RichText::new(pick(lang, "片段", "Segments"))
                    .size(11.0)
                    .color(palette.muted),
            ));
            for index in 0..state.keep_ranges.len() {
                let label = format!("{} {}", pick(lang, "段", "Segment"), index + 1);
                let kind = if index == state.active_range {
                    ButtonKind::Primary
                } else {
                    ButtonKind::Subtle
                };
                if widgets::button(ui, palette, &label, kind).clicked() {
                    state.select_range(index);
                    state.cursor_ms = state.trim_start_ms();
                    ui.ctx().request_repaint();
                }
            }
        });
    }
    body.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing.x = 6.0;
        ui.add_enabled_ui(state.can_undo(), |ui| {
            if widgets::button(
                ui,
                palette,
                t(lang, "recording.editor.timeline.undo"),
                ButtonKind::Subtle,
            )
            .clicked()
                && state.undo()
            {
                state.mark_draft_dirty(now_s);
                ui.ctx().request_repaint();
            }
        });
        ui.add_enabled_ui(state.can_redo(), |ui| {
            if widgets::button(
                ui,
                palette,
                t(lang, "recording.editor.timeline.redo"),
                ButtonKind::Subtle,
            )
            .clicked()
                && state.redo()
            {
                state.mark_draft_dirty(now_s);
                ui.ctx().request_repaint();
            }
        });
        if widgets::button(
            ui,
            palette,
            t(lang, "recording.editor.timeline.split"),
            ButtonKind::Subtle,
        )
        .clicked()
            && state.can_split_at_cursor()
        {
            state.split_at_cursor();
            state.mark_draft_dirty(now_s);
            ui.ctx().request_repaint();
        }
        if state.keep_ranges.len() > 1
            && widgets::button(
                ui,
                palette,
                t(lang, "recording.editor.timeline.delete-segment"),
                ButtonKind::Subtle,
            )
            .clicked()
            && state.delete_active_range()
        {
            state.mark_draft_dirty(now_s);
            ui.ctx().request_repaint();
        }
    });
    if state.draft_status != DraftStatus::Idle {
        let (message, color) = match state.draft_status {
            DraftStatus::Dirty => (
                t(lang, "recording.editor.save.unsaved").to_owned(),
                palette.muted,
            ),
            DraftStatus::Saving => (
                t(lang, "recording.editor.save.saving").to_owned(),
                palette.muted,
            ),
            DraftStatus::Saved => (
                t(lang, "recording.editor.save.saved").to_owned(),
                palette.ok,
            ),
            DraftStatus::Conflict => (
                format!(
                    "{}: {}",
                    t(lang, "recording.editor.save.conflict"),
                    state.draft_error
                ),
                palette.danger,
            ),
            DraftStatus::Failed => (
                format!(
                    "{}: {}",
                    pick(lang, "草稿保存失败", "Draft save failed"),
                    state.draft_error
                ),
                palette.danger,
            ),
            DraftStatus::Idle => (String::new(), palette.muted),
        };
        body.add(Label::new(RichText::new(message).size(11.5).color(color)).truncate());
    }
    body.add(
        Label::new(
            RichText::new(t(lang, "recording.editor.hint"))
                .size(11.0)
                .color(palette.muted),
        )
        .wrap_mode(egui::TextWrapMode::Wrap),
    );
    // The native editor is the default for simple recordings; point at the full WebView
    // editor explicitly so the advanced features it does not render stay one click away.
    body.add(
        Label::new(
            RichText::new(pick(
                lang,
                "演示样式、音频增益等高级编辑：请点「在网页编辑器中打开」。",
                "Demo style or audio gain: use “Open in web editor”.",
            ))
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
        if state.format == ExportFormat::Gif {
            ui.add_space(8.0);
            ui.add(Label::new(
                RichText::new(t(lang, "recording.editor.gif-edge"))
                    .size(11.0)
                    .color(palette.muted),
            ));
            for edge in GIF_EDGE_CHOICES {
                let selected = state.gif_edge == edge;
                if widgets::button(
                    ui,
                    palette,
                    &edge.to_string(),
                    if selected {
                        ButtonKind::Primary
                    } else {
                        ButtonKind::Subtle
                    },
                )
                .clicked()
                {
                    state.gif_edge = edge;
                }
            }
            ui.add_space(8.0);
            ui.add(Label::new(
                RichText::new(t(lang, "recording.editor.gif-fps"))
                    .size(11.0)
                    .color(palette.muted),
            ));
            for fps in GIF_FPS_CHOICES {
                let selected = state.gif_fps == fps;
                if widgets::button(
                    ui,
                    palette,
                    &format!("{fps} FPS"),
                    if selected {
                        ButtonKind::Primary
                    } else {
                        ButtonKind::Subtle
                    },
                )
                .clicked()
                {
                    state.gif_fps = fps;
                }
            }
        } else {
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
            ui.add_space(8.0);
            ui.add(Label::new(
                RichText::new(t(lang, "recording.editor.fps"))
                    .size(11.0)
                    .color(palette.muted),
            ));
            for fps in available_export_fps(payload.frame_rate) {
                let selected = state.video_fps == fps;
                if widgets::button(
                    ui,
                    palette,
                    &fps.label(lang),
                    if selected {
                        ButtonKind::Primary
                    } else {
                        ButtonKind::Subtle
                    },
                )
                .clicked()
                {
                    state.video_fps = fps;
                }
            }
        }
    });

    if state.format == ExportFormat::Gif {
        let frames = gif_frames(state.duration_ms(), state.gif_fps);
        body.add(Label::new(
            RichText::new(
                t(lang, "recording.editor.gif-frames").replace("{frames}", &frames.to_string()),
            )
            .size(11.0)
            .color(palette.muted),
        ));
        if state.duration_ms() > GIF_MAX_DURATION_MS {
            body.add(Label::new(
                RichText::new(t(lang, "record.error.export-gif-too-long"))
                    .size(11.0)
                    .color(palette.danger),
            ));
        } else if frames > GIF_MAX_FRAMES {
            body.add(Label::new(
                RichText::new(t(lang, "record.error.export-gif-too-many-frames"))
                    .size(11.0)
                    .color(palette.danger),
            ));
        }
    }

    if state.export_status != ExportStatus::Idle {
        let percent = state
            .export_progress
            .filter(|_| {
                matches!(
                    state.export_status,
                    ExportStatus::Queued | ExportStatus::Running
                )
            })
            .map(|value| format!(" {value}%"))
            .unwrap_or_default();
        let (message, color) = match state.export_status {
            ExportStatus::Queued => (
                format!(
                    "{}{}",
                    pick(lang, "导出排队中…", "Queued for export…"),
                    percent
                ),
                palette.muted,
            ),
            ExportStatus::Running => (
                format!("{}{}", pick(lang, "正在导出…", "Exporting…"), percent),
                palette.primary,
            ),
            ExportStatus::Cancelling => (
                t(lang, "recording.editor.cancelling").to_owned(),
                palette.muted,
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
        body.horizontal(|ui| {
            ui.spacing_mut().item_spacing.x = 8.0;
            ui.add(Label::new(RichText::new(message).size(11.5).color(color)).truncate());
            if matches!(
                state.export_status,
                ExportStatus::Queued | ExportStatus::Running
            ) {
                if state.export_cancel_pending {
                    ui.spinner();
                } else if widgets::button(
                    ui,
                    palette,
                    t(lang, "recording.editor.cancel-export"),
                    ButtonKind::Subtle,
                )
                .clicked()
                {
                    state.export_cancel_pending = true;
                    state.export_cancel_error.clear();
                    action = RecordEditorAction::CancelExport;
                }
            }
        });
        if !state.export_cancel_error.is_empty() {
            body.add(
                Label::new(
                    RichText::new(format!(
                        "{}: {}",
                        pick(lang, "取消导出失败", "Cancel export failed"),
                        state.export_cancel_error
                    ))
                    .size(11.5)
                    .color(palette.danger),
                )
                .truncate(),
            );
        }
    }

    if !state.webview_error.is_empty() {
        body.add(
            Label::new(
                RichText::new(format!(
                    "{} {}",
                    pick(lang, "无法打开网页编辑器", "Could not open the web editor"),
                    state.webview_error
                ))
                .size(11.5)
                .color(palette.danger),
            )
            .truncate(),
        );
    }

    if !state.reveal_error.is_empty() {
        body.add(
            Label::new(
                RichText::new(format!(
                    "{}: {}",
                    pick(lang, "无法打开素材文件夹", "Could not open source folder"),
                    state.reveal_error
                ))
                .size(11.5)
                .color(palette.danger),
            )
            .truncate(),
        );
    }

    if !state.action_error.is_empty() {
        body.add(
            Label::new(
                RichText::new(format!(
                    "{}: {}",
                    pick(lang, "操作失败", "Action failed"),
                    state.action_error
                ))
                .size(11.5)
                .color(palette.danger),
            )
            .truncate(),
        );
    }

    body.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 8.0;
        if widgets::button(
            ui,
            palette,
            t(lang, "recording.editor.reveal"),
            ButtonKind::Subtle,
        )
        .clicked()
        {
            state.reveal_error.clear();
            action = RecordEditorAction::Reveal;
        }
        if widgets::button(
            ui,
            palette,
            t(lang, "recording.editor.timeline.full-range"),
            ButtonKind::Subtle,
        )
        .clicked()
        {
            state.reset_range(payload);
            state.mark_draft_dirty(now_s);
            ui.ctx().request_repaint();
        }
        if widgets::button(
            ui,
            palette,
            t(lang, "recording.editor.rerecord"),
            ButtonKind::Subtle,
        )
        .clicked()
        {
            action = defer_action_when_dirty(state, now_s, RecordEditorAction::Rerecord);
        }
        if widgets::button(
            ui,
            palette,
            t(lang, "recording.editor.back"),
            ButtonKind::Subtle,
        )
        .clicked()
        {
            action = defer_action_when_dirty(state, now_s, RecordEditorAction::Back);
        }
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            let export = widgets::button(
                ui,
                palette,
                t(lang, "recording.editor.export"),
                ButtonKind::Primary,
            );
            if export.clicked()
                && state.duration_ms() > 0
                && (state.format != ExportFormat::Gif || state.gif_export_allowed())
            {
                action = RecordEditorAction::Export {
                    segments: state
                        .keep_ranges
                        .iter()
                        .map(|range| (range.start_ms, range.end_ms))
                        .collect(),
                    format: state.format,
                    resolution: state.resolution,
                    quality: state.quality,
                    video_fps: state.video_fps,
                    gif_fps: state.gif_fps,
                    gif_edge: state.gif_edge,
                    zoom_segments: state.zoom_segments.clone(),
                };
            }
        });
    });

    // Debounced draft autosave: a changed trim is written through record.editor-save-draft
    // after DRAFT_SAVE_DEBOUNCE_MS; the host applies the CAS reply and updates `revision`.
    // Runs only when no explicit action was emitted in this frame (a click takes priority;
    // the dirty timer survives and fires on the next frame).
    if action == RecordEditorAction::None && state.draft_status != DraftStatus::Saving {
        if let Some(since) = state.draft_dirty_since_s {
            if !state.has_unsaved_trim() {
                state.draft_dirty_since_s = None;
                state.draft_status = DraftStatus::Idle;
            } else {
                let due = since + (DRAFT_SAVE_DEBOUNCE_MS as f64) / 1000.0;
                if now_s >= due {
                    state.draft_dirty_since_s = None;
                    state.inflight_ranges = Some(state.keep_ranges.clone());
                    state.inflight_zooms = Some(state.zoom_segments.clone());
                    state.draft_status = DraftStatus::Saving;
                    state.draft_error.clear();
                    action = RecordEditorAction::SaveDraft {
                        expected_revision: state.revision,
                        ranges: state.keep_ranges.clone(),
                        zoom_segments: state.zoom_segments.clone(),
                    };
                } else {
                    ui.ctx()
                        .request_repaint_after(std::time::Duration::from_secs_f64(
                            (due - now_s).max(0.0),
                        ));
                }
            }
        }
    }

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
