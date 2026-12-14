//! Headless tests for the native document recognition window.
//!
//! The tests drive `aux_document::render` through `egui_kittest` without an
//! `AppState`: the harness owns the payload, the icon/texture caches and the
//! action log, exactly like the auxiliary-window host will. The PNGs under
//! `target/screenshots` are evidence that the two-column view drew real content
//! in both themes, not golden images.

use std::collections::BTreeSet;
use std::io::Cursor;
use std::path::Path;

use egui::Color32;
use egui_kittest::kittest::Queryable;
use egui_kittest::Harness;
use highlighter_gui::aux_document::{
    render, BlockKind, DocumentAction, DocumentBox, DocumentCtx, DocumentPayload, DocumentState,
    FigureStatus, MAX_BLOCKS, MAX_FIGURES, MAX_TEXT_CHARS, MAX_WARNINGS,
};
use highlighter_gui::i18n::Language;
use highlighter_gui::icons::IconCache;
use highlighter_gui::theme::{Mode, Theme};
use highlighter_gui::ui::images::ImageCache;

const WIDTH: u32 = 760;
const HEIGHT: u32 = 720;
const ACCENT: Color32 = Color32::from_rgb(0xc2, 0x41, 0x0c);
const PARAGRAPH_TEXT: &str = "这是原生文档识别窗口的段落。";

/// A minimal host for one document recognition window. It mirrors what the
/// auxiliary window does in production: install the system fonts and the theme
/// before the first frame, then hand every frame to `aux_document::render`.
struct DocumentWindow {
    payload: DocumentPayload,
    document: DocumentState,
    icons: IconCache,
    images: ImageCache,
    theme: Theme,
    lang: Language,
    actions: Vec<DocumentAction>,
}

impl DocumentWindow {
    fn new(
        payload: DocumentPayload,
        mode: Mode,
        lang: Language,
        cc: &eframe::CreationContext<'_>,
    ) -> Self {
        highlighter_gui::fonts::install(&cc.egui_ctx);
        let theme = Theme::new(mode, ACCENT, 13.0);
        theme.apply(&cc.egui_ctx);
        Self {
            payload,
            document: DocumentState::default(),
            icons: IconCache::default(),
            images: ImageCache::default(),
            theme,
            lang,
            actions: Vec::new(),
        }
    }
}

impl eframe::App for DocumentWindow {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(self.theme.palette.bg))
            .show(ctx, |ui| {
                let action = {
                    let mut document_ctx = DocumentCtx {
                        palette: &self.theme.palette,
                        lang: self.lang,
                        icons: &mut self.icons,
                        images: &mut self.images,
                    };
                    render(ui, &self.payload, &mut self.document, &mut document_ctx)
                };
                if action != DocumentAction::None {
                    self.actions.push(action);
                }
            });
    }
}

fn build_harness(
    payload: DocumentPayload,
    mode: Mode,
    lang: Language,
) -> Harness<'static, DocumentWindow> {
    Harness::builder()
        .with_size(egui::vec2(WIDTH as f32, HEIGHT as f32))
        .with_pixels_per_point(1.0)
        .with_theme(match mode {
            Mode::Light => egui::Theme::Light,
            Mode::Dark => egui::Theme::Dark,
        })
        .wgpu()
        .build_eframe(move |cc| DocumentWindow::new(payload, mode, lang, cc))
}

fn render_and_save(harness: &mut Harness<'_, DocumentWindow>, name: &str) {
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

fn click_label(harness: &mut Harness<'_, DocumentWindow>, label: &'static str) {
    harness.get_by_label(label).click();
    harness.run();
}

fn focus_text_edit(harness: &mut Harness<'_, DocumentWindow>, index: usize) {
    {
        let node = harness
            .get_all_by_role(egui::accesskit::Role::MultilineTextInput)
            .nth(index)
            .unwrap_or_else(|| panic!("text editor #{index} should exist"));
        node.click();
    }
    harness.run();
}

fn tiny_png() -> Vec<u8> {
    let mut png = image::RgbaImage::new(4, 4);
    let colours = [
        [0xff, 0x5a, 0x36, 0xff],
        [0x2e, 0xa0, 0xe0, 0xff],
        [0x3f, 0xb9, 0x50, 0xff],
        [0xf2, 0xc2, 0x4c, 0xff],
    ];
    for (x, y, pixel) in png.enumerate_pixels_mut() {
        *pixel = image::Rgba(colours[((x + y) % 4) as usize]);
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

fn sample_json() -> serde_json::Value {
    let png = base64(&tiny_png());
    let image_url = format!("data:image/png;base64,{png}");
    serde_json::json!({
        "requestId": "req-document-1",
        "imageBase64": png,
        "pageWidth": 1600,
        "pageHeight": 2200,
        "regions": [
            { "id": "region-1", "width": 1200, "height": 800 },
            { "id": "region-2", "width": 800, "height": 600 }
        ],
        "blocks": [
            {
                "id": "b1",
                "order": 0,
                "regionId": "region-1",
                "type": "heading",
                "text": "版面识别示例",
                "level": 1,
                "bbox": { "x0": 40, "y0": 30, "x1": 1160, "y1": 90 },
                "issues": []
            },
            {
                "id": "b2",
                "order": 1,
                "regionId": "region-1",
                "type": "paragraph",
                "text": PARAGRAPH_TEXT,
                "bbox": { "x0": 40, "y0": 110, "x1": 1160, "y1": 210 }
            },
            {
                "id": "b3",
                "order": 2,
                "regionId": "region-1",
                "type": "formula",
                "text": "E = mc^2",
                "latex": "E = mc^2",
                "linearText": "E = m c^2",
                "display": true,
                "bbox": { "x0": 80, "y0": 240, "x1": 800, "y1": 320 }
            },
            {
                "id": "b4",
                "order": 3,
                "regionId": "region-1",
                "type": "figure",
                "text": "架构图",
                "figureId": "f1",
                "bbox": { "x0": 60, "y0": 360, "x1": 1140, "y1": 700 }
            },
            {
                "id": "b5",
                "order": 4,
                "regionId": "region-1",
                "type": "caption",
                "text": "图 1 · 文档识别流水线",
                "bbox": { "x0": 60, "y0": 710, "x1": 1140, "y1": 750 }
            }
        ],
        "figures": [
            {
                "id": "f1",
                "blockId": "b4",
                "regionId": "region-1",
                "bbox": { "x0": 60, "y0": 360, "x1": 1140, "y1": 700 },
                "ref": "figure-ref",
                "fileName": "figure-001.png",
                "status": "ok",
                "issue": "",
                "width": 1080,
                "height": 340,
                "imageDataUrl": image_url
            }
        ],
        "warnings": [
            { "regionId": "region-2", "code": "vision-failed" }
        ],
        "markdown": "# 版面识别示例\n\n宿主预先拼好的 Markdown。\n",
        "error": null
    })
}

fn sample_payload() -> DocumentPayload {
    DocumentPayload::from_json_text(&sample_json().to_string()).expect("sample payload")
}

#[test]
fn document_renders_in_light_and_dark() {
    let mut light = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    for label in [
        "文档识别",
        "视觉模型",
        "源图",
        "识别结果",
        "复制 Markdown",
        "导出 Markdown",
        "Markdown 预览",
        "重试该选区",
        "框选图表",
        "导出图",
        "复制图",
        "标题",
        "正文",
        "公式",
        "插图",
        "图注",
        "选区 1",
        "选区 2",
    ] {
        assert!(
            light.get_all_by_label(label).count() >= 1,
            "the light window should show {label:?}"
        );
    }
    assert!(
        light
            .get_all_by_role(egui::accesskit::Role::MultilineTextInput)
            .count()
            >= 4,
        "heading, paragraph, formula and caption should all be editable"
    );
    render_and_save(&mut light, "document-recognition-light");

    let mut dark = build_harness(sample_payload(), Mode::Dark, Language::ZhCn);
    assert!(dark.get_all_by_label("文档识别").count() >= 1);
    assert!(dark.get_all_by_label("复制 Markdown").count() >= 1);
    assert!(dark.get_all_by_label("导出 Markdown").count() >= 1);
    assert!(dark.get_all_by_label("框选图表").count() >= 1);
    assert!(
        dark.get_all_by_label_contains("选区 1 · 1200 × 800")
            .count()
            >= 1
    );
    render_and_save(&mut dark, "document-recognition-dark");
}

#[test]
fn english_locale_uses_the_exported_locale_table() {
    let harness = build_harness(sample_payload(), Mode::Light, Language::EnUs);
    for label in [
        "Document recognition",
        "Vision model",
        "Copy Markdown",
        "Export Markdown",
        "Markdown preview",
        "Frame figure",
        "Export figure",
        "Copy figure",
        "Retry this selection",
        "Heading",
        "Paragraph",
        "Formula",
        "Figure",
        "Caption",
    ] {
        assert!(
            harness.get_all_by_label(label).count() >= 1,
            "the English window should show {label:?}"
        );
    }
}

#[test]
fn region_switch_updates_the_source_meta() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    assert!(
        harness
            .get_all_by_label_contains("选区 1 · 1200 × 800")
            .count()
            >= 1
    );
    click_label(&mut harness, "选区 2");
    assert!(
        harness
            .get_all_by_label_contains("选区 2 · 800 × 600")
            .count()
            >= 1,
        "the source pane should show the switched region"
    );
}

#[test]
fn editing_a_paragraph_emits_edit_block_on_blur() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    focus_text_edit(&mut harness, 1);
    harness
        .input_mut()
        .events
        .push(egui::Event::Text("（已编辑）".to_owned()));
    harness.run();
    // Focusing the heading editor blurs the paragraph editor.
    focus_text_edit(&mut harness, 0);
    let actions = &harness.state().actions;
    assert!(
        actions.iter().any(|action| matches!(
            action,
            DocumentAction::EditBlock { block_id, text }
                if block_id == "b2" && text != PARAGRAPH_TEXT && text.contains("（已编辑）")
        )),
        "actions: {actions:?}"
    );
    let current = harness
        .state()
        .document
        .current_markdown(&harness.state().payload);
    assert!(
        current.contains("（已编辑）"),
        "copying before the host applies the edit should keep the draft: {current:?}"
    );
}

#[test]
fn enter_commits_the_paragraph_without_inserting_a_newline() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    focus_text_edit(&mut harness, 1);
    harness
        .input_mut()
        .events
        .push(egui::Event::Text("！".to_owned()));
    harness.run();
    harness.key_press(egui::Key::Enter);
    harness.run();
    let edited = harness
        .state()
        .actions
        .iter()
        .find_map(|action| match action {
            DocumentAction::EditBlock { block_id, text } if block_id == "b2" => Some(text.clone()),
            _ => None,
        });
    let edited = edited.expect("Enter should commit the paragraph");
    assert!(
        edited != PARAGRAPH_TEXT && edited.contains('！'),
        "edited text: {edited:?}"
    );
    assert!(
        !edited.contains('\n'),
        "Enter must commit instead of inserting a newline"
    );
}

#[test]
fn formula_editing_emits_set_formula_on_blur() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    focus_text_edit(&mut harness, 2);
    harness
        .input_mut()
        .events
        .push(egui::Event::Text(" + \\alpha".to_owned()));
    harness.run();
    focus_text_edit(&mut harness, 0);
    let actions = &harness.state().actions;
    assert!(
        actions.iter().any(|action| matches!(
            action,
            DocumentAction::SetFormula { block_id, latex }
                if block_id == "b3" && latex.contains("\\alpha")
        )),
        "actions: {actions:?}"
    );
}

#[test]
fn retry_button_emits_the_region_action() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    click_label(&mut harness, "重试该选区");
    assert!(
        harness
            .state()
            .actions
            .contains(&DocumentAction::RetryRegion {
                region_id: "region-2".to_owned()
            }),
        "actions: {:?}",
        harness.state().actions
    );
}

#[test]
fn figure_actions_emit_export_and_copy() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    harness.get_by_label("导出图").click_accesskit();
    harness.run();
    assert!(
        harness
            .state()
            .actions
            .contains(&DocumentAction::ExportFigure {
                figure_id: "f1".to_owned()
            }),
        "actions: {:?}",
        harness.state().actions
    );
    harness.get_by_label("复制图").click_accesskit();
    harness.run();
    assert!(
        harness
            .state()
            .actions
            .contains(&DocumentAction::CopyFigure {
                figure_id: "f1".to_owned()
            }),
        "actions: {:?}",
        harness.state().actions
    );
}

#[test]
fn unframed_figure_requests_a_manual_frame() {
    let mut json = sample_json();
    json["blocks"][3]["bbox"] = serde_json::Value::Null;
    json["figures"][0]["bbox"] = serde_json::Value::Null;
    let payload = DocumentPayload::parse(&json);
    assert_eq!(payload.blocks[3].bbox, None);
    assert_eq!(payload.figures[0].bbox, None);

    let mut harness = build_harness(payload, Mode::Light, Language::ZhCn);
    assert!(harness.get_all_by_label_contains("尚未框选范围").count() >= 1);
    harness.get_by_label("框选图表").click_accesskit();
    harness.run();
    assert!(
        harness
            .state()
            .actions
            .contains(&DocumentAction::FrameFigure {
                figure_id: "f1".to_owned(),
                block_id: "b4".to_owned(),
                box_: None
            }),
        "actions: {:?}",
        harness.state().actions
    );
}

#[test]
fn markdown_actions_and_preview_toggle() {
    let payload = sample_payload();
    let expected = payload.markdown();
    assert!(expected.contains("# 版面识别示例"));
    let mut harness = build_harness(payload, Mode::Light, Language::ZhCn);

    click_label(&mut harness, "复制 Markdown");
    assert!(
        harness
            .state()
            .actions
            .contains(&DocumentAction::CopyMarkdown),
        "actions: {:?}",
        harness.state().actions
    );
    assert!(harness.get_all_by_label("已复制").count() >= 1);
    assert_eq!(harness.state().payload.markdown(), expected);

    click_label(&mut harness, "导出 Markdown");
    assert!(
        harness
            .state()
            .actions
            .contains(&DocumentAction::ExportMarkdown),
        "actions: {:?}",
        harness.state().actions
    );

    assert_eq!(harness.query_all_by_label("正文").count(), 1);
    click_label(&mut harness, "Markdown 预览");
    assert!(
        harness.get_all_by_label_contains("# 版面识别示例").count() >= 1,
        "the preview should show the composed Markdown"
    );
    assert_eq!(
        harness.query_all_by_label("正文").count(),
        0,
        "the block list should be replaced by the preview"
    );
    click_label(&mut harness, "块列表");
    assert!(harness.get_all_by_label("正文").count() >= 1);
}

#[test]
fn move_block_buttons_emit_target_indexes() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    {
        let node = harness
            .get_all_by_label("下移")
            .next()
            .expect("the first block should offer a down button");
        node.click();
    }
    harness.run();
    assert!(
        harness
            .state()
            .actions
            .contains(&DocumentAction::MoveBlock {
                block_id: "b1".to_owned(),
                target_index: 1,
            }),
        "actions: {:?}",
        harness.state().actions
    );
}

#[test]
fn close_button_escape_and_tab_focus() {
    let mut by_button = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    click_label(&mut by_button, "关闭");
    assert!(by_button.state().actions.contains(&DocumentAction::Close));

    let mut by_key = build_harness(sample_payload(), Mode::Dark, Language::ZhCn);
    by_key.key_press(egui::Key::Escape);
    by_key.run();
    assert!(by_key.state().actions.contains(&DocumentAction::Close));

    let mut by_tab = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    by_tab.key_press(egui::Key::Tab);
    by_tab.run();
    assert!(
        by_tab.get_by_label("关闭").is_focused(),
        "the title-bar close button should be the first Tab stop"
    );
}

#[test]
fn missing_and_broken_source_images_render_placeholders() {
    let mut missing = sample_json();
    missing["imageBase64"] = serde_json::Value::Null;
    let missing_harness = build_harness(
        DocumentPayload::parse(&missing),
        Mode::Light,
        Language::ZhCn,
    );
    assert!(missing_harness.get_all_by_label("没有源图").count() >= 1);

    let mut broken = sample_json();
    broken["imageBase64"] = serde_json::Value::String(base64(&[0, 1, 2, 3]));
    let broken_harness =
        build_harness(DocumentPayload::parse(&broken), Mode::Light, Language::ZhCn);
    assert!(broken_harness.get_all_by_label("源图无法显示").count() >= 1);
}

#[test]
fn pending_figure_and_error_states_render() {
    let mut pending = sample_json();
    pending["figures"][0]["status"] = serde_json::Value::String("pending".to_owned());
    pending["figures"][0]["imageDataUrl"] = serde_json::Value::Null;
    let pending_harness =
        build_harness(DocumentPayload::parse(&pending), Mode::Dark, Language::ZhCn);
    assert!(pending_harness.get_all_by_label("插图区域待确认").count() >= 1);
    assert!(pending_harness.get_all_by_label("框选图表").count() >= 1);

    let mut failing = sample_json();
    failing["error"] = serde_json::Value::String("识别服务暂不可用".to_owned());
    let failing_harness = build_harness(
        DocumentPayload::parse(&failing),
        Mode::Light,
        Language::ZhCn,
    );
    assert!(failing_harness.get_all_by_label("识别服务暂不可用").count() >= 1);
}

#[test]
fn parses_a_complete_payload() {
    let payload = sample_payload();
    assert_eq!(payload.request_id, "req-document-1");
    assert!(payload
        .image_png
        .as_deref()
        .is_some_and(|bytes| bytes.starts_with(&[0x89, b'P', b'N', b'G'])));
    assert_eq!(payload.page_width, 1600);
    assert_eq!(payload.page_height, 2200);
    assert_eq!(payload.regions.len(), 2);
    assert_eq!(payload.regions[1].id, "region-2");
    assert_eq!(payload.regions[1].width, 800);
    assert_eq!(payload.blocks.len(), 5);
    assert_eq!(payload.blocks[0].kind, BlockKind::Heading);
    assert_eq!(payload.blocks[0].level, 1);
    assert_eq!(payload.blocks[2].kind, BlockKind::Formula);
    assert_eq!(payload.blocks[2].latex, "E = mc^2");
    assert_eq!(payload.blocks[2].linear_text, "E = m c^2");
    assert!(payload.blocks[2].display);
    assert_eq!(payload.blocks[3].figure_id.as_deref(), Some("f1"));
    assert_eq!(
        payload.blocks[3].bbox,
        Some(DocumentBox {
            x0: 60.0,
            y0: 360.0,
            x1: 1140.0,
            y1: 700.0,
        })
    );
    assert_eq!(payload.figures.len(), 1);
    assert_eq!(payload.figures[0].status, FigureStatus::Ok);
    assert_eq!(payload.figures[0].file_name, "figure-001.png");
    assert_eq!(payload.figures[0].width, 1080);
    assert!(payload.figures[0].image_png.is_some());
    assert_eq!(payload.warnings.len(), 1);
    assert_eq!(payload.warnings[0].region_id, "region-2");
    assert_eq!(payload.warnings[0].code, "vision-failed");
    assert!(payload.error.is_none());
    assert_eq!(
        payload.markdown(),
        concat!(
            "# 版面识别示例\n\n",
            "这是原生文档识别窗口的段落。\n\n",
            "$$\nE = mc^2\n$$\n\n",
            "![架构图](document_images/figure-001.png)\n\n",
            "图 1 · 文档识别流水线\n"
        )
    );
}

#[test]
fn payload_defaults_and_json_errors_are_safe() {
    let empty = DocumentPayload::parse(&serde_json::json!({}));
    assert!(empty.blocks.is_empty());
    assert!(empty.figures.is_empty());
    assert!(empty.regions.is_empty());
    assert!(empty.warnings.is_empty());
    assert!(empty.markdown().is_empty());
    assert_eq!(
        DocumentPayload::from_json_text("{}").expect("empty object"),
        DocumentPayload::default()
    );
    assert!(DocumentPayload::from_json_text("[]").is_err());
    assert!(DocumentPayload::from_json_text("").is_err());
    assert!(DocumentPayload::from_json_text("not json").is_err());

    let wrong_types = DocumentPayload::parse(&serde_json::json!({
        "requestId": 7,
        "imageBase64": 42,
        "pageWidth": -3,
        "pageHeight": "tall",
        "regions": "none",
        "blocks": 1,
        "figures": null,
        "warnings": {},
        "markdown": 5,
        "error": "   "
    }));
    assert_eq!(wrong_types, DocumentPayload::default());
}

#[test]
fn invalid_base64_leaves_the_images_empty() {
    for encoded in ["!!!not base64!!!", "%%%%", "data:image/png;base64,***"] {
        let payload = DocumentPayload::parse(&serde_json::json!({
            "imageBase64": encoded,
            "figures": [{ "id": "f1", "imageDataUrl": encoded }]
        }));
        assert!(payload.image_png.is_none(), "{encoded} should be rejected");
        assert!(payload.figures[0].image_png.is_none());
    }
    let not_a_png = DocumentPayload::parse(&serde_json::json!({
        "imageBase64": base64(&[0, 1, 2, 3])
    }));
    assert_eq!(not_a_png.image_png, Some(vec![0, 1, 2, 3]));
}

#[test]
fn oversized_payloads_are_truncated_without_panicking() {
    let long_text = "字".repeat(MAX_TEXT_CHARS + 250);
    let mut blocks = Vec::new();
    for index in 0..MAX_BLOCKS + 30 {
        blocks.push(serde_json::json!({
            "id": format!("b{index}"),
            "order": index,
            "regionId": "region-1",
            "type": if index % 5 == 0 { "heading" } else { "paragraph" },
            "text": if index == 0 { long_text.clone() } else { format!("第 {index} 块") },
            "level": if index % 5 == 0 { 1 } else { 2 }
        }));
    }
    let figures: Vec<_> = (0..MAX_FIGURES + 15)
        .map(|index| {
            serde_json::json!({
                "id": format!("figure-{:03}", index + 1),
                "blockId": format!("b{index}"),
                "status": "ok",
                "width": 10,
                "height": 10,
                "imageDataUrl": base64(&tiny_png())
            })
        })
        .collect();
    let warnings: Vec<_> = (0..MAX_WARNINGS + 20)
        .map(|index| {
            serde_json::json!({
                "regionId": format!("region-{}", index % 3 + 1),
                "code": format!("code-{index}")
            })
        })
        .collect();
    let payload = DocumentPayload::parse(&serde_json::json!({
        "blocks": blocks,
        "figures": figures,
        "warnings": warnings
    }));
    assert_eq!(payload.blocks.len(), MAX_BLOCKS);
    assert_eq!(payload.figures.len(), MAX_FIGURES);
    assert_eq!(payload.warnings.len(), MAX_WARNINGS);
    assert_eq!(payload.blocks[0].text.chars().count(), MAX_TEXT_CHARS);
    assert_eq!(payload.blocks[MAX_BLOCKS - 1].order, MAX_BLOCKS - 1);

    let mut harness = build_harness(payload, Mode::Light, Language::ZhCn);
    harness.run();
    assert!(
        harness.get_all_by_label_contains("200 个块").count() >= 1,
        "the summary should report the truncated block count"
    );
}

#[test]
fn markdown_follows_block_order_and_falls_back_to_the_host_copy() {
    let payload = DocumentPayload::parse(&serde_json::json!({
        "blocks": [
            { "id": "late", "order": 2, "type": "figure", "text": "图", "figureId": "f2" },
            { "id": "first", "order": 0, "type": "heading", "text": "标题", "level": 2 },
            { "id": "middle", "order": 1, "type": "paragraph", "text": "正文" },
            { "id": "formula", "order": 3, "type": "formula", "latex": "x^2", "display": true }
        ],
        "figures": [
            { "id": "f2", "blockId": "late", "fileName": "figure-002.png", "status": "pending" }
        ]
    }));
    let markdown = payload.markdown();
    let heading = markdown.find("## 标题").expect("heading");
    let paragraph = markdown.find("正文").expect("paragraph");
    let pending = markdown
        .find("<!-- figure pending -->")
        .expect("unframed figure comment");
    let formula = markdown.find("$$\nx^2\n$$").expect("formula fence");
    assert!(heading < paragraph);
    assert!(paragraph < pending);
    assert!(pending < formula);

    let fallback = DocumentPayload::parse(&serde_json::json!({
        "blocks": [],
        "markdown": "# 宿主 Markdown"
    }));
    assert_eq!(fallback.markdown(), "# 宿主 Markdown");
}
