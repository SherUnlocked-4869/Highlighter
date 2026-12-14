//! Headless visual and interaction tests for the 系统与数据 page.
//!
//! The PNGs under `target/screenshots` are evidence, not golden images: they
//! prove the page paints real content (many distinct colours) in both themes
//! and that the title and section headings reach the accessibility tree. The
//! interaction tests drive the real widgets: the native-entry switch, the
//! offline update check and the two-step reset confirmation.

use std::collections::BTreeSet;
use std::path::Path;

use egui::accesskit::Role;
use egui_kittest::kittest::Queryable;
use egui_kittest::Harness;
use highlighter_gui::app::AppState;
use highlighter_gui::cli::Options;
use highlighter_gui::data::Workspace;
use highlighter_gui::i18n::Language;
use highlighter_gui::theme::{Mode, ThemeMode};

const WIDTH: f32 = 1120.0;
const SCREENSHOT_HEIGHT: f32 = 760.0;
/// Taller than the whole page so every section is laid out and reachable by
/// the accessibility tree without scrolling.
const TALL_HEIGHT: f32 = 3000.0;

fn options(theme: ThemeMode) -> Options {
    Options {
        demo: true,
        theme: Some(theme),
        route: Some("settings-system".to_owned()),
        lang: Some(Language::ZhCn),
        width: Some(WIDTH),
        height: Some(SCREENSHOT_HEIGHT),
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

/// Build the harness and let the first offline round trips settle, so widget
/// rects are final before a test captures one to click.
fn ready(theme: ThemeMode, height: f32) -> Harness<'static, AppState> {
    let mut harness = harness(theme, height);
    settle(&mut harness);
    harness
}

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
    image
        .save(directory.join(format!("{name}.png")))
        .expect("screenshot should be written");
}

/// Run enough frames for a bridge reply queued by the last click to be polled
/// and painted. The page renders synchronously, so two frames plus the event
/// frame are sufficient.
fn settle(harness: &mut Harness<'_, AppState>) {
    harness.run();
    harness.step();
    harness.run();
}

fn click_button(harness: &mut Harness<'_, AppState>, label: &str) {
    {
        let node = harness.get_by_role_and_label(Role::Button, label);
        node.click();
    }
    settle(harness);
}

fn click_checkbox(harness: &mut Harness<'_, AppState>, label: &str) {
    {
        let node = harness.get_by_role_and_label(Role::CheckBox, label);
        node.click();
    }
    settle(harness);
}

fn assert_title_and_sections(harness: &Harness<'_, AppState>) {
    assert!(
        harness.get_all_by_label("系统与数据").count() >= 2,
        "the page title should appear in the titlebar and the page header"
    );
    for section in ["软件数据", "本地备份"] {
        assert!(
            harness.get_all_by_label(section).count() >= 1,
            "the {section} section should render"
        );
    }
    assert!(
        harness.get_all_by_label("原生主窗口").count() >= 1,
        "the native-entry switch row should render"
    );
}

#[test]
fn system_settings_light_renders() {
    let mut harness = ready(ThemeMode::Light, SCREENSHOT_HEIGHT);
    assert_title_and_sections(&harness);
    assert_eq!(
        harness.state().theme.mode,
        Mode::Light,
        "the light theme must resolve to the light palette"
    );
    save_screenshot(&mut harness, "system-settings-light");
}

#[test]
fn system_settings_dark_renders() {
    let mut harness = ready(ThemeMode::Dark, SCREENSHOT_HEIGHT);
    assert_title_and_sections(&harness);
    assert_eq!(
        harness.state().theme.mode,
        Mode::Dark,
        "the dark theme must resolve to the dark palette"
    );
    save_screenshot(&mut harness, "system-settings-dark");
}

#[test]
fn native_entry_switch_can_be_toggled() {
    let mut harness = ready(ThemeMode::Light, TALL_HEIGHT);
    assert!(
        harness.get_all_by_label("原生主窗口").count() >= 1,
        "the native-entry switch must be reachable"
    );

    click_checkbox(&mut harness, "原生主窗口");
    assert!(
        harness.get_all_by_label_contains("入口设置已保存").count() >= 1,
        "saving the native-entry switch should explain that a restart is required"
    );

    // Toggling it back must also be safe.
    click_checkbox(&mut harness, "原生主窗口");
    assert!(
        harness
            .get_all_by_role_and_label(Role::CheckBox, "原生主窗口")
            .count()
            >= 1,
        "the switch must survive a second toggle"
    );
}

#[test]
fn update_check_reports_the_offline_bridge() {
    let mut harness = ready(ThemeMode::Light, TALL_HEIGHT);
    assert!(
        harness.get_all_by_label_contains("更新服务不可用").count() >= 1,
        "the first status read should surface the offline bridge error"
    );

    click_button(&mut harness, "检查更新");
    assert!(
        harness.get_all_by_label_contains("更新服务不可用").count() >= 1,
        "clicking check must not panic offline and must keep the error visible"
    );
    assert!(
        harness.get_all_by_label_contains("未连接").count() >= 1,
        "the page should say it is not connected to the main process"
    );
}

#[test]
fn reset_settings_needs_two_clicks() {
    let mut harness = ready(ThemeMode::Light, TALL_HEIGHT);
    assert!(
        harness.query_all_by_label("确定恢复默认设置？").count() == 0,
        "the confirmation should not be visible before the first click"
    );

    click_button(&mut harness, "恢复默认设置");
    assert!(
        harness.get_all_by_label("确定恢复默认设置？").count() >= 1,
        "the first click should only reveal the confirmation"
    );
    assert!(
        harness
            .query_all_by_label_contains("恢复默认设置失败")
            .count()
            == 0,
        "the first click must not call settings.reset yet"
    );

    click_button(&mut harness, "确认重置");
    assert!(
        harness
            .get_all_by_label_contains("恢复默认设置失败")
            .count()
            >= 1,
        "the second click should call settings.reset and show the offline failure"
    );
}
