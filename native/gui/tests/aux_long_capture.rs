//! Headless tests for the native long-capture selection overlay renderer.

use std::collections::BTreeSet;
use std::path::Path;

use egui::Color32;
use egui_kittest::kittest::Queryable;
use egui_kittest::Harness;
use highlighter_gui::aux_long_capture::{
    apply_drag, render, LongCaptureOverlayAction, LongCaptureOverlayCtx, LongCaptureOverlayPayload,
    LongCaptureOverlayState, OverlayAxis, OverlayHandle, ScreenRect,
};
use highlighter_gui::i18n::Language;
use highlighter_gui::theme::{Mode, Theme};

const WIDTH: u32 = 800;
const HEIGHT: u32 = 600;
const ACCENT: Color32 = Color32::from_rgb(0xc2, 0x41, 0x0c);

struct OverlayWindow {
    payload: LongCaptureOverlayPayload,
    state: LongCaptureOverlayState,
    theme: Theme,
    lang: Language,
    actions: Vec<LongCaptureOverlayAction>,
}

impl OverlayWindow {
    fn new(
        payload: LongCaptureOverlayPayload,
        state: LongCaptureOverlayState,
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
            actions: Vec::new(),
        }
    }
}

impl eframe::App for OverlayWindow {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(self.theme.palette.bg))
            .show(ctx, |ui| {
                let action = {
                    let overlay_ctx = LongCaptureOverlayCtx {
                        palette: &self.theme.palette,
                        lang: self.lang,
                    };
                    render(ui, &self.payload, &mut self.state, &overlay_ctx)
                };
                if action != LongCaptureOverlayAction::None {
                    self.actions.push(action);
                }
            });
    }
}

fn payload() -> LongCaptureOverlayPayload {
    LongCaptureOverlayPayload {
        display_bounds: ScreenRect::new(0.0, 0.0, WIDTH as f32, HEIGHT as f32),
        selection_bounds: ScreenRect::new(100.0, 100.0, 300.0, 200.0),
    }
}

fn build_harness(
    payload: LongCaptureOverlayPayload,
    state: LongCaptureOverlayState,
    mode: Mode,
    lang: Language,
) -> Harness<'static, OverlayWindow> {
    Harness::builder()
        .with_size(egui::vec2(WIDTH as f32, HEIGHT as f32))
        .with_pixels_per_point(1.0)
        .with_theme(match mode {
            Mode::Light => egui::Theme::Light,
            Mode::Dark => egui::Theme::Dark,
        })
        .wgpu()
        .build_eframe(move |cc| OverlayWindow::new(payload, state, mode, lang, cc))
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

fn move_pointer(harness: &mut Harness<'_, OverlayWindow>, position: egui::Pos2) {
    harness
        .input_mut()
        .events
        .push(egui::Event::PointerMoved(position));
    harness.step();
}

fn press(harness: &mut Harness<'_, OverlayWindow>, position: egui::Pos2, pressed: bool) {
    harness.input_mut().events.push(egui::Event::PointerButton {
        pos: position,
        button: egui::PointerButton::Primary,
        pressed,
        modifiers: egui::Modifiers::default(),
    });
    harness.step();
}

/// Press at `start`, drag to `end` (one move frame for drag-start, one for the delta), release.
fn drag(harness: &mut Harness<'_, OverlayWindow>, start: egui::Pos2, end: egui::Pos2) {
    move_pointer(harness, start);
    press(harness, start, true);
    move_pointer(harness, start + (end - start) * 0.5);
    move_pointer(harness, end);
    press(harness, end, false);
}

#[test]
fn renders_selection_frame_and_label_in_light_and_dark() {
    for (mode, suffix) in [(Mode::Light, "light"), (Mode::Dark, "dark")] {
        let mut harness = build_harness(
            payload(),
            LongCaptureOverlayState::new(&payload()),
            mode,
            Language::ZhCn,
        );
        harness.run();
        assert!(harness.get_all_by_label("长截图").count() >= 1);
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
        save_screenshot(&image, &format!("long-capture-overlay-{suffix}"));
    }
}

#[test]
fn editing_shows_the_adjust_label_and_locked_axis_label() {
    let mut state = LongCaptureOverlayState::new(&payload());
    state.editing = true;
    let mut editing = build_harness(payload(), state, Mode::Light, Language::ZhCn);
    editing.run();
    assert!(editing.get_all_by_label("调整长截图选区").count() >= 1);

    let mut state = LongCaptureOverlayState::new(&payload());
    state.editing = true;
    state.locked_axis = Some(OverlayAxis::Vertical);
    let mut locked = build_harness(payload(), state, Mode::Light, Language::ZhCn);
    locked.run();
    assert!(locked.get_all_by_label("沿拼接方向移动").count() >= 1);
}

#[test]
fn dragging_the_selection_moves_it_and_emits_bounds_changed_on_release() {
    let mut state = LongCaptureOverlayState::new(&payload());
    state.editing = true;
    let mut harness = build_harness(payload(), state, Mode::Light, Language::ZhCn);
    harness.run();
    drag(
        &mut harness,
        egui::pos2(250.0, 200.0),
        egui::pos2(270.0, 220.0),
    );
    harness.run();
    let state = &harness.state().state;
    assert_eq!(state.selection.x, 120.0);
    assert_eq!(state.selection.y, 120.0);
    assert_eq!(state.selection.width, 300.0);
    assert_eq!(state.selection.height, 200.0);
    assert!(matches!(
        harness.state().actions.last(),
        Some(LongCaptureOverlayAction::BoundsChanged(bounds)) if *bounds == state.selection
    ));
}

#[test]
fn a_locked_axis_only_moves_along_the_stitch_direction() {
    let mut state = LongCaptureOverlayState::new(&payload());
    state.editing = true;
    state.locked_axis = Some(OverlayAxis::Vertical);
    let mut harness = build_harness(payload(), state, Mode::Light, Language::ZhCn);
    harness.run();
    drag(
        &mut harness,
        egui::pos2(250.0, 200.0),
        egui::pos2(300.0, 230.0),
    );
    harness.run();
    let selection = harness.state().state.selection;
    assert_eq!(selection.x, 100.0, "x must not move on the vertical axis");
    assert_eq!(selection.y, 130.0);
    assert_eq!(selection.width, 300.0);
    assert_eq!(selection.height, 200.0);
}

#[test]
fn dragging_a_corner_handle_resizes_the_selection() {
    let mut state = LongCaptureOverlayState::new(&payload());
    state.editing = true;
    let mut harness = build_harness(payload(), state, Mode::Light, Language::ZhCn);
    harness.run();
    // The south-east handle sits on the bottom-right corner of the selection.
    drag(
        &mut harness,
        egui::pos2(400.0, 300.0),
        egui::pos2(440.0, 330.0),
    );
    harness.run();
    let selection = harness.state().state.selection;
    assert_eq!(selection.x, 100.0);
    assert_eq!(selection.y, 100.0);
    assert_eq!(selection.width, 340.0);
    assert_eq!(selection.height, 230.0);
}

#[test]
fn drags_stay_inside_the_display_and_never_below_the_minimum_size() {
    let display = ScreenRect::new(0.0, 0.0, 800.0, 600.0);
    let selection = ScreenRect::new(100.0, 100.0, 300.0, 200.0);
    let clamped = apply_drag(
        selection,
        display,
        OverlayHandle::Move,
        None,
        -500.0,
        -500.0,
    );
    assert_eq!(clamped, ScreenRect::new(0.0, 0.0, 300.0, 200.0));
    let clamped = apply_drag(selection, display, OverlayHandle::Move, None, 900.0, 900.0);
    assert_eq!(clamped, ScreenRect::new(500.0, 400.0, 300.0, 200.0));
    let shrunk = apply_drag(
        selection,
        display,
        OverlayHandle::SouthEast,
        None,
        -1000.0,
        -1000.0,
    );
    assert_eq!(shrunk.width, 80.0);
    assert_eq!(shrunk.height, 80.0);
    assert_eq!((shrunk.x, shrunk.y), (100.0, 100.0));
}

#[test]
fn a_drag_without_editing_is_ignored() {
    let mut harness = build_harness(
        payload(),
        LongCaptureOverlayState::new(&payload()),
        Mode::Light,
        Language::ZhCn,
    );
    harness.run();
    drag(
        &mut harness,
        egui::pos2(250.0, 200.0),
        egui::pos2(300.0, 250.0),
    );
    harness.run();
    assert_eq!(harness.state().state.selection, payload().selection_bounds);
    assert!(harness.state().actions.is_empty());
}

#[test]
fn payload_parsing_accepts_the_domain_shape_and_rejects_non_objects() {
    let parsed = LongCaptureOverlayPayload::parse(&serde_json::json!({
        "displayBounds": { "x": -1920, "y": 0, "width": 1920, "height": 1080 },
        "selectionBounds": { "x": -1800, "y": 100, "width": 600, "height": 400 }
    }));
    assert_eq!(
        parsed.display_bounds,
        ScreenRect::new(-1920.0, 0.0, 1920.0, 1080.0)
    );
    assert_eq!(
        parsed.selection_bounds,
        ScreenRect::new(-1800.0, 100.0, 600.0, 400.0)
    );
    let empty = LongCaptureOverlayPayload::parse(&serde_json::json!({}));
    assert_eq!(empty, LongCaptureOverlayPayload::default());
    assert!(LongCaptureOverlayPayload::from_json_text("[]").is_err());
    assert!(LongCaptureOverlayPayload::from_json_text("not json").is_err());
    assert_eq!(OverlayAxis::parse("VERTICAL"), Some(OverlayAxis::Vertical));
    assert_eq!(
        OverlayAxis::parse("horizontal"),
        Some(OverlayAxis::Horizontal)
    );
    assert_eq!(OverlayAxis::parse(""), None);
}

#[test]
fn an_overlay_state_snapshot_updates_editing_locked_axis_active_and_selection() {
    let mut state = LongCaptureOverlayState::new(&payload());
    state.apply_snapshot(&serde_json::json!({
        "selectionBounds": { "x": 120, "y": 140, "width": 320, "height": 220 },
        "editing": true,
        "lockedAxis": "vertical",
        "active": true
    }));
    assert_eq!(state.selection, ScreenRect::new(120.0, 140.0, 320.0, 220.0));
    assert!(state.editing);
    assert_eq!(state.locked_axis, Some(OverlayAxis::Vertical));
    assert!(state.active);
    state.apply_snapshot(&serde_json::json!({ "editing": false }));
    assert!(!state.editing);
    assert_eq!(state.locked_axis, None);
    assert!(!state.active);
    assert_eq!(
        state.selection,
        ScreenRect::new(120.0, 140.0, 320.0, 220.0),
        "missing bounds keep the current selection"
    );
}
