//! Headless tests for the native recognition result window.
//!
//! The tests drive `aux_recognition::render` through `egui_kittest` without an
//! `AppState`: the harness owns the payload, the icon/texture caches and the
//! action log, exactly like the auxiliary-window host will. The PNGs under
//! `target/screenshots` are evidence that each result kind drew real content in
//! both themes, not golden images.

use std::collections::BTreeSet;
use std::io::Cursor;
use std::path::Path;

use egui::Color32;
use egui_kittest::kittest::Queryable;
use egui_kittest::Harness;
use highlighter_gui::aux_recognition::{
    render, DocumentResult, QrResult, RecognitionAction, RecognitionCtx, RecognitionPayload,
    RecognitionState, TableResult, MAX_CELL_CHARS, MAX_TABLE_COLUMNS, MAX_TABLE_ROWS,
};
use highlighter_gui::i18n::Language;
use highlighter_gui::icons::IconCache;
use highlighter_gui::theme::{Mode, Theme};
use highlighter_gui::ui::images::ImageCache;

const WIDTH: u32 = 720;
const HEIGHT: u32 = 640;
const ACCENT: Color32 = Color32::from_rgb(0xc2, 0x41, 0x0c);
const QR_TEXT: &str = "https://example.com/highlighter/recognition?from=qr&lang=zh-CN";

/// A minimal host for one recognition window. It mirrors what the auxiliary
/// window does in production: install the system fonts and the theme before the
/// first frame, then hand every frame to `aux_recognition::render`.
struct RecognitionWindow {
    payload: RecognitionPayload,
    recognition: RecognitionState,
    icons: IconCache,
    images: ImageCache,
    theme: Theme,
    lang: Language,
    actions: Vec<RecognitionAction>,
}

impl RecognitionWindow {
    fn new(
        payload: RecognitionPayload,
        mode: Mode,
        lang: Language,
        cc: &eframe::CreationContext<'_>,
    ) -> Self {
        highlighter_gui::fonts::install(&cc.egui_ctx);
        let theme = Theme::new(mode, ACCENT, 13.0);
        theme.apply(&cc.egui_ctx);
        Self {
            payload,
            recognition: RecognitionState::default(),
            icons: IconCache::default(),
            images: ImageCache::default(),
            theme,
            lang,
            actions: Vec::new(),
        }
    }
}

impl eframe::App for RecognitionWindow {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(self.theme.palette.bg))
            .show(ctx, |ui| {
                let action = {
                    let mut recognition_ctx = RecognitionCtx {
                        palette: &self.theme.palette,
                        lang: self.lang,
                        icons: &mut self.icons,
                        images: &mut self.images,
                    };
                    render(
                        ui,
                        &self.payload,
                        &mut self.recognition,
                        &mut recognition_ctx,
                    )
                };
                if action != RecognitionAction::None {
                    self.actions.push(action);
                }
            });
    }
}

fn build_harness(
    payload: RecognitionPayload,
    mode: Mode,
    lang: Language,
) -> Harness<'static, RecognitionWindow> {
    Harness::builder()
        .with_size(egui::vec2(WIDTH as f32, HEIGHT as f32))
        .with_pixels_per_point(1.0)
        .with_theme(match mode {
            Mode::Light => egui::Theme::Light,
            Mode::Dark => egui::Theme::Dark,
        })
        .wgpu()
        .build_eframe(move |cc| RecognitionWindow::new(payload, mode, lang, cc))
}

fn render_and_save(harness: &mut Harness<'_, RecognitionWindow>, name: &str) {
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

fn click_label(harness: &mut Harness<'_, RecognitionWindow>, label: &'static str) {
    harness.get_by_label(label).click();
    harness.run();
}

fn has_copy(harness: &Harness<'_, RecognitionWindow>, expected: &str) -> bool {
    harness
        .state()
        .actions
        .iter()
        .any(|action| matches!(action, RecognitionAction::CopyText(text) if text == expected))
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

fn table_payload() -> RecognitionPayload {
    RecognitionPayload {
        kind: "table".to_owned(),
        image_png: Some(tiny_png()),
        scale_factor: 1.0,
        table: Some(TableResult {
            rows: vec![
                vec!["商品".to_owned(), "数量".to_owned(), "单价".to_owned()],
                vec!["苹果".to_owned(), "12".to_owned(), "¥3.50".to_owned()],
            ],
            row_count: 2,
            column_count: 3,
        }),
        qr: None,
        document: None,
        error: None,
    }
}

fn qr_payload() -> RecognitionPayload {
    RecognitionPayload {
        kind: "qr".to_owned(),
        image_png: Some(tiny_png()),
        scale_factor: 1.0,
        table: None,
        qr: Some(QrResult {
            text: QR_TEXT.to_owned(),
            url: Some(QR_TEXT.to_owned()),
        }),
        document: None,
        error: None,
    }
}

fn document_markdown() -> String {
    [
        "# 识别文档",
        "",
        "这是原生识别结果窗口的 **Markdown** 纯文本预览。",
        "",
        "## 要点",
        "",
        "- 左侧源图按比例适配",
        "- 右侧内容只读、可滚动",
        "- 复制与导出交给宿主执行",
    ]
    .join("\n")
}

fn document_payload() -> RecognitionPayload {
    RecognitionPayload {
        kind: "document".to_owned(),
        image_png: Some(tiny_png()),
        scale_factor: 1.0,
        table: None,
        qr: None,
        document: Some(DocumentResult {
            markdown: document_markdown(),
            title: "版面识别示例".to_owned(),
        }),
        error: None,
    }
}

#[test]
fn table_renders_in_light_and_dark() {
    let mut light = build_harness(table_payload(), Mode::Light, Language::ZhCn);
    assert!(light.get_all_by_label("表格识别").count() >= 1);
    assert!(light.get_all_by_label("本地 OCR").count() >= 1);
    assert!(light.get_all_by_label("复制表格").count() >= 1);
    assert!(light.get_all_by_label("导出 Excel").count() >= 1);
    assert!(light.get_all_by_label("2 行 × 3 列").count() >= 1);
    render_and_save(&mut light, "recognition-table-light");

    let mut dark = build_harness(table_payload(), Mode::Dark, Language::ZhCn);
    assert!(dark.get_all_by_label("表格识别").count() >= 1);
    assert!(dark.get_all_by_label("复制表格").count() >= 1);
    assert!(dark.get_all_by_label("2 行 × 3 列").count() >= 1);
    render_and_save(&mut dark, "recognition-table-dark");
}

#[test]
fn qr_renders_in_light_and_dark() {
    let mut light = build_harness(qr_payload(), Mode::Light, Language::ZhCn);
    assert!(light.get_all_by_label("二维码识别").count() >= 1);
    assert!(light.get_all_by_label("复制内容").count() >= 1);
    assert!(light.get_all_by_label("打开链接").count() >= 1);
    assert!(light.get_all_by_label("已识别链接").count() >= 1);
    assert!(light.get_all_by_label(QR_TEXT).count() >= 1);
    render_and_save(&mut light, "recognition-qr-light");

    let mut dark = build_harness(qr_payload(), Mode::Dark, Language::ZhCn);
    assert!(dark.get_all_by_label("二维码识别").count() >= 1);
    assert!(dark.get_all_by_label("复制内容").count() >= 1);
    assert!(dark.get_all_by_label("打开链接").count() >= 1);
    render_and_save(&mut dark, "recognition-qr-dark");
}

#[test]
fn document_renders_in_light_and_dark() {
    let mut light = build_harness(document_payload(), Mode::Light, Language::ZhCn);
    assert!(light.get_all_by_label("文档识别").count() >= 1);
    assert!(light.get_all_by_label("视觉模型").count() >= 1);
    assert!(light.get_all_by_label("复制 Markdown").count() >= 1);
    assert!(light.get_all_by_label("导出 Markdown").count() >= 1);
    assert!(light.get_all_by_label("版面识别示例").count() >= 1);
    assert!(light.get_all_by_label_contains("# 识别文档").count() >= 1);
    assert!(
        light
            .get_all_by_label_contains("左侧源图按比例适配")
            .count()
            >= 1
    );
    render_and_save(&mut light, "recognition-document-light");

    let mut dark = build_harness(document_payload(), Mode::Dark, Language::ZhCn);
    assert!(dark.get_all_by_label("文档识别").count() >= 1);
    assert!(dark.get_all_by_label("导出 Markdown").count() >= 1);
    render_and_save(&mut dark, "recognition-document-dark");
}

#[test]
fn english_locale_uses_the_exported_locale_table() {
    let harness = build_harness(qr_payload(), Mode::Light, Language::EnUs);
    assert!(harness.get_all_by_label("QR code recognition").count() >= 1);
    assert!(harness.get_all_by_label("Copy content").count() >= 1);
    assert!(harness.get_all_by_label("Open link").count() >= 1);
    assert!(harness.get_all_by_label("Link recognised").count() >= 1);
}

#[test]
fn table_copy_button_emits_tsv() {
    let mut harness = build_harness(table_payload(), Mode::Light, Language::ZhCn);
    click_label(&mut harness, "复制表格");
    assert!(
        has_copy(&harness, "商品\t数量\t单价\n苹果\t12\t¥3.50"),
        "actions: {:?}",
        harness.state().actions
    );
}

#[test]
fn document_export_and_copy_emit_host_actions() {
    let mut harness = build_harness(document_payload(), Mode::Light, Language::ZhCn);
    click_label(&mut harness, "导出 Markdown");
    assert!(harness
        .state()
        .actions
        .contains(&RecognitionAction::SaveMarkdown));
    click_label(&mut harness, "复制 Markdown");
    assert!(
        has_copy(&harness, &document_markdown()),
        "actions: {:?}",
        harness.state().actions
    );
}

#[test]
fn qr_open_link_only_accepts_http_urls() {
    let mut safe = build_harness(qr_payload(), Mode::Dark, Language::ZhCn);
    click_label(&mut safe, "打开链接");
    assert!(
        safe.state()
            .actions
            .contains(&RecognitionAction::OpenUrl(QR_TEXT.to_owned())),
        "actions: {:?}",
        safe.state().actions
    );

    let text_only = QrResult {
        text: QR_TEXT.to_owned(),
        url: None,
    };
    assert_eq!(text_only.safe_url(), Some(QR_TEXT));
    assert_eq!(
        QrResult {
            text: "https://example.com\nrm -rf".to_owned(),
            url: None,
        }
        .safe_url(),
        None
    );
    assert_eq!(
        QrResult {
            text: "HTTPS://EXAMPLE.COM/x".to_owned(),
            url: None,
        }
        .safe_url(),
        Some("HTTPS://EXAMPLE.COM/x")
    );

    let mut payload = qr_payload();
    if let Some(qr) = payload.qr.as_mut() {
        qr.url = Some("javascript:alert(1)".to_owned());
    }
    let mut unsafe_harness = build_harness(payload, Mode::Dark, Language::ZhCn);
    unsafe_harness.get_by_label("打开链接").click_accesskit();
    unsafe_harness.run();
    assert!(
        !unsafe_harness
            .state()
            .actions
            .iter()
            .any(|action| matches!(action, RecognitionAction::OpenUrl(_))),
        "a javascript: URL must never reach the OS shell"
    );
}

#[test]
fn escape_returns_close() {
    let mut harness = build_harness(table_payload(), Mode::Light, Language::ZhCn);
    harness.key_press(egui::Key::Escape);
    harness.run();
    assert!(harness.state().actions.contains(&RecognitionAction::Close));
}

#[test]
fn control_c_copies_the_current_content() {
    let mut harness = build_harness(document_payload(), Mode::Light, Language::ZhCn);
    harness.key_press_modifiers(egui::Modifiers::CTRL, egui::Key::C);
    harness.run();
    assert!(
        has_copy(&harness, &document_markdown()),
        "actions: {:?}",
        harness.state().actions
    );
}

#[test]
fn tab_focuses_the_action_buttons() {
    let mut harness = build_harness(qr_payload(), Mode::Dark, Language::ZhCn);
    harness.key_press(egui::Key::Tab);
    harness.run();
    assert!(
        harness.ctx.memory(|memory| memory.focused().is_some()),
        "Tab should focus an interactive widget"
    );
    assert!(
        harness.get_by_label("关闭").is_focused(),
        "the title-bar close button is the first Tab stop"
    );
}

#[test]
fn parses_a_complete_payload() {
    let png = tiny_png();
    let text = format!(
        concat!(
            r#"{{"type":"table","imagePngBase64":"{}","scaleFactor":1.25,"#,
            r#""table":{{"rows":[["a","b"],["1","2"]],"rowCount":2,"columnCount":2}},"#,
            r#""qr":{{"text":"hello","url":"https://example.com"}},"#,
            r##""document":{{"markdown":"# hi","title":"Doc"}},"error":null}}"##
        ),
        base64(&png)
    );
    let payload = RecognitionPayload::from_json_text(&text).expect("valid payload");
    assert_eq!(payload.kind, "table");
    assert_eq!(payload.image_png.as_deref(), Some(png.as_slice()));
    assert!((payload.scale_factor - 1.25).abs() < 0.001);
    let table = payload.table.as_ref().expect("table");
    assert_eq!(table.row_count, 2);
    assert_eq!(table.column_count, 2);
    assert_eq!(
        table.rows,
        vec![
            vec!["a".to_owned(), "b".to_owned()],
            vec!["1".to_owned(), "2".to_owned()]
        ]
    );
    assert_eq!(
        payload.qr.as_ref().map(|qr| qr.text.as_str()),
        Some("hello")
    );
    assert_eq!(
        payload.qr.as_ref().and_then(QrResult::safe_url),
        Some("https://example.com")
    );
    assert_eq!(
        payload
            .document
            .as_ref()
            .map(|document| document.title.as_str()),
        Some("Doc")
    );
    assert_eq!(
        payload
            .document
            .as_ref()
            .map(|document| document.markdown.as_str()),
        Some("# hi")
    );
    assert_eq!(payload.copyable_text(), "a\tb\n1\t2");
    assert!(payload.error.is_none());
}

#[test]
fn payload_defaults_and_json_errors_are_safe() {
    let empty = RecognitionPayload::parse(&serde_json::json!({}));
    assert_eq!(empty, RecognitionPayload::default());
    assert_eq!(
        RecognitionPayload::from_json_text("{}").expect("empty object"),
        RecognitionPayload::default()
    );
    assert!(RecognitionPayload::from_json_text("[]").is_err());
    assert!(RecognitionPayload::from_json_text("").is_err());
    assert!(RecognitionPayload::from_json_text("not json").is_err());

    let wrong_types = RecognitionPayload::parse(&serde_json::json!({
        "type": 7,
        "imagePngBase64": 42,
        "scaleFactor": "2",
        "table": [],
        "qr": 3,
        "document": null,
        "error": "   "
    }));
    assert_eq!(wrong_types, RecognitionPayload::default());
}

#[test]
fn invalid_base64_leaves_the_image_empty() {
    for encoded in ["!!!not base64!!!", "%%%%", "data:image/png;base64,***"] {
        let payload = RecognitionPayload::parse(&serde_json::json!({
            "type": "qr",
            "imagePngBase64": encoded
        }));
        assert!(payload.image_png.is_none(), "{encoded} should be rejected");
    }
    let not_a_png = RecognitionPayload::parse(&serde_json::json!({
        "type": "document",
        "imagePngBase64": base64(&[0, 1, 2, 3])
    }));
    assert_eq!(not_a_png.image_png, Some(vec![0, 1, 2, 3]));
}

#[test]
fn oversized_tables_are_truncated_without_panicking() {
    let long_cell = "x".repeat(MAX_CELL_CHARS + 500);
    let mut rows = Vec::new();
    for row in 0..MAX_TABLE_ROWS + 25 {
        let mut cells = Vec::new();
        for column in 0..MAX_TABLE_COLUMNS + 5 {
            if row == 0 && column == 0 {
                cells.push(serde_json::Value::String(long_cell.clone()));
            } else {
                cells.push(serde_json::Value::String(format!("r{row}c{column}")));
            }
        }
        rows.push(serde_json::Value::Array(cells));
    }
    let payload = RecognitionPayload::parse(&serde_json::json!({
        "type": "table",
        "table": { "rows": rows, "rowCount": 100_000, "columnCount": 9_999 }
    }));
    let table = payload.table.as_ref().expect("the table should parse");
    assert_eq!(table.rows.len(), MAX_TABLE_ROWS);
    assert!(table.rows.iter().all(|row| row.len() == MAX_TABLE_COLUMNS));
    assert_eq!(table.rows[0][0].chars().count(), MAX_CELL_CHARS);
    assert_eq!(table.row_count, MAX_TABLE_ROWS);
    assert_eq!(table.column_count, MAX_TABLE_COLUMNS);

    let mut harness = build_harness(payload, Mode::Light, Language::ZhCn);
    harness.run();
    assert!(harness.get_all_by_label("200 行 × 50 列").count() >= 1);
}

#[test]
fn broken_and_missing_images_render_placeholders() {
    let mut broken = document_payload();
    broken.image_png = Some(vec![0x00, 0x01, 0x02, 0x03]);
    let broken_harness = build_harness(broken, Mode::Light, Language::ZhCn);
    assert!(broken_harness.get_all_by_label("源图无法显示").count() >= 1);

    let mut missing = document_payload();
    missing.image_png = None;
    let missing_harness = build_harness(missing, Mode::Light, Language::ZhCn);
    assert!(missing_harness.get_all_by_label("没有源图").count() >= 1);
}

#[test]
fn error_and_loading_states_render() {
    let mut failing = qr_payload();
    failing.error = Some("识别服务暂不可用".to_owned());
    let failing_harness = build_harness(failing, Mode::Light, Language::ZhCn);
    assert!(failing_harness.get_all_by_label("识别失败").count() >= 1);
    assert!(failing_harness.get_all_by_label("识别服务暂不可用").count() >= 1);
    assert!(failing_harness.get_all_by_label("关闭").count() >= 1);

    let loading = build_harness(RecognitionPayload::default(), Mode::Light, Language::ZhCn);
    assert!(loading.get_all_by_label("正在处理…").count() >= 1);
}

#[test]
fn renders_before_the_host_installs_fonts() {
    struct BareHost {
        payload: RecognitionPayload,
        recognition: RecognitionState,
        icons: IconCache,
        images: ImageCache,
    }

    let palette = highlighter_gui::theme::Palette::new(Mode::Light, ACCENT, 13.0);
    let host = BareHost {
        payload: table_payload(),
        recognition: RecognitionState::default(),
        icons: IconCache::default(),
        images: ImageCache::default(),
    };
    let mut harness = Harness::builder()
        .with_size(egui::vec2(WIDTH as f32, HEIGHT as f32))
        .with_pixels_per_point(1.0)
        .build_ui_state(
            move |ui, host: &mut BareHost| {
                let mut ctx = RecognitionCtx {
                    palette: &palette,
                    lang: Language::ZhCn,
                    icons: &mut host.icons,
                    images: &mut host.images,
                };
                let _ = render(ui, &host.payload, &mut host.recognition, &mut ctx);
            },
            host,
        );
    harness.run();
    assert!(harness.get_all_by_label("表格识别").count() >= 1);
    assert!(harness.get_all_by_label("复制表格").count() >= 1);
}
