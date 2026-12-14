//! Headless tests for the native paragraph review / comparison window.
//!
//! The tests drive `aux_paragraph::render` through `egui_kittest` without an
//! `AppState`: the harness owns the payload, the state, the icon cache and the
//! action log, exactly like the auxiliary-window host will. The PNGs under
//! `target/screenshots` are evidence that the card list drew real content in
//! both themes, not golden images.

use std::collections::BTreeSet;
use std::path::Path;

use egui::accesskit::Role;
use egui::Color32;
use egui_kittest::kittest::{NodeT, Queryable};
use egui_kittest::Harness;
use highlighter_gui::aux_paragraph::{
    render, CopyKind, ParagraphAction, ParagraphCtx, ParagraphPayload, ParagraphState,
    MAX_EDITOR_CHARS, MAX_PARAGRAPHS, MAX_SOURCE_CHARS, MAX_TRANSLATION_CHARS, MIN_WINDOW_WIDTH,
    WINDOW_HEIGHT, WINDOW_WIDTH,
};
use highlighter_gui::i18n::Language;
use highlighter_gui::icons::IconCache;
use highlighter_gui::theme::{Mode, Theme};
use highlighter_gui::ui::images::ImageCache;

const WIDTH: u32 = WINDOW_WIDTH as u32;
const HEIGHT: u32 = WINDOW_HEIGHT as u32;
const ACCENT: Color32 = Color32::from_rgb(0xc2, 0x41, 0x0c);
const P2_SOURCE: &str = "\
第二段原文：这一段刻意写得很长，用来验证八行折叠。
第二行。
第三行。
第四行。
第五行。
第六行。
第七行。
第八行。
第九行应该被折叠隐藏。
第十行。";

/// A minimal host for one paragraph review window. It mirrors what the
/// auxiliary window does in production: install the system fonts and the theme
/// before the first frame, then hand every frame to `aux_paragraph::render`.
struct ParagraphWindow {
    payload: ParagraphPayload,
    state: ParagraphState,
    icons: IconCache,
    images: ImageCache,
    theme: Theme,
    lang: Language,
    actions: Vec<ParagraphAction>,
}

impl ParagraphWindow {
    fn new(
        payload: ParagraphPayload,
        mode: Mode,
        lang: Language,
        cc: &eframe::CreationContext<'_>,
    ) -> Self {
        highlighter_gui::fonts::install(&cc.egui_ctx);
        let theme = Theme::new(mode, ACCENT, 13.0);
        theme.apply(&cc.egui_ctx);
        Self {
            payload,
            state: ParagraphState::default(),
            icons: IconCache::default(),
            images: ImageCache::default(),
            theme,
            lang,
            actions: Vec::new(),
        }
    }
}

impl eframe::App for ParagraphWindow {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(self.theme.palette.bg))
            .show(ctx, |ui| {
                let action = {
                    let mut paragraph_ctx = ParagraphCtx {
                        palette: &self.theme.palette,
                        lang: self.lang,
                        icons: &mut self.icons,
                        images: &mut self.images,
                    };
                    render(ui, &self.payload, &mut self.state, &mut paragraph_ctx)
                };
                if action != ParagraphAction::None {
                    self.actions.push(action);
                }
            });
    }
}

fn build_harness(
    payload: ParagraphPayload,
    mode: Mode,
    lang: Language,
) -> Harness<'static, ParagraphWindow> {
    Harness::builder()
        .with_size(egui::vec2(WIDTH as f32, HEIGHT as f32))
        .with_pixels_per_point(1.0)
        .with_theme(match mode {
            Mode::Light => egui::Theme::Light,
            Mode::Dark => egui::Theme::Dark,
        })
        .wgpu()
        .build_eframe(move |cc| ParagraphWindow::new(payload, mode, lang, cc))
}

fn render_and_save(harness: &mut Harness<'_, ParagraphWindow>, name: &str) {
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

fn click_button(harness: &mut Harness<'_, ParagraphWindow>, label: &'static str) {
    let node = harness
        .get_all_by_label(label)
        .find(|node| node.accesskit_node().role() == Role::Button)
        .unwrap_or_else(|| panic!("button {label:?} should exist"));
    node.click();
    harness.run();
}

fn click_button_n(harness: &mut Harness<'_, ParagraphWindow>, label: &'static str, index: usize) {
    let node = harness
        .get_all_by_label(label)
        .filter(|node| node.accesskit_node().role() == Role::Button)
        .nth(index)
        .unwrap_or_else(|| panic!("button {label:?} #{index} should exist"));
    node.click();
    harness.run();
}

fn click_busy_button(harness: &mut Harness<'_, ParagraphWindow>, label: &'static str) {
    let node = harness
        .get_all_by_label(label)
        .find(|node| node.accesskit_node().role() == Role::Button)
        .unwrap_or_else(|| panic!("button {label:?} should exist"));
    node.click();
    harness.run_steps(2);
}

fn intent_log(harness: &Harness<'_, ParagraphWindow>) -> String {
    format!("{:?}", harness.state().actions)
}

fn sample_json() -> serde_json::Value {
    serde_json::json!({
        "reviewId": "review-1",
        "paragraphs": [
            {
                "id": "p1",
                "sourceText": "第一段原文：The quick brown fox jumps over the lazy dog.\n敏捷的棕色狐狸跳过了那只懒狗。",
                "translation": "第一段译文：敏捷的棕色狐狸跳过了那只懒狗。",
                "status": "done",
                "restorable": false,
                "busy": false
            },
            {
                "id": "p2",
                "sourceText": P2_SOURCE,
                "translation": "",
                "status": "failed",
                "restorable": false,
                "busy": false
            },
            {
                "id": "p3",
                "sourceText": "第三段原文：这是一段手工修改过译文的段落。",
                "translation": "第三段的手工译文。",
                "status": "edited",
                "restorable": true,
                "busy": false
            },
            {
                "id": "p4",
                "sourceText": "第四段原文：这一段还没有开始翻译。",
                "translation": "",
                "status": "pending",
                "restorable": false,
                "busy": false
            }
        ],
        "active": "p1",
        "language": "zh-CN",
        "error": null
    })
}

fn sample_payload() -> ParagraphPayload {
    ParagraphPayload::from_json_text(&sample_json().to_string()).expect("sample payload")
}

fn busy_payload() -> ParagraphPayload {
    ParagraphPayload::parse(&serde_json::json!({
        "reviewId": "review-busy",
        "paragraphs": [{
            "id": "p1",
            "sourceText": "正在重新翻译的段落。",
            "translation": "",
            "status": "failed",
            "restorable": true,
            "busy": true
        }],
        "active": "p1",
        "language": "zh-CN",
        "error": null
    }))
}

fn empty_payload() -> ParagraphPayload {
    ParagraphPayload::parse(&serde_json::json!({
        "reviewId": "review-empty",
        "paragraphs": [],
        "active": "",
        "language": "zh-CN",
        "error": null
    }))
}

#[test]
fn renders_in_light_and_dark() {
    let mut light = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    for label in [
        "段落对照",
        "全部原文",
        "全部译文",
        "复制双语",
        "关闭",
        "完成",
        "失败",
        "已编辑",
        "待翻译",
        "翻译失败",
        "复制原文",
        "复制译文",
        "编辑",
        "重试",
        "恢复",
        "展开全文",
    ] {
        assert!(
            light.get_all_by_label(label).count() >= 1,
            "the light window should show {label:?}"
        );
    }
    for index in 1..=4 {
        assert!(
            light
                .get_all_by_label(&format!("查看第 {index} 段"))
                .count()
                >= 1,
            "paragraph number {index} should be reachable by its accessible name"
        );
    }
    assert!(
        light
            .get_all_by_label_contains("第一段原文：The quick brown fox")
            .count()
            >= 1
    );
    assert!(
        light
            .get_all_by_label_contains("第一段译文：敏捷的棕色狐狸")
            .count()
            >= 1
    );
    assert!(light.get_all_by_label_contains("第三段的手工译文").count() >= 1);
    render_and_save(&mut light, "paragraph-review-light");

    let mut dark = build_harness(sample_payload(), Mode::Dark, Language::ZhCn);
    for label in ["段落对照", "全部原文", "复制双语", "关闭", "完成", "失败"] {
        assert!(
            dark.get_all_by_label(label).count() >= 1,
            "the dark window should show {label:?}"
        );
    }
    assert!(
        dark.get_all_by_label_contains("第一段原文：The quick brown fox")
            .count()
            >= 1
    );
    render_and_save(&mut dark, "paragraph-review-dark");
}

#[test]
fn english_locale_uses_the_english_copy() {
    let harness = build_harness(sample_payload(), Mode::Light, Language::EnUs);
    for label in [
        "Paragraph comparison",
        "All source text",
        "All translations",
        "Copy bilingual text",
        "Close",
        "Done",
        "Failed",
        "Edited",
        "Awaiting translation",
        "Copy source",
        "Copy translation",
        "Edit",
        "Retry",
        "Restore",
        "Show all",
    ] {
        assert!(
            harness.get_all_by_label(label).count() >= 1,
            "the English window should show {label:?}"
        );
    }
}

#[test]
fn parses_a_complete_payload() {
    let payload = sample_payload();
    assert_eq!(payload.review_id, "review-1");
    assert_eq!(payload.language, "zh-CN");
    assert_eq!(payload.active, "p1");
    assert!(payload.error.is_none());
    assert_eq!(payload.paragraphs.len(), 4);

    let first = &payload.paragraphs[0];
    assert_eq!(first.id, "p1");
    assert!(first.source_text.contains("quick brown fox"));
    assert!(first.translation.contains("敏捷的棕色狐狸"));
    assert_eq!(
        first.status,
        highlighter_gui::aux_paragraph::ParagraphStatus::Done
    );
    assert!(!first.restorable);
    assert!(!first.busy);
    assert_eq!(
        payload.paragraphs[1].status,
        highlighter_gui::aux_paragraph::ParagraphStatus::Failed
    );
    assert_eq!(
        payload.paragraphs[2].status,
        highlighter_gui::aux_paragraph::ParagraphStatus::Edited
    );
    assert!(payload.paragraphs[2].restorable);
    assert_eq!(
        payload.paragraphs[3].status,
        highlighter_gui::aux_paragraph::ParagraphStatus::Pending
    );
    assert_eq!(
        payload.paragraph("p3").map(|item| item.id.as_str()),
        Some("p3")
    );
    assert!(payload.paragraph("missing").is_none());

    let source = payload.copy_text(CopyKind::Source, Language::ZhCn);
    assert!(source.contains("第一段原文"));
    assert!(source.contains("第三段原文"));
    assert!(!source.contains("待翻译"));

    let translation = payload.copy_text(CopyKind::Translation, Language::ZhCn);
    assert!(translation.contains("第一段译文"));
    assert!(translation.contains("第三段的手工译文"));
    assert!(!translation.contains("第二段原文"));
    assert!(!translation.contains("待翻译"));

    let both = payload.copy_text(CopyKind::Both, Language::ZhCn);
    assert!(both.contains("第一段原文：The quick brown fox"));
    assert!(both.contains("第一段译文：敏捷的棕色狐狸"));
    assert!(both.contains("第四段原文：这一段还没有开始翻译。\n待翻译"));
    assert!(both.contains("第三段原文：这是一段手工修改过译文的段落。\n第三段的手工译文。"));
}

#[test]
fn payload_defaults_and_json_errors_are_safe() {
    let default = ParagraphPayload::default();
    assert_eq!(ParagraphPayload::parse(&serde_json::json!({})), default);
    assert_eq!(
        ParagraphPayload::from_json_text("{}").expect("empty object"),
        default
    );
    assert!(ParagraphPayload::from_json_text("[]").is_err());
    assert!(ParagraphPayload::from_json_text("").is_err());
    assert!(ParagraphPayload::from_json_text("not json").is_err());
    assert!(ParagraphPayload::from_json_text("null").is_err());

    for value in [
        serde_json::json!(null),
        serde_json::json!([1, 2, 3]),
        serde_json::json!("paragraphs"),
        serde_json::json!(42),
    ] {
        assert_eq!(ParagraphPayload::parse(&value), default);
    }

    let wrong_types = ParagraphPayload::parse(&serde_json::json!({
        "reviewId": 7,
        "paragraphs": "nope",
        "active": [],
        "language": {},
        "error": 5
    }));
    assert_eq!(wrong_types, default);

    // A paragraph missing every field still renders with a positional id.
    let sparse = ParagraphPayload::parse(&serde_json::json!({
        "reviewId": "sparse",
        "paragraphs": [{}, { "id": "real", "status": "nonsense" }, null, 3]
    }));
    assert_eq!(sparse.paragraphs.len(), 2);
    assert_eq!(sparse.paragraphs[0].id, "p1");
    assert!(sparse.paragraphs[0].source_text.is_empty());
    assert!(!sparse.paragraphs[0].busy);
    assert_eq!(
        sparse.paragraphs[1].status,
        highlighter_gui::aux_paragraph::ParagraphStatus::Pending
    );
    assert_eq!(sparse.active, "p1");

    // Duplicate ids are collapsed so the inline editor stays addressable.
    let duplicates = ParagraphPayload::parse(&serde_json::json!({
        "paragraphs": [
            { "id": "p1", "sourceText": "first" },
            { "id": "p1", "sourceText": "second" }
        ]
    }));
    assert_eq!(duplicates.paragraphs.len(), 1);
    assert_eq!(duplicates.paragraphs[0].source_text, "first");

    let explicit_active = ParagraphPayload::parse(&serde_json::json!({
        "paragraphs": [{ "id": "a" }, { "id": "b" }],
        "active": "b"
    }));
    assert_eq!(explicit_active.active, "b");
}

#[test]
fn oversized_payload_is_truncated_without_panicking() {
    let mut paragraphs = Vec::new();
    for index in 0..MAX_PARAGRAPHS + 5 {
        paragraphs.push(serde_json::json!({
            "id": format!("p{index}"),
            "sourceText": "s".repeat(MAX_SOURCE_CHARS + 50),
            "translation": "t".repeat(MAX_TRANSLATION_CHARS + 50),
            "status": "done"
        }));
    }
    let payload = ParagraphPayload::parse(&serde_json::json!({
        "reviewId": "huge",
        "paragraphs": paragraphs,
        "active": "p0"
    }));
    assert_eq!(payload.paragraphs.len(), MAX_PARAGRAPHS);
    assert_eq!(
        payload.paragraphs[0].source_text.chars().count(),
        MAX_SOURCE_CHARS
    );
    assert_eq!(
        payload.paragraphs[0].translation.chars().count(),
        MAX_TRANSLATION_CHARS
    );

    // The renderer caps the list at the same number even when every card fits.
    let mut items = Vec::new();
    for index in 0..MAX_PARAGRAPHS + 5 {
        items.push(serde_json::json!({
            "id": format!("p{index}"),
            "sourceText": "原文",
            "translation": "译文",
            "status": "done"
        }));
    }
    let many = ParagraphPayload::parse(&serde_json::json!({
        "reviewId": "many",
        "paragraphs": items,
        "active": "p0"
    }));
    let mut harness = build_harness(many, Mode::Light, Language::ZhCn);
    harness.run_steps(2);
    assert!(harness.get_all_by_label("段落对照").count() >= 1);

    // One paragraph at the character cap still lays out.
    let giant = ParagraphPayload::parse(&serde_json::json!({
        "reviewId": "giant",
        "paragraphs": [{
            "id": "p1",
            "sourceText": "长".repeat(MAX_SOURCE_CHARS),
            "translation": "译".repeat(MAX_TRANSLATION_CHARS),
            "status": "done"
        }],
        "active": "p1"
    }));
    let mut harness = build_harness(giant, Mode::Dark, Language::ZhCn);
    harness.run_steps(2);
    assert!(harness.get_all_by_label("段落对照").count() >= 1);

    // The editor draft is capped when it is opened from an oversized value.
    let mut state = ParagraphState::default();
    state.begin_edit("p1", &"y".repeat(MAX_EDITOR_CHARS + 100));
    assert_eq!(
        state
            .editing
            .as_ref()
            .map(|edit| edit.draft.chars().count()),
        Some(MAX_EDITOR_CHARS)
    );
    state.cancel_edit();
    assert!(state.editing.is_none());
}

#[test]
fn copy_actions_emit_the_right_intents() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    harness.run();

    click_button_n(&mut harness, "复制原文", 0);
    assert!(
        harness
            .state()
            .actions
            .contains(&ParagraphAction::CopySource {
                id: "p1".to_owned()
            }),
        "intents: {}",
        intent_log(&harness)
    );

    click_button_n(&mut harness, "复制译文", 0);
    assert!(
        harness
            .state()
            .actions
            .contains(&ParagraphAction::CopyTranslation {
                id: "p1".to_owned()
            }),
        "intents: {}",
        intent_log(&harness)
    );

    // The failed paragraph has no translation, so its copy button is disabled.
    let disabled = harness
        .get_all_by_label("复制译文")
        .filter(|node| node.accesskit_node().role() == Role::Button)
        .nth(1)
        .expect("the failed paragraph's copy button");
    assert!(
        disabled.accesskit_node().is_disabled(),
        "copy translation must be disabled without a translation"
    );

    click_button(&mut harness, "全部原文");
    assert!(
        harness.state().actions.contains(&ParagraphAction::CopyAll {
            kind: CopyKind::Source
        }),
        "intents: {}",
        intent_log(&harness)
    );
    click_button(&mut harness, "全部译文");
    assert!(
        harness.state().actions.contains(&ParagraphAction::CopyAll {
            kind: CopyKind::Translation
        }),
        "intents: {}",
        intent_log(&harness)
    );
    click_button(&mut harness, "复制双语");
    assert!(
        harness.state().actions.contains(&ParagraphAction::CopyAll {
            kind: CopyKind::Both
        }),
        "intents: {}",
        intent_log(&harness)
    );
}

#[test]
fn editing_saves_with_ctrl_enter_and_trims_the_draft() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    harness.run();
    click_button_n(&mut harness, "编辑", 0);
    assert!(
        harness
            .state()
            .state
            .editing
            .as_ref()
            .is_some_and(|edit| edit.id == "p1"),
        "the first card should open its inline editor"
    );
    assert!(
        harness.get_all_by_role(Role::MultilineTextInput).count() >= 1,
        "the inline editor should be a multiline text input"
    );

    harness.state_mut().state.editing.as_mut().unwrap().draft = "  手工修改后的译文  ".to_owned();
    harness.key_press_modifiers(egui::Modifiers::CTRL, egui::Key::Enter);
    harness.run();
    assert!(
        harness
            .state()
            .actions
            .iter()
            .any(|action| matches!(action, ParagraphAction::Edit { id, value } if id == "p1" && value == "手工修改后的译文")),
        "intents: {}",
        intent_log(&harness)
    );
    assert!(harness.state().state.editing.is_none());
}

#[test]
fn editing_can_be_saved_with_the_button_and_cancelled_with_escape() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    harness.run();
    click_button_n(&mut harness, "编辑", 0);
    harness.state_mut().state.editing.as_mut().unwrap().draft = "保存按钮的译文".to_owned();
    click_button(&mut harness, "保存修改");
    assert!(
        harness
            .state()
            .actions
            .iter()
            .any(|action| matches!(action, ParagraphAction::Edit { id, value } if id == "p1" && value == "保存按钮的译文")),
        "intents: {}",
        intent_log(&harness)
    );

    let mut escape = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    escape.run();
    click_button_n(&mut escape, "编辑", 0);
    assert!(escape.state().state.editing.is_some());
    escape.key_press(egui::Key::Escape);
    escape.run();
    assert!(
        escape.state().state.editing.is_none(),
        "Escape should cancel the edit first"
    );
    assert!(
        !escape.state().actions.contains(&ParagraphAction::Close),
        "the first Escape must not close the window: {}",
        intent_log(&escape)
    );

    escape.key_press(egui::Key::Escape);
    escape.run();
    assert!(
        escape.state().actions.contains(&ParagraphAction::Close),
        "the second Escape should close the window: {}",
        intent_log(&escape)
    );
}

#[test]
fn inline_editor_renders_in_place() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    harness.run();
    click_button_n(&mut harness, "编辑", 0);
    harness.state_mut().state.editing.as_mut().unwrap().draft = "正在编辑的译文".to_owned();
    harness.run();
    assert!(harness.get_all_by_label("保存修改").count() >= 1);
    assert!(harness.get_all_by_label("取消修改").count() >= 1);
    assert!(
        harness.get_all_by_value("正在编辑的译文").count() >= 1,
        "the editor should expose its draft as the text value"
    );
    render_and_save(&mut harness, "paragraph-review-edit");
}

#[test]
fn an_open_draft_survives_polls_with_the_same_review_id() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    harness.run();
    click_button_n(&mut harness, "编辑", 0);
    harness.state_mut().state.editing.as_mut().unwrap().draft = "仍在编辑的草稿".to_owned();

    // A paragraph.poll update: same review id, a changed second paragraph.
    let mut polled = sample_payload();
    polled.paragraphs[1].translation = "轮询到达的新译文".to_owned();
    polled.paragraphs[1].status = highlighter_gui::aux_paragraph::ParagraphStatus::Done;
    harness.state_mut().payload = polled;
    harness.run();
    assert_eq!(
        harness
            .state()
            .state
            .editing
            .as_ref()
            .map(|edit| edit.draft.as_str()),
        Some("仍在编辑的草稿"),
        "the same review id must keep the inline draft"
    );

    // A new review id resets the whole window state.
    harness.state_mut().payload = ParagraphPayload::parse(&serde_json::json!({
        "reviewId": "review-2",
        "paragraphs": [{ "id": "q1", "sourceText": "另一个审阅会话", "status": "pending" }],
        "active": "q1"
    }));
    harness.run();
    assert!(harness.state().state.editing.is_none());
    assert_eq!(harness.state().state.active, "q1");
}

#[test]
fn retry_and_restore_emit_their_actions() {
    let mut retry = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    retry.run();
    assert_eq!(
        retry.get_all_by_label("重试").count(),
        2,
        "failed and edited paragraphs offer a retry"
    );
    click_button_n(&mut retry, "重试", 0);
    assert!(
        retry.state().actions.contains(&ParagraphAction::Retry {
            id: "p2".to_owned()
        }),
        "intents: {}",
        intent_log(&retry)
    );

    let mut restore = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    restore.run();
    click_button(&mut restore, "恢复");
    assert!(
        restore.state().actions.contains(&ParagraphAction::Restore {
            id: "p3".to_owned()
        }),
        "intents: {}",
        intent_log(&restore)
    );
}

#[test]
fn number_button_and_card_background_focus_a_paragraph() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    harness.run();

    let number = harness
        .get_all_by_label("查看第 2 段")
        .next()
        .expect("the second number button");
    number.click();
    harness.run();
    assert!(
        harness.state().actions.contains(&ParagraphAction::Focus {
            id: "p2".to_owned()
        }),
        "intents: {}",
        intent_log(&harness)
    );
    assert_eq!(harness.state().state.active, "p2");

    // A click on the (non-focusable) source label falls through to the card
    // background, which focuses that paragraph.
    let source = harness
        .get_all_by_label_contains("第一段原文：The quick brown fox")
        .next()
        .expect("the first paragraph's source label");
    source.click();
    harness.run();
    assert!(
        harness.state().actions.contains(&ParagraphAction::Focus {
            id: "p1".to_owned()
        }),
        "clicking the card body should focus it: {}",
        intent_log(&harness)
    );
    assert_eq!(harness.state().state.active, "p1");
}

#[test]
fn active_paragraph_is_scrolled_into_view() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    harness.run();
    harness.state_mut().payload.active = "p4".to_owned();
    harness.run_steps(8);
    assert_eq!(harness.state().state.active, "p4");
    assert!(
        harness.state().state.scroll_to.is_none(),
        "the scroll request is consumed once the card was drawn"
    );
    let rect = harness
        .get_all_by_label("查看第 4 段")
        .next()
        .expect("the fourth number button")
        .rect();
    assert!(
        rect.center().y > 0.0 && rect.center().y < HEIGHT as f32,
        "the active paragraph should be inside the viewport, got {rect:?}"
    );
}

#[test]
fn busy_paragraph_shows_progress_and_disables_editing() {
    let mut harness = build_harness(busy_payload(), Mode::Dark, Language::ZhCn);
    harness.run_steps(2);
    assert!(harness.get_all_by_label("生成中").count() >= 1);
    assert!(
        harness.query_all_by_label("失败").next().is_none(),
        "the busy pill replaces the failed badge"
    );
    assert!(
        harness.get_by_label("编辑").accesskit_node().is_disabled(),
        "editing is disabled while the paragraph is busy"
    );
    assert!(
        harness.get_by_label("重试").accesskit_node().is_disabled(),
        "retrying is disabled while the paragraph is busy"
    );
    assert!(
        harness.get_by_label("恢复").accesskit_node().is_disabled(),
        "restoring is disabled while the paragraph is busy"
    );
    assert!(
        !harness
            .get_by_label("复制原文")
            .accesskit_node()
            .is_disabled(),
        "copying the source stays available"
    );

    click_busy_button(&mut harness, "编辑");
    assert!(
        harness.state().state.editing.is_none(),
        "a disabled edit button must not open the editor"
    );
    assert!(
        !harness.state().actions.iter().any(|action| matches!(
            action,
            ParagraphAction::Edit { .. } | ParagraphAction::Retry { .. }
        )),
        "intents: {}",
        intent_log(&harness)
    );
}

#[test]
fn empty_payload_shows_the_empty_state() {
    let harness = build_harness(empty_payload(), Mode::Light, Language::ZhCn);
    assert!(harness.get_all_by_label("没有可审阅的段落").count() >= 1);
    assert!(harness.get_all_by_label("段落对照").count() >= 1);
    assert!(harness.get_all_by_label("关闭").count() >= 1);
    assert!(
        harness.query_all_by_label("查看第 1 段").next().is_none(),
        "an empty review has no paragraph cards"
    );
}

#[test]
fn payload_error_is_shown_in_the_banner() {
    let mut payload = sample_payload();
    payload.error = Some("网络连接中断，请稍后重试。".to_owned());
    let harness = build_harness(payload, Mode::Dark, Language::ZhCn);
    assert!(harness.get_all_by_label_contains("网络连接中断").count() >= 1);
}

#[test]
fn long_source_can_be_expanded_and_folded() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    harness.run();
    assert_eq!(harness.get_all_by_label("展开全文").count(), 1);
    click_button(&mut harness, "展开全文");
    assert_eq!(harness.get_all_by_label("收起").count(), 1);
    click_button(&mut harness, "收起");
    assert_eq!(harness.get_all_by_label("展开全文").count(), 1);
}

#[test]
fn tab_focuses_the_header_buttons() {
    let mut harness = build_harness(sample_payload(), Mode::Dark, Language::ZhCn);
    harness.key_press(egui::Key::Tab);
    harness.run();
    assert!(
        harness.ctx.memory(|memory| memory.focused().is_some()),
        "Tab should focus an interactive widget"
    );
    assert!(
        harness.get_by_label("关闭").is_focused(),
        "the header close button is the first Tab stop"
    );
}

#[test]
fn close_button_and_escape_close_the_window() {
    let mut button = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    click_button(&mut button, "关闭");
    assert!(
        button.state().actions.contains(&ParagraphAction::Close),
        "intents: {}",
        intent_log(&button)
    );

    let mut escape = build_harness(sample_payload(), Mode::Dark, Language::ZhCn);
    escape.key_press(egui::Key::Escape);
    escape.run();
    assert!(
        escape.state().actions.contains(&ParagraphAction::Close),
        "intents: {}",
        intent_log(&escape)
    );
}

#[test]
fn renders_at_the_minimum_window_width() {
    let payload = sample_payload();
    let mut harness = Harness::builder()
        .with_size(egui::vec2(MIN_WINDOW_WIDTH, HEIGHT as f32))
        .with_pixels_per_point(1.0)
        .with_theme(egui::Theme::Light)
        .wgpu()
        .build_eframe(move |cc| ParagraphWindow::new(payload, Mode::Light, Language::ZhCn, cc));
    harness.run();
    assert!(harness.get_all_by_label("段落对照").count() >= 1);
    assert!(harness.get_all_by_label("关闭").count() >= 1);
    assert!(harness.get_all_by_label("复制原文").count() >= 1);
    let image = harness.render().expect("render the minimum width");
    assert_eq!(image.width(), MIN_WINDOW_WIDTH as u32);
}
