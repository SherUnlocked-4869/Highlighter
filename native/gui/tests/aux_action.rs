//! Headless tests for the native selection-assistant ("action") window.
//!
//! The tests drive `aux_action::render` through `egui_kittest` without an
//! `AppState`: the harness owns the payload, the state, the icon cache and the
//! intent log, exactly like the auxiliary-window host will. The PNGs under
//! `target/screenshots` are evidence that the window drew real content in both
//! themes, not golden images.

use std::collections::BTreeSet;
use std::path::Path;

use egui::accesskit::Role;
use egui::Color32;
use egui_kittest::kittest::{NodeT, Queryable};
use egui_kittest::Harness;
use highlighter_gui::aux_action::{
    apply, render, ActionCtx, ActionEvent, ActionIntent, ActionPayload, ActionState, ActionTurn,
    Appearance, ThemeChoice, TurnRole, TurnStatus, MAX_COMPOSER_CHARS, MAX_ERROR_CHARS,
    MAX_HISTORY_TURNS, MAX_SOURCE_CHARS, MAX_TURN_CHARS, MIN_WINDOW_WIDTH,
};
use highlighter_gui::i18n::Language;
use highlighter_gui::icons::IconCache;
use highlighter_gui::theme::{Mode, Theme};
use highlighter_gui::ui::images::ImageCache;

const WIDTH: u32 = 720;
const HEIGHT: u32 = 640;
const ACCENT: Color32 = Color32::from_rgb(0xc2, 0x41, 0x0c);
const SOURCE_TEXT: &str = "\
The quick brown fox jumps over the lazy dog.
敏捷的棕色狐狸跳过了那只懒狗。
这是划词动作窗口的原文示例。
第二行用于测试最多六行的折叠显示。
第三行同样是示例文本。
第四行仍然是示例文本。
第五行也是示例文本。
第六行之后应该被折叠隐藏。";
const REASONING_TEXT: &str = "先判断原文语气，再选择更自然的表达。";

/// A minimal host for one action window. It mirrors what the auxiliary window
/// does in production: install the system fonts and the theme before the first
/// frame, then hand every frame to `aux_action::render`.
struct ActionWindow {
    payload: ActionPayload,
    state: ActionState,
    icons: IconCache,
    images: ImageCache,
    theme: Theme,
    lang: Language,
    intents: Vec<ActionIntent>,
}

impl ActionWindow {
    fn new(
        payload: ActionPayload,
        mode: Mode,
        lang: Language,
        cc: &eframe::CreationContext<'_>,
    ) -> Self {
        highlighter_gui::fonts::install(&cc.egui_ctx);
        let theme = Theme::new(mode, ACCENT, 13.0);
        theme.apply(&cc.egui_ctx);
        Self {
            payload,
            state: ActionState::default(),
            icons: IconCache::default(),
            images: ImageCache::default(),
            theme,
            lang,
            intents: Vec::new(),
        }
    }
}

impl eframe::App for ActionWindow {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(self.theme.palette.bg))
            .show(ctx, |ui| {
                let intent = {
                    let mut action_ctx = ActionCtx {
                        palette: &self.theme.palette,
                        lang: self.lang,
                        icons: &mut self.icons,
                        images: &mut self.images,
                    };
                    render(ui, &self.payload, &mut self.state, &mut action_ctx)
                };
                if intent != ActionIntent::None {
                    self.intents.push(intent);
                }
            });
    }
}

fn build_harness(
    payload: ActionPayload,
    mode: Mode,
    lang: Language,
) -> Harness<'static, ActionWindow> {
    Harness::builder()
        .with_size(egui::vec2(WIDTH as f32, HEIGHT as f32))
        .with_pixels_per_point(1.0)
        .with_theme(match mode {
            Mode::Light => egui::Theme::Light,
            Mode::Dark => egui::Theme::Dark,
        })
        .wgpu()
        .build_eframe(move |cc| ActionWindow::new(payload, mode, lang, cc))
}

fn render_and_save(harness: &mut Harness<'_, ActionWindow>, name: &str) {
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

fn click_button(harness: &mut Harness<'_, ActionWindow>, label: &'static str) {
    let node = harness
        .get_all_by_label(label)
        .find(|node| node.accesskit_node().role() == Role::Button)
        .unwrap_or_else(|| panic!("button {label:?} should exist"));
    node.click();
    harness.run();
}

/// A busy window animates a spinner, so `Harness::run` (which waits for the UI
/// to settle) would hit its frame budget; step a couple of frames instead.
fn click_busy_button(harness: &mut Harness<'_, ActionWindow>, label: &'static str) {
    let node = harness
        .get_all_by_label(label)
        .find(|node| node.accesskit_node().role() == Role::Button)
        .unwrap_or_else(|| panic!("button {label:?} should exist"));
    node.click();
    harness.run_steps(2);
}

fn focus_composer(harness: &mut Harness<'_, ActionWindow>) {
    {
        let node = harness
            .get_all_by_role(Role::MultilineTextInput)
            .next()
            .expect("the composer should be a multiline text input");
        node.click();
    }
    harness.run();
}

fn type_into_composer(harness: &mut Harness<'_, ActionWindow>, text: &str) {
    harness
        .input_mut()
        .events
        .push(egui::Event::Text(text.to_owned()));
    harness.run();
}

fn sample_json() -> serde_json::Value {
    serde_json::json!({
        "action": { "id": "translate", "label": "翻译", "icon": "translate" },
        "text": SOURCE_TEXT,
        "streamId": "stream-1",
        "appearance": { "theme": "light", "opacity": 1.0 },
        "followUp": { "enabled": true, "label": "继续提问" },
        "history": [
            { "role": "user", "text": "能译得更口语化吗？" },
            {
                "role": "assistant",
                "text": "当然。这里给一个更口语化的版本：那只敏捷的棕色狐狸跳过了懒狗。",
                "reasoning": REASONING_TEXT
            }
        ],
        "error": null
    })
}

fn sample_payload() -> ActionPayload {
    ActionPayload::from_json_text(&sample_json().to_string()).expect("sample payload")
}

/// A payload for a follow-up round: the first answer already exists, then the
/// user asked `question` and the answer streams into a fresh assistant turn.
fn follow_up_start(question: &str) -> ActionPayload {
    let mut payload = sample_payload();
    payload.history = vec![
        ActionTurn::assistant("当然。这里给一个更口语化的版本：那只敏捷的棕色狐狸跳过了懒狗。")
            .with_reasoning(REASONING_TEXT),
        ActionTurn::user(question),
    ];
    payload
}

fn intent_log(harness: &Harness<'_, ActionWindow>) -> String {
    format!("{:?}", harness.state().intents)
}

#[test]
fn renders_in_light_and_dark() {
    let mut light = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    for label in [
        "翻译",
        "原文",
        "展开",
        "复制原文",
        "置顶",
        "关闭",
        "复制对话",
        "重新生成",
        "发送",
        "思考过程",
    ] {
        assert!(
            light.get_all_by_label(label).count() >= 1,
            "the light window should show {label:?}"
        );
    }
    assert!(light.get_all_by_label_contains("敏捷的棕色狐狸").count() >= 1);
    assert!(light.get_all_by_label_contains("能译得更口语化吗").count() >= 1);
    assert!(
        light
            .get_all_by_label_contains("当然。这里给一个更口语化的版本")
            .count()
            >= 1
    );
    render_and_save(&mut light, "action-result-light");

    let mut dark = build_harness(sample_payload(), Mode::Dark, Language::ZhCn);
    for label in [
        "翻译",
        "原文",
        "置顶",
        "关闭",
        "复制对话",
        "发送",
        "思考过程",
    ] {
        assert!(
            dark.get_all_by_label(label).count() >= 1,
            "the dark window should show {label:?}"
        );
    }
    render_and_save(&mut dark, "action-result-dark");
}

#[test]
fn english_locale_uses_the_exported_locale_table() {
    let harness = build_harness(sample_payload(), Mode::Light, Language::EnUs);
    assert!(harness.get_all_by_label("Translation").count() >= 1);
    assert!(harness.get_all_by_label("Selected text").count() >= 1);
    assert!(harness.get_all_by_label("Close").count() >= 1);
    assert!(harness.get_all_by_label("Copy conversation").count() >= 1);
    assert!(harness.get_all_by_label("Send").count() >= 1);
    assert!(harness.get_all_by_label("Reasoning").count() >= 1);
}

#[test]
fn parses_a_complete_payload() {
    let payload = sample_payload();
    assert_eq!(payload.action.id, "translate");
    assert_eq!(payload.action.label, "翻译");
    assert_eq!(payload.action.icon, "translate");
    assert_eq!(payload.text, SOURCE_TEXT);
    assert_eq!(payload.stream_id, "stream-1");
    assert_eq!(payload.appearance.theme, ThemeChoice::Light);
    assert!((payload.appearance.opacity - 1.0).abs() < f32::EPSILON);
    assert!(payload.follow_up.enabled);
    assert_eq!(payload.follow_up.label, "继续提问");
    assert_eq!(payload.history.len(), 2);
    assert_eq!(payload.history[0].role, TurnRole::User);
    assert_eq!(payload.history[0].text, "能译得更口语化吗？");
    assert_eq!(payload.history[1].role, TurnRole::Assistant);
    assert_eq!(payload.history[1].reasoning, REASONING_TEXT);
    assert!(payload.error.is_none());
    assert_eq!(payload.action_label(Language::ZhCn), "翻译");
    assert_eq!(payload.action_label(Language::EnUs), "Translation");

    let appearance = Appearance::parse(&serde_json::json!({ "theme": "dark", "opacity": 0.4 }));
    assert_eq!(appearance.theme, ThemeChoice::Dark);
    assert!((appearance.opacity - 0.4).abs() < f32::EPSILON);
    let fallback = Appearance::parse(&serde_json::json!({ "theme": "nope", "opacity": "x" }));
    assert_eq!(fallback.theme, ThemeChoice::System);
    assert!((fallback.opacity - 1.0).abs() < f32::EPSILON);
}

#[test]
fn parses_the_flat_action_start_shape() {
    let payload = ActionPayload::parse(&serde_json::json!({
        "type": "explain",
        "label": "toolbar.action.explain.label",
        "icon": "explain",
        "text": "被划选的文字",
        "streamId": 42,
        "appearance": { "theme": "dark", "mainColor": "#e5a44c" },
        "followUp": { "enabled": false, "disabledReason": "没有额度" }
    }));
    assert_eq!(payload.action.id, "explain");
    assert_eq!(payload.stream_id, "42");
    assert_eq!(payload.action_label(Language::ZhCn), "解释");
    assert_eq!(payload.action_label(Language::EnUs), "Explanation");
    assert_eq!(payload.appearance.theme, ThemeChoice::Dark);
    assert!(!payload.follow_up.enabled);
    assert!(payload.history.is_empty());
    assert_eq!(payload.action_icon(), highlighter_gui::icons::Icon::Info);
}

#[test]
fn payload_defaults_and_json_errors_are_safe() {
    let default = ActionPayload::default();
    assert_eq!(ActionPayload::parse(&serde_json::json!({})), default);
    assert_eq!(
        ActionPayload::from_json_text("{}").expect("empty object"),
        default
    );
    assert!(ActionPayload::from_json_text("[]").is_err());
    assert!(ActionPayload::from_json_text("").is_err());
    assert!(ActionPayload::from_json_text("not json").is_err());
    assert!(ActionPayload::from_json_text("null").is_err());

    for value in [
        serde_json::json!(null),
        serde_json::json!([1, 2, 3]),
        serde_json::json!("action"),
        serde_json::json!(42),
    ] {
        assert_eq!(ActionPayload::parse(&value), default);
    }

    let wrong_types = ActionPayload::parse(&serde_json::json!({
        "action": { "id": 7, "label": [], "icon": {} },
        "text": { "nested": true },
        "streamId": { "value": 1 },
        "appearance": "dark",
        "followUp": 3,
        "history": [
            null,
            3,
            { "role": "system", "text": "ignored" },
            { "role": "user", "text": "" },
            { "role": "assistant", "text": 7 }
        ],
        "error": 5
    }));
    assert_eq!(wrong_types, default);
}

#[test]
fn oversized_payload_is_truncated_without_panicking() {
    let mut history = Vec::new();
    for index in 0..MAX_HISTORY_TURNS + 5 {
        history.push(serde_json::json!({
            "role": "user",
            "text": format!("{index}:{}", "x".repeat(MAX_TURN_CHARS + 50))
        }));
    }
    let payload = ActionPayload::parse(&serde_json::json!({
        "action": "translate",
        "text": "t".repeat(MAX_SOURCE_CHARS + 500),
        "history": history,
        "error": "e".repeat(MAX_ERROR_CHARS + 500)
    }));
    assert_eq!(payload.text.chars().count(), MAX_SOURCE_CHARS);
    assert_eq!(payload.history.len(), MAX_HISTORY_TURNS);
    assert_eq!(payload.history[0].text.chars().count(), MAX_TURN_CHARS);
    assert_eq!(
        payload.history[0].text.chars().next(),
        Some(char::from_digit(5, 10).expect("digit"))
    );
    assert_eq!(
        payload.error.as_deref().map(|error| error.chars().count()),
        Some(MAX_ERROR_CHARS)
    );

    let mut harness = build_harness(payload, Mode::Light, Language::ZhCn);
    harness.run();
    assert!(harness.get_all_by_label("翻译").count() >= 1);
}

#[test]
fn start_resets_the_conversation_and_adds_the_user_turn() {
    let mut state = ActionState::default();
    state.turns = vec![ActionTurn::user("旧对话"), ActionTurn::assistant("旧回答")];
    state.composer = "未发送的草稿".to_owned();
    state.error = Some("旧错误".to_owned());
    state.source_expanded = true;
    assert!(!state.busy);

    apply(
        &mut state,
        &ActionEvent::Start {
            payload: follow_up_start("请用英文回答"),
        },
    );

    assert!(state.busy);
    assert_eq!(state.turns.len(), 3);
    assert_eq!(state.turns[0].role, TurnRole::Assistant);
    assert_eq!(state.turns[1].role, TurnRole::User);
    assert_eq!(state.turns[1].text, "请用英文回答");
    assert_eq!(state.turns[2].role, TurnRole::Assistant);
    assert_eq!(state.turns[2].status, TurnStatus::Streaming);
    assert!(state.turns[2].text.is_empty());
    assert!(state.composer.is_empty(), "a new run clears the draft");
    assert!(state.error.is_none(), "a new run clears the banner");
    assert!(!state.source_expanded);
}

#[test]
fn delta_reasoning_done_and_error_drive_the_stream() {
    let mut state = ActionState::default();
    apply(
        &mut state,
        &ActionEvent::Start {
            payload: follow_up_start("继续"),
        },
    );
    apply(
        &mut state,
        &ActionEvent::Delta {
            text: "Hello".to_owned(),
        },
    );
    apply(
        &mut state,
        &ActionEvent::Delta {
            text: " world".to_owned(),
        },
    );
    apply(
        &mut state,
        &ActionEvent::Reasoning {
            text: "先检查语境。".to_owned(),
        },
    );
    apply(
        &mut state,
        &ActionEvent::Reasoning {
            text: "再翻译。".to_owned(),
        },
    );
    assert_eq!(state.streaming_text(), "Hello world");
    assert_eq!(state.streaming_reasoning(), "先检查语境。再翻译。");
    assert_eq!(
        state.last_assistant().map(|turn| turn.status),
        Some(TurnStatus::Streaming)
    );

    apply(&mut state, &ActionEvent::Done);
    assert!(!state.busy);
    assert_eq!(
        state.last_assistant().map(|turn| turn.status),
        Some(TurnStatus::Done)
    );

    apply(
        &mut state,
        &ActionEvent::Start {
            payload: follow_up_start("再来一次"),
        },
    );
    apply(&mut state, &ActionEvent::Error("网络连接失败".to_owned()));
    assert_eq!(state.error.as_deref(), Some("网络连接失败"));
    assert!(!state.busy);
    assert_eq!(
        state.last_assistant().map(|turn| turn.status),
        Some(TurnStatus::Failed)
    );
}

#[test]
fn appearance_events_update_the_stored_appearance() {
    let mut state = ActionState::default();
    apply(
        &mut state,
        &ActionEvent::Appearance {
            theme: ThemeChoice::Dark,
            opacity: 0.55,
        },
    );
    assert_eq!(state.appearance().theme, ThemeChoice::Dark);
    assert!((state.appearance().opacity - 0.55).abs() < f32::EPSILON);

    apply(
        &mut state,
        &ActionEvent::Appearance {
            theme: ThemeChoice::System,
            opacity: f32::NAN,
        },
    );
    assert_eq!(state.appearance().theme, ThemeChoice::System);
    assert!((state.appearance().opacity - 1.0).abs() < f32::EPSILON);
}

#[test]
fn stray_events_never_panic() {
    let mut state = ActionState::default();
    apply(
        &mut state,
        &ActionEvent::Delta {
            text: "迟到".to_owned(),
        },
    );
    apply(
        &mut state,
        &ActionEvent::Reasoning {
            text: "迟到".to_owned(),
        },
    );
    apply(&mut state, &ActionEvent::Done);
    apply(&mut state, &ActionEvent::Error(String::new()));
    apply(
        &mut state,
        &ActionEvent::Appearance {
            theme: ThemeChoice::System,
            opacity: f32::NAN,
        },
    );
    assert_eq!(state.turns.len(), 1);
    assert_eq!(state.turns[0].role, TurnRole::Assistant);
    assert_eq!(state.streaming_text(), "迟到");
    assert_eq!(state.streaming_reasoning(), "迟到");
    assert_eq!(state.error.as_deref(), Some(""));
    assert!((state.appearance().opacity - 1.0).abs() < f32::EPSILON);
}

#[test]
fn streaming_text_is_capped_at_the_character_budget() {
    let mut state = ActionState::default();
    apply(
        &mut state,
        &ActionEvent::Start {
            payload: follow_up_start("继续"),
        },
    );
    apply(
        &mut state,
        &ActionEvent::Delta {
            text: "字".repeat(MAX_TURN_CHARS + 500),
        },
    );
    assert_eq!(state.streaming_text().chars().count(), MAX_TURN_CHARS);
    apply(
        &mut state,
        &ActionEvent::Delta {
            text: "尾".to_owned(),
        },
    );
    assert_eq!(
        state.streaming_text().chars().count(),
        MAX_TURN_CHARS,
        "a delta after the cap must not grow the answer"
    );
    apply(
        &mut state,
        &ActionEvent::Reasoning {
            text: "思".repeat(MAX_TURN_CHARS + 500),
        },
    );
    assert_eq!(state.streaming_reasoning().chars().count(), MAX_TURN_CHARS);
}

#[test]
fn conversation_text_uses_the_shared_transcript_format() {
    let payload = follow_up_start("再短一点");
    let mut state = ActionState::default();
    apply(
        &mut state,
        &ActionEvent::Start {
            payload: payload.clone(),
        },
    );
    apply(
        &mut state,
        &ActionEvent::Delta {
            text: "更短的版本。".to_owned(),
        },
    );
    apply(&mut state, &ActionEvent::Done);
    let text = state.conversation_text(&payload, Language::ZhCn);
    assert!(text.starts_with("【划词原文】\n"), "text: {text:?}");
    assert!(
        text.contains("【翻译】\n当然。这里给一个更口语化的版本"),
        "text: {text:?}"
    );
    assert!(
        text.contains("【追问 1】\n再短一点\n更短的版本。"),
        "text: {text:?}"
    );

    // The snapshot form goes through the same formatter. Its history ends with
    // an unanswered user turn, which the transcript format drops.
    let snapshot = payload.copyable_text(Language::ZhCn);
    assert!(snapshot.starts_with("【划词原文】\n"));
    assert!(snapshot.contains("【翻译】\n当然。这里给一个更口语化的版本"));
    assert!(!snapshot.contains("【追问 1】"), "snapshot: {snapshot:?}");
}

#[test]
fn typing_and_control_enter_asks_a_question() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    focus_composer(&mut harness);
    type_into_composer(&mut harness, "  请再简短一点  ");
    harness.key_press_modifiers(egui::Modifiers::CTRL, egui::Key::Enter);
    harness.run();
    assert!(
        harness.state().intents.iter().any(
            |intent| matches!(intent, ActionIntent::Ask(question) if question == "请再简短一点")
        ),
        "intents: {}",
        intent_log(&harness)
    );
}

#[test]
fn clicking_send_asks_the_composer_question() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    focus_composer(&mut harness);
    type_into_composer(&mut harness, "换一种说法");
    click_button(&mut harness, "发送");
    assert!(
        harness.state().intents.iter().any(
            |intent| matches!(intent, ActionIntent::Ask(question) if question == "换一种说法")
        ),
        "intents: {}",
        intent_log(&harness)
    );
}

#[test]
fn an_empty_composer_never_asks() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    click_button(&mut harness, "发送");
    harness.key_press_modifiers(egui::Modifiers::CTRL, egui::Key::Enter);
    harness.run();
    assert!(
        !harness
            .state()
            .intents
            .iter()
            .any(|intent| matches!(intent, ActionIntent::Ask(_))),
        "intents: {}",
        intent_log(&harness)
    );
}

#[test]
fn busy_window_offers_stop_instead_of_send() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    apply(
        &mut harness.state_mut().state,
        &ActionEvent::Start {
            payload: sample_payload(),
        },
    );
    harness.run_steps(2);
    assert!(harness.get_all_by_label("停止生成").count() >= 1);
    assert!(harness.query_all_by_label("发送").next().is_none());
    click_busy_button(&mut harness, "停止生成");
    assert!(
        harness.state().intents.contains(&ActionIntent::Stop),
        "intents: {}",
        intent_log(&harness)
    );
}

#[test]
fn copy_all_comes_from_the_button_and_the_shortcut() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    assert!(
        harness.get_all_by_label("复制对话").count() >= 1,
        "the composer should offer Copy conversation"
    );
    click_button(&mut harness, "复制对话");
    assert!(
        harness.state().intents.contains(&ActionIntent::CopyAll),
        "intents: {}",
        intent_log(&harness)
    );

    let mut shortcut = build_harness(sample_payload(), Mode::Dark, Language::ZhCn);
    shortcut.key_press_modifiers(egui::Modifiers::CTRL, egui::Key::C);
    shortcut.run();
    assert!(
        shortcut.state().intents.contains(&ActionIntent::CopyAll),
        "intents: {}",
        intent_log(&shortcut)
    );
}

#[test]
fn close_button_and_escape_close_the_window() {
    let mut button = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    click_button(&mut button, "关闭");
    assert!(
        button.state().intents.contains(&ActionIntent::Close),
        "intents: {}",
        intent_log(&button)
    );

    let mut escape = build_harness(sample_payload(), Mode::Dark, Language::ZhCn);
    escape.key_press(egui::Key::Escape);
    escape.run();
    assert!(
        escape.state().intents.contains(&ActionIntent::Close),
        "intents: {}",
        intent_log(&escape)
    );
}

#[test]
fn pin_button_emits_the_new_pin_state() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    click_button(&mut harness, "置顶");
    assert!(
        harness
            .state()
            .intents
            .contains(&ActionIntent::TogglePin(true)),
        "intents: {}",
        intent_log(&harness)
    );
    assert!(harness.state().state.pinned);
    harness.run();
    click_button(&mut harness, "取消置顶");
    assert!(
        harness
            .state()
            .intents
            .contains(&ActionIntent::TogglePin(false)),
        "intents: {}",
        intent_log(&harness)
    );
}

#[test]
fn empty_payload_renders_the_empty_state() {
    let harness = build_harness(ActionPayload::default(), Mode::Light, Language::ZhCn);
    assert!(harness.get_all_by_label("还没有回答").count() >= 1);
    assert!(harness.get_all_by_label("划词助手").count() >= 1);
    assert!(harness.get_all_by_label("发送").count() >= 1);
}

#[test]
fn renders_at_the_minimum_window_width() {
    let payload = sample_payload();
    let mut harness = Harness::builder()
        .with_size(egui::vec2(MIN_WINDOW_WIDTH, 600.0))
        .with_pixels_per_point(1.0)
        .with_theme(egui::Theme::Light)
        .wgpu()
        .build_eframe(move |cc| ActionWindow::new(payload, Mode::Light, Language::ZhCn, cc));
    harness.run();
    assert!(harness.get_all_by_label("翻译").count() >= 1);
    assert!(harness.get_all_by_label("关闭").count() >= 1);
    assert!(harness.get_all_by_label("发送").count() >= 1);
    assert!(harness.get_all_by_label("复制对话").count() >= 1);
    let image = harness.render().expect("render the minimum width");
    assert_eq!(image.width(), MIN_WINDOW_WIDTH as u32);
}

#[test]
fn disabled_follow_up_makes_the_composer_read_only() {
    let mut payload = sample_payload();
    payload.follow_up.enabled = false;
    let mut harness = build_harness(payload, Mode::Light, Language::ZhCn);
    assert!(
        harness.get_by_label("发送").accesskit_node().is_disabled(),
        "the send button must be disabled"
    );
    focus_composer(&mut harness);
    type_into_composer(&mut harness, "不应输入");
    assert!(
        harness.state().state.composer.is_empty(),
        "a disabled composer must not accept text"
    );
    harness.key_press_modifiers(egui::Modifiers::CTRL, egui::Key::Enter);
    harness.run();
    assert!(
        !harness
            .state()
            .intents
            .iter()
            .any(|intent| matches!(intent, ActionIntent::Ask(_))),
        "intents: {}",
        intent_log(&harness)
    );
}

#[test]
fn reasoning_and_source_can_be_expanded() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    assert!(
        harness
            .query_all_by_label_contains(REASONING_TEXT)
            .next()
            .is_none(),
        "the reasoning body starts collapsed"
    );
    click_button(&mut harness, "思考过程");
    assert!(
        harness.get_all_by_label_contains(REASONING_TEXT).count() >= 1,
        "clicking the reasoning header should reveal the body"
    );

    assert!(harness.get_all_by_label("展开").count() >= 1);
    click_button(&mut harness, "展开");
    assert!(
        harness.get_all_by_label("收起").count() >= 1,
        "the long source offers a collapse toggle after expanding"
    );
    click_button(&mut harness, "收起");
    assert!(harness.get_all_by_label("展开").count() >= 1);
}

#[test]
fn error_banner_offers_the_settings_intent() {
    let error = "没有配置可用的模型，请先在设置中选择一个模型。";
    let mut payload = sample_payload();
    payload.error = Some(error.to_owned());
    let mut harness = build_harness(payload, Mode::Light, Language::ZhCn);
    assert!(harness.get_all_by_label("请求失败").count() >= 1);
    assert!(harness.get_all_by_label_contains(error).count() >= 1);
    click_button(&mut harness, "打开设置");
    assert!(
        harness
            .state()
            .intents
            .contains(&ActionIntent::OpenSettings),
        "intents: {}",
        intent_log(&harness)
    );
}

#[test]
fn retry_button_emits_retry_when_an_answer_exists() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    click_button(&mut harness, "重新生成");
    assert!(
        harness.state().intents.contains(&ActionIntent::Retry),
        "intents: {}",
        intent_log(&harness)
    );
}

#[test]
fn streaming_answer_shows_the_cursor_and_the_stop_button() {
    let mut harness = build_harness(sample_payload(), Mode::Dark, Language::ZhCn);
    apply(
        &mut harness.state_mut().state,
        &ActionEvent::Start {
            payload: sample_payload(),
        },
    );
    apply(
        &mut harness.state_mut().state,
        &ActionEvent::Delta {
            text: "正在生成的回答".to_owned(),
        },
    );
    harness.run_steps(2);
    assert!(
        harness.get_all_by_label_contains("正在生成的回答▍").count() >= 1,
        "the streaming answer should end with a cursor"
    );
    assert!(harness.get_all_by_label("停止生成").count() >= 1);
    assert!(harness.query_all_by_label("发送").next().is_none());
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
        "the title-bar close button is the first Tab stop"
    );
}

#[test]
fn composer_draft_is_not_sent_by_plain_enter() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    focus_composer(&mut harness);
    type_into_composer(&mut harness, "第一行");
    harness.key_press(egui::Key::Enter);
    harness.run();
    assert!(
        harness.state().state.composer.contains('\n'),
        "Enter should insert a newline, got {:?}",
        harness.state().state.composer
    );
    assert!(
        !harness
            .state()
            .intents
            .iter()
            .any(|intent| matches!(intent, ActionIntent::Ask(_))),
        "plain Enter must not send"
    );
}

#[test]
fn composer_draft_is_capped_at_the_character_limit() {
    let mut harness = build_harness(sample_payload(), Mode::Light, Language::ZhCn);
    harness.state_mut().state.composer = "x".repeat(MAX_COMPOSER_CHARS + 300);
    harness.run();
    assert_eq!(
        harness.state().state.composer.chars().count(),
        MAX_COMPOSER_CHARS
    );
}

#[test]
fn renders_before_the_host_installs_fonts() {
    struct BareHost {
        payload: ActionPayload,
        state: ActionState,
        icons: IconCache,
        images: ImageCache,
    }

    let palette = highlighter_gui::theme::Palette::new(Mode::Light, ACCENT, 13.0);
    let host = BareHost {
        payload: sample_payload(),
        state: ActionState::default(),
        icons: IconCache::default(),
        images: ImageCache::default(),
    };
    let mut harness = Harness::builder()
        .with_size(egui::vec2(WIDTH as f32, HEIGHT as f32))
        .with_pixels_per_point(1.0)
        .build_ui_state(
            move |ui, host: &mut BareHost| {
                let mut action_ctx = ActionCtx {
                    palette: &palette,
                    lang: Language::ZhCn,
                    icons: &mut host.icons,
                    images: &mut host.images,
                };
                let _ = render(ui, &host.payload, &mut host.state, &mut action_ctx);
            },
            host,
        );
    harness.run();
    assert!(harness.get_all_by_label("翻译").count() >= 1);
    assert!(harness.get_all_by_label("复制对话").count() >= 1);
}
