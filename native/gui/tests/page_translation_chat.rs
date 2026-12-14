//! Headless visual and interaction tests for the translation and AI chat pages.
//!
//! The PNGs under `target/screenshots` are evidence, not golden images: they
//! only prove that each page painted real content (many distinct colours) and
//! that its title and key copy reach the accessibility tree. The interaction
//! tests drive the real buttons/text input through AccessKit, so an offline
//! bridge must surface an error instead of panicking or silently dropping the
//! turn.

use std::collections::BTreeSet;
use std::path::Path;

use egui::accesskit::Role;
use egui::Key;
use egui_kittest::kittest::Queryable;
use egui_kittest::Harness;
use highlighter_gui::app::AppState;
use highlighter_gui::cli::Options;
use highlighter_gui::data::Workspace;
use highlighter_gui::i18n::Language;
use highlighter_gui::theme::ThemeMode;
use highlighter_gui::ui::pages::chat::ChatRole;
use highlighter_gui::ui::pages::translation::{SourceLanguage, TargetLanguage};

fn options(theme: ThemeMode, route: &str) -> Options {
    Options {
        demo: true,
        theme: Some(theme),
        route: Some(route.to_owned()),
        lang: Some(Language::ZhCn),
        width: Some(1120.0),
        height: Some(760.0),
        ..Default::default()
    }
}

fn build(theme: ThemeMode, route: &str) -> Harness<'static, AppState> {
    let route = route.to_owned();
    Harness::builder()
        .with_size(egui::vec2(1120.0, 760.0))
        .with_pixels_per_point(1.0)
        .wgpu()
        .build_eframe(move |cc| AppState::new(Workspace::demo(), options(theme, &route), cc))
}

/// Render the current frame, assert the canvas is the requested size and is not
/// blank, then save it under `target/screenshots`.
fn save_screenshot(harness: &mut Harness<'_, AppState>, name: &str) {
    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    assert_eq!(image.width(), 1120, "{name} width");
    assert_eq!(image.height(), 760, "{name} height");
    let distinct = image
        .pixels()
        .map(|pixel| (pixel[0] as u32) << 16 | (pixel[1] as u32) << 8 | pixel[2] as u32)
        .collect::<BTreeSet<_>>();
    assert!(
        distinct.len() > 40,
        "{name} rendered too few colours ({}); the page is probably blank",
        distinct.len()
    );
    let directory = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join("screenshots");
    std::fs::create_dir_all(&directory).unwrap();
    image.save(directory.join(format!("{name}.png"))).unwrap();
}

fn render_translation(theme: ThemeMode, name: &str) {
    let mut harness = build(theme, "translation");
    harness.run();

    assert!(
        harness.query_all_by_label("翻译").count() >= 2,
        "the translation title should appear in the titlebar and page header"
    );
    assert!(
        harness.query_by_label("源语言").is_some(),
        "the source language row should render"
    );
    assert!(
        harness.query_by_label("目标语言").is_some(),
        "the target language row should render"
    );
    assert!(
        harness
            .query_by_role_and_label(Role::Button, "翻译")
            .is_some(),
        "the translate action should be a button"
    );
    assert!(
        harness.query_by_label("清空").is_some(),
        "the clear action should render"
    );
    save_screenshot(&mut harness, name);
}

fn render_chat(theme: ThemeMode, name: &str) {
    let mut harness = build(theme, "chat");
    harness.run();

    assert!(
        harness.query_all_by_label("AI 对话").count() >= 2,
        "the chat title should appear in the titlebar and page header"
    );
    assert!(
        harness.query_by_role(Role::MultilineTextInput).is_some(),
        "the multiline composer should render"
    );
    assert!(
        harness
            .query_by_role_and_label(Role::Button, "发送")
            .is_some(),
        "the send action should be a button"
    );
    assert!(
        harness
            .query_all_by_label_contains("输入问题开始对话")
            .count()
            >= 1,
        "the empty conversation should explain how to start"
    );
    save_screenshot(&mut harness, name);
}

#[test]
fn translation_light_renders() {
    render_translation(ThemeMode::Light, "translation-light");
}

#[test]
fn translation_dark_renders() {
    render_translation(ThemeMode::Dark, "translation-dark");
}

#[test]
fn chat_light_renders() {
    render_chat(ThemeMode::Light, "chat-light");
}

#[test]
fn chat_dark_renders() {
    render_chat(ThemeMode::Dark, "chat-dark");
}

#[test]
fn translation_swap_and_clear_stay_stable() {
    let mut harness = build(ThemeMode::Light, "translation");
    harness.run();
    {
        let state = &mut harness.state_mut().translation;
        state.source_text = "Hello".to_owned();
        state.translated_text = "你好".to_owned();
        state.source_language = SourceLanguage::English;
        state.target_language = TargetLanguage::Chinese;
    }
    harness.run();

    harness.get_by_role_and_label(Role::Button, "↔").click();
    harness.step();
    {
        let state = &harness.state().translation;
        assert_eq!(state.source_text, "你好", "swap must exchange the texts");
        assert_eq!(state.translated_text, "Hello");
        assert_eq!(state.source_language, SourceLanguage::Chinese);
        assert_eq!(state.target_language, TargetLanguage::English);
    }

    harness.get_by_role_and_label(Role::Button, "清空").click();
    harness.step();
    {
        let state = &harness.state().translation;
        assert!(state.source_text.is_empty(), "clear must empty the source");
        assert!(
            state.translated_text.is_empty(),
            "clear must empty the result"
        );
    }
    assert!(
        harness.query_all_by_label("翻译").count() >= 2,
        "the page must keep rendering after the interactions"
    );
    save_screenshot(&mut harness, "translation-after-interaction");
}

#[test]
fn chat_offline_send_appends_an_error_message() {
    let mut harness = build(ThemeMode::Light, "chat");
    harness.run();

    // Focus the composer through AccessKit, then type through the same channel
    // the real window uses.
    harness.get_by_role(Role::MultilineTextInput).click();
    harness.step();
    harness
        .get_by_role(Role::MultilineTextInput)
        .type_text("你好，测试");
    harness.step();
    assert_eq!(harness.state().chat.input, "你好，测试");

    harness.key_press_modifiers(egui::Modifiers::CTRL, Key::Enter);
    // One frame sends, the next polls the offline bridge reply.
    harness.step();
    harness.step();

    let messages = &harness.state().chat.messages;
    assert_eq!(messages.len(), 2, "the turn and the failure should be kept");
    assert_eq!(messages[0].role, ChatRole::User);
    assert_eq!(messages[0].content, "你好，测试");
    let failure = messages.last().expect("assistant failure message");
    assert_eq!(failure.role, ChatRole::Assistant);
    assert!(failure.error, "the request failure must be flagged");
    assert!(
        failure.content.contains("请求失败"),
        "the failure should use the localized request-failed copy: {}",
        failure.content
    );
    assert!(
        harness.query_all_by_label_contains("请求失败").count() >= 1,
        "the failure bubble must reach the accessibility tree"
    );
    save_screenshot(&mut harness, "chat-offline-error");
}
