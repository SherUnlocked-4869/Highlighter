//! Headless tests for the native image-split editor window.
//!
//! The tests drive `aux_image_split::render` through `egui_kittest` without an
//! `AppState`: the harness owns the payload, the caches and the action log,
//! exactly like the auxiliary-window host will. The PNGs under
//! `target/screenshots` are evidence that the canvas, the cut overlay and the
//! side rail draw real content in both themes, not golden images.

use std::collections::BTreeSet;
use std::io::Cursor;
use std::path::Path;

use egui::Color32;
use egui_kittest::kittest::Queryable;
use egui_kittest::Harness;
use highlighter_gui::aux_image_split::{
    equal_cuts, precise_cuts, render, ImageSplitAction, ImageSplitCtx, ImageSplitPayload,
    ImageSplitState, OcrBox, SplitAxis, SplitIssue, SplitLine, SplitMode, SplitUnit,
    MAX_SPLIT_LINES,
};
use highlighter_gui::i18n::Language;
use highlighter_gui::icons::IconCache;
use highlighter_gui::theme::{Mode, Theme};
use highlighter_gui::ui::images::ImageCache;

const WIDTH: u32 = 1200;
const HEIGHT: u32 = 800;
const ACCENT: Color32 = Color32::from_rgb(0xc2, 0x41, 0x0c);

/// A minimal host for one image-split window.
struct SplitWindow {
    payload: ImageSplitPayload,
    split: ImageSplitState,
    icons: IconCache,
    images: ImageCache,
    theme: Theme,
    lang: Language,
    actions: Vec<ImageSplitAction>,
}

impl SplitWindow {
    fn new(
        payload: ImageSplitPayload,
        mode: Mode,
        lang: Language,
        cc: &eframe::CreationContext<'_>,
    ) -> Self {
        highlighter_gui::fonts::install(&cc.egui_ctx);
        let theme = Theme::new(mode, ACCENT, 13.0);
        theme.apply(&cc.egui_ctx);
        let split = ImageSplitState::new(&payload);
        Self {
            payload,
            split,
            icons: IconCache::default(),
            images: ImageCache::default(),
            theme,
            lang,
            actions: Vec::new(),
        }
    }
}

impl eframe::App for SplitWindow {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(self.theme.palette.bg))
            .show(ctx, |ui| {
                let action = {
                    let mut split_ctx = ImageSplitCtx {
                        palette: &self.theme.palette,
                        lang: self.lang,
                        icons: &mut self.icons,
                        images: &mut self.images,
                    };
                    render(ui, &self.payload, &mut self.split, &mut split_ctx)
                };
                if action != ImageSplitAction::None {
                    self.actions.push(action);
                }
            });
    }
}

fn build_harness(
    payload: ImageSplitPayload,
    mode: Mode,
    lang: Language,
) -> Harness<'static, SplitWindow> {
    build_harness_sized(payload, mode, lang, WIDTH, HEIGHT)
}

fn build_harness_sized(
    payload: ImageSplitPayload,
    mode: Mode,
    lang: Language,
    width: u32,
    height: u32,
) -> Harness<'static, SplitWindow> {
    Harness::builder()
        .with_size(egui::vec2(width as f32, height as f32))
        .with_pixels_per_point(1.0)
        .with_theme(match mode {
            Mode::Light => egui::Theme::Light,
            Mode::Dark => egui::Theme::Dark,
        })
        .wgpu()
        .build_eframe(move |cc| SplitWindow::new(payload, mode, lang, cc))
}

fn render_and_save(harness: &mut Harness<'_, SplitWindow>, name: &str) {
    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    assert_eq!(image.width(), WIDTH, "{name} width");
    assert_eq!(image.height(), HEIGHT, "{name} height");
    let distinct = image
        .pixels()
        .map(|pixel| (u32::from(pixel[0]) << 16) | (u32::from(pixel[1]) << 8) | u32::from(pixel[2]))
        .collect::<BTreeSet<_>>();
    assert!(
        distinct.len() > 30,
        "{name} rendered only {} colours; the view is probably blank",
        distinct.len()
    );
    let directory = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join("screenshots");
    std::fs::create_dir_all(&directory).expect("create the screenshot directory");
    image
        .save(directory.join(format!("{name}.png")))
        .expect("save the rendered screenshot");
}

fn click_label(harness: &mut Harness<'_, SplitWindow>, label: &'static str) {
    harness.get_by_label(label).click();
    harness.run();
}

fn test_png() -> Vec<u8> {
    let mut png = image::RgbaImage::new(20, 20);
    for (x, y, pixel) in png.enumerate_pixels_mut() {
        *pixel = image::Rgba([
            (x * 11) as u8,
            (y * 11) as u8,
            ((x * 7 + y * 13) % 256) as u8,
            0xff,
        ]);
    }
    let mut bytes = Vec::new();
    image::DynamicImage::ImageRgba8(png)
        .write_to(&mut Cursor::new(&mut bytes), image::ImageFormat::Png)
        .expect("encode the test PNG");
    bytes
}

fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::new();
    for chunk in bytes.chunks(3) {
        let first = u32::from(chunk[0]);
        let second = u32::from(chunk.get(1).copied().unwrap_or(0));
        let third = u32::from(chunk.get(2).copied().unwrap_or(0));
        let triple = (first << 16) | (second << 8) | third;
        output.push(char::from(ALPHABET[((triple >> 18) & 63) as usize]));
        output.push(char::from(ALPHABET[((triple >> 12) & 63) as usize]));
        if chunk.len() > 1 {
            output.push(char::from(ALPHABET[((triple >> 6) & 63) as usize]));
        } else {
            output.push('=');
        }
        if chunk.len() > 2 {
            output.push(char::from(ALPHABET[(triple & 63) as usize]));
        } else {
            output.push('=');
        }
    }
    output
}

fn base_payload() -> ImageSplitPayload {
    ImageSplitPayload {
        image: Some(test_png()),
        width: 20,
        height: 20,
        mode: "smart".to_owned(),
        axis: "vertical".to_owned(),
        count: 3,
        step: 6,
        positions: Vec::new(),
        ocr_boxes: Vec::new(),
        error: None,
    }
}

fn payload_with(mode: &str, axis: &str, count: u32, width: u32, height: u32) -> ImageSplitPayload {
    ImageSplitPayload {
        image: Some(test_png()),
        width,
        height,
        mode: mode.to_owned(),
        axis: axis.to_owned(),
        count,
        step: 6,
        positions: Vec::new(),
        ocr_boxes: Vec::new(),
        error: None,
    }
}

fn export_actions(harness: &Harness<'_, SplitWindow>) -> Vec<Vec<SplitLine>> {
    harness
        .state()
        .actions
        .iter()
        .filter_map(|action| match action {
            ImageSplitAction::Export(plan) => Some(plan.clone()),
            _ => None,
        })
        .collect()
}

#[test]
fn ocr_boxes_are_kept_and_enable_the_overlay() {
    let mut state = ImageSplitState::new(&base_payload());
    assert_eq!(state.ocr_box_count(), 0);
    state.apply_ocr_boxes(&[
        OcrBox {
            x0: 2,
            y0: 2,
            x1: 8,
            y1: 6,
        },
        OcrBox {
            x0: 8,
            y0: 2,
            x1: 8,
            y1: 6,
        },
    ]);
    assert_eq!(state.ocr_box_count(), 1);
    assert!(state.show_boxes());
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

#[test]
fn renders_in_light_and_dark_with_the_full_chrome() {
    let mut light = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    assert!(light.get_all_by_label("拆分图片").count() >= 1);
    assert!(light.get_all_by_label("20 × 20").count() >= 1);
    assert!(light.get_all_by_label("智能").count() >= 1);
    assert!(light.get_all_by_label("均等").count() >= 1);
    assert!(light.get_all_by_label("精确").count() >= 1);
    assert!(light.get_all_by_label("打开 PNG").count() >= 1);
    assert!(light.get_all_by_label("适应窗口").count() >= 1);
    assert!(light.get_all_by_label("100%").count() >= 1);
    assert!(light.get_all_by_label("关闭").count() >= 1);
    assert!(light.get_all_by_label("切分方向").count() >= 1);
    assert!(light.get_all_by_label("纵向").count() >= 1);
    assert!(light.get_all_by_label("横向").count() >= 1);
    assert!(light.get_all_by_label("网格").count() >= 1);
    assert!(light.get_all_by_label("份数").count() >= 1);
    assert!(light.get_all_by_label("单位").count() >= 1);
    assert!(light.get_all_by_label("步长").count() >= 1);
    assert!(light.get_all_by_label("切线坐标").count() >= 1);
    assert!(light.get_all_by_label("撤销").count() >= 1);
    assert!(light.get_all_by_label("重做").count() >= 1);
    assert!(light.get_all_by_label("重置").count() >= 1);
    assert!(light.get_all_by_label("恢复等分").count() >= 1);
    assert!(light.get_all_by_label("采用此线").count() >= 1);
    assert!(light.get_all_by_label("显示文字框").count() >= 1);
    assert!(light.get_all_by_label("导出拆分图片").count() >= 1);
    assert!(light.get_all_by_label_contains("预计块数: 3").count() >= 1);
    assert!(
        light
            .get_all_by_label_contains("智能模式使用等分预览")
            .count()
            >= 1
    );
    assert!(light.get_all_by_label("拆分预览").count() >= 1);
    let canvas = light.state().split.canvas_size();
    assert!(
        canvas.x > 500.0 && canvas.y > 400.0,
        "the canvas should fill the central area, got {canvas:?}"
    );
    render_and_save(&mut light, "image-split-light");

    let mut dark = build_harness(base_payload(), Mode::Dark, Language::ZhCn);
    assert!(dark.get_all_by_label("拆分图片").count() >= 1);
    assert!(dark.get_all_by_label("导出拆分图片").count() >= 1);
    assert!(dark.get_all_by_label("拆分预览").count() >= 1);
    render_and_save(&mut dark, "image-split-dark");
}

#[test]
fn english_locale_uses_the_exported_locale_table() {
    let harness = build_harness(base_payload(), Mode::Light, Language::EnUs);
    assert!(harness.get_all_by_label("Split image").count() >= 1);
    assert!(harness.get_all_by_label("Open PNG").count() >= 1);
    assert!(harness.get_all_by_label("Fit window").count() >= 1);
    assert!(harness.get_all_by_label("Close").count() >= 1);
    assert!(harness.get_all_by_label("Smart").count() >= 1);
    assert!(harness.get_all_by_label("Equal").count() >= 1);
    assert!(harness.get_all_by_label("Precise").count() >= 1);
    assert!(harness.get_all_by_label("Vertical").count() >= 1);
    assert!(harness.get_all_by_label("Horizontal").count() >= 1);
    assert!(harness.get_all_by_label("Grid").count() >= 1);
    assert!(harness.get_all_by_label("Export split images").count() >= 1);
    assert!(harness.get_all_by_label_contains("Blocks: 3").count() >= 1);
}

#[test]
fn missing_image_renders_a_placeholder_and_disables_export() {
    let mut payload = base_payload();
    payload.image = None;
    let mut harness = build_harness(payload, Mode::Light, Language::ZhCn);
    assert!(
        harness
            .get_all_by_label_contains("没有可编辑的图片")
            .count()
            >= 1
    );
    harness.get_by_label("导出拆分图片").click();
    harness.run();
    assert!(
        export_actions(&harness).is_empty(),
        "export must stay disabled without an image"
    );
}

#[test]
fn host_error_is_visible_and_blocks_export() {
    let mut payload = base_payload();
    payload.error = Some("识别失败：源文件已损坏".to_owned());
    let mut harness = build_harness(payload, Mode::Light, Language::ZhCn);
    assert!(harness.get_all_by_label("无法打开图片").count() >= 1);
    assert!(harness.get_all_by_label_contains("源文件已损坏").count() >= 1);
    harness.get_by_label("导出拆分图片").click();
    harness.run();
    assert!(export_actions(&harness).is_empty());
}

#[test]
fn degenerate_dimensions_render_without_panicking() {
    let mut payload = base_payload();
    payload.width = 1;
    payload.height = 1;
    let harness = build_harness(payload, Mode::Dark, Language::ZhCn);
    assert!(harness.get_all_by_label("1 × 1").count() >= 1);
    assert!(harness.state().split.lines().is_empty());

    let mut empty = base_payload();
    empty.width = 0;
    empty.height = 0;
    empty.image = None;
    let harness = build_harness(empty, Mode::Light, Language::ZhCn);
    assert!(
        harness
            .get_all_by_label_contains("没有可编辑的图片")
            .count()
            >= 1
    );

    let mut broken = base_payload();
    broken.image = Some(vec![0, 1, 2, 3]);
    let mut harness = build_harness(broken, Mode::Light, Language::ZhCn);
    assert!(harness.get_all_by_label("图片解码失败").count() >= 1);
    harness.get_by_label("导出拆分图片").click();
    harness.run();
    assert!(export_actions(&harness).is_empty());
}

#[test]
fn narrow_window_renders_without_panicking() {
    let mut harness = build_harness_sized(base_payload(), Mode::Light, Language::ZhCn, 240, 160);
    assert!(harness.get_all_by_label("拆分图片").count() >= 1);
    harness.run();
    assert!(harness.state().split.canvas_size().x >= 0.0);
}

// ---------------------------------------------------------------------------
// Interaction
// ---------------------------------------------------------------------------

#[test]
fn switching_mode_and_axis_updates_the_cuts() {
    let mut harness = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    assert_eq!(harness.state().split.mode(), SplitMode::Smart);
    assert_eq!(harness.state().split.axis(), SplitAxis::Vertical);

    click_label(&mut harness, "精确");
    assert_eq!(harness.state().split.mode(), SplitMode::Precise);
    assert_eq!(
        harness.state().split.lines(),
        vec![
            SplitLine {
                axis: "vertical".to_owned(),
                at: 6
            },
            SplitLine {
                axis: "vertical".to_owned(),
                at: 12
            },
            SplitLine {
                axis: "vertical".to_owned(),
                at: 18
            },
        ]
    );

    click_label(&mut harness, "横向");
    assert_eq!(harness.state().split.axis(), SplitAxis::Horizontal);
    let lines = harness.state().split.lines();
    assert_eq!(lines.len(), 3);
    assert!(lines.iter().all(|line| line.axis == "horizontal"));
    assert!(lines.iter().all(|line| line.at > 0 && line.at < 20));
}

#[test]
fn export_emits_a_non_empty_plan() {
    let mut harness = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    click_label(&mut harness, "导出拆分图片");
    let plans = export_actions(&harness);
    let plan = plans.last().expect("the export button should emit a plan");
    assert!(!plan.is_empty());
    assert_eq!(
        plan,
        &vec![
            SplitLine {
                axis: "vertical".to_owned(),
                at: 7
            },
            SplitLine {
                axis: "vertical".to_owned(),
                at: 14
            },
        ]
    );
    assert!(plan
        .iter()
        .all(|line| line.axis == "vertical" && line.at > 0 && line.at < 20));
}

#[test]
fn close_button_escape_and_open_file_emit_host_actions() {
    let mut closed = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    click_label(&mut closed, "关闭");
    assert!(closed.state().actions.contains(&ImageSplitAction::Close));

    let mut escaped = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    escaped.key_press(egui::Key::Escape);
    escaped.run();
    assert!(escaped.state().actions.contains(&ImageSplitAction::Close));

    let mut opened = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    click_label(&mut opened, "打开 PNG");
    assert!(opened.state().actions.contains(&ImageSplitAction::OpenFile));
}

#[test]
fn clicking_the_canvas_adds_and_selects_a_manual_line() {
    let mut harness = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    assert_eq!(harness.state().split.lines().len(), 2);
    harness.get_by_label("拆分预览").click();
    harness.run();
    let state = &harness.state().split;
    let lines = state.lines();
    assert_eq!(lines.len(), 3, "the click should add one cut line");
    assert!(state.selected_line().is_some());
    assert!(
        state.issue().is_none(),
        "a valid canvas click must not raise an issue"
    );
}

#[test]
fn tab_focuses_an_interactive_widget() {
    let mut harness = build_harness(base_payload(), Mode::Dark, Language::ZhCn);
    harness.key_press(egui::Key::Tab);
    harness.run();
    assert!(
        harness.ctx.memory(|memory| memory.focused().is_some()),
        "Tab should focus an interactive widget"
    );
}

#[test]
fn zoom_restore_equal_and_text_box_toggle_update_state() {
    let mut harness = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    click_label(&mut harness, "100%");
    assert!((harness.state().split.view_scale() - 1.0).abs() < 0.001);

    click_label(&mut harness, "适应窗口");
    assert!(
        harness.state().split.view_scale() > 1.0,
        "fitting a 20×20 source into the 1200×800 window should scale it up"
    );

    click_label(&mut harness, "显示文字框");
    assert!(harness.state().split.show_boxes());
    assert!(harness.get_all_by_label("隐藏文字框").count() >= 1);

    click_label(&mut harness, "恢复等分");
    assert_eq!(harness.state().split.mode(), SplitMode::Equal);
    assert_eq!(
        harness
            .state()
            .split
            .lines()
            .iter()
            .map(|line| line.at)
            .collect::<Vec<_>>(),
        vec![7, 14]
    );
}

#[test]
fn adopt_undo_and_reset_emit_host_actions() {
    let mut harness = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    harness.get_by_label("拆分预览").click();
    harness.run();
    assert_eq!(harness.state().split.lines().len(), 3);

    click_label(&mut harness, "采用此线");
    assert!(
        harness
            .state()
            .actions
            .iter()
            .any(|action| matches!(action, ImageSplitAction::AdoptLine(_))),
        "actions: {:?}",
        harness.state().actions
    );

    click_label(&mut harness, "撤销");
    assert!(harness.state().actions.contains(&ImageSplitAction::Undo));
    assert_eq!(harness.state().split.lines().len(), 2);

    click_label(&mut harness, "重置");
    assert!(harness.state().actions.contains(&ImageSplitAction::Reset));
    assert_eq!(harness.state().split.lines().len(), 2);
}

// ---------------------------------------------------------------------------
// Payload
// ---------------------------------------------------------------------------

#[test]
fn parses_a_complete_payload() {
    let png = test_png();
    let json = serde_json::json!({
        "imageBase64": base64(&png),
        "filePath": "D:/tmp/source.png",
        "width": 2400,
        "height": 3200,
        "mode": "precise",
        "axis": "grid",
        "count": 4,
        "step": 300,
        "positions": [300, 900, 900, 0, 5000],
        "meta": { "source": "capture" },
        "error": "  "
    });
    let payload = ImageSplitPayload::parse(&json);
    assert_eq!(payload.image.as_deref(), Some(png.as_slice()));
    assert_eq!((payload.width, payload.height), (2400, 3200));
    assert_eq!(payload.mode, "precise");
    assert_eq!(payload.axis, "grid");
    assert_eq!(payload.count, 4);
    assert_eq!(payload.step, 300);
    assert_eq!(payload.positions, vec![300, 900, 5000]);
    assert!(payload.error.is_none());
    let round_trip = ImageSplitPayload::from_json_text(&json.to_string()).expect("valid JSON text");
    assert_eq!(round_trip, payload);
    assert!(ImageSplitPayload::from_json_text("[]").is_err());
    assert!(ImageSplitPayload::from_json_text("").is_err());
    assert!(ImageSplitPayload::from_json_text("not json").is_err());
}

#[test]
fn payload_defaults_and_invalid_fields_are_safe() {
    let empty = ImageSplitPayload::parse(&serde_json::json!({}));
    assert!(empty.image.is_none());
    assert_eq!((empty.width, empty.height), (0, 0));
    assert_eq!(empty.mode, "smart");
    assert_eq!(empty.axis, "vertical");
    assert_eq!(empty.count, 3);
    assert_eq!(empty.step, 300);
    assert!(empty.positions.is_empty());
    assert!(empty.error.is_none());
    assert_eq!(empty, ImageSplitPayload::default());

    let wrong = ImageSplitPayload::parse(&serde_json::json!({
        "imageBase64": 42,
        "width": "wide",
        "height": -1,
        "mode": 7,
        "axis": [],
        "count": "3",
        "step": null,
        "positions": "nope",
        "error": 9
    }));
    assert!(wrong.image.is_none());
    assert_eq!((wrong.width, wrong.height), (0, 0));
    assert_eq!(wrong.mode, "smart");
    assert_eq!(wrong.axis, "vertical");
    assert_eq!(wrong.count, 3);
    assert_eq!(wrong.step, 300);
    assert!(wrong.positions.is_empty());
    assert!(wrong.error.is_none());

    let values = ImageSplitPayload::parse(&serde_json::json!({
        "count": 100_000,
        "step": 100_000
    }));
    assert_eq!(values.count, 100);
    assert_eq!(values.step, 65_535);

    let oversized_image = ImageSplitPayload::parse(&serde_json::json!({
        "width": 999_999,
        "height": 999_999
    }));
    assert_eq!(oversized_image.width, 65_535);
    assert_eq!(oversized_image.height, 65_535);
}

#[test]
fn invalid_base64_leaves_the_image_empty() {
    for encoded in [
        "!!!not base64!!!",
        "%%%%",
        "data:image/png;base64,***",
        "data:image/png",
        "A",
    ] {
        let payload = ImageSplitPayload::parse(&serde_json::json!({
            "imageBase64": encoded
        }));
        assert!(payload.image.is_none(), "{encoded} should be rejected");
    }
    let not_a_png = ImageSplitPayload::parse(&serde_json::json!({
        "imageBase64": base64(&[0, 1, 2, 3])
    }));
    assert_eq!(not_a_png.image, Some(vec![0, 1, 2, 3]));

    let data_uri = ImageSplitPayload::parse(&serde_json::json!({
        "imageBase64": format!("data:image/png;base64,{}", base64(&test_png()))
    }));
    assert!(data_uri.image.is_some());

    let file_only = ImageSplitPayload::parse(&serde_json::json!({
        "filePath": "D:/tmp/not-read-by-the-module.png",
        "imageBase64": ""
    }));
    assert!(
        file_only.image.is_none(),
        "the module must never read filePath itself"
    );
}

// ---------------------------------------------------------------------------
// Geometry and state
// ---------------------------------------------------------------------------

#[test]
fn equal_and_precise_geometry_stays_inside_the_image() {
    assert_eq!(equal_cuts(900, 4), vec![225, 450, 675]);
    assert_eq!(equal_cuts(10, 3), vec![4, 7]);
    assert_eq!(equal_cuts(2, 2), vec![1]);
    assert!(equal_cuts(1, 3).is_empty());
    assert!(equal_cuts(10, 1).is_empty());
    assert_eq!(precise_cuts(20, 6, SplitUnit::Pixels), vec![6, 12, 18]);
    assert_eq!(
        precise_cuts(1001, 25, SplitUnit::Percent),
        vec![250, 501, 751]
    );
    assert_eq!(precise_cuts(20, 33, SplitUnit::Percent), vec![7, 13]);
    let dense = precise_cuts(20, 0, SplitUnit::Pixels);
    assert_eq!(dense.len(), 19);
    assert!(dense
        .iter()
        .all(|position| *position >= 1 && *position < 20));
    assert!(precise_cuts(1, 1, SplitUnit::Pixels).is_empty());
    assert_eq!(
        precise_cuts(10_000, 1, SplitUnit::Pixels).len(),
        MAX_SPLIT_LINES
    );
}

#[test]
fn grid_cuts_respect_both_axes_and_the_line_budget() {
    let state = ImageSplitState::new(&payload_with("equal", "grid", 3, 2400, 1800));
    let lines = state.lines();
    assert_eq!(lines.len(), 4);
    assert_eq!(state.block_count(), 9);
    assert_eq!(
        lines
            .iter()
            .filter(|line| line.axis == "vertical")
            .map(|line| line.at)
            .collect::<Vec<_>>(),
        vec![800, 1600]
    );
    assert_eq!(
        lines
            .iter()
            .filter(|line| line.axis == "horizontal")
            .map(|line| line.at)
            .collect::<Vec<_>>(),
        vec![600, 1200]
    );
    assert!(lines.iter().all(|line| {
        let length = if line.axis == "vertical" { 2400 } else { 1800 };
        line.at >= 1 && line.at < length
    }));

    let capped = ImageSplitState::new(&payload_with("equal", "grid", 100, 3000, 3000));
    assert_eq!(capped.lines().len(), MAX_SPLIT_LINES);
    assert!(capped
        .lines()
        .iter()
        .all(|line| line.at >= 1 && line.at < 3000));

    let single = ImageSplitState::new(&payload_with("equal", "vertical", 100, 2400, 1800));
    assert_eq!(single.lines().len(), 99);
    assert!(single
        .lines()
        .iter()
        .all(|line| line.at >= 1 && line.at < 2400));
}

#[test]
fn positions_seed_the_primary_axis() {
    let mut payload = payload_with("equal", "vertical", 3, 20, 20);
    payload.positions = vec![5, 10, 15];
    let state = ImageSplitState::new(&payload);
    assert_eq!(
        state.lines(),
        vec![
            SplitLine {
                axis: "vertical".to_owned(),
                at: 5
            },
            SplitLine {
                axis: "vertical".to_owned(),
                at: 10
            },
            SplitLine {
                axis: "vertical".to_owned(),
                at: 15
            },
        ]
    );
    assert!(state.has_manual_cuts());

    let mut invalid = payload_with("equal", "vertical", 3, 20, 20);
    invalid.positions = vec![0, 1, 19, 20, 5, 5];
    let state = ImageSplitState::new(&invalid);
    assert_eq!(
        state.lines().iter().map(|line| line.at).collect::<Vec<_>>(),
        vec![1, 5, 19]
    );
}

#[test]
fn undo_redo_and_reset_restore_the_previous_layout() {
    let mut state = ImageSplitState::new(&base_payload());
    assert_eq!(state.lines().len(), 2);
    assert!(!state.can_undo());
    assert!(!state.can_redo());

    assert!(state.add_manual_line(10));
    assert_eq!(state.lines().len(), 3);
    assert!(state.can_undo());

    assert!(state.undo());
    assert_eq!(state.lines().len(), 2);
    assert!(state.can_redo());

    assert!(state.redo());
    assert_eq!(state.lines().len(), 3);

    assert!(state.reset());
    assert_eq!(state.lines().len(), 2);
    assert!(!state.has_manual_cuts());
    assert!(state.can_undo());
}

#[test]
fn coordinate_input_only_accepts_positions_between_neighbours() {
    let mut payload = payload_with("equal", "vertical", 3, 20, 20);
    payload.positions = vec![4, 8, 12];
    let mut state = ImageSplitState::new(&payload);
    assert!(state.select_cut(SplitAxis::Vertical, 1));
    assert!(state.apply_position(10));
    assert_eq!(
        state.lines().iter().map(|line| line.at).collect::<Vec<_>>(),
        vec![4, 10, 12]
    );

    assert!(!state.apply_position(0));
    assert_eq!(state.issue(), Some(SplitIssue::OutOfRange));
    assert!(!state.apply_position(4));
    assert_eq!(state.issue(), Some(SplitIssue::Duplicate));
    assert!(!state.apply_position(13));
    assert_eq!(state.issue(), Some(SplitIssue::CrossesNeighbor));

    state.set_position_input("11");
    assert!(state.apply_position_input());
    assert_eq!(
        state.lines().iter().map(|line| line.at).collect::<Vec<_>>(),
        vec![4, 11, 12]
    );
    state.set_position_input("nope");
    assert!(!state.apply_position_input());
    assert_eq!(state.issue(), Some(SplitIssue::InvalidNumber));

    let mut unselected = ImageSplitState::new(&base_payload());
    assert!(!unselected.apply_position(5));
    assert_eq!(unselected.issue(), Some(SplitIssue::NoSelection));
}

#[test]
fn precise_mode_and_clamping_behave() {
    let mut payload = base_payload();
    payload.mode = "precise".to_owned();
    payload.count = 1000;
    payload.step = 100;
    let mut state = ImageSplitState::new(&payload);
    assert_eq!(state.count(), 100);
    assert!(state.lines().is_empty());
    assert!(state.export_plan().is_empty());

    assert!(state.set_step(6));
    assert_eq!(
        state.lines().iter().map(|line| line.at).collect::<Vec<_>>(),
        vec![6, 12, 18]
    );
    assert!(state.set_unit(SplitUnit::Percent));
    assert_eq!(state.step(), 6);
    assert!(state.lines().iter().all(|line| line.at < 20));
    assert!(state.set_count(0));
    assert_eq!(state.count(), 1);
}
