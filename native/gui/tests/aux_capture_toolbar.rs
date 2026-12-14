//! Headless tests for the native capture toolbar shell renderer.

use std::collections::BTreeSet;
use std::path::Path;

use egui::Color32;
use egui_kittest::kittest::Queryable;
use egui_kittest::Harness;
use highlighter_gui::aux_capture_toolbar::{
    annotation_color_hex, parse_annotation_color, render, width_label_key, window_bounds,
    CaptureTool, CaptureToolbarAction, CaptureToolbarCtx, CaptureToolbarPending,
    CaptureToolbarState, DEFAULT_COLOR, DEFAULT_WIDTH, PALETTE, WIDTH_PRESETS,
};
use highlighter_gui::i18n::Language;
use highlighter_gui::theme::{Mode, Theme};

const WIDTH: u32 = 1260;
const HEIGHT: u32 = 150;
const ACCENT: Color32 = Color32::from_rgb(0xc2, 0x41, 0x0c);

struct ToolbarWindow {
    state: CaptureToolbarState,
    theme: Theme,
    lang: Language,
    actions: Vec<CaptureToolbarAction>,
}

impl ToolbarWindow {
    fn new(
        state: CaptureToolbarState,
        mode: Mode,
        lang: Language,
        cc: &eframe::CreationContext<'_>,
    ) -> Self {
        highlighter_gui::fonts::install(&cc.egui_ctx);
        let theme = Theme::new(mode, ACCENT, 13.0);
        theme.apply(&cc.egui_ctx);
        Self {
            state,
            theme,
            lang,
            actions: Vec::new(),
        }
    }
}

impl eframe::App for ToolbarWindow {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(self.theme.palette.bg))
            .show(ctx, |ui| {
                let action = {
                    let toolbar_ctx = CaptureToolbarCtx {
                        palette: &self.theme.palette,
                        lang: self.lang,
                    };
                    render(ui, &mut self.state, &toolbar_ctx)
                };
                if action != CaptureToolbarAction::None {
                    self.actions.push(action);
                }
            });
    }
}

fn build_harness(
    state: CaptureToolbarState,
    mode: Mode,
    lang: Language,
) -> Harness<'static, ToolbarWindow> {
    Harness::builder()
        .with_size(egui::vec2(WIDTH as f32, HEIGHT as f32))
        .with_pixels_per_point(1.0)
        .with_theme(match mode {
            Mode::Light => egui::Theme::Light,
            Mode::Dark => egui::Theme::Dark,
        })
        .wgpu()
        .build_eframe(move |cc| ToolbarWindow::new(state, mode, lang, cc))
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
fn renders_the_toolbar_in_light_and_dark_with_all_tools() {
    for (mode, suffix) in [(Mode::Light, "light"), (Mode::Dark, "dark")] {
        // A style tool makes the new colour/width controls editable so the screenshot
        // shows the real native strip users get after picking a drawing tool.
        let state = CaptureToolbarState {
            tool: CaptureTool::Pen,
            style_editable: true,
            ..CaptureToolbarState::default()
        };
        let mut harness = build_harness(state, mode, Language::ZhCn);
        harness.run();
        for label in [
            "选择/调整",
            "矩形",
            "椭圆",
            "箭头",
            "直线",
            "画笔",
            "高亮",
            "马赛克",
            "文字",
            "序号",
            "水印",
            "放大镜",
            "撤销",
            "重做",
            "复制",
            "保存",
            "取消",
            "红",
            "橙",
            "黄",
            "绿",
            "蓝",
            "黑",
            "白",
            "细",
            "中",
            "粗",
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
        save_screenshot(&image, &format!("capture-toolbar-{suffix}"));
    }
}

#[test]
fn selecting_a_tool_updates_the_state_and_emits_the_action() {
    let mut harness = build_harness(CaptureToolbarState::default(), Mode::Light, Language::ZhCn);
    harness.get_by_label("矩形").click();
    harness.run();
    assert_eq!(harness.state().state.tool, CaptureTool::Rect);
    assert!(harness
        .state()
        .actions
        .contains(&CaptureToolbarAction::SelectTool(CaptureTool::Rect)));

    harness.get_by_label("文字").click();
    harness.run();
    assert_eq!(harness.state().state.tool, CaptureTool::Text);
}

#[test]
fn colour_and_width_controls_emit_the_style_actions() {
    let state = CaptureToolbarState {
        tool: CaptureTool::Pen,
        style_editable: true,
        ..CaptureToolbarState::default()
    };
    let mut harness = build_harness(state, Mode::Light, Language::ZhCn);
    harness.run();
    harness.get_by_label("蓝").click();
    harness.run();
    let blue = Color32::from_rgb(0x16, 0x87, 0xff);
    assert_eq!(harness.state().state.color, blue);
    assert!(harness
        .state()
        .actions
        .contains(&CaptureToolbarAction::SetColor(blue)));
    harness.get_by_label("粗").click();
    harness.run();
    assert_eq!(harness.state().state.width, 8);
    assert!(harness
        .state()
        .actions
        .contains(&CaptureToolbarAction::SetWidth(8)));
}

#[test]
fn colour_and_width_controls_are_inert_without_a_style_tool() {
    let mut harness = build_harness(CaptureToolbarState::default(), Mode::Light, Language::ZhCn);
    harness.run();
    // The controls stay in the strip but disabled for select/watermark/magnifier: a
    // click must not change the state or emit an action.
    harness.get_by_label("蓝").click();
    harness.get_by_label("粗").click();
    harness.run();
    assert_eq!(harness.state().state.color, DEFAULT_COLOR);
    assert_eq!(harness.state().state.width, DEFAULT_WIDTH);
    assert!(harness.state().actions.is_empty());
}

#[test]
fn undo_and_redo_respect_their_availability() {
    let mut harness = build_harness(CaptureToolbarState::default(), Mode::Light, Language::ZhCn);
    harness.run();
    // Disabled: no action may be emitted by either button.
    let _ = harness.query_all_by_label("撤销");
    assert!(harness.state().actions.is_empty());

    let state = CaptureToolbarState {
        can_undo: true,
        can_redo: true,
        ..CaptureToolbarState::default()
    };
    let mut enabled = build_harness(state, Mode::Light, Language::ZhCn);
    enabled.get_by_label("撤销").click();
    enabled.run();
    assert!(enabled
        .state()
        .actions
        .contains(&CaptureToolbarAction::Undo));
    enabled.get_by_label("重做").click();
    enabled.run();
    assert!(enabled
        .state()
        .actions
        .contains(&CaptureToolbarAction::Redo));
}

#[test]
fn selection_actions_follow_has_selection_and_close_always_works() {
    for (label, action) in [
        ("复制", CaptureToolbarAction::Copy),
        ("固定到屏幕", CaptureToolbarAction::Pin),
        ("保存", CaptureToolbarAction::Save),
    ] {
        let mut harness =
            build_harness(CaptureToolbarState::default(), Mode::Light, Language::ZhCn);
        harness.get_by_label(label).click();
        harness.run();
        assert!(
            harness.state().actions.contains(&action),
            "{label} should emit {action:?}"
        );

        let state = CaptureToolbarState {
            has_selection: false,
            ..CaptureToolbarState::default()
        };
        let mut none = build_harness(state, Mode::Light, Language::ZhCn);
        none.get_by_label(label).click();
        none.run();
        assert!(
            none.state().actions.is_empty(),
            "{label} must be inert without a selection"
        );
    }

    let mut close = build_harness(CaptureToolbarState::default(), Mode::Light, Language::ZhCn);
    close.get_by_label("取消").click();
    close.run();
    assert!(close.state().actions.contains(&CaptureToolbarAction::Close));
}

#[test]
fn english_locale_uses_the_capture_toolbar_strings() {
    let mut harness = build_harness(CaptureToolbarState::default(), Mode::Light, Language::EnUs);
    harness.run();
    assert!(harness.get_all_by_label("Rectangle").count() >= 1);
    assert!(harness.get_all_by_label("Undo").count() >= 1);
    assert!(harness.get_all_by_label("Cancel").count() >= 1);
    assert_eq!(CaptureTool::all().len(), 12);
    assert_eq!(CaptureTool::Highlight.id(), "highlight");
    assert_eq!(
        CaptureTool::Magnifier.label_key(),
        "capture.toolbar.magnifier"
    );
}

#[test]
fn state_parse_reads_tool_undo_and_selection_flags() {
    let state = CaptureToolbarState::parse(&serde_json::json!({
        "tool": "arrow",
        "canUndo": true,
        "canRedo": true,
        "hasSelection": false
    }));
    assert_eq!(state.tool, CaptureTool::Arrow);
    assert!(state.can_undo);
    assert!(state.can_redo);
    assert!(!state.has_selection);
    let empty = CaptureToolbarState::parse(&serde_json::json!({}));
    assert_eq!(empty.tool, CaptureTool::Select);
    assert!(!empty.can_undo);
    assert!(empty.has_selection);
    assert_eq!(empty.color, DEFAULT_COLOR);
    assert_eq!(empty.width, DEFAULT_WIDTH);
    assert!(!empty.style_editable);
    assert_eq!(CaptureTool::parse("BLUR"), CaptureTool::Blur);
    assert_eq!(CaptureTool::parse("nope"), CaptureTool::Select);
}

#[test]
fn state_parse_reads_colour_width_and_style_editable() {
    let state = CaptureToolbarState::parse(&serde_json::json!({
        "tool": "pen",
        "color": "#1687FF",
        "width": 8,
        "styleEditable": true
    }));
    assert_eq!(state.color, Color32::from_rgb(0x16, 0x87, 0xff));
    assert_eq!(state.width, 8);
    assert!(state.style_editable);
    // Malformed or off-preset values degrade to the shipped capture defaults.
    let bad = CaptureToolbarState::parse(&serde_json::json!({
        "color": "blue",
        "width": 12,
        "styleEditable": "yes"
    }));
    assert_eq!(bad.color, DEFAULT_COLOR);
    assert_eq!(bad.width, DEFAULT_WIDTH);
    assert!(!bad.style_editable);
    assert_eq!(parse_annotation_color(" #ff9500 ").unwrap().r(), 0xff);
    assert!(parse_annotation_color("#ff95").is_none());
    assert_eq!(
        annotation_color_hex(Color32::from_rgb(0x16, 0x87, 0xff)),
        "#1687ff"
    );
    assert_eq!(WIDTH_PRESETS, [2, 4, 8]);
    assert_eq!(PALETTE.len(), 7);
    assert_eq!(PALETTE[0].1, DEFAULT_COLOR);
    assert_eq!(width_label_key(2), "capture.toolbar.width-thin");
    assert_eq!(width_label_key(8), "capture.toolbar.width-thick");
}

#[test]
fn polled_state_is_adopted_unless_a_clicked_tool_is_still_pending() {
    let mut state = CaptureToolbarState::default();
    let next = CaptureToolbarState {
        tool: CaptureTool::Arrow,
        can_undo: true,
        can_redo: false,
        has_selection: false,
        ..CaptureToolbarState::default()
    };
    // No pending click: the whole polled snapshot is adopted.
    assert!(state.adopt_polled(next.clone(), CaptureToolbarPending::default()));
    assert_eq!(state.tool, CaptureTool::Arrow);
    assert!(state.can_undo);
    assert!(!state.has_selection);

    // A pending local click outranks a stale poll answer carrying the previous tool.
    let stale = CaptureToolbarState::default();
    assert!(!state.adopt_polled(
        stale,
        CaptureToolbarPending {
            tool: Some(CaptureTool::Pen),
            ..CaptureToolbarPending::default()
        }
    ));
    assert_eq!(state.tool, CaptureTool::Arrow);
    assert!(state.can_undo);

    // Once main echoes the clicked tool the whole snapshot is adopted (undo/redo too).
    let echo = CaptureToolbarState {
        tool: CaptureTool::Pen,
        can_undo: false,
        can_redo: true,
        has_selection: true,
        ..CaptureToolbarState::default()
    };
    assert!(state.adopt_polled(
        echo.clone(),
        CaptureToolbarPending {
            tool: Some(CaptureTool::Pen),
            ..CaptureToolbarPending::default()
        }
    ));
    assert_eq!(state, echo);
    assert_eq!(state.tool, CaptureTool::Pen);
    assert!(state.can_redo);
}

#[test]
fn polled_state_keeps_a_clicked_colour_and_width_until_they_are_echoed() {
    let blue = Color32::from_rgb(0x16, 0x87, 0xff);
    let mut clicked = CaptureToolbarState::parse(&serde_json::json!({
        "tool": "pen", "color": "#1687ff", "width": 4, "styleEditable": true
    }));
    let stale = CaptureToolbarState::parse(&serde_json::json!({
        "tool": "pen", "color": "#ff3b30", "width": 4, "styleEditable": true
    }));
    assert!(!clicked.adopt_polled(
        stale,
        CaptureToolbarPending {
            color: Some(blue),
            ..CaptureToolbarPending::default()
        }
    ));
    assert_eq!(clicked.color, blue);
    let echo = CaptureToolbarState::parse(&serde_json::json!({
        "tool": "pen", "color": "#1687ff", "width": 4, "styleEditable": true
    }));
    assert!(clicked.adopt_polled(
        echo.clone(),
        CaptureToolbarPending {
            color: Some(blue),
            ..CaptureToolbarPending::default()
        }
    ));
    assert_eq!(clicked, echo);

    let mut wide = CaptureToolbarState::parse(&serde_json::json!({
        "tool": "pen", "color": "#1687ff", "width": 8, "styleEditable": true
    }));
    let narrow = CaptureToolbarState::parse(&serde_json::json!({
        "tool": "pen", "color": "#1687ff", "width": 2, "styleEditable": true
    }));
    assert!(!wide.adopt_polled(
        narrow,
        CaptureToolbarPending {
            width: Some(8),
            ..CaptureToolbarPending::default()
        }
    ));
    assert_eq!(wide.width, 8);
    assert!(wide.adopt_polled(
        wide.clone(),
        CaptureToolbarPending {
            width: Some(8),
            ..CaptureToolbarPending::default()
        }
    ));
}

#[test]
fn payload_window_bounds_position_the_strip_inside_the_capture() {
    // The Electron domain sends its bottom-centre placement as windowBounds (screen DIP);
    // the host reads it before building the viewport so the 1260x150 strip never opens
    // centred behind the fullscreen capture window.
    let bounds = window_bounds(&serde_json::json!({
        "tool": "rect",
        "canUndo": true,
        "windowBounds": { "x": 650.0, "y": 1234.0, "width": 1260.0, "height": 150.0 }
    }))
    .expect("windowBounds must parse");
    assert_eq!(bounds, [650.0, 1234.0, 1260.0, 150.0]);

    // Width/height fall back to the fixed strip size when only x/y are carried.
    assert_eq!(
        window_bounds(&serde_json::json!({ "windowBounds": { "x": 0, "y": 0 } })),
        Some([0.0, 0.0, 1260.0, 150.0])
    );
    // No payload placement -> the platform default (centred) stays untouched.
    assert_eq!(
        window_bounds(&serde_json::json!({ "tool": "select" })),
        None
    );
    assert_eq!(window_bounds(&serde_json::json!({})), None);
    // Garbage bounds are rejected instead of parking the strip off-screen.
    assert_eq!(
        window_bounds(&serde_json::json!({ "windowBounds": { "x": 1, "y": 2, "width": 4 } })),
        None
    );
    assert_eq!(window_bounds(&serde_json::json!(null)), None);
}
