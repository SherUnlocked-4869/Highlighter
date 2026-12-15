//! Standalone native windows (clipboard panel, search, recognition, ...).
//!
//! These run in their own `HighlighterGui.exe --window <kind>` process, one
//! window per process. They share the bridge, theme, fonts and icon cache with
//! the main window but never load a WebView. The main window remains the
//! product entry; this module is the auxiliary-window host.

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use egui::{
    Align, Color32, CornerRadius, FontId, Frame, Label, Layout, Margin, RichText, Sense, Stroke,
    Ui, Vec2,
};

use crate::aux_action::{self, ActionCtx, ActionEvent, ActionIntent, ActionPayload, ActionState};
use crate::aux_capture_canvas::{
    self, CaptureCanvasAction, CaptureCanvasCtx, CaptureCanvasPayload, CaptureCanvasState,
};
use crate::aux_capture_toolbar::{
    self, CaptureToolbarAction, CaptureToolbarCtx, CaptureToolbarPending, CaptureToolbarState,
};
use crate::aux_document::{self, DocumentAction, DocumentCtx, DocumentPayload, DocumentState};
use crate::aux_image_split::{
    self, ImageSplitAction, ImageSplitCtx, ImageSplitPayload, ImageSplitState, OcrBox,
};
use crate::aux_long_capture::{
    self, LongCaptureOverlayAction, LongCaptureOverlayCtx, LongCaptureOverlayPayload,
    LongCaptureOverlayState,
};
use crate::aux_long_capture_controller::{
    self, LongCaptureControllerAction, LongCaptureControllerCtx, LongCaptureControllerPayload,
    LongCaptureControllerState,
};
use crate::aux_paragraph::{self, ParagraphAction, ParagraphCtx, ParagraphPayload, ParagraphState};
use crate::aux_pin::{self, PinAction, PinCtx, PinPayload, PinState};
use crate::aux_recognition::{
    self, RecognitionAction, RecognitionCtx, RecognitionPayload, RecognitionState,
};
use crate::aux_record_control::{
    self, RecordControlAction, RecordControlCtx, RecordControlPayload, RecordControlState,
};
use crate::aux_record_editor::{
    self, ExportStatus, RecordEditorAction, RecordEditorCtx, RecordEditorPayload,
    RecordEditorState, SalvageStatus,
};
use crate::bridge::{Bridge, Reply};
use crate::cli::Options;
use crate::data::Workspace;
use crate::fonts;
use crate::i18n::{pick, t, Language};
use crate::icons::{Icon, IconCache};
use crate::theme::{display_font, Palette, Theme, ThemeMode, STATUS_RAIL_HEIGHT, TITLEBAR_HEIGHT};
use crate::ui::images::ImageCache;
use crate::ui::widgets;

/// Poll cadence of the native capture toolbar (same order as record-control).
const CAPTURE_TOOLBAR_POLL_INTERVAL: Duration = Duration::from_millis(160);
/// How long a locally clicked tool outranks a polled snapshot while main echoes it.
const CAPTURE_TOOLBAR_PENDING_TTL: Duration = Duration::from_millis(1500);

/// Merge a locally clicked tool/colour/width into the pending snapshot guard the
/// capture toolbar uses until main echoes it (same 1.5s TTL, one shared timestamp).
fn queue_capture_toolbar_pending(
    slot: &mut Option<(CaptureToolbarPending, Instant)>,
    edit: impl FnOnce(&mut CaptureToolbarPending),
) {
    let mut pending = slot.take().map(|(pending, _)| pending).unwrap_or_default();
    edit(&mut pending);
    *slot = Some((pending, Instant::now()));
}

pub fn run(options: Options) -> eframe::Result<()> {
    let kind = options
        .window
        .clone()
        .unwrap_or_else(|| "clipboard".to_owned());
    let workspace = Workspace::load(&options);
    // Pin windows are positioned and sized by the Electron host (window bounds are
    // separate from the source pixel size); the same payload also names the pin so
    // the window can poll its session for main -> window commands.
    let pin_json: Option<serde_json::Value> = if kind == "pin" {
        options
            .payload
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
    } else {
        None
    };
    let pin_window_bounds = pin_json.as_ref().and_then(|value| {
        Some((
            value.get("windowX")?.as_f64()?,
            value.get("windowY")?.as_f64()?,
            value.get("windowWidth")?.as_f64()?,
            value.get("windowHeight")?.as_f64()?,
        ))
    });
    let long_overlay_json: Option<serde_json::Value> = if kind == "long-capture-overlay" {
        options
            .payload
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
    } else {
        None
    };
    let long_overlay_payload = long_overlay_json.as_ref().map_or_else(
        LongCaptureOverlayPayload::default,
        LongCaptureOverlayPayload::parse,
    );
    let long_controller_position: Option<(f32, f32)> = if kind == "long-capture-controller" {
        options
            .payload
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
            .and_then(|value| {
                let bounds = value.get("windowBounds")?;
                Some((
                    bounds.get("x")?.as_f64()? as f32,
                    bounds.get("y")?.as_f64()? as f32,
                ))
            })
    } else {
        None
    };
    let capture_toolbar_bounds: Option<[f32; 4]> = if kind == "capture-toolbar" {
        options
            .payload
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
            .and_then(|value| aux_capture_toolbar::window_bounds(&value))
    } else {
        None
    };
    let capture_canvas_json: Option<serde_json::Value> = if kind == "capture-canvas" {
        options
            .payload
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
    } else {
        None
    };
    let capture_canvas_bounds: Option<[f32; 4]> = capture_canvas_json
        .as_ref()
        .and_then(aux_capture_canvas::window_bounds);
    let capture_canvas_size = capture_canvas_bounds
        .map(|[_, _, width, height]| [width, height])
        .unwrap_or([1280.0, 800.0]);
    let (size, min, title, app_id) = match kind.as_str() {
        "search" => (
            [840.0, 620.0],
            [620.0, 420.0],
            "Highlighter 本地搜索",
            "highlighter-search",
        ),
        "recognition" => (
            [720.0, 640.0],
            [480.0, 400.0],
            "Highlighter 识别结果",
            "highlighter-recognition",
        ),
        "record-control" => (
            [420.0, 120.0],
            [420.0, 120.0],
            "Highlighter 录制",
            "highlighter-record-control",
        ),
        "record-editor" => (
            [1120.0, 760.0],
            [820.0, 600.0],
            "Highlighter 录屏编辑器",
            "highlighter-record-editor",
        ),
        "capture-toolbar" => (
            [1260.0, 150.0],
            [1260.0, 150.0],
            "Highlighter",
            "highlighter-capture-toolbar",
        ),
        "capture-canvas" => (
            capture_canvas_size,
            [320.0, 240.0],
            "Highlighter",
            "highlighter-capture-canvas",
        ),
        "long-capture-controller" => (
            [420.0, 570.0],
            [420.0, 570.0],
            "Highlighter 长截图",
            "highlighter-long-capture-controller",
        ),
        "long-capture-overlay" => {
            let width = long_overlay_payload.display_bounds.width.max(80.0);
            let height = long_overlay_payload.display_bounds.height.max(80.0);
            (
                [width, height],
                [width, height],
                "Highlighter",
                "highlighter-long-capture-overlay",
            )
        }
        "image-split" => (
            [1200.0, 800.0],
            [900.0, 600.0],
            "Highlighter 拆分图片",
            "highlighter-image-split",
        ),
        "document-recognition" => (
            [1120.0, 760.0],
            [720.0, 560.0],
            "Highlighter 文档识别",
            "highlighter-document-recognition",
        ),
        "pin" => {
            let (width, height) = pin_window_bounds
                .map(|(_, _, width, height)| (width as f32, height as f32))
                .or_else(|| {
                    pin_json.as_ref().and_then(|value| {
                        let width = value.get("width")?.as_u64()?;
                        let height = value.get("height")?.as_u64()?;
                        Some((width as f32, height as f32))
                    })
                })
                .unwrap_or((480.0, 360.0));
            (
                [width.clamp(48.0, 8000.0), height.clamp(48.0, 8000.0)],
                [48.0, 48.0],
                "Highlighter",
                "highlighter-pin",
            )
        }
        "action" => (
            [620.0, 720.0],
            [480.0, 480.0],
            "Highlighter",
            "highlighter-action",
        ),
        "paragraph-review" => (
            [380.0, 660.0],
            [320.0, 480.0],
            "Highlighter 段落对照",
            "highlighter-paragraph-review",
        ),
        _ => (
            [480.0, 640.0],
            [380.0, 420.0],
            "Highlighter",
            "highlighter-clipboard",
        ),
    };
    let mut viewport = egui::ViewportBuilder::default()
        .with_title(title)
        .with_app_id(app_id)
        .with_inner_size(size)
        .with_min_inner_size(min)
        .with_decorations(false)
        .with_resizable(true)
        .with_transparent(kind == "pin" || kind == "long-capture-overlay");
    if let Some((x, y, _, _)) = pin_window_bounds {
        viewport = viewport.with_position([x as f32, y as f32]);
    }
    if let Some((x, y)) = long_controller_position {
        viewport = viewport.with_position([x, y]);
    }
    if kind == "long-capture-controller" {
        // Parity with the WebView controller it replaces: a floating panel, off the
        // taskbar, pinned next to the selection (windowBounds from placeLongCaptureController).
        viewport = viewport
            .with_window_level(egui::WindowLevel::AlwaysOnTop)
            .with_taskbar(false)
            .with_resizable(false);
    }
    if kind == "capture-toolbar" {
        // Native capture toolbar parity: the fullscreen capture window is always-on-top
        // (screen-saver level), so the strip needs the same level or it starts behind it.
        // It is a fixed, non-resizable strip and stays off the taskbar; the Electron
        // domain sends its bottom-centre windowBounds so it does not open centred behind
        // the capture window either.
        viewport = viewport
            .with_window_level(egui::WindowLevel::AlwaysOnTop)
            .with_taskbar(false)
            .with_resizable(false);
        if let Some([x, y, width, height]) = capture_toolbar_bounds {
            viewport = viewport
                .with_position([x, y])
                .with_inner_size([width, height]);
        }
    }
    if kind == "capture-canvas" {
        // The capture editor covers the captured display, like the Electron capture
        // window it will replace: always-on-top, off the taskbar and a fixed size.
        viewport = viewport
            .with_window_level(egui::WindowLevel::AlwaysOnTop)
            .with_taskbar(false)
            .with_resizable(false);
        if let Some([x, y, _, _]) = capture_canvas_bounds {
            viewport = viewport.with_position([x, y]);
        }
    }
    if kind == "long-capture-overlay" {
        let display = long_overlay_payload.display_bounds;
        viewport = viewport
            .with_position([display.x, display.y])
            .with_resizable(false)
            .with_taskbar(false)
            .with_window_level(egui::WindowLevel::AlwaysOnTop)
            .with_mouse_passthrough(true);
    }
    if let Some(pin) = pin_json.as_ref() {
        let always_on_top = pin
            .get("alwaysOnTop")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(true);
        if always_on_top {
            viewport = viewport.with_window_level(egui::WindowLevel::AlwaysOnTop);
        }
        let click_through = pin
            .get("clickThrough")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        if click_through {
            viewport = viewport.with_mouse_passthrough(true);
        }
    }
    let viewport = if options.smoke {
        viewport
            .with_visible(false)
            .with_position([-32000.0, -32000.0])
    } else {
        viewport
    };
    let native_options = eframe::NativeOptions {
        viewport,
        ..Default::default()
    };
    if options.smoke {
        std::thread::spawn(|| {
            std::thread::sleep(Duration::from_secs(2));
            std::process::exit(0);
        });
    }
    eframe::run_native(
        title,
        native_options,
        Box::new(move |cc| {
            fonts::install(&cc.egui_ctx);
            Ok(Box::new(AuxApp::new(kind, workspace, options, cc)))
        }),
    )
}

struct AuxApp {
    kind: String,
    options: Options,
    bridge: Bridge,
    lang: Language,
    theme_mode: ThemeMode,
    theme: Theme,
    radius: f32,
    icons: IconCache,
    images: ImageCache,
    panel: ClipboardPanel,
    search: SearchPanel,
    recognition_payload: RecognitionPayload,
    recognition_state: RecognitionState,
    image_split_payload: ImageSplitPayload,
    image_split_state: ImageSplitState,
    image_split_file_path: String,
    image_split_pending: Option<u64>,
    image_split_smart_pending: Option<u64>,
    image_split_smart_requested: bool,
    image_split_ocr_pending: Option<u64>,
    document_payload: DocumentPayload,
    document_state: DocumentState,
    pin_payload: PinPayload,
    pin_state: PinState,
    pin_file_path: String,
    pin_id: String,
    pin_cursor: u64,
    pin_poll_pending: Option<u64>,
    pin_ready_sent: bool,
    pin_last_outer: Option<[f32; 4]>,
    pin_expected_outer: Option<[f32; 4]>,
    record_payload: RecordControlPayload,
    record_state: RecordControlState,
    record_poll_pending: Option<u64>,
    long_overlay_payload: LongCaptureOverlayPayload,
    long_overlay_state: LongCaptureOverlayState,
    long_overlay_poll_pending: Option<u64>,
    long_overlay_editing_applied: bool,
    record_editor_payload: RecordEditorPayload,
    record_editor_state: RecordEditorState,
    record_editor_export_pending: Option<u64>,
    record_editor_export_status_pending: Option<u64>,
    record_editor_export_task_id: String,
    record_editor_export_request_id: String,
    record_editor_reload_pending: Option<u64>,
    record_editor_preview: Option<egui::TextureHandle>,
    record_editor_thumbnail_pending: Option<u64>,
    record_editor_thumbnail_time_ms: Option<u64>,
    record_editor_thumbnail_last_at_s: Option<f64>,
    record_editor_open_webview_pending: Option<u64>,
    record_editor_save_pending: Option<u64>,
    record_editor_rename_pending: Option<u64>,
    record_editor_reveal_pending: Option<u64>,
    record_editor_cancel_pending: Option<u64>,
    record_editor_salvage_pending: Option<u64>,
    record_editor_salvage_cancel_pending: Option<u64>,
    record_editor_rerecord_pending: Option<u64>,
    record_editor_back_pending: Option<u64>,
    capture_toolbar_state: CaptureToolbarState,
    capture_toolbar_poll_pending: Option<u64>,
    capture_toolbar_pending: Option<(CaptureToolbarPending, Instant)>,
    capture_canvas_payload: CaptureCanvasPayload,
    capture_canvas_state: CaptureCanvasState,
    capture_canvas_texture: Option<egui::TextureHandle>,
    capture_canvas_pixels: Option<std::sync::Arc<image::RgbaImage>>,
    long_controller_payload: LongCaptureControllerPayload,
    long_controller_state: LongCaptureControllerState,
    long_controller_poll_pending: Option<u64>,
    long_controller_local_until: Option<Instant>,
    long_controller_preview: Option<egui::TextureHandle>,
    long_controller_preview_key: String,
    action_payload: ActionPayload,
    action_state: ActionState,
    action_cursor: u64,
    action_poll_pending: Option<u64>,
    paragraph_payload: ParagraphPayload,
    paragraph_state: ParagraphState,
    paragraph_poll_pending: Option<u64>,
    quit_on_blur: bool,
    was_focused: bool,
}

impl AuxApp {
    fn new(
        kind: String,
        workspace: Workspace,
        options: Options,
        cc: &eframe::CreationContext<'_>,
    ) -> Self {
        let lang = options
            .lang
            .unwrap_or_else(|| Language::from_setting(&workspace.settings.language));
        let theme_mode = options
            .theme
            .unwrap_or_else(|| ThemeMode::from_setting(&workspace.settings.theme));
        let radius = workspace.settings.radius();
        let accent = crate::theme::parse_hex_color(&workspace.settings.main_color)
            .unwrap_or(Color32::from_rgb(0xc2, 0x41, 0x0c));
        let mode = Theme::resolve_mode(theme_mode, &cc.egui_ctx);
        let bridge = if options.demo {
            Bridge::offline()
        } else {
            Bridge::discover(&options)
        };
        bridge.attach_context(&cc.egui_ctx);
        let recognition_payload = options
            .payload
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| RecognitionPayload::from_json_text(&text).ok())
            .unwrap_or_default();
        let image_split_payload = options
            .payload
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| ImageSplitPayload::from_json_text(&text).ok())
            .unwrap_or_default();
        let image_split_file_path = options
            .payload
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
            .and_then(|value| {
                value
                    .get("filePath")
                    .and_then(|item| item.as_str())
                    .map(str::to_owned)
            })
            .unwrap_or_default();
        let image_split_state = ImageSplitState::new(&image_split_payload);
        let document_payload = options
            .payload
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| DocumentPayload::from_json_text(&text).ok())
            .unwrap_or_default();
        let document_state = DocumentState::default();
        let pin_payload = options
            .payload
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| PinPayload::from_json_text(&text).ok())
            .unwrap_or_default();
        let pin_state = PinState::new(&pin_payload);
        let pin_file_path = options
            .payload
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
            .and_then(|value| {
                value
                    .get("filePath")
                    .and_then(|item| item.as_str())
                    .map(str::to_owned)
            })
            .unwrap_or_default();
        let pin_id = options
            .payload
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
            .and_then(|value| {
                value
                    .get("pinId")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned)
            })
            .unwrap_or_default();
        let pin_window = kind == "pin";
        let record_payload = options
            .payload
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| RecordControlPayload::from_json_text(&text).ok())
            .unwrap_or_default();
        let record_state = RecordControlState::default();
        let long_overlay_payload = options
            .payload
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| LongCaptureOverlayPayload::from_json_text(&text).ok())
            .unwrap_or_default();
        let long_overlay_state = LongCaptureOverlayState::new(&long_overlay_payload);
        let record_editor_payload = options
            .payload
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| RecordEditorPayload::from_json_text(&text).ok())
            .unwrap_or_default();
        let record_editor_state = RecordEditorState::new(&record_editor_payload);
        let capture_toolbar_state = options
            .payload
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
            .map(|value| CaptureToolbarState::parse(&value))
            .unwrap_or_default();
        let capture_canvas_payload = if kind == "capture-canvas" {
            options
                .payload
                .as_deref()
                .and_then(|path| std::fs::read_to_string(path).ok())
                .and_then(|text| CaptureCanvasPayload::from_json_text(&text).ok())
                .unwrap_or_default()
        } else {
            CaptureCanvasPayload::default()
        };
        let capture_canvas_state = CaptureCanvasState::new(&capture_canvas_payload);
        let capture_canvas_pixels = if kind == "capture-canvas" {
            aux_capture_canvas::decode_image(&capture_canvas_payload).map(std::sync::Arc::new)
        } else {
            None
        };
        let capture_canvas_texture = capture_canvas_pixels
            .as_deref()
            .map(|pixels| aux_capture_canvas::texture_from_image(&cc.egui_ctx, pixels));
        let long_controller_payload = options
            .payload
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| LongCaptureControllerPayload::from_json_text(&text).ok())
            .unwrap_or_default();
        let long_controller_state = LongCaptureControllerState::default();
        let action_payload = options
            .payload
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| ActionPayload::from_json_text(&text).ok())
            .unwrap_or_default();
        let mut action_state = ActionState::default();
        action_state.load(&action_payload);
        let action_cursor = 0;
        let action_poll_pending = None;
        let paragraph_payload = options
            .payload
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| ParagraphPayload::from_json_text(&text).ok())
            .unwrap_or_default();
        let paragraph_state = ParagraphState::default();
        // Neither the capture toolbar nor the long-capture controller may close on blur:
        // clicking the capture canvas / overlay takes focus away while the window is
        // still the active toolbar / control panel.
        let quit_on_blur = !options.demo
            && !pin_window
            && kind != "capture-toolbar"
            && kind != "long-capture-controller";
        // The capture canvas shares the toolbar's focus story: clicking the separate
        // native toolbar window takes focus away and must not close the canvas.
        let quit_on_blur = quit_on_blur && kind != "capture-canvas";
        // The record editor is an ordinary document window (the WebView editor never
        // closes on blur): an Alt+Tab or a modal export dialog must not drop the edit.
        let quit_on_blur = quit_on_blur && kind != "record-editor";
        Self {
            kind,
            quit_on_blur,
            options,
            bridge,
            lang,
            theme_mode,
            theme: Theme::new(mode, accent, radius),
            radius,
            icons: IconCache::default(),
            images: ImageCache::default(),
            panel: ClipboardPanel::default(),
            search: SearchPanel::default(),
            recognition_payload,
            recognition_state: RecognitionState::default(),
            image_split_payload,
            image_split_state,
            image_split_file_path,
            image_split_pending: None,
            image_split_smart_pending: None,
            image_split_smart_requested: false,
            image_split_ocr_pending: None,
            document_payload,
            document_state,
            pin_payload,
            pin_state,
            pin_file_path,
            pin_id,
            pin_cursor: 0,
            pin_poll_pending: None,
            pin_ready_sent: false,
            pin_last_outer: None,
            pin_expected_outer: None,
            record_payload,
            record_state,
            record_poll_pending: None,
            long_overlay_payload,
            long_overlay_state,
            long_overlay_poll_pending: None,
            long_overlay_editing_applied: false,
            record_editor_payload,
            record_editor_state,
            record_editor_export_pending: None,
            record_editor_export_status_pending: None,
            record_editor_export_task_id: String::new(),
            record_editor_export_request_id: String::new(),
            record_editor_reload_pending: None,
            record_editor_preview: None,
            record_editor_thumbnail_pending: None,
            record_editor_thumbnail_time_ms: None,
            record_editor_thumbnail_last_at_s: None,
            record_editor_open_webview_pending: None,
            record_editor_save_pending: None,
            record_editor_rename_pending: None,
            record_editor_reveal_pending: None,
            record_editor_cancel_pending: None,
            record_editor_salvage_pending: None,
            record_editor_salvage_cancel_pending: None,
            record_editor_rerecord_pending: None,
            record_editor_back_pending: None,
            capture_toolbar_state,
            capture_toolbar_poll_pending: None,
            capture_toolbar_pending: None,
            capture_canvas_payload,
            capture_canvas_state,
            capture_canvas_texture,
            capture_canvas_pixels,
            long_controller_payload,
            long_controller_state,
            long_controller_poll_pending: None,
            long_controller_local_until: None,
            long_controller_preview: None,
            long_controller_preview_key: String::new(),
            action_payload,
            action_state,
            action_cursor,
            action_poll_pending,
            paragraph_payload,
            paragraph_state,
            paragraph_poll_pending: None,
            was_focused: false,
        }
    }

    /// Apply one main -> window pin command drained from `pin.poll`.
    fn apply_pin_command(
        &mut self,
        ctx: &egui::Context,
        command: &serde_json::Value,
        close: &mut bool,
    ) {
        let kind = command
            .get("type")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        match kind {
            "show" => {
                ctx.send_viewport_cmd(egui::ViewportCommand::Visible(true));
                let level = if self.pin_state.always_on_top() {
                    egui::WindowLevel::AlwaysOnTop
                } else {
                    egui::WindowLevel::Normal
                };
                ctx.send_viewport_cmd(egui::ViewportCommand::WindowLevel(level));
            }
            "hide" => ctx.send_viewport_cmd(egui::ViewportCommand::Visible(false)),
            "focus" => ctx.send_viewport_cmd(egui::ViewportCommand::Focus),
            "close" => *close = true,
            "bounds" => {
                let x = command.get("x").and_then(serde_json::Value::as_f64);
                let y = command.get("y").and_then(serde_json::Value::as_f64);
                let width = command.get("width").and_then(serde_json::Value::as_f64);
                let height = command.get("height").and_then(serde_json::Value::as_f64);
                if let (Some(x), Some(y)) = (x, y) {
                    ctx.send_viewport_cmd(egui::ViewportCommand::OuterPosition(egui::pos2(
                        x as f32, y as f32,
                    )));
                }
                if let (Some(width), Some(height)) = (width, height) {
                    ctx.send_viewport_cmd(egui::ViewportCommand::InnerSize(egui::vec2(
                        width as f32,
                        height as f32,
                    )));
                }
                if let (Some(x), Some(y), Some(width), Some(height)) = (x, y, width, height) {
                    self.pin_expected_outer =
                        Some([x as f32, y as f32, width as f32, height as f32]);
                }
            }
            "opacity" => {
                if let Some(value) = command.get("value").and_then(serde_json::Value::as_f64) {
                    self.pin_state.set_opacity(value as f32);
                }
            }
            "zoom" => {
                if let Some(value) = command.get("value").and_then(serde_json::Value::as_f64) {
                    self.pin_state.set_zoom(value as f32);
                }
            }
            "rotation" => {
                if let Some(degrees) = command.get("degrees").and_then(serde_json::Value::as_i64) {
                    self.pin_state.set_rotation(degrees as i32);
                }
            }
            "click-through" => {
                let enabled = command
                    .get("enabled")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false);
                self.pin_state.set_click_through(enabled);
                ctx.send_viewport_cmd(egui::ViewportCommand::MousePassthrough(enabled));
            }
            "always-on-top" => {
                let enabled = command
                    .get("enabled")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(true);
                self.pin_state.set_always_on_top(enabled);
                let level = if enabled {
                    egui::WindowLevel::AlwaysOnTop
                } else {
                    egui::WindowLevel::Normal
                };
                ctx.send_viewport_cmd(egui::ViewportCommand::WindowLevel(level));
            }
            "image" => {
                // A live-window frame: swap the picture and acknowledge it with
                // `frame-shown`, the native counterpart of the WebView pin's
                // `shown` live command (the stream waits for that ack).
                let previous_texture = self.pin_state.texture_key().to_owned();
                if let Some(ack) = aux_pin::apply_image_command(
                    &mut self.pin_payload,
                    &mut self.pin_state,
                    command,
                ) {
                    // A frame gets a fresh signature key: release the replaced
                    // picture's cached texture so a 5 fps stream cannot grow the
                    // window's ImageCache without bound.
                    self.images.forget_bytes(&previous_texture);
                    if let (Some(generation), Some(sequence)) = (ack.generation, ack.sequence) {
                        self.bridge.call(
                            "pin.action",
                            serde_json::json!({
                                "pinId": self.pin_id,
                                "action": "frame-shown",
                                "generation": generation,
                                "sequence": sequence
                            }),
                        );
                    }
                }
            }
            "ocr-blocks" | "ocr-status" => {
                aux_pin::apply_ocr_command(&mut self.pin_state, command);
            }
            _ => {}
        }
    }

    /// Tell the host when the user dragged the native window, so bounds, snapping,
    /// tray listing and workspace snapshots stay authoritative in the pin domain.
    fn report_pin_outer(&mut self, ctx: &egui::Context) {
        let Some(outer) = ctx.input(|input| input.viewport().outer_rect) else {
            return;
        };
        let current = [outer.min.x, outer.min.y, outer.width(), outer.height()];
        let changed = self.pin_last_outer.is_some_and(|last| {
            (last[0] - current[0]).abs() > 0.5
                || (last[1] - current[1]).abs() > 0.5
                || (last[2] - current[2]).abs() > 0.5
                || (last[3] - current[3]).abs() > 0.5
        });
        if !changed {
            if self.pin_last_outer.is_none() {
                self.pin_last_outer = Some(current);
            }
            return;
        }
        self.pin_last_outer = Some(current);
        if let Some(expected) = self.pin_expected_outer.take() {
            let same = (expected[0] - current[0]).abs() <= 2.0
                && (expected[1] - current[1]).abs() <= 2.0
                && (expected[2] - current[2]).abs() <= 2.0
                && (expected[3] - current[3]).abs() <= 2.0;
            if same {
                return;
            }
        }
        let alt = ctx.input(|input| input.modifiers.alt);
        self.bridge.call(
            "pin.action",
            serde_json::json!({
                "pinId": self.pin_id,
                "action": "moved",
                "x": current[0].round(),
                "y": current[1].round(),
                "width": current[2].round(),
                "height": current[3].round(),
                "altKey": alt
            }),
        );
    }

    /// Adopt a polled long-capture controller snapshot unless a local edit is in
    /// flight: a pointer drag (DragValue), a focused text edit, or the short grace
    /// window after a local action whose bridge call has not landed yet.
    fn adopt_long_controller_state(
        &mut self,
        ctx: &egui::Context,
        next: LongCaptureControllerState,
    ) -> bool {
        let grace = self
            .long_controller_local_until
            .is_some_and(|until| Instant::now() < until);
        if !aux_long_capture_controller::should_adopt_polled(
            ctx.is_using_pointer(),
            ctx.wants_keyboard_input(),
            grace,
        ) {
            return false;
        }
        self.long_controller_local_until = None;
        self.long_controller_state.adopt(next)
    }

    /// Decode the controller's reported preview PNG once per change and upload it
    /// as an egui texture. The snapshot is polled every 200ms and repeats the same
    /// base64 until the renderer reports a new (throttled) thumbnail, so compare the
    /// encoded string before decoding rather than decoding on every poll.
    fn sync_long_controller_preview(&mut self, ctx: &egui::Context) {
        let encoded = self.long_controller_state.preview_base64.clone();
        if encoded == self.long_controller_preview_key {
            return;
        }
        self.long_controller_preview_key.clear();
        self.long_controller_preview = None;
        if encoded.is_empty() {
            return;
        }
        let Some(bytes) = crate::aux_record_editor::decode_base64(&encoded) else {
            return;
        };
        let Ok(image) = image::load_from_memory(&bytes) else {
            return;
        };
        let rgba = image.to_rgba8();
        let color = egui::ColorImage::from_rgba_unmultiplied(
            [rgba.width() as usize, rgba.height() as usize],
            rgba.as_raw(),
        );
        self.long_controller_preview = Some(ctx.load_texture(
            "long-capture-controller-preview",
            color,
            egui::TextureOptions::LINEAR,
        ));
        self.long_controller_preview_key = encoded;
    }
}

impl eframe::App for AuxApp {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        let mode = Theme::resolve_mode(self.theme_mode, ctx);
        if mode != self.theme.mode {
            self.theme = Theme::new(mode, self.theme.accent, self.radius);
        }
        self.theme.apply(ctx);
        let palette = self.theme.palette.clone();
        if let Some(id) = self.image_split_pending {
            match self.bridge.take(id) {
                Some(Reply::Ok(value)) => {
                    if value.get("canceled").and_then(serde_json::Value::as_bool) != Some(true) {
                        let payload = ImageSplitPayload::parse(&value);
                        if payload.image.is_some() {
                            self.image_split_file_path = value
                                .get("filePath")
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or_default()
                                .to_owned();
                            self.image_split_state = ImageSplitState::new(&payload);
                            self.image_split_payload = payload;
                        }
                    }
                    self.image_split_pending = None;
                }
                Some(Reply::Err(_)) => self.image_split_pending = None,
                None => ctx.request_repaint_after(Duration::from_millis(50)),
            }
        }
        if let Some(id) = self.image_split_smart_pending {
            match self.bridge.take(id) {
                Some(Reply::Ok(value)) => {
                    if let Some(positions) =
                        value.get("positions").and_then(serde_json::Value::as_array)
                    {
                        let positions = positions
                            .iter()
                            .filter_map(serde_json::Value::as_u64)
                            .map(|at| at as u32)
                            .collect::<Vec<_>>();
                        self.image_split_state.apply_smart_positions(&positions);
                    }
                    self.image_split_smart_pending = None;
                }
                Some(Reply::Err(_)) => self.image_split_smart_pending = None,
                None => ctx.request_repaint_after(Duration::from_millis(50)),
            }
        }
        if let Some(id) = self.image_split_ocr_pending {
            if let Some(reply) = self.bridge.take(id) {
                let boxes = match reply {
                    Reply::Ok(value) => value
                        .get("boxes")
                        .and_then(serde_json::Value::as_array)
                        .map(|items| {
                            items
                                .iter()
                                .filter_map(|item| {
                                    Some(OcrBox {
                                        x0: item.get("x0")?.as_u64()? as u32,
                                        y0: item.get("y0")?.as_u64()? as u32,
                                        x1: item.get("x1")?.as_u64()? as u32,
                                        y1: item.get("y1")?.as_u64()? as u32,
                                    })
                                })
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default(),
                    Reply::Err(_) => Vec::new(),
                };
                self.image_split_state.apply_ocr_boxes(&boxes);
                self.image_split_ocr_pending = None;
                let id = self.bridge.call(
                    "image-split.smart-cuts",
                    serde_json::json!({
                        "filePath": self.image_split_file_path,
                        "width": self.image_split_payload.width,
                        "height": self.image_split_payload.height,
                        "axis": self.image_split_state.axis().as_str(),
                        "count": self.image_split_state.count(),
                        "ocrBoxes": boxes.iter().map(|item| serde_json::json!({
                            "x0": item.x0,
                            "y0": item.y0,
                            "x1": item.x1,
                            "y1": item.y1
                        })).collect::<Vec<_>>()
                    }),
                );
                self.image_split_smart_pending = Some(id);
            } else {
                ctx.request_repaint_after(Duration::from_millis(50));
            }
        }
        if self.kind == "image-split"
            && !self.image_split_smart_requested
            && self.image_split_payload.mode == "smart"
            && !self.image_split_file_path.is_empty()
            && self.image_split_payload.image.is_some()
        {
            self.image_split_smart_requested = true;
            let id = self.bridge.call(
                "image-split.ocr-boxes",
                serde_json::json!({
                    "filePath": self.image_split_file_path,
                    "width": self.image_split_payload.width,
                    "height": self.image_split_payload.height
                }),
            );
            self.image_split_ocr_pending = Some(id);
        }
        if self.kind == "action" && !self.action_payload.stream_id.is_empty() {
            if let Some(id) = self.action_poll_pending {
                if let Some(reply) = self.bridge.take(id) {
                    self.action_poll_pending = None;
                    if let Reply::Ok(value) = reply {
                        if value.get("closed").and_then(serde_json::Value::as_bool) == Some(true) {
                            self.action_payload.stream_id.clear();
                        } else {
                            self.action_cursor = value
                                .get("cursor")
                                .and_then(serde_json::Value::as_u64)
                                .unwrap_or(self.action_cursor);
                            if let Some(events) =
                                value.get("events").and_then(serde_json::Value::as_array)
                            {
                                for event in events {
                                    let channel = event
                                        .get("channel")
                                        .and_then(serde_json::Value::as_str)
                                        .unwrap_or_default();
                                    let payload = event
                                        .get("payload")
                                        .cloned()
                                        .unwrap_or(serde_json::Value::Null);
                                    let action_event = match channel {
                                        "stream:data" => Some(ActionEvent::Delta {
                                            text: payload
                                                .get("content")
                                                .and_then(serde_json::Value::as_str)
                                                .unwrap_or_default()
                                                .to_owned(),
                                        }),
                                        "stream:reasoning" => Some(ActionEvent::Reasoning {
                                            text: payload
                                                .get("content")
                                                .and_then(serde_json::Value::as_str)
                                                .unwrap_or_default()
                                                .to_owned(),
                                        }),
                                        "stream:done" => Some(ActionEvent::Done),
                                        "stream:error" => Some(ActionEvent::Error(
                                            payload
                                                .get("error")
                                                .and_then(serde_json::Value::as_str)
                                                .unwrap_or("request failed")
                                                .to_owned(),
                                        )),
                                        "action:start" => Some(ActionEvent::Start {
                                            payload: ActionPayload::parse(&payload),
                                        }),
                                        _ => None,
                                    };
                                    if let Some(action_event) = action_event {
                                        aux_action::apply(&mut self.action_state, &action_event);
                                    }
                                }
                            }
                        }
                    }
                }
                ctx.request_repaint_after(Duration::from_millis(80));
            } else {
                let id = self.bridge.call(
                    "action.poll",
                    serde_json::json!({
                        "streamId": self.action_payload.stream_id,
                        "since": self.action_cursor
                    }),
                );
                self.action_poll_pending = Some(id);
                ctx.request_repaint_after(Duration::from_millis(80));
            }
        }
        if self.kind == "paragraph-review" && !self.paragraph_payload.review_id.is_empty() {
            if let Some(id) = self.paragraph_poll_pending {
                if let Some(reply) = self.bridge.take(id) {
                    self.paragraph_poll_pending = None;
                    if let Reply::Ok(value) = reply {
                        if !value.is_null() {
                            let mut next = value;
                            next["reviewId"] =
                                serde_json::Value::String(self.paragraph_payload.review_id.clone());
                            self.paragraph_payload = ParagraphPayload::parse(&next);
                        }
                    }
                }
                ctx.request_repaint_after(Duration::from_millis(200));
            } else {
                let id = self.bridge.call(
                    "paragraph.state",
                    serde_json::json!({ "reviewId": self.paragraph_payload.review_id }),
                );
                self.paragraph_poll_pending = Some(id);
                ctx.request_repaint_after(Duration::from_millis(200));
            }
        }
        let mut close = false;
        // OS close (Alt+F4 / taskbar Close): winit asks to close the window without going
        // through the custom Close button. Flush a dirty trim through the same
        // request_close path (cancel this close; the save reply handler closes for real).
        if self.kind == "record-editor"
            && ctx.input(|input| input.viewport().close_requested())
            && !self
                .record_editor_state
                .request_close(ctx.input(|input| input.time))
        {
            ctx.send_viewport_cmd(egui::ViewportCommand::CancelClose);
            ctx.request_repaint();
        }
        if self.kind == "pin" && !self.pin_id.is_empty() && self.bridge.online() {
            if let Some(id) = self.pin_poll_pending {
                if let Some(reply) = self.bridge.take(id) {
                    self.pin_poll_pending = None;
                    if let Reply::Ok(value) = reply {
                        self.pin_cursor = value
                            .get("cursor")
                            .and_then(serde_json::Value::as_u64)
                            .unwrap_or(self.pin_cursor);
                        if let Some(commands) =
                            value.get("commands").and_then(serde_json::Value::as_array)
                        {
                            for command in commands {
                                self.apply_pin_command(ctx, command, &mut close);
                            }
                        }
                    }
                }
                ctx.request_repaint_after(Duration::from_millis(50));
            } else {
                let id = self.bridge.call(
                    "pin.poll",
                    serde_json::json!({ "pinId": self.pin_id, "since": self.pin_cursor }),
                );
                self.pin_poll_pending = Some(id);
                ctx.request_repaint_after(Duration::from_millis(50));
            }
        }
        let focused = ctx.input(|input| input.viewport().focused.unwrap_or(true));
        if self.kind == "capture-toolbar" && self.was_focused && !focused {
            // The capture editor is always-on-top too (Electron screen-saver level): clicking
            // it can raise it above the toolbar inside the topmost band. Re-assert the level
            // without focusing the toolbar. winit only calls SetWindowPos when the flag
            // changes, so drop to Normal for one command and put it back.
            ctx.send_viewport_cmd(egui::ViewportCommand::WindowLevel(
                egui::WindowLevel::Normal,
            ));
            ctx.send_viewport_cmd(egui::ViewportCommand::WindowLevel(
                egui::WindowLevel::AlwaysOnTop,
            ));
        }
        if self.kind == "record-control" && self.bridge.online() {
            if let Some(id) = self.record_poll_pending {
                if let Some(reply) = self.bridge.take(id) {
                    self.record_poll_pending = None;
                    if let Reply::Ok(value) = reply {
                        if value.is_object() {
                            let next = RecordControlState::parse(&value);
                            self.record_state.adopt(next);
                        }
                    }
                }
                ctx.request_repaint_after(Duration::from_millis(200));
            } else {
                let id = self
                    .bridge
                    .call("record.control-state", serde_json::json!({}));
                self.record_poll_pending = Some(id);
                ctx.request_repaint_after(Duration::from_millis(200));
            }
        }
        if self.kind == "capture-toolbar" && self.bridge.online() {
            if let Some(id) = self.capture_toolbar_poll_pending {
                if let Some(reply) = self.bridge.take(id) {
                    self.capture_toolbar_poll_pending = None;
                    match reply {
                        Reply::Ok(value) if value.is_null() => close = true,
                        Reply::Ok(value) if value.is_object() => {
                            let next = CaptureToolbarState::parse(&value);
                            let pending = self
                                .capture_toolbar_pending
                                .filter(|(_, at)| at.elapsed() < CAPTURE_TOOLBAR_PENDING_TTL)
                                .map(|(pending, _)| pending)
                                .unwrap_or_default();
                            if self.capture_toolbar_state.adopt_polled(next, pending) {
                                self.capture_toolbar_pending = None;
                            }
                        }
                        _ => {}
                    }
                }
                ctx.request_repaint_after(CAPTURE_TOOLBAR_POLL_INTERVAL);
            } else {
                let id = self
                    .bridge
                    .call("capture.toolbar-state", serde_json::json!({}));
                self.capture_toolbar_poll_pending = Some(id);
                ctx.request_repaint_after(CAPTURE_TOOLBAR_POLL_INTERVAL);
            }
        }
        if self.kind == "record-editor" && self.bridge.online() {
            if let Some(id) = self.record_editor_export_pending {
                if let Some(reply) = self.bridge.take(id) {
                    self.record_editor_export_pending = None;
                    match reply {
                        Reply::Ok(value) => {
                            let status = value
                                .get("status")
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or_default();
                            if status == "accepted" {
                                self.record_editor_export_task_id = value
                                    .get("task")
                                    .and_then(|task| task.get("taskId"))
                                    .and_then(serde_json::Value::as_str)
                                    .unwrap_or_default()
                                    .to_string();
                                self.record_editor_export_request_id = value
                                    .get("requestId")
                                    .and_then(serde_json::Value::as_str)
                                    .unwrap_or_default()
                                    .to_string();
                                let target = value
                                    .get("targetPath")
                                    .and_then(serde_json::Value::as_str)
                                    .unwrap_or_default()
                                    .to_string();
                                self.record_editor_state.export_accepted(target);
                            } else {
                                self.record_editor_state.export_status = ExportStatus::Failed;
                                self.record_editor_state.export_detail = value
                                    .get("code")
                                    .and_then(serde_json::Value::as_str)
                                    .unwrap_or("export-failed")
                                    .to_string();
                            }
                        }
                        Reply::Err(message) => {
                            self.record_editor_state.export_status = ExportStatus::Failed;
                            self.record_editor_state.export_detail = message;
                        }
                    }
                    ctx.request_repaint();
                } else {
                    ctx.request_repaint_after(Duration::from_millis(80));
                }
            }
            if let Some(id) = self.record_editor_reload_pending {
                if let Some(reply) = self.bridge.take(id) {
                    self.record_editor_reload_pending = None;
                    if let Reply::Ok(value) = reply {
                        if value.get("ok").and_then(serde_json::Value::as_bool) == Some(true) {
                            if let Ok(next) =
                                RecordEditorPayload::from_json_text(&value.to_string())
                            {
                                self.record_editor_state = RecordEditorState::new(&next);
                                self.record_editor_payload = next;
                                self.record_editor_preview = None;
                                self.record_editor_thumbnail_pending = None;
                                self.record_editor_thumbnail_time_ms = None;
                                self.record_editor_thumbnail_last_at_s = None;
                            }
                        }
                    }
                    ctx.request_repaint();
                } else {
                    ctx.request_repaint_after(Duration::from_millis(80));
                }
            }
            // The still preview follows the playhead cursor (one request in flight at a time).
            // During playback a fresh frame is requested at most every 100 ms; trim drags
            // suppress new requests until the drag ends.
            if let Some(id) = self.record_editor_save_pending {
                if let Some(reply) = self.bridge.take(id) {
                    self.record_editor_save_pending = None;
                    match reply {
                        Reply::Ok(value) => {
                            if value.get("ok").and_then(serde_json::Value::as_bool) == Some(true) {
                                let revision = value
                                    .get("revision")
                                    .and_then(serde_json::Value::as_u64)
                                    .unwrap_or(0);
                                self.record_editor_state.apply_draft_saved(revision);
                                if self.record_editor_state.take_close_after_save()
                                    && self.record_editor_state.pending_after_save.is_none()
                                {
                                    close = true;
                                }
                            } else {
                                let code = value
                                    .get("code")
                                    .and_then(serde_json::Value::as_str)
                                    .unwrap_or("save-failed")
                                    .to_owned();
                                self.record_editor_state.apply_draft_failed(&code);
                            }
                        }
                        Reply::Err(_) => {
                            self.record_editor_state.apply_draft_failed("save-failed");
                        }
                    }
                    ctx.request_repaint();
                } else {
                    ctx.request_repaint_after(Duration::from_millis(80));
                }
            }
            if let Some(id) = self.record_editor_rename_pending {
                if let Some(reply) = self.bridge.take(id) {
                    self.record_editor_rename_pending = None;
                    match reply {
                        Reply::Ok(value) => {
                            if value.get("ok").and_then(serde_json::Value::as_bool) == Some(true) {
                                let name = value
                                    .get("project")
                                    .and_then(|project| project.get("name"))
                                    .and_then(serde_json::Value::as_str)
                                    .unwrap_or_default()
                                    .to_owned();
                                if !name.is_empty() {
                                    self.record_editor_payload.name = name.clone();
                                }
                                self.record_editor_state.apply_rename_saved(&name);
                            } else {
                                let code = value
                                    .get("code")
                                    .and_then(serde_json::Value::as_str)
                                    .unwrap_or("rename-failed")
                                    .to_owned();
                                self.record_editor_state.apply_rename_failed(&code);
                            }
                        }
                        Reply::Err(_) => {
                            self.record_editor_state
                                .apply_rename_failed("rename-failed");
                        }
                    }
                    ctx.request_repaint();
                } else {
                    ctx.request_repaint_after(Duration::from_millis(80));
                }
            }
            if let Some(id) = self.record_editor_reveal_pending {
                if let Some(reply) = self.bridge.take(id) {
                    self.record_editor_reveal_pending = None;
                    let failure = match reply {
                        Reply::Err(message) => Some(message),
                        Reply::Ok(value) => {
                            if value.get("ok").and_then(serde_json::Value::as_bool) == Some(false) {
                                Some(
                                    value
                                        .get("code")
                                        .and_then(serde_json::Value::as_str)
                                        .unwrap_or("reveal-failed")
                                        .to_owned(),
                                )
                            } else {
                                None
                            }
                        }
                    };
                    self.record_editor_state.reveal_error = failure.unwrap_or_default();
                    ctx.request_repaint();
                } else {
                    ctx.request_repaint_after(Duration::from_millis(80));
                }
            }
            if let Some(id) = self.record_editor_cancel_pending {
                if let Some(reply) = self.bridge.take(id) {
                    self.record_editor_cancel_pending = None;
                    match reply {
                        Reply::Ok(value) => {
                            let ok =
                                value.get("ok").and_then(serde_json::Value::as_bool) == Some(true);
                            let state_name = value
                                .get("state")
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or_default();
                            let code = value
                                .get("code")
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or_default();
                            self.record_editor_state
                                .apply_export_cancel_result(ok, state_name, code);
                        }
                        Reply::Err(message) => {
                            self.record_editor_state
                                .apply_export_cancel_result(false, "", &message);
                        }
                    }
                    if self.record_editor_state.export_status.is_terminal() {
                        self.record_editor_export_task_id.clear();
                        self.record_editor_export_request_id.clear();
                        self.record_editor_export_status_pending = None;
                    }
                    ctx.request_repaint();
                } else {
                    ctx.request_repaint_after(Duration::from_millis(80));
                }
            }
            if let Some(id) = self.record_editor_salvage_pending {
                if let Some(reply) = self.bridge.take(id) {
                    self.record_editor_salvage_pending = None;
                    // A cancel answer may already have won the race: a late salvage receipt
                    // must not swap the preview or rewrite the cancelled status (the WebView
                    // invalidates its receipt the same way).
                    let cancelled =
                        self.record_editor_state.salvage_status == SalvageStatus::Cancelled;
                    match reply {
                        Reply::Ok(value) => {
                            if value.get("ok").and_then(serde_json::Value::as_bool) == Some(true) {
                                if !cancelled {
                                    if let Ok(next) =
                                        RecordEditorPayload::from_json_text(&value.to_string())
                                    {
                                        let salvaged = value
                                            .get("salvaged")
                                            .and_then(serde_json::Value::as_bool)
                                            .unwrap_or(true);
                                        let duration = value
                                            .get("durationMs")
                                            .and_then(serde_json::Value::as_u64)
                                            .unwrap_or(0);
                                        self.record_editor_state = RecordEditorState::new(&next);
                                        self.record_editor_state
                                            .apply_salvage_success(salvaged, duration);
                                        self.record_editor_payload = next;
                                        self.record_editor_preview = None;
                                        self.record_editor_thumbnail_pending = None;
                                        self.record_editor_thumbnail_time_ms = None;
                                        self.record_editor_thumbnail_last_at_s = None;
                                    }
                                }
                            } else if !cancelled {
                                let reason = value
                                    .get("reason")
                                    .and_then(|reason| reason.get("code"))
                                    .and_then(serde_json::Value::as_str)
                                    .unwrap_or_default();
                                let code = value
                                    .get("code")
                                    .and_then(serde_json::Value::as_str)
                                    .unwrap_or("salvage-failed");
                                let effective = if reason.is_empty() { code } else { reason };
                                self.record_editor_state.apply_salvage_failure(effective);
                            }
                        }
                        Reply::Err(_) => {
                            if !cancelled {
                                self.record_editor_state
                                    .apply_salvage_failure("salvage-failed");
                            }
                        }
                    }
                    ctx.request_repaint();
                } else {
                    ctx.request_repaint_after(Duration::from_millis(80));
                }
            }
            if let Some(id) = self.record_editor_salvage_cancel_pending {
                if let Some(reply) = self.bridge.take(id) {
                    self.record_editor_salvage_cancel_pending = None;
                    let ok = matches!(
                        &reply,
                        Reply::Ok(value)
                            if value.get("ok").and_then(serde_json::Value::as_bool) == Some(true)
                    );
                    // Only a still-cancelling editor adopts the cancel answer: a salvage
                    // reply handled first already reset the state to a terminal status.
                    if self.record_editor_state.salvage_status == SalvageStatus::Cancelling {
                        self.record_editor_state.apply_salvage_cancel(ok);
                    }
                    ctx.request_repaint();
                } else {
                    ctx.request_repaint_after(Duration::from_millis(80));
                }
            }
            if let Some(id) = self.record_editor_rerecord_pending {
                if let Some(reply) = self.bridge.take(id) {
                    self.record_editor_rerecord_pending = None;
                    let failure = match reply {
                        Reply::Err(message) => Some(message),
                        Reply::Ok(value) => {
                            if value.get("ok").and_then(serde_json::Value::as_bool) == Some(false) {
                                Some(
                                    value
                                        .get("code")
                                        .and_then(serde_json::Value::as_str)
                                        .unwrap_or("rerecord-failed")
                                        .to_owned(),
                                )
                            } else {
                                None
                            }
                        }
                    };
                    if let Some(message) = failure {
                        self.record_editor_state.action_error = message;
                    }
                    ctx.request_repaint();
                } else {
                    ctx.request_repaint_after(Duration::from_millis(80));
                }
            }
            if let Some(id) = self.record_editor_back_pending {
                if let Some(reply) = self.bridge.take(id) {
                    self.record_editor_back_pending = None;
                    let failure = match reply {
                        Reply::Err(message) => Some(message),
                        Reply::Ok(value) => {
                            if value.get("ok").and_then(serde_json::Value::as_bool) == Some(false) {
                                Some(
                                    value
                                        .get("code")
                                        .and_then(serde_json::Value::as_str)
                                        .unwrap_or("back-failed")
                                        .to_owned(),
                                )
                            } else {
                                None
                            }
                        }
                    };
                    if let Some(message) = failure {
                        self.record_editor_state.action_error = message;
                    }
                    ctx.request_repaint();
                } else {
                    ctx.request_repaint_after(Duration::from_millis(80));
                }
            }
            if let Some(id) = self.record_editor_thumbnail_pending {
                if let Some(reply) = self.bridge.take(id) {
                    self.record_editor_thumbnail_pending = None;
                    if let Reply::Ok(value) = reply {
                        if let Some(encoded) =
                            value.get("imageBase64").and_then(serde_json::Value::as_str)
                        {
                            if let Some(bytes) = aux_record_editor::decode_base64(encoded) {
                                if let Ok(image) = image::load_from_memory(&bytes) {
                                    let rgba = image.to_rgba8();
                                    let color = egui::ColorImage::from_rgba_unmultiplied(
                                        [rgba.width() as usize, rgba.height() as usize],
                                        rgba.as_raw(),
                                    );
                                    self.record_editor_preview = Some(ctx.load_texture(
                                        "record-editor-preview",
                                        color,
                                        egui::TextureOptions::LINEAR,
                                    ));
                                }
                            }
                        }
                    }
                    ctx.request_repaint();
                } else {
                    ctx.request_repaint_after(Duration::from_millis(80));
                }
            }
            let preview_due = match self.record_editor_thumbnail_last_at_s {
                Some(last) if self.record_editor_state.playing => {
                    ctx.input(|input| input.time) - last >= 0.1
                }
                _ => true,
            };
            if self.record_editor_thumbnail_pending.is_none()
                && self.bridge.online()
                && !self.record_editor_state.is_dragging()
                && preview_due
            {
                let target = self
                    .record_editor_state
                    .preview_time_ms(&self.record_editor_payload);
                if self.record_editor_thumbnail_time_ms != Some(target) {
                    self.record_editor_thumbnail_time_ms = Some(target);
                    self.record_editor_thumbnail_last_at_s = Some(ctx.input(|input| input.time));
                    let id = self.bridge.call(
                        "record.editor-thumbnail",
                        serde_json::json!({
                            "projectId": self.record_editor_payload.project_id,
                            "timeMs": target
                        }),
                    );
                    self.record_editor_thumbnail_pending = Some(id);
                    ctx.request_repaint_after(Duration::from_millis(80));
                }
            }
            if let Some(id) = self.record_editor_open_webview_pending {
                if let Some(reply) = self.bridge.take(id) {
                    self.record_editor_open_webview_pending = None;
                    let failure = match reply {
                        Reply::Err(message) => Some(message),
                        Reply::Ok(value) => {
                            if value.get("ok").and_then(serde_json::Value::as_bool) == Some(false) {
                                Some(
                                    value
                                        .get("code")
                                        .and_then(serde_json::Value::as_str)
                                        .unwrap_or("open-webview-failed")
                                        .to_owned(),
                                )
                            } else {
                                None
                            }
                        }
                    };
                    if let Some(message) = failure {
                        self.record_editor_state.webview_error = message;
                    }
                    ctx.request_repaint();
                } else {
                    ctx.request_repaint_after(Duration::from_millis(80));
                }
            }
            if matches!(
                self.record_editor_state.export_status,
                ExportStatus::Queued | ExportStatus::Running | ExportStatus::Cancelling
            ) {
                if let Some(id) = self.record_editor_export_status_pending {
                    if let Some(reply) = self.bridge.take(id) {
                        self.record_editor_export_status_pending = None;
                        if let Reply::Ok(value) = reply {
                            if let Some(task) = value.get("task") {
                                let next = task
                                    .get("state")
                                    .and_then(serde_json::Value::as_str)
                                    .map(ExportStatus::parse)
                                    .unwrap_or_default();
                                let progress = task
                                    .get("progress")
                                    .and_then(serde_json::Value::as_u64)
                                    .map(|percent| percent.min(100) as u8);
                                self.record_editor_state.apply_export_status(next, progress);
                                if next == ExportStatus::Failed {
                                    let code = task
                                        .get("error")
                                        .and_then(|error| error.get("code"))
                                        .and_then(serde_json::Value::as_str)
                                        .unwrap_or("export-failed");
                                    self.record_editor_state.export_detail = code.to_owned();
                                }
                                if next.is_terminal() {
                                    self.record_editor_export_task_id.clear();
                                    self.record_editor_export_request_id.clear();
                                }
                            }
                        }
                    }
                    ctx.request_repaint_after(Duration::from_millis(300));
                } else {
                    let id = self.bridge.call(
                        "record.editor-export-status",
                        serde_json::json!({
                            "projectId": self.record_editor_payload.project_id,
                            "taskId": self.record_editor_export_task_id,
                            "requestId": self.record_editor_export_request_id
                        }),
                    );
                    self.record_editor_export_status_pending = Some(id);
                    ctx.request_repaint_after(Duration::from_millis(300));
                }
            }
        }
        if self.kind == "long-capture-overlay" && self.bridge.online() {
            if let Some(id) = self.long_overlay_poll_pending {
                if let Some(reply) = self.bridge.take(id) {
                    self.long_overlay_poll_pending = None;
                    if let Reply::Ok(value) = reply {
                        if value.is_object() {
                            self.long_overlay_state.apply_snapshot(&value);
                            let editing = self.long_overlay_state.editing;
                            if editing != self.long_overlay_editing_applied {
                                self.long_overlay_editing_applied = editing;
                                ctx.send_viewport_cmd(egui::ViewportCommand::MousePassthrough(
                                    !editing,
                                ));
                                if editing {
                                    ctx.send_viewport_cmd(egui::ViewportCommand::Focus);
                                }
                            }
                        }
                    }
                }
                ctx.request_repaint_after(Duration::from_millis(80));
            } else {
                let id = self
                    .bridge
                    .call("long-capture.overlay-state", serde_json::json!({}));
                self.long_overlay_poll_pending = Some(id);
                ctx.request_repaint_after(Duration::from_millis(80));
            }
        }
        if self.kind == "long-capture-controller" && self.bridge.online() {
            if let Some(id) = self.long_controller_poll_pending {
                if let Some(reply) = self.bridge.take(id) {
                    self.long_controller_poll_pending = None;
                    if let Reply::Ok(value) = reply {
                        if value.is_object() {
                            let next = LongCaptureControllerState::parse(&value);
                            if self.adopt_long_controller_state(ctx, next) {
                                self.sync_long_controller_preview(ctx);
                            }
                        }
                    }
                }
                ctx.request_repaint_after(Duration::from_millis(200));
            } else {
                let id = self
                    .bridge
                    .call("long-capture.controller-state", serde_json::json!({}));
                self.long_controller_poll_pending = Some(id);
                ctx.request_repaint_after(Duration::from_millis(200));
            }
        }
        if self.kind == "capture-toolbar"
            && self.bridge.online()
            && ctx.input(|input| input.key_pressed(egui::Key::Escape))
        {
            // Esc in the native strip closes the capture editor through the same
            // capture.toolbar-action path as the Close button (in-page Esc semantics).
            self.bridge.call(
                "capture.toolbar-action",
                serde_json::json!({ "action": "close" }),
            );
            close = true;
        }
        if ctx.input(|input| input.key_pressed(egui::Key::Escape)) {
            if self.kind == "record-editor" {
                if self.record_editor_state.rename_active {
                    // Esc closes the inline rename field first instead of the window.
                    self.record_editor_state.cancel_rename();
                    ctx.request_repaint();
                } else {
                    let now_s = ctx.input(|input| input.time);
                    if self.record_editor_state.request_close(now_s) {
                        close = true;
                    } else {
                        // Escape asked to close while an unsaved trim queue is pending:
                        // the render pass schedules the save and the host closes on its reply.
                        ctx.request_repaint();
                    }
                }
            } else {
                close = true;
            }
        }
        if self.quit_on_blur && self.was_focused && !focused {
            close = true;
        }
        self.was_focused = focused;

        match self.kind.as_str() {
            "clipboard" => {
                if self.panel.quit_after_copy {
                    close = true;
                }
                clipboard_panel(
                    ctx,
                    &palette,
                    self.lang,
                    &self.bridge,
                    &mut self.icons,
                    &mut self.images,
                    &mut self.panel,
                );
                if self.panel.quit_after_copy {
                    close = true;
                }
            }
            "search" => {
                search_panel(
                    ctx,
                    &palette,
                    self.lang,
                    &self.bridge,
                    &mut self.icons,
                    &mut self.search,
                );
                if self.search.quit {
                    close = true;
                }
            }
            "recognition" => {
                let payload = self.recognition_payload.clone();
                egui::CentralPanel::default()
                    .frame(Frame::new().fill(palette.surface))
                    .show(ctx, |ui| {
                        let mut rctx = RecognitionCtx {
                            palette: &palette,
                            lang: self.lang,
                            icons: &mut self.icons,
                            images: &mut self.images,
                        };
                        match aux_recognition::render(
                            ui,
                            &payload,
                            &mut self.recognition_state,
                            &mut rctx,
                        ) {
                            RecognitionAction::None => {}
                            RecognitionAction::Close => close = true,
                            RecognitionAction::CopyText(text) => ui.ctx().copy_text(text),
                            RecognitionAction::OpenUrl(url) => {
                                self.bridge
                                    .call("app.open-external", serde_json::json!({ "url": url }));
                            }
                            RecognitionAction::SaveMarkdown => {
                                self.bridge.call(
                                    "recognition.save-markdown",
                                    serde_json::json!({
                                        "markdown": payload.document.as_ref().map(|d| d.markdown.clone()).unwrap_or_default()
                                    }),
                                );
                            }
                            RecognitionAction::ExportTable => {
                                self.bridge.call(
                                    "recognition.export-table",
                                    serde_json::json!({
                                        "rows": payload.table.as_ref().map(|t| t.rows.clone()).unwrap_or_default()
                                    }),
                                );
                            }
                        }
                    });
                if self.recognition_state.loading && payload.kind.is_empty() {
                    ctx.request_repaint_after(Duration::from_millis(200));
                }
            }
            "image-split" => {
                let payload = self.image_split_payload.clone();
                egui::CentralPanel::default()
                    .frame(Frame::new().fill(palette.surface))
                    .show(ctx, |ui| {
                        let mut ictx = ImageSplitCtx {
                            palette: &palette,
                            lang: self.lang,
                            icons: &mut self.icons,
                            images: &mut self.images,
                        };
                        match aux_image_split::render(
                            ui,
                            &payload,
                            &mut self.image_split_state,
                            &mut ictx,
                        ) {
                            ImageSplitAction::Close => close = true,
                            ImageSplitAction::Export(lines) => {
                                if !self.image_split_file_path.is_empty() {
                                    self.bridge.call(
                                        "image-split.export",
                                        serde_json::json!({
                                            "filePath": self.image_split_file_path,
                                            "width": payload.width,
                                            "height": payload.height,
                                            "lines": lines.iter().map(|line| serde_json::json!({
                                                "axis": line.axis,
                                                "at": line.at
                                            })).collect::<Vec<_>>()
                                        }),
                                    );
                                }
                            }
                            ImageSplitAction::OpenFile => {
                                let id = self
                                    .bridge
                                    .call("image-split.choose-file", serde_json::json!({}));
                                self.image_split_pending = Some(id);
                            }
                            _ => {}
                        }
                    });
            }
            "document-recognition" => {
                let payload = self.document_payload.clone();
                egui::CentralPanel::default()
                    .frame(Frame::new().fill(palette.bg))
                    .show(ctx, |ui| {
                        let mut dctx = DocumentCtx {
                            palette: &palette,
                            lang: self.lang,
                            icons: &mut self.icons,
                            images: &mut self.images,
                        };
                        match aux_document::render(
                            ui,
                            &payload,
                            &mut self.document_state,
                            &mut dctx,
                        ) {
                            DocumentAction::None => {}
                            DocumentAction::Close => {
                                self.bridge.call(
                                    "document.cancel",
                                    serde_json::json!({ "requestId": payload.request_id }),
                                );
                                close = true;
                            }
                            DocumentAction::CopyMarkdown => {
                                ui.ctx()
                                    .copy_text(self.document_state.current_markdown(&payload));
                            }
                            DocumentAction::ExportMarkdown => {
                                self.bridge.call(
                                    "document.export",
                                    serde_json::json!({ "requestId": payload.request_id }),
                                );
                            }
                            DocumentAction::EditBlock { block_id, text } => {
                                self.bridge.call(
                                    "document.block",
                                    serde_json::json!({
                                        "requestId": payload.request_id,
                                        "blockId": block_id,
                                        "patch": { "text": text }
                                    }),
                                );
                            }
                            DocumentAction::RetryRegion { region_id } => {
                                self.bridge.call(
                                    "document.retry",
                                    serde_json::json!({
                                        "requestId": payload.request_id,
                                        "regionId": region_id
                                    }),
                                );
                            }
                            DocumentAction::MoveBlock {
                                block_id,
                                target_index,
                            } => {
                                self.bridge.call(
                                    "document.move",
                                    serde_json::json!({
                                        "requestId": payload.request_id,
                                        "blockId": block_id,
                                        "targetIndex": target_index
                                    }),
                                );
                            }
                            DocumentAction::SetFormula { block_id, latex } => {
                                self.bridge.call(
                                    "document.formula",
                                    serde_json::json!({
                                        "requestId": payload.request_id,
                                        "blockId": block_id,
                                        "latex": latex
                                    }),
                                );
                            }
                            DocumentAction::FrameFigure {
                                figure_id,
                                block_id,
                                box_,
                            } => {
                                self.bridge.call(
                                    "document.figure-frame",
                                    serde_json::json!({
                                        "requestId": payload.request_id,
                                        "figureId": figure_id,
                                        "blockId": block_id,
                                        "box": box_
                                    }),
                                );
                            }
                            DocumentAction::ExportFigure { figure_id } => {
                                self.bridge.call(
                                    "document.figure-export",
                                    serde_json::json!({
                                        "requestId": payload.request_id,
                                        "figureId": figure_id
                                    }),
                                );
                            }
                            DocumentAction::CopyFigure { figure_id } => {
                                self.bridge.call(
                                    "document.figure-copy",
                                    serde_json::json!({
                                        "requestId": payload.request_id,
                                        "figureId": figure_id
                                    }),
                                );
                            }
                        }
                    });
            }
            "pin" => {
                let payload = self.pin_payload.clone();
                let pin_id = self.pin_id.clone();
                egui::CentralPanel::default()
                    .frame(Frame::new().fill(Color32::TRANSPARENT))
                    .show(ctx, |ui| {
                        let mut pctx = PinCtx {
                            palette: &palette,
                            lang: self.lang,
                            icons: &mut self.icons,
                            images: &mut self.images,
                        };
                        match aux_pin::render(ui, &payload, &mut self.pin_state, &mut pctx) {
                            PinAction::Close => {
                                if !pin_id.is_empty() {
                                    self.bridge.call(
                                        "pin.action",
                                        serde_json::json!({ "pinId": pin_id, "action": "close" }),
                                    );
                                }
                                close = true;
                            }
                            PinAction::Copy => {
                                if !pin_id.is_empty() {
                                    self.bridge.call(
                                        "pin.action",
                                        serde_json::json!({ "pinId": pin_id, "action": "copy" }),
                                    );
                                } else if !self.pin_file_path.is_empty() {
                                    self.bridge.call(
                                        "pin.copy",
                                        serde_json::json!({ "filePath": self.pin_file_path }),
                                    );
                                }
                            }
                            PinAction::Save => {
                                if !pin_id.is_empty() {
                                    self.bridge.call(
                                        "pin.action",
                                        serde_json::json!({ "pinId": pin_id, "action": "save" }),
                                    );
                                } else if !self.pin_file_path.is_empty() {
                                    self.bridge.call(
                                        "pin.save",
                                        serde_json::json!({ "filePath": self.pin_file_path }),
                                    );
                                }
                            }
                            PinAction::ToggleClickThrough(value) => {
                                if !pin_id.is_empty() {
                                    self.bridge.call(
                                        "pin.action",
                                        serde_json::json!({
                                            "pinId": pin_id,
                                            "action": "click-through",
                                            "enabled": value
                                        }),
                                    );
                                } else {
                                    self.bridge.call(
                                        "pin.set-click-through",
                                        serde_json::json!({ "clickThrough": value }),
                                    );
                                }
                                ctx.send_viewport_cmd(egui::ViewportCommand::MousePassthrough(
                                    value,
                                ));
                            }
                            PinAction::SetOpacity(value) => {
                                if !pin_id.is_empty() {
                                    self.bridge.call(
                                        "pin.action",
                                        serde_json::json!({
                                            "pinId": pin_id,
                                            "action": "opacity",
                                            "value": value
                                        }),
                                    );
                                }
                            }
                            PinAction::ZoomTo(value) => {
                                if !pin_id.is_empty() {
                                    // The wheel zoom also moves the pan (zoom around the
                                    // pointer); the host mirrors both for the view export.
                                    let pan = self.pin_state.pan();
                                    self.bridge.call(
                                        "pin.action",
                                        serde_json::json!({
                                            "pinId": pin_id,
                                            "action": "zoom",
                                            "value": value,
                                            "panX": pan.x,
                                            "panY": pan.y
                                        }),
                                    );
                                }
                            }
                            PinAction::PanTo(pan) => {
                                if !pin_id.is_empty() {
                                    self.bridge.call(
                                        "pin.action",
                                        serde_json::json!({
                                            "pinId": pin_id,
                                            "action": "pan",
                                            "x": pan.x,
                                            "y": pan.y
                                        }),
                                    );
                                }
                            }
                            PinAction::ExportView => {
                                if !pin_id.is_empty() {
                                    self.bridge.call(
                                        "pin.action",
                                        serde_json::json!({
                                            "pinId": pin_id,
                                            "action": "export-view"
                                        }),
                                    );
                                }
                            }
                            PinAction::ExportPdf => {
                                if !pin_id.is_empty() {
                                    self.bridge.call(
                                        "pin.action",
                                        serde_json::json!({
                                            "pinId": pin_id,
                                            "action": "export-pdf"
                                        }),
                                    );
                                }
                            }
                            PinAction::Split => {
                                if !pin_id.is_empty() {
                                    self.bridge.call(
                                        "pin.action",
                                        serde_json::json!({
                                            "pinId": pin_id,
                                            "action": "split"
                                        }),
                                    );
                                }
                            }
                            PinAction::RecognizeText => {
                                if !pin_id.is_empty() {
                                    self.bridge.call(
                                        "pin.action",
                                        serde_json::json!({
                                            "pinId": pin_id,
                                            "action": "ocr"
                                        }),
                                    );
                                }
                            }
                            PinAction::TranslateText => {
                                if !pin_id.is_empty() {
                                    self.bridge.call(
                                        "pin.action",
                                        serde_json::json!({
                                            "pinId": pin_id,
                                            "action": "translate"
                                        }),
                                    );
                                }
                            }
                            PinAction::CopyOcrText => {
                                if !pin_id.is_empty() {
                                    self.bridge.call(
                                        "pin.action",
                                        serde_json::json!({
                                            "pinId": pin_id,
                                            "action": "copy-ocr-text"
                                        }),
                                    );
                                }
                            }
                            PinAction::OcrVisibility(visible) => {
                                if !pin_id.is_empty() {
                                    self.bridge.call(
                                        "pin.action",
                                        serde_json::json!({
                                            "pinId": pin_id,
                                            "action": "ocr-visibility",
                                            "visible": visible
                                        }),
                                    );
                                }
                            }
                            PinAction::Rotate(value) => {
                                if !pin_id.is_empty() {
                                    self.bridge.call(
                                        "pin.action",
                                        serde_json::json!({
                                            "pinId": pin_id,
                                            "action": "rotate",
                                            "value": value
                                        }),
                                    );
                                }
                            }
                            PinAction::SetAlwaysOnTop(enabled) => {
                                if !pin_id.is_empty() {
                                    self.bridge.call(
                                        "pin.action",
                                        serde_json::json!({
                                            "pinId": pin_id,
                                            "action": "always-on-top",
                                            "enabled": enabled
                                        }),
                                    );
                                }
                            }
                            PinAction::StartAnnotation => {
                                if !pin_id.is_empty() {
                                    self.bridge.call(
                                        "pin.action",
                                        serde_json::json!({
                                            "pinId": pin_id,
                                            "action": "annotate"
                                        }),
                                    );
                                }
                            }
                            PinAction::None => {}
                        }
                    });
            }
            "action" => {
                let payload = self.action_payload.clone();
                egui::CentralPanel::default()
                    .frame(Frame::new().fill(palette.bg))
                    .show(ctx, |ui| {
                        let mut actx = ActionCtx {
                            palette: &palette,
                            lang: self.lang,
                            icons: &mut self.icons,
                            images: &mut self.images,
                        };
                        match aux_action::render(ui, &payload, &mut self.action_state, &mut actx) {
                            ActionIntent::Close => {
                                self.bridge.call(
                                    "action.close",
                                    serde_json::json!({
                                        "streamId": self.action_payload.stream_id
                                    }),
                                );
                                close = true;
                            }
                            ActionIntent::CopyAll => {
                                ui.ctx().copy_text(
                                    self.action_state.conversation_text(&payload, self.lang),
                                );
                            }
                            ActionIntent::Ask(question) => {
                                self.bridge.call(
                                    "action.ask",
                                    serde_json::json!({
                                        "streamId": self.action_payload.stream_id,
                                        "question": question
                                    }),
                                );
                                self.action_state.composer.clear();
                            }
                            ActionIntent::Stop => {
                                self.bridge.call(
                                    "action.stop",
                                    serde_json::json!({
                                        "streamId": self.action_payload.stream_id
                                    }),
                                );
                            }
                            ActionIntent::Retry => {
                                self.bridge.call(
                                    "action.retry",
                                    serde_json::json!({
                                        "streamId": self.action_payload.stream_id
                                    }),
                                );
                            }
                            ActionIntent::TogglePin(value) => {
                                ctx.send_viewport_cmd(egui::ViewportCommand::WindowLevel(
                                    if value {
                                        egui::WindowLevel::AlwaysOnTop
                                    } else {
                                        egui::WindowLevel::Normal
                                    },
                                ));
                            }
                            ActionIntent::OpenSettings => {
                                self.bridge
                                    .call("action.open-settings", serde_json::json!({}));
                            }
                            _ => {}
                        }
                    });
            }
            "paragraph-review" => {
                let payload = self.paragraph_payload.clone();
                egui::CentralPanel::default()
                    .frame(Frame::new().fill(palette.bg))
                    .show(ctx, |ui| {
                        let mut pctx = ParagraphCtx {
                            palette: &palette,
                            lang: self.lang,
                            icons: &mut self.icons,
                            images: &mut self.images,
                        };
                        let action = aux_paragraph::render(
                            ui,
                            &payload,
                            &mut self.paragraph_state,
                            &mut pctx,
                        );
                        let call = |action: &str, id: &str, value: serde_json::Value| {
                            self.bridge.call(
                                "paragraph.action",
                                serde_json::json!({
                                    "reviewId": payload.review_id,
                                    "action": action,
                                    "id": id,
                                    "value": value
                                }),
                            );
                        };
                        match action {
                            ParagraphAction::None => {}
                            ParagraphAction::Close => {
                                call("close", "", serde_json::Value::Null);
                                close = true;
                            }
                            ParagraphAction::CopyAll { kind } => {
                                ui.ctx().copy_text(payload.copy_text(kind, self.lang));
                            }
                            ParagraphAction::Focus { id } => {
                                call("focus", &id, serde_json::Value::Null)
                            }
                            ParagraphAction::CopySource { id } => {
                                if let Some(paragraph) = payload.paragraph(&id) {
                                    ui.ctx().copy_text(paragraph.source_text.clone());
                                }
                            }
                            ParagraphAction::CopyTranslation { id } => {
                                if let Some(paragraph) = payload.paragraph(&id) {
                                    if !paragraph.translation.is_empty() {
                                        ui.ctx().copy_text(paragraph.translation.clone());
                                    }
                                }
                            }
                            ParagraphAction::Edit { id, value } => {
                                call("edit", &id, serde_json::json!(value))
                            }
                            ParagraphAction::Retry { id } => {
                                call("retry", &id, serde_json::Value::Null)
                            }
                            ParagraphAction::Restore { id } => {
                                call("restore", &id, serde_json::Value::Null)
                            }
                        }
                    });
            }
            "long-capture-controller" => {
                let payload = self.long_controller_payload.clone();
                let preview = self.long_controller_preview.clone();
                let controller_ctx = LongCaptureControllerCtx {
                    palette: &palette,
                    lang: self.lang,
                    preview: preview.as_ref(),
                };
                egui::CentralPanel::default()
                    .frame(Frame::new().fill(palette.bg))
                    .show(ctx, |ui| {
                        match aux_long_capture_controller::render(
                            ui,
                            &payload,
                            &mut self.long_controller_state,
                            &controller_ctx,
                        ) {
                            LongCaptureControllerAction::None => {}
                            action => {
                                let json = match &action {
                                    LongCaptureControllerAction::Close => {
                                        serde_json::json!({ "action": "close" })
                                    }
                                    LongCaptureControllerAction::ToggleCapture => {
                                        serde_json::json!({ "action": "toggle" })
                                    }
                                    LongCaptureControllerAction::SetAxis(axis) => {
                                        serde_json::json!({ "action": "set-axis", "axis": axis.as_str() })
                                    }
                                    LongCaptureControllerAction::AdjustSelection => {
                                        serde_json::json!({ "action": "adjust-selection" })
                                    }
                                    LongCaptureControllerAction::TrimChanged { start, end } => {
                                        serde_json::json!({ "action": "trim", "start": start, "end": end })
                                    }
                                    LongCaptureControllerAction::Pin => {
                                        serde_json::json!({ "action": "pin" })
                                    }
                                    LongCaptureControllerAction::Save => {
                                        serde_json::json!({ "action": "save" })
                                    }
                                    LongCaptureControllerAction::FastSave => {
                                        serde_json::json!({ "action": "fast-save" })
                                    }
                                    LongCaptureControllerAction::Copy => {
                                        serde_json::json!({ "action": "copy" })
                                    }
                                    LongCaptureControllerAction::None => serde_json::Value::Null,
                                };
                                if json.is_null() {
                                    return;
                                }
                                if action == LongCaptureControllerAction::Close {
                                    close = true;
                                }
                                self.bridge.call("long-capture.controller-action", json);
                                if matches!(
                                    &action,
                                    LongCaptureControllerAction::SetAxis(_)
                                        | LongCaptureControllerAction::AdjustSelection
                                        | LongCaptureControllerAction::TrimChanged { .. }
                                ) {
                                    self.long_controller_local_until =
                                        Some(Instant::now() + Duration::from_millis(400));
                                }
                            }
                        }
                    });
            }
            "capture-toolbar" => {
                let toolbar_ctx = CaptureToolbarCtx {
                    palette: &palette,
                    lang: self.lang,
                };
                egui::CentralPanel::default()
                    .frame(Frame::new().fill(palette.bg))
                    .show(ctx, |ui| {
                        match aux_capture_toolbar::render(
                            ui,
                            &mut self.capture_toolbar_state,
                            &toolbar_ctx,
                        ) {
                            CaptureToolbarAction::None => {}
                            action => {
                                let payload = match action {
                                    CaptureToolbarAction::SelectTool(tool) => {
                                        queue_capture_toolbar_pending(
                                            &mut self.capture_toolbar_pending,
                                            |pending| pending.tool = Some(tool),
                                        );
                                        serde_json::json!({ "action": "select-tool", "tool": tool.id() })
                                    }
                                    CaptureToolbarAction::Undo => serde_json::json!({ "action": "undo" }),
                                    CaptureToolbarAction::Redo => serde_json::json!({ "action": "redo" }),
                                    CaptureToolbarAction::Copy => serde_json::json!({ "action": "copy" }),
                                    CaptureToolbarAction::Pin => serde_json::json!({ "action": "pin" }),
                                    CaptureToolbarAction::Save => serde_json::json!({ "action": "save" }),
                                    CaptureToolbarAction::Close => serde_json::json!({ "action": "close" }),
                                    CaptureToolbarAction::SetColor(color) => {
                                        queue_capture_toolbar_pending(
                                            &mut self.capture_toolbar_pending,
                                            |pending| pending.color = Some(color),
                                        );
                                        serde_json::json!({
                                            "action": "set-color",
                                            "color": aux_capture_toolbar::annotation_color_hex(color)
                                        })
                                    }
                                    CaptureToolbarAction::SetWidth(width) => {
                                        queue_capture_toolbar_pending(
                                            &mut self.capture_toolbar_pending,
                                            |pending| pending.width = Some(width),
                                        );
                                        serde_json::json!({ "action": "set-width", "width": width })
                                    }
                                    CaptureToolbarAction::None => serde_json::Value::Null,
                                };
                                if payload.is_null() {
                                    close = true;
                                } else {
                                    if action == CaptureToolbarAction::Close {
                                        close = true;
                                    }
                                    self.bridge.call("capture.toolbar-action", payload);
                                }
                            }
                        }
                    });
            }
            "capture-canvas" => {
                let payload = self.capture_canvas_payload.clone();
                let image = self.capture_canvas_texture.clone();
                let pixels = self.capture_canvas_pixels.clone();
                egui::CentralPanel::default()
                    .frame(Frame::new().fill(palette.bg))
                    .show(ctx, |ui| {
                        let canvas_ctx = CaptureCanvasCtx {
                            palette: &palette,
                            lang: self.lang,
                            image: image.as_ref(),
                            pixels: pixels.as_deref(),
                        };
                        let action = aux_capture_canvas::render(
                            ui,
                            &payload,
                            &mut self.capture_canvas_state,
                            &canvas_ctx,
                        );
                        if action == CaptureCanvasAction::Close {
                            close = true;
                        } else if self.bridge.online() {
                            // No main-process handler exists yet (seed round): the host
                            // emits the shape the capture domain will read.
                            if let Some(payload) = action.bridge_payload() {
                                self.bridge.call("capture.canvas-action", payload);
                            }
                        }
                    });
            }
            "record-editor" => {
                let payload = self.record_editor_payload.clone();
                egui::CentralPanel::default()
                    .frame(Frame::new().fill(palette.bg))
                    .show(ctx, |ui| {
                        let editor_ctx = RecordEditorCtx {
                            palette: &palette,
                            lang: self.lang,
                            preview: self.record_editor_preview.as_ref(),
                        };
                        match aux_record_editor::render(
                            ui,
                            &payload,
                            &mut self.record_editor_state,
                            &editor_ctx,
                        ) {
                            RecordEditorAction::None => {}
                            RecordEditorAction::Close => close = true,
                            RecordEditorAction::Export {
                                segments,
                                format,
                                resolution,
                                quality,
                                video_fps,
                                gif_fps,
                                gif_edge,
                                zoom_segments,
                            } => {
                                let segments = segments
                                    .iter()
                                    .map(|(start_ms, end_ms)| {
                                        serde_json::json!({
                                            "startMs": start_ms,
                                            "endMs": end_ms
                                        })
                                    })
                                    .collect::<Vec<_>>();
                                let zoom_segments =
                                    aux_record_editor::zoom_segments_json(&zoom_segments);
                                let id = self.bridge.call(
                                    "record.editor-export",
                                    serde_json::json!({
                                        "projectId": payload.project_id.as_str(),
                                        "segments": segments,
                                        "format": format.as_str(),
                                        "resolution": resolution.as_str(),
                                        "quality": quality.as_str(),
                                        "videoFps": video_fps.as_str(),
                                        "gifFps": gif_fps,
                                        "gifEdge": gif_edge,
                                        "zoomSegments": zoom_segments
                                    }),
                                );
                                self.record_editor_export_pending = Some(id);
                                self.record_editor_export_status_pending = None;
                                self.record_editor_cancel_pending = None;
                                self.record_editor_export_task_id.clear();
                                self.record_editor_export_request_id.clear();
                                self.record_editor_state.export_accepted(String::new());
                            }
                            RecordEditorAction::Reload => {
                                let id = self.bridge.call(
                                    "record.editor-reload",
                                    serde_json::json!({ "projectId": payload.project_id.as_str() }),
                                );
                                self.record_editor_reload_pending = Some(id);
                            }
                            RecordEditorAction::OpenWebView => {
                                let id = self.bridge.call(
                                    "record.editor-open-webview",
                                    serde_json::json!({ "projectId": payload.project_id.as_str() }),
                                );
                                self.record_editor_open_webview_pending = Some(id);
                            }
                            RecordEditorAction::SaveDraft {
                                expected_revision,
                                ranges,
                                zoom_segments,
                            } => {
                                let ranges = ranges
                                    .iter()
                                    .map(|range| {
                                        serde_json::json!({
                                            "id": range.id,
                                            "startMs": range.start_ms,
                                            "endMs": range.end_ms
                                        })
                                    })
                                    .collect::<Vec<_>>();
                                let zoom_segments =
                                    aux_record_editor::zoom_segments_json(&zoom_segments);
                                let id = self.bridge.call(
                                    "record.editor-save-draft",
                                    serde_json::json!({
                                        "projectId": payload.project_id.as_str(),
                                        "expectedRevision": expected_revision,
                                        "ranges": ranges,
                                        "zoomSegments": zoom_segments
                                    }),
                                );
                                self.record_editor_save_pending = Some(id);
                            }
                            RecordEditorAction::Rename { name } => {
                                let id = self.bridge.call(
                                    "record.editor-rename",
                                    serde_json::json!({
                                        "projectId": payload.project_id.as_str(),
                                        "name": name
                                    }),
                                );
                                self.record_editor_rename_pending = Some(id);
                            }
                            RecordEditorAction::Reveal => {
                                let id = self.bridge.call(
                                    "record.editor-reveal",
                                    serde_json::json!({
                                        "projectId": payload.project_id.as_str()
                                    }),
                                );
                                self.record_editor_reveal_pending = Some(id);
                            }
                            RecordEditorAction::CancelExport => {
                                let id = self.bridge.call(
                                    "record.editor-cancel-export",
                                    serde_json::json!({
                                        "projectId": payload.project_id.as_str(),
                                        "taskId": self.record_editor_export_task_id,
                                        "requestId": self.record_editor_export_request_id
                                    }),
                                );
                                self.record_editor_cancel_pending = Some(id);
                            }
                            RecordEditorAction::Salvage => {
                                let id = self.bridge.call(
                                    "record.editor-salvage",
                                    serde_json::json!({
                                        "projectId": payload.project_id.as_str()
                                    }),
                                );
                                self.record_editor_salvage_pending = Some(id);
                            }
                            RecordEditorAction::CancelSalvage => {
                                let id = self.bridge.call(
                                    "record.editor-cancel-salvage",
                                    serde_json::json!({
                                        "projectId": payload.project_id.as_str()
                                    }),
                                );
                                self.record_editor_salvage_cancel_pending = Some(id);
                            }
                            RecordEditorAction::Rerecord => {
                                let id = self.bridge.call(
                                    "record.editor-rerecord",
                                    serde_json::json!({
                                        "projectId": payload.project_id.as_str()
                                    }),
                                );
                                self.record_editor_rerecord_pending = Some(id);
                            }
                            RecordEditorAction::Back => {
                                let id = self.bridge.call(
                                    "record.editor-back",
                                    serde_json::json!({
                                        "projectId": payload.project_id.as_str()
                                    }),
                                );
                                self.record_editor_back_pending = Some(id);
                            }
                        }
                    });
            }
            "long-capture-overlay" => {
                let payload = self.long_overlay_payload.clone();
                let overlay_ctx = LongCaptureOverlayCtx {
                    palette: &palette,
                    lang: self.lang,
                };
                egui::CentralPanel::default()
                    .frame(Frame::new().fill(Color32::TRANSPARENT))
                    .show(ctx, |ui| {
                        match aux_long_capture::render(
                            ui,
                            &payload,
                            &mut self.long_overlay_state,
                            &overlay_ctx,
                        ) {
                            LongCaptureOverlayAction::None => {}
                            LongCaptureOverlayAction::BoundsChanged(bounds) => {
                                self.bridge.call(
                                    "long-capture.overlay-bounds",
                                    serde_json::json!({
                                        "x": bounds.x,
                                        "y": bounds.y,
                                        "width": bounds.width,
                                        "height": bounds.height
                                    }),
                                );
                            }
                        }
                    });
            }
            "record-control" => {
                let payload = self.record_payload.clone();
                egui::CentralPanel::default()
                    .frame(Frame::new().fill(palette.bg))
                    .show(ctx, |ui| {
                        let mut rctx = RecordControlCtx {
                            palette: &palette,
                            lang: self.lang,
                            icons: &mut self.icons,
                        };
                        match aux_record_control::render(ui, &payload, &self.record_state, &mut rctx) {
                            RecordControlAction::None => {}
                            RecordControlAction::Pause => {
                                self.bridge.call(
                                    "record.control-action",
                                    serde_json::json!({ "action": "pause" }),
                                );
                            }
                            RecordControlAction::Resume => {
                                self.bridge.call(
                                    "record.control-action",
                                    serde_json::json!({ "action": "resume" }),
                                );
                            }
                            RecordControlAction::Stop => {
                                self.bridge.call(
                                    "record.control-action",
                                    serde_json::json!({ "action": "stop" }),
                                );
                            }
                            RecordControlAction::SetMicrophoneMuted(value) => {
                                self.bridge.call(
                                    "record.control-action",
                                    serde_json::json!({ "action": "set-microphone-muted", "value": value }),
                                );
                            }
                            RecordControlAction::ShowMore => {
                                self.bridge.call(
                                    "record.control-action",
                                    serde_json::json!({ "action": "dismiss" }),
                                );
                            }
                        }
                    });
            }
            other => {
                egui::CentralPanel::default().show(ctx, |ui| {
                    widgets::empty_state(
                        ui,
                        &palette,
                        &mut self.icons,
                        Icon::Info,
                        other,
                        pick(
                            self.lang,
                            "该原生窗口将在下一批次接入。",
                            "This native window lands in the next batch.",
                        ),
                    );
                });
            }
        }
        if self.kind == "pin" && !self.pin_id.is_empty() && self.bridge.online() {
            if !self.pin_ready_sent {
                self.pin_ready_sent = true;
                self.bridge.call(
                    "pin.action",
                    serde_json::json!({ "pinId": self.pin_id, "action": "ready" }),
                );
            }
            self.report_pin_outer(ctx);
        }
        if close {
            ctx.send_viewport_cmd(egui::ViewportCommand::Close);
        }
        if self.options.smoke {
            ctx.request_repaint();
        }
    }
}

#[derive(Default)]
struct ClipboardPanel {
    entries: Vec<serde_json::Value>,
    status: Option<serde_json::Value>,
    query: String,
    kind: String,
    pinned_only: bool,
    selected: Option<String>,
    pending: Vec<(u64, Pending)>,
    loaded: bool,
    loading: bool,
    error: Option<String>,
    search_deadline: Option<Instant>,
    quit_after_copy: bool,
    confirm_clear: bool,
    thumbnails: HashMap<String, Vec<u8>>,
    requested_thumbs: HashSet<String>,
}

#[derive(Clone, Debug)]
enum Pending {
    List,
    Status,
    Copy,
    Pin,
    Delete,
    Clear,
    Thumb(String),
    Detail,
}

fn clipboard_panel(
    ctx: &egui::Context,
    palette: &Palette,
    lang: Language,
    bridge: &Bridge,
    icons: &mut IconCache,
    images: &mut ImageCache,
    state: &mut ClipboardPanel,
) {
    poll_panel(state, ctx, bridge);
    if !state.pending.is_empty() {
        ctx.request_repaint_after(Duration::from_millis(60));
    }
    if !state.loaded && state.pending.is_empty() {
        state.loaded = true;
        state.loading = true;
        let id = bridge.call(
            "clipboard.list",
            serde_json::json!({ "search": "", "kind": "", "pinnedOnly": false, "limit": 60 }),
        );
        state.pending.push((id, Pending::List));
        let id = bridge.call("clipboard.status", serde_json::json!({}));
        state.pending.push((id, Pending::Status));
    }
    if let Some(deadline) = state.search_deadline {
        if Instant::now() >= deadline {
            state.search_deadline = None;
            refresh_list(bridge, state);
        } else {
            ctx.request_repaint_after(Duration::from_millis(80));
        }
    }

    egui::CentralPanel::default()
        .frame(Frame::new().fill(palette.surface))
        .show(ctx, |ui| {
            let width = ui.available_width();
            title_bar(ui, palette, icons, lang, width);
            status_rail(ui, palette, state, width);
            search_row(ui, palette, icons, state, width);
            kind_chips(ui, palette, lang, state, width);
            list(ui, palette, lang, bridge, icons, images, state);
            footer(ui, palette, lang, bridge, state);
        });
}

fn title_bar(
    ui: &mut Ui,
    palette: &Palette,
    icons: &mut IconCache,
    lang: crate::i18n::Language,
    width: f32,
) {
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, TITLEBAR_HEIGHT), Sense::hover());
    ui.painter().hline(
        rect.x_range(),
        rect.bottom() - 0.5,
        Stroke::new(1.0_f32, palette.line),
    );
    let mut left = ui.new_child(
        egui::UiBuilder::new()
            .max_rect(egui::Rect::from_min_max(
                rect.min + Vec2::new(16.0, 0.0),
                egui::pos2(rect.right() - 48.0, rect.bottom()),
            ))
            .layout(Layout::left_to_right(Align::Center)),
    );
    left.label(
        RichText::new(t(lang, "clipboard.title"))
            .font(display_font(16.0))
            .color(palette.ink),
    );
    left.add_space(8.0);
    let _ = widgets::pill(
        &mut left,
        palette,
        t(lang, "clipboard.badge.local"),
        widgets::PillTone::Accent,
    );
    let mut right = ui.new_child(
        egui::UiBuilder::new()
            .max_rect(egui::Rect::from_min_max(
                egui::pos2(rect.right() - 48.0, rect.top()),
                rect.right_bottom(),
            ))
            .layout(Layout::right_to_left(Align::Center)),
    );
    if widgets::icon_button(&mut right, palette, icons, Icon::Close, 13.0, "关闭").clicked() {
        ui.ctx().send_viewport_cmd(egui::ViewportCommand::Close);
    }
}

fn status_rail(ui: &mut Ui, palette: &Palette, state: &ClipboardPanel, width: f32) {
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, STATUS_RAIL_HEIGHT), Sense::hover());
    ui.painter()
        .rect_filled(rect, CornerRadius::same(0), palette.rail);
    let enabled = state
        .status
        .as_ref()
        .and_then(|status| status.get("available").and_then(serde_json::Value::as_bool))
        .unwrap_or(false);
    let label = if enabled {
        pick(
            crate::i18n::Language::ZhCn,
            "剪贴板服务已连接",
            "Clipboard service connected",
        )
    } else if state.error.is_some() {
        pick(
            crate::i18n::Language::ZhCn,
            "主进程不可用",
            "Main process unavailable",
        )
    } else {
        pick(crate::i18n::Language::ZhCn, "正在连接…", "Connecting…")
    };
    ui.painter().circle_filled(
        egui::pos2(rect.left() + 18.0, rect.center().y),
        3.5,
        if enabled { palette.ok } else { palette.warn },
    );
    ui.painter().text(
        egui::pos2(rect.left() + 30.0, rect.center().y),
        egui::Align2::LEFT_CENTER,
        label,
        FontId::new(11.0, egui::FontFamily::Proportional),
        palette.muted,
    );
    if let Some(count) = state
        .status
        .as_ref()
        .and_then(|status| status.get("itemCount").and_then(serde_json::Value::as_u64))
    {
        ui.painter().text(
            egui::pos2(rect.right() - 14.0, rect.center().y),
            egui::Align2::RIGHT_CENTER,
            format!("{count}"),
            FontId::new(11.0, egui::FontFamily::Monospace),
            palette.muted,
        );
    }
}

fn search_row(
    ui: &mut Ui,
    palette: &Palette,
    icons: &mut IconCache,
    state: &mut ClipboardPanel,
    width: f32,
) {
    ui.add_space(8.0);
    ui.horizontal(|ui| {
        ui.add_space(12.0);
        let response = widgets::search_field(
            ui,
            palette,
            icons,
            &mut state.query,
            pick(
                crate::i18n::Language::ZhCn,
                "搜索剪贴板历史",
                "Search clipboard history",
            ),
            width - 24.0,
            false,
        );
        if response.changed() {
            state.search_deadline = Some(Instant::now() + Duration::from_millis(220));
        }
    });
    ui.add_space(8.0);
}

fn kind_chips(
    ui: &mut Ui,
    palette: &Palette,
    lang: Language,
    state: &mut ClipboardPanel,
    width: f32,
) {
    let kinds = [
        ("", t(lang, "clipboard.all")),
        ("text", t(lang, "clipboard.text")),
        ("url", t(lang, "clipboard.url")),
        ("image", t(lang, "clipboard.image")),
        ("files", t(lang, "clipboard.files")),
    ];
    ui.horizontal(|ui| {
        ui.add_space(12.0);
        for (kind, label) in kinds {
            let active = state.kind == kind;
            let button = egui::Button::new(RichText::new(label).size(11.5).color(if active {
                palette.primary_text
            } else {
                palette.muted
            }))
            .fill(if active {
                palette.primary_soft
            } else {
                palette.surface_2
            })
            .stroke(Stroke::new(
                1.0_f32,
                if active {
                    palette.primary
                } else {
                    palette.line
                },
            ))
            .corner_radius(CornerRadius::same(11))
            .min_size(Vec2::new(0.0, 24.0));
            if ui.add(button).clicked() {
                state.kind = kind.to_owned();
                refresh_list_from_ui(ui, state);
            }
            ui.add_space(4.0);
        }
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            ui.add_space(12.0);
            let pinned = ui.add(
                egui::Button::new(RichText::new(t(lang, "clipboard.pinned")).size(11.5).color(
                    if state.pinned_only {
                        palette.primary_text
                    } else {
                        palette.muted
                    },
                ))
                .fill(if state.pinned_only {
                    palette.primary_soft
                } else {
                    palette.surface_2
                })
                .stroke(Stroke::new(1.0_f32, palette.line))
                .corner_radius(CornerRadius::same(11))
                .min_size(Vec2::new(0.0, 24.0)),
            );
            if pinned.clicked() {
                state.pinned_only = !state.pinned_only;
                refresh_list_from_ui(ui, state);
            }
        });
        let _ = width;
    });
    ui.add_space(8.0);
}

fn list(
    ui: &mut Ui,
    palette: &Palette,
    lang: Language,
    bridge: &Bridge,
    icons: &mut IconCache,
    images: &mut ImageCache,
    state: &mut ClipboardPanel,
) {
    let height = (ui.available_height() - 64.0).max(120.0);
    Frame::new()
        .fill(palette.surface)
        .inner_margin(Margin::same(0))
        .show(ui, |ui| {
            egui::ScrollArea::vertical()
                .max_height(height)
                .auto_shrink([false, false])
                .show(ui, |ui| {
                    if state.loading && state.entries.is_empty() {
                        ui.add_space(40.0);
                        ui.vertical_centered(|ui| {
                            ui.label(
                                RichText::new(pick(lang, "加载中…", "Loading…"))
                                    .size(12.5)
                                    .color(palette.muted),
                            );
                        });
                    } else if state.entries.is_empty() {
                        ui.add_space(36.0);
                        ui.vertical_centered(|ui| {
                            let _ = icons.show(ui, Icon::Clipboard, palette.faint, 30.0);
                            ui.add_space(8.0);
                            ui.label(
                                RichText::new(t(lang, "clipboard.empty"))
                                    .size(13.0)
                                    .color(palette.ink),
                            );
                        });
                    }
                    let entries = state.entries.clone();
                    for entry in &entries {
                        entry_row(ui, palette, lang, bridge, icons, images, state, entry);
                    }
                });
        });
}

#[allow(clippy::too_many_arguments)]
fn entry_row(
    ui: &mut Ui,
    palette: &Palette,
    lang: Language,
    bridge: &Bridge,
    icons: &mut IconCache,
    images: &mut ImageCache,
    state: &mut ClipboardPanel,
    entry: &serde_json::Value,
) {
    let id = entry
        .get("id")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_owned();
    if id.is_empty() {
        return;
    }
    let kind = entry
        .get("kind")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("text");
    let selected = state.selected.as_deref() == Some(id.as_str());
    let (rect, response) =
        ui.allocate_exact_size(Vec2::new(ui.available_width(), 58.0), Sense::click());
    if selected || response.hovered() {
        ui.painter().rect_filled(
            rect,
            CornerRadius::same(0),
            if selected {
                palette.primary_soft
            } else {
                palette.surface_2
            },
        );
    }
    ui.painter().hline(
        rect.x_range(),
        rect.bottom() - 0.5,
        Stroke::new(1.0_f32, palette.line),
    );
    if kind == "image" {
        let thumbs_in_flight = state
            .pending
            .iter()
            .filter(|(_, pending)| matches!(pending, Pending::Thumb(_)))
            .count();
        if !state.thumbnails.contains_key(&id)
            && !state.requested_thumbs.contains(&id)
            && thumbs_in_flight < 4
        {
            state.requested_thumbs.insert(id.clone());
            let request = bridge.call("clipboard.thumbnail", serde_json::json!({ "id": id }));
            state.pending.push((request, Pending::Thumb(id.clone())));
        }
        if let Some(bytes) = state.thumbnails.get(&id) {
            if let Some(texture) = images.texture_bytes(ui.ctx(), &id, bytes, 96) {
                let image_rect = egui::Rect::from_center_size(
                    egui::pos2(rect.left() + 38.0, rect.center().y),
                    Vec2::splat(40.0),
                );
                ui.painter()
                    .rect_filled(image_rect, CornerRadius::same(6), palette.surface_3);
                ui.put(
                    image_rect.shrink(2.0),
                    egui::Image::from_texture(egui::load::SizedTexture::from_handle(&texture))
                        .fit_to_exact_size(Vec2::splat(36.0))
                        .corner_radius(CornerRadius::same(4)),
                );
            }
        }
    } else {
        let icon = match kind {
            "url" => Icon::External,
            "files" => Icon::File,
            _ => Icon::Clipboard,
        };
        let icon_rect = egui::Rect::from_center_size(
            egui::pos2(rect.left() + 38.0, rect.center().y),
            Vec2::splat(20.0),
        );
        let mut child = ui.new_child(
            egui::UiBuilder::new()
                .max_rect(icon_rect)
                .layout(Layout::centered_and_justified(egui::Direction::LeftToRight)),
        );
        let _ = icons.show(&mut child, icon, palette.muted, 18.0);
    }
    let text_left = rect.left() + 68.0;
    let text_right = rect.right() - 12.0;
    let preview = entry
        .get("previewText")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");
    let mut text_ui = ui.new_child(
        egui::UiBuilder::new()
            .max_rect(egui::Rect::from_min_max(
                egui::pos2(text_left, rect.top() + 6.0),
                egui::pos2(text_right, rect.bottom() - 4.0),
            ))
            .layout(Layout::top_down(Align::Min)),
    );
    text_ui.add(
        Label::new(
            RichText::new(preview.replace(['\r', '\n'], " "))
                .size(12.5)
                .color(if selected { palette.ink } else { palette.ink_2 }),
        )
        .truncate(),
    );
    let meta = format!(
        "{}{}{}",
        kind_label(lang, kind),
        if entry.get("isPinned").and_then(serde_json::Value::as_bool) == Some(true) {
            " · 固定"
        } else {
            ""
        },
        entry
            .get("sourceDisplayName")
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.is_empty())
            .map(|value| format!(" · {value}"))
            .unwrap_or_default()
    );
    text_ui.add(Label::new(RichText::new(meta).size(10.5).color(palette.faint)).truncate());
    if response.clicked() {
        state.selected = Some(id.clone());
        let request = bridge.call("clipboard.detail", serde_json::json!({ "id": id }));
        state.pending.push((request, Pending::Detail));
    }
    if response.double_clicked() {
        state.selected = Some(id.clone());
        let request = bridge.call("clipboard.copy", serde_json::json!({ "id": id }));
        state.pending.push((request, Pending::Copy));
    }
}

fn footer(
    ui: &mut Ui,
    palette: &Palette,
    lang: Language,
    bridge: &Bridge,
    state: &mut ClipboardPanel,
) {
    ui.horizontal(|ui| {
        ui.add_space(12.0);
        let selected = state.selected.clone();
        let pinned = state
            .entries
            .iter()
            .find(|entry| {
                entry.get("id").and_then(serde_json::Value::as_str) == selected.as_deref()
            })
            .and_then(|entry| entry.get("isPinned").and_then(serde_json::Value::as_bool))
            .unwrap_or(false);
        ui.add_enabled_ui(selected.is_some(), |ui| {
            if widgets::button(
                ui,
                palette,
                t(lang, "clipboard.copy"),
                widgets::ButtonKind::Primary,
            )
            .clicked()
            {
                if let Some(id) = &selected {
                    let request = bridge.call("clipboard.copy", serde_json::json!({ "id": id }));
                    state.pending.push((request, Pending::Copy));
                }
            }
            if widgets::button(
                ui,
                palette,
                if pinned {
                    pick(lang, "取消固定", "Unpin")
                } else {
                    t(lang, "clipboard.pin")
                },
                widgets::ButtonKind::Subtle,
            )
            .clicked()
            {
                if let Some(id) = &selected {
                    let request = bridge.call(
                        "clipboard.set-pinned",
                        serde_json::json!({ "id": id, "pinned": !pinned }),
                    );
                    state.pending.push((request, Pending::Pin));
                }
            }
            if widgets::button(
                ui,
                palette,
                t(lang, "clipboard.delete"),
                widgets::ButtonKind::Danger,
            )
            .clicked()
            {
                if let Some(id) = &selected {
                    let request =
                        bridge.call("clipboard.delete", serde_json::json!({ "ids": [id] }));
                    state.pending.push((request, Pending::Delete));
                }
            }
        });
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            ui.add_space(12.0);
            if widgets::button(
                ui,
                palette,
                t(lang, "clipboard.clear-ordinary"),
                widgets::ButtonKind::Ghost,
            )
            .clicked()
            {
                state.confirm_clear = true;
            }
            if widgets::button(
                ui,
                palette,
                pick(lang, "刷新", "Refresh"),
                widgets::ButtonKind::Ghost,
            )
            .clicked()
            {
                refresh_list(bridge, state);
            }
        });
    });
    if state.confirm_clear {
        ui.horizontal(|ui| {
            ui.add_space(12.0);
            widgets::section_note(
                ui,
                palette,
                pick(
                    lang,
                    "确定清空未固定记录？固定项会保留。",
                    "Clear unpinned entries? Pinned entries are kept.",
                ),
            );
            if widgets::button(
                ui,
                palette,
                pick(lang, "确认", "Clear"),
                widgets::ButtonKind::Danger,
            )
            .clicked()
            {
                let request = bridge.call(
                    "clipboard.clear",
                    serde_json::json!({ "scope": "ordinary" }),
                );
                state.pending.push((request, Pending::Clear));
                state.confirm_clear = false;
            }
            if widgets::button(
                ui,
                palette,
                pick(lang, "取消", "Cancel"),
                widgets::ButtonKind::Subtle,
            )
            .clicked()
            {
                state.confirm_clear = false;
            }
        });
        ui.ctx().request_repaint_after(Duration::from_millis(100));
    }
}

fn refresh_list_from_ui(ui: &Ui, state: &mut ClipboardPanel) {
    // The actual request happens in poll_panel on the next frame so the click
    // handler does not need the bridge handle.
    state.search_deadline = Some(Instant::now());
    ui.ctx().request_repaint();
}

fn refresh_list(bridge: &Bridge, state: &mut ClipboardPanel) {
    state.loading = true;
    let request = bridge.call(
        "clipboard.list",
        serde_json::json!({
            "search": state.query,
            "kind": state.kind,
            "pinnedOnly": state.pinned_only,
            "limit": 60
        }),
    );
    state.pending.push((request, Pending::List));
}

fn poll_panel(state: &mut ClipboardPanel, _ctx: &egui::Context, bridge: &Bridge) {
    let mut remaining = Vec::new();
    for (id, pending) in std::mem::take(&mut state.pending) {
        match bridge.take(id) {
            Some(Reply::Ok(value)) => match pending {
                Pending::List => {
                    state.loading = false;
                    state.entries = value
                        .get("items")
                        .and_then(serde_json::Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    if state.selected.as_deref().is_some_and(|id| {
                        !state.entries.iter().any(|entry| {
                            entry.get("id").and_then(serde_json::Value::as_str) == Some(id)
                        })
                    }) {
                        state.selected = None;
                    }
                }
                Pending::Status => {
                    state.status = Some(value);
                }
                Pending::Copy => {
                    state.quit_after_copy = true;
                }
                Pending::Pin | Pending::Delete | Pending::Clear => {
                    refresh_list(bridge, state);
                }
                Pending::Thumb(id) => {
                    if let Some(data) = value.get("data").and_then(serde_json::Value::as_str) {
                        if let Some(bytes) = decode_base64(data) {
                            state.thumbnails.insert(id, bytes);
                        }
                    }
                }
                Pending::Detail => {}
            },
            Some(Reply::Err(message)) => {
                state.error = Some(message);
                state.loading = false;
            }
            None => remaining.push((id, pending)),
        }
    }
    state.pending = remaining;
}

fn kind_label(lang: Language, kind: &str) -> &'static str {
    match kind {
        "url" => pick(lang, "链接", "Link"),
        "image" => pick(lang, "图片", "Image"),
        "files" => pick(lang, "文件", "Files"),
        _ => pick(lang, "文本", "Text"),
    }
}

#[derive(Default)]
struct SearchPanel {
    query: String,
    results: Vec<serde_json::Value>,
    total: u64,
    status: Option<serde_json::Value>,
    selected: Option<usize>,
    pending: Vec<(u64, SearchPending)>,
    loaded: bool,
    loading: bool,
    error: Option<String>,
    notice: Option<String>,
    deadline: Option<Instant>,
    quit: bool,
}

enum SearchPending {
    Query,
    Status,
    Action(String),
}

fn search_panel(
    ctx: &egui::Context,
    palette: &Palette,
    lang: Language,
    bridge: &Bridge,
    icons: &mut IconCache,
    state: &mut SearchPanel,
) {
    poll_search(state, bridge, lang);
    if !state.pending.is_empty() {
        ctx.request_repaint_after(Duration::from_millis(60));
    }
    if !state.loaded {
        state.loaded = true;
        let id = bridge.call("search.status", serde_json::json!({}));
        state.pending.push((id, SearchPending::Status));
    }
    if let Some(deadline) = state.deadline {
        if Instant::now() >= deadline {
            state.deadline = None;
            run_search(state, bridge);
        } else {
            ctx.request_repaint_after(Duration::from_millis(80));
        }
    }

    egui::CentralPanel::default()
        .frame(Frame::new().fill(palette.surface))
        .show(ctx, |ui| {
            let width = ui.available_width();
            let (rect, _) = ui.allocate_exact_size(Vec2::new(width, TITLEBAR_HEIGHT), Sense::hover());
            ui.painter()
                .hline(rect.x_range(), rect.bottom() - 0.5, Stroke::new(1.0_f32, palette.line));
            let mut left = ui.new_child(
                egui::UiBuilder::new()
                    .max_rect(egui::Rect::from_min_max(
                        rect.min + Vec2::new(16.0, 0.0),
                        egui::pos2(rect.right() - 48.0, rect.bottom()),
                    ))
                    .layout(Layout::left_to_right(Align::Center)),
            );
            left.label(
                RichText::new(t(lang, "search.title.window"))
                    .font(display_font(16.0))
                    .color(palette.ink),
            );
            let mut right = ui.new_child(
                egui::UiBuilder::new()
                    .max_rect(egui::Rect::from_min_max(
                        egui::pos2(rect.right() - 48.0, rect.top()),
                        rect.right_bottom(),
                    ))
                    .layout(Layout::right_to_left(Align::Center)),
            );
            if widgets::icon_button(&mut right, palette, icons, Icon::Close, 13.0, "关闭").clicked() {
                state.quit = true;
            }

            ui.add_space(10.0);
            ui.horizontal(|ui| {
                ui.add_space(14.0);
                let response = widgets::search_field(
                    ui,
                    palette,
                    icons,
                    &mut state.query,
                    t(lang, "search.input.placeholder"),
                    width - 28.0,
                    true,
                );
                if response.changed() {
                    state.deadline = Some(Instant::now() + Duration::from_millis(160));
                }
            });
            ui.add_space(8.0);
            let status_text = if state.loading {
                pick(lang, "搜索中…", "Searching…").to_owned()
            } else if let Some(notice) = state.notice.take() {
                notice
            } else if let Some(error) = &state.error {
                error.clone()
            } else {
                format!(
                    "{} / {}",
                    state.results.len(),
                    state.total.max(state.results.len() as u64)
                )
            };
            ui.horizontal(|ui| {
                ui.add_space(14.0);
                ui.label(RichText::new(status_text).size(11.0).color(palette.muted));
            });
            ui.add_space(6.0);
            let height = (ui.available_height() - 20.0).max(120.0);
            egui::ScrollArea::vertical()
                .max_height(height)
                .auto_shrink([false, false])
                .show(ui, |ui| {
                    if state.results.is_empty() && !state.loading {
                        widgets::empty_state(
                            ui,
                            palette,
                            icons,
                            Icon::Search,
                            pick(lang, "输入关键词开始搜索", "Type to search"),
                            pick(
                                lang,
                                "搜索本机文件名与路径；Everything 未就绪时会显示错误。",
                                "Search local file names and paths; an error appears when Everything is not ready.",
                            ),
                        );
                    }
                    let results = state.results.clone();
                    for (index, item) in results.iter().enumerate() {
                        let selected = state.selected == Some(index);
                        let (row, response) = ui.allocate_exact_size(
                            Vec2::new(ui.available_width(), 48.0),
                            Sense::click(),
                        );
                        if selected || response.hovered() {
                            ui.painter().rect_filled(
                                row,
                                CornerRadius::same(0),
                                if selected { palette.primary_soft } else { palette.surface_2 },
                            );
                        }
                        ui.painter().hline(
                            row.x_range(),
                            row.bottom() - 0.5,
                            Stroke::new(1.0_f32, palette.line),
                        );
                        let name = item
                            .get("name")
                            .and_then(serde_json::Value::as_str)
                            .filter(|value| !value.is_empty())
                            .or_else(|| item.get("fullPath").and_then(serde_json::Value::as_str))
                            .unwrap_or("");
                        let path = item
                            .get("fullPath")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("");
                        let mut text = ui.new_child(
                            egui::UiBuilder::new()
                                .max_rect(egui::Rect::from_min_max(
                                    row.min + Vec2::new(14.0, 4.0),
                                    egui::pos2(row.right() - 150.0, row.bottom() - 2.0),
                                ))
                                .layout(Layout::top_down(Align::Min)),
                        );
                        text.add(Label::new(RichText::new(name).size(12.5).color(palette.ink)).truncate());
                        text.add(
                            Label::new(RichText::new(path).size(10.5).color(palette.muted))
                                .truncate(),
                        );
                        let size = item.get("size").and_then(serde_json::Value::as_u64).unwrap_or(0);
                        let mut meta = ui.new_child(
                            egui::UiBuilder::new()
                                .max_rect(egui::Rect::from_min_max(
                                    egui::pos2(row.right() - 140.0, row.top()),
                                    egui::pos2(row.right() - 10.0, row.bottom()),
                                ))
                                .layout(Layout::right_to_left(Align::Center)),
                        );
                        meta.label(
                            RichText::new(widgets::format_bytes(size))
                                .size(10.5)
                                .family(egui::FontFamily::Monospace)
                                .color(palette.muted),
                        );
                        if response.clicked() {
                            state.selected = Some(index);
                            let path = path.to_owned();
                            let id = bridge.call(
                                "search.open-path",
                                serde_json::json!({ "path": path }),
                            );
                            state.pending.push((id, SearchPending::Action(String::new())));
                        }
                        if response.double_clicked() {
                            let path = path.to_owned();
                            let id = bridge.call(
                                "search.reveal-path",
                                serde_json::json!({ "path": path }),
                            );
                            state.pending.push((id, SearchPending::Action(String::new())));
                        }
                        if response.secondary_clicked() {
                            let path = path.to_owned();
                            let id = bridge.call(
                                "search.copy-path",
                                serde_json::json!({ "path": path }),
                            );
                            state.pending.push((
                                id,
                                SearchPending::Action(pick(lang, "路径已复制", "Path copied").to_owned()),
                            ));
                        }
                    }
                });
        });
}

fn run_search(state: &mut SearchPanel, bridge: &Bridge) {
    let query = state.query.trim();
    if query.is_empty() {
        state.results.clear();
        state.total = 0;
        return;
    }
    state.loading = true;
    let id = bridge.call(
        "search.query",
        serde_json::json!({
            "search": query,
            "maxResults": 600,
            "sortMode": "modified-desc",
            "matchPath": true
        }),
    );
    state.pending.push((id, SearchPending::Query));
}

fn poll_search(state: &mut SearchPanel, bridge: &Bridge, lang: Language) {
    let mut remaining = Vec::new();
    for (id, pending) in std::mem::take(&mut state.pending) {
        match bridge.take(id) {
            Some(Reply::Ok(value)) => match pending {
                SearchPending::Query => {
                    state.loading = false;
                    state.results = value
                        .get("items")
                        .and_then(serde_json::Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    state.total = value
                        .get("total")
                        .and_then(serde_json::Value::as_u64)
                        .unwrap_or(state.results.len() as u64);
                    state.error = None;
                    state.selected = None;
                }
                SearchPending::Status => {
                    state.status = Some(value);
                }
                SearchPending::Action(success) => {
                    if !success.is_empty() {
                        state.notice = Some(success);
                    }
                }
            },
            Some(Reply::Err(message)) => {
                state.loading = false;
                state.error = Some(message);
                let _ = lang;
            }
            None => remaining.push((id, pending)),
        }
    }
    state.pending = remaining;
}

fn decode_base64(value: &str) -> Option<Vec<u8>> {
    let mut output = Vec::with_capacity(value.len() * 3 / 4);
    let mut buffer = 0u32;
    let mut bits = 0u8;
    for byte in value.bytes() {
        let digit = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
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
