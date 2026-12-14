//! Headless visual and interaction evidence for the native “AI 与模型” page.
//!
//! The PNGs under `target/screenshots` are evidence, not golden images: they
//! prove that each sub-tab drew real content (many distinct colours) and that
//! the page title is in the accessibility tree. The interaction tests click the
//! real sub-tab buttons, run the offline `models.test` probe and add a provider,
//! so the bridge/action paths are exercised end to end.

use std::collections::BTreeSet;
use std::path::Path;

use egui::accesskit::Role;
use egui_kittest::kittest::Queryable;
use egui_kittest::Harness;
use highlighter_gui::app::AppState;
use highlighter_gui::cli::Options;
use highlighter_gui::data::Workspace;
use highlighter_gui::i18n::Language;
use highlighter_gui::theme::ThemeMode;
use highlighter_gui::ui::pages::models::ModelsTab;

const WIDTH: f32 = 1120.0;
const HEIGHT: f32 = 760.0;

fn options(theme: ThemeMode) -> Options {
    Options {
        demo: true,
        theme: Some(theme),
        route: Some("models".to_owned()),
        lang: Some(Language::ZhCn),
        width: Some(WIDTH),
        height: Some(HEIGHT),
        ..Default::default()
    }
}

fn harness(theme: ThemeMode, height: f32) -> Harness<'static, AppState> {
    Harness::builder()
        .with_size(egui::vec2(WIDTH, height))
        .with_pixels_per_point(1.0)
        .wgpu()
        .build_eframe(|cc| AppState::new(Workspace::demo(), options(theme), cc))
}

fn save_image(harness: &mut Harness<'_, AppState>, name: &str, width: u32, height: u32) {
    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    assert_eq!(image.width(), width, "{name} width");
    assert_eq!(image.height(), height, "{name} height");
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

/// Click a button by its accessible name. Tabs and page section headings share
/// some text, so the role filter keeps the click on the button.
fn click_button(harness: &mut Harness<'_, AppState>, label: &str) {
    harness.get_by_role_and_label(Role::Button, label).click();
    harness.run_steps(3);
}

fn provider_editor_visible(harness: &Harness<'_, AppState>) -> bool {
    harness.query_by_label("连接设置").is_some()
}

#[test]
fn models_light_renders() {
    let mut harness = harness(ThemeMode::Light, HEIGHT);
    harness.run();
    assert!(
        harness.get_all_by_label("AI 与模型").count() >= 2,
        "the models page title should appear in the titlebar and page header"
    );
    assert!(
        harness.get_all_by_label("供应商").count() >= 1,
        "the providers section heading should render"
    );
    assert!(
        harness.get_all_by_label("DeepSeek").count() >= 1,
        "the demo provider card should render"
    );
    assert!(
        provider_editor_visible(&harness),
        "selecting the first provider should open the connection editor"
    );
    save_image(&mut harness, "models-light", WIDTH as u32, HEIGHT as u32);
}

#[test]
fn models_dark_renders() {
    let mut harness = harness(ThemeMode::Dark, HEIGHT);
    harness.run();
    assert!(
        harness.get_all_by_label("AI 与模型").count() >= 2,
        "the dark page should keep the page title"
    );
    assert!(
        provider_editor_visible(&harness),
        "the provider editor should render in the dark theme"
    );
    save_image(&mut harness, "models-dark", WIDTH as u32, HEIGHT as u32);
}

#[test]
fn provider_editor_screenshot_and_offline_probe() {
    let mut harness = harness(ThemeMode::Light, 1000.0);
    harness.run();
    assert!(
        provider_editor_visible(&harness),
        "the editor should be open for the demo provider"
    );
    let save = harness.get_by_role_and_label(Role::Button, "保存供应商配置");
    assert!(
        save.rect().bottom() <= 1000.0,
        "the provider save row should fit the 1000px evidence window: {:?}",
        save.rect()
    );
    save_image(&mut harness, "models-provider-editor-light", 1120, 1000);

    click_button(&mut harness, "测试连接");
    assert!(
        harness.query_all_by_label_contains("连接失败").count() >= 1,
        "the offline bridge must surface a visible connection error in the editor"
    );
    assert!(
        !harness.state().models.is_probing(),
        "the offline probe should settle immediately"
    );
}

#[test]
fn feature_tab_renders_assignments() {
    let mut harness = harness(ThemeMode::Light, 900.0);
    harness.run();
    click_button(&mut harness, "功能模型");
    assert_eq!(harness.state().models.tab, ModelsTab::Features);
    assert!(
        harness.query_by_label("AI 功能列表").is_some(),
        "the feature list card should render"
    );
    assert!(
        harness.get_all_by_label("AI 对话").count() >= 1,
        "the chat feature row should render"
    );
    assert!(
        harness.query_by_label("保存功能模型").is_some(),
        "the feature save button should render"
    );
    save_image(&mut harness, "models-feature-light", 1120, 900);
}

#[test]
fn all_three_sub_tabs_switch_without_panicking() {
    let mut harness = harness(ThemeMode::Light, HEIGHT);
    harness.run();

    click_button(&mut harness, "功能模型");
    assert_eq!(harness.state().models.tab, ModelsTab::Features);

    click_button(&mut harness, "默认参数");
    assert_eq!(harness.state().models.tab, ModelsTab::Defaults);
    assert!(
        harness.query_by_label("最大 Token").is_some(),
        "the defaults tab should render the token limit row"
    );
    assert!(
        harness.query_by_label("Temperature").is_some(),
        "the defaults tab should render the temperature row"
    );

    click_button(&mut harness, "供应商");
    assert_eq!(harness.state().models.tab, ModelsTab::Providers);
    assert!(
        provider_editor_visible(&harness),
        "returning to providers should still show the editor"
    );
}

#[test]
fn adding_a_provider_opens_a_fresh_editor() {
    let mut harness = harness(ThemeMode::Light, HEIGHT);
    harness.run();
    assert!(
        harness.query_all_by_label_contains("新供应商").count() == 0,
        "the demo starts without a new provider"
    );

    click_button(&mut harness, "＋ 添加供应商");
    assert!(
        harness.query_all_by_label_contains("新供应商").count() >= 1,
        "the new provider card should appear in the list"
    );
    assert!(
        provider_editor_visible(&harness),
        "adding a provider should select it and open its editor"
    );
    assert!(
        harness.query_by_label("API 地址").is_some(),
        "the fresh editor should expose the API URL field"
    );
}
