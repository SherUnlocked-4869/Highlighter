//! Headless tests for the native long-capture controller seed renderer.

use std::collections::BTreeSet;
use std::path::Path;

use egui::Color32;
use egui_kittest::kittest::Queryable;
use egui_kittest::Harness;
use highlighter_gui::aux_long_capture::ScreenRect;
use highlighter_gui::aux_long_capture_controller::{
    preview_target_rect, render, should_adopt_polled, LongCaptureControllerAction,
    LongCaptureControllerCtx, LongCaptureControllerPayload, LongCaptureControllerState,
    LongCaptureStatus, StitchAxis,
};
use highlighter_gui::i18n::Language;
use highlighter_gui::theme::{Mode, Theme};

const WIDTH: u32 = 420;
const HEIGHT: u32 = 570;
const ACCENT: Color32 = Color32::from_rgb(0xc2, 0x41, 0x0c);

struct ControllerWindow {
    payload: LongCaptureControllerPayload,
    state: LongCaptureControllerState,
    theme: Theme,
    lang: Language,
    preview: Option<egui::TextureHandle>,
    actions: Vec<LongCaptureControllerAction>,
}

impl ControllerWindow {
    fn new(
        payload: LongCaptureControllerPayload,
        state: LongCaptureControllerState,
        mode: Mode,
        lang: Language,
        cc: &eframe::CreationContext<'_>,
    ) -> Self {
        highlighter_gui::fonts::install(&cc.egui_ctx);
        let theme = Theme::new(mode, ACCENT, 13.0);
        theme.apply(&cc.egui_ctx);
        Self {
            payload,
            state,
            theme,
            lang,
            preview: None,
            actions: Vec::new(),
        }
    }
}

impl eframe::App for ControllerWindow {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(self.theme.palette.bg))
            .show(ctx, |ui| {
                let action = {
                    let controller_ctx = LongCaptureControllerCtx {
                        palette: &self.theme.palette,
                        lang: self.lang,
                        preview: self.preview.as_ref(),
                    };
                    render(ui, &self.payload, &mut self.state, &controller_ctx)
                };
                if action != LongCaptureControllerAction::None {
                    self.actions.push(action);
                }
            });
    }
}

fn payload() -> LongCaptureControllerPayload {
    LongCaptureControllerPayload {
        display_bounds: ScreenRect::new(0.0, 0.0, 1920.0, 1080.0),
        selection_bounds: ScreenRect::new(100.0, 100.0, 800.0, 600.0),
        scale_factor: 1.0,
    }
}

fn build_harness(
    payload: LongCaptureControllerPayload,
    state: LongCaptureControllerState,
    mode: Mode,
    lang: Language,
) -> Harness<'static, ControllerWindow> {
    Harness::builder()
        .with_size(egui::vec2(WIDTH as f32, HEIGHT as f32))
        .with_pixels_per_point(1.0)
        .with_theme(match mode {
            Mode::Light => egui::Theme::Light,
            Mode::Dark => egui::Theme::Dark,
        })
        .wgpu()
        .build_eframe(move |cc| ControllerWindow::new(payload, state, mode, lang, cc))
}

fn save_screenshot(image: &image::RgbaImage, name: &str) {
    let directory = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join("screenshots");
    std::fs::create_dir_all(&directory).expect("create the screenshot directory");
    image
        .save(directory.join(format!("{name}.png")))
        .expect("save the rendered screenshot");
}

#[test]
fn renders_the_controller_seed_in_light_and_dark() {
    for (mode, suffix) in [(Mode::Light, "light"), (Mode::Dark, "dark")] {
        let mut harness = build_harness(
            payload(),
            LongCaptureControllerState::default(),
            mode,
            Language::ZhCn,
        );
        harness.run();
        for label in [
            "长截图",
            "正在准备屏幕采集",
            "纵向",
            "横向",
            "选区",
            "裁前",
            "裁后",
            "开始",
            "贴图",
            "保存",
            "快存",
            "复制并关闭",
        ] {
            assert!(
                harness.get_all_by_label(label).count() >= 1,
                "missing {label}"
            );
        }
        let image = harness
            .render()
            .expect("wgpu renderer should produce an image");
        assert_eq!(image.width(), WIDTH);
        assert_eq!(image.height(), HEIGHT);
        let distinct = image
            .pixels()
            .map(|pixel| {
                (u32::from(pixel[0]) << 16) | (u32::from(pixel[1]) << 8) | u32::from(pixel[2])
            })
            .collect::<BTreeSet<_>>();
        assert!(
            distinct.len() > 30,
            "rendered only {} colours",
            distinct.len()
        );
        save_screenshot(&image, &format!("long-capture-controller-{suffix}"));
    }
}

#[test]
fn direction_and_selection_adjust_update_the_state_and_emit_actions() {
    let mut harness = build_harness(
        payload(),
        LongCaptureControllerState::default(),
        Mode::Light,
        Language::ZhCn,
    );
    harness.get_by_label("横向").click();
    harness.run();
    assert_eq!(harness.state().state.axis, StitchAxis::Horizontal);
    assert!(harness
        .state()
        .actions
        .contains(&LongCaptureControllerAction::SetAxis(
            StitchAxis::Horizontal
        )));

    harness.get_by_label("选区").click();
    harness.run();
    assert!(harness.state().state.selection_editing);
    assert!(harness
        .state()
        .actions
        .contains(&LongCaptureControllerAction::AdjustSelection));
    assert!(harness.get_all_by_label("完成").count() >= 1);
}

#[test]
fn footer_actions_and_toggle_follow_the_state() {
    let state = LongCaptureControllerState {
        has_content: true,
        ..LongCaptureControllerState::default()
    };
    let mut harness = build_harness(payload(), state, Mode::Light, Language::ZhCn);
    harness.get_by_label("贴图").click();
    harness.run();
    assert!(harness
        .state()
        .actions
        .contains(&LongCaptureControllerAction::Pin));
    harness.get_by_label("保存").click();
    harness.run();
    assert!(harness
        .state()
        .actions
        .contains(&LongCaptureControllerAction::Save));
    harness.get_by_label("快存").click();
    harness.run();
    assert!(harness
        .state()
        .actions
        .contains(&LongCaptureControllerAction::FastSave));
    harness.get_by_label("复制并关闭").click();
    harness.run();
    assert!(harness
        .state()
        .actions
        .contains(&LongCaptureControllerAction::Copy));
    harness.get_by_label("开始").click();
    harness.run();
    assert!(harness
        .state()
        .actions
        .contains(&LongCaptureControllerAction::ToggleCapture));

    let capturing = LongCaptureControllerState {
        status: LongCaptureStatus::Capturing,
        ..LongCaptureControllerState::default()
    };
    let live = build_harness(payload(), capturing, Mode::Light, Language::ZhCn);
    assert!(live.get_all_by_label("暂停").count() >= 1);

    let state_no_content = LongCaptureControllerState::default();
    let mut none = build_harness(payload(), state_no_content, Mode::Light, Language::ZhCn);
    none.get_by_label("复制并关闭").click();
    none.run();
    assert!(none.state().actions.is_empty(), "copy needs content");
}

#[test]
fn payload_and_state_parse_the_long_capture_init_shape() {
    let payload = LongCaptureControllerPayload::parse(&serde_json::json!({
        "displayBounds": { "x": 0, "y": 0, "width": 1920, "height": 1080 },
        "selectionBounds": { "x": 100, "y": 120, "width": 800, "height": 600 },
        "scaleFactor": 1.25
    }));
    assert_eq!(
        payload.selection_bounds,
        ScreenRect::new(100.0, 120.0, 800.0, 600.0)
    );
    assert_eq!(payload.scale_factor, 1.25);
    assert!(LongCaptureControllerPayload::from_json_text("[]").is_err());

    let state = LongCaptureControllerState::parse(&serde_json::json!({
        "status": "capturing",
        "axis": "horizontal",
        "width": 800,
        "height": 3200,
        "strips": 5,
        "confidence": 92,
        "hasContent": true,
        "trimStart": 10,
        "trimEnd": 20,
        "previewBase64": "aGVsbG8=",
        "previewWidth": 96,
        "previewHeight": 240,
        "error": "screen grab failed"
    }));
    assert_eq!(state.status, LongCaptureStatus::Capturing);
    assert_eq!(state.axis, StitchAxis::Horizontal);
    assert_eq!((state.width, state.height), (800, 3200));
    assert_eq!(state.strips, 5);
    assert_eq!(state.confidence, 92);
    assert!(state.has_content);
    assert_eq!((state.trim_start, state.trim_end), (10, 20));
    assert_eq!(state.preview_base64, "aGVsbG8=");
    assert_eq!((state.preview_width, state.preview_height), (96, 240));
    assert_eq!(state.error, "screen grab failed");
    assert_eq!(LongCaptureControllerState::default().preview_base64, "");
    assert_eq!(LongCaptureControllerState::default().error, "");
    assert_eq!(
        LongCaptureStatus::parse("bogus"),
        LongCaptureStatus::Preparing
    );
}

#[test]
fn native_engine_error_is_shown_in_the_status_area_and_clears_when_it_goes_away() {
    let failed = LongCaptureControllerState::parse(&serde_json::json!({
        "status": "paused",
        "error": "screen grab failed"
    }));
    assert_eq!(failed.error, "screen grab failed");
    let mut harness = build_harness(payload(), failed, Mode::Light, Language::EnUs);
    harness.run();
    assert_eq!(
        harness
            .get_all_by_label("Screen capture failed: screen grab failed")
            .count(),
        1,
        "the engine error is rendered in the controller status area"
    );
    assert!(harness.get_all_by_label("Paused").count() >= 1);

    // The polled snapshot adopts the whole state: a snapshot without an error clears it.
    let cleared = LongCaptureControllerState::parse(&serde_json::json!({ "status": "paused" }));
    assert_eq!(cleared.error, "");
    assert!(harness.state_mut().state.adopt(cleared));
    harness.run();
    assert_eq!(
        harness
            .query_all_by_label("Screen capture failed: screen grab failed")
            .count(),
        0
    );
}

#[test]
fn polled_snapshots_are_adopted_only_when_no_local_edit_is_in_flight() {
    assert!(should_adopt_polled(false, false, false));
    assert!(!should_adopt_polled(true, false, false), "pointer drag");
    assert!(!should_adopt_polled(false, true, false), "text entry");
    assert!(
        !should_adopt_polled(false, false, true),
        "local action grace"
    );

    let mut state = LongCaptureControllerState::default();
    let next = LongCaptureControllerState::parse(&serde_json::json!({
        "status": "capturing",
        "axis": "horizontal",
        "width": 800,
        "height": 3200,
        "strips": 5,
        "confidence": 92,
        "hasContent": true,
        "selectionEditing": true,
        "trimStart": 10,
        "trimEnd": 20
    }));
    assert!(state.adopt(next.clone()));
    assert_eq!(state, next);
    assert!(
        !state.adopt(next.clone()),
        "an identical snapshot is a no-op"
    );
}

#[test]
fn preview_texture_is_drawn_in_the_preview_area_and_fits_its_aspect_ratio() {
    let mut harness = build_harness(
        payload(),
        LongCaptureControllerState::default(),
        Mode::Light,
        Language::ZhCn,
    );
    let pixels = [0u8, 255, 0, 255].repeat(16);
    let image = egui::ColorImage::from_rgba_unmultiplied([4, 4], &pixels);
    let texture = harness.ctx.load_texture(
        "long-capture-controller-preview-test",
        image,
        egui::TextureOptions::LINEAR,
    );
    harness.state_mut().preview = Some(texture);
    harness.run();
    let rendered = harness
        .render()
        .expect("wgpu renderer should produce an image");
    let green = rendered
        .pixels()
        .filter(|pixel| pixel[1] > 180 && pixel[0] < 120 && pixel[2] < 120)
        .count();
    assert!(
        green > 200,
        "preview texture did not reach the preview area: {green} green pixels"
    );
}

#[test]
fn preview_target_rect_contains_the_texture_without_distortion() {
    let area = egui::Rect::from_min_size(egui::pos2(10.0, 20.0), egui::vec2(400.0, 110.0));
    let wide = preview_target_rect(area, egui::vec2(400.0, 100.0));
    assert_eq!(wide.center(), area.center());
    assert!((wide.width() - 400.0).abs() < 1e-3);
    assert!((wide.height() - 100.0).abs() < 1e-3);

    let tall = preview_target_rect(area, egui::vec2(60.0, 360.0));
    assert_eq!(tall.center(), area.center());
    assert!((tall.height() - 110.0).abs() < 1e-3);
    assert!((tall.width() - 60.0 * 110.0 / 360.0).abs() < 1e-3);
    assert!(area.contains_rect(tall));

    assert_eq!(preview_target_rect(area, egui::vec2(0.0, 0.0)), area);
}
