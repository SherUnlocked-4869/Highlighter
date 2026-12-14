//! Headless visual and interaction tests for the selection-toolbar settings page.
//!
//! The PNGs under `native/gui/target/screenshots` are evidence, not golden
//! images: they prove the page drew real content (many distinct colours) and the
//! accessibility tree exposes the title and the key rows. The interaction test
//! drives the enable switch and the custom-action editor through AccessKit so
//! the real `PageCtx` path runs end to end.

use std::collections::BTreeSet;
use std::path::Path;

use egui_kittest::kittest::Queryable;
use egui_kittest::Harness;
use highlighter_gui::app::AppState;
use highlighter_gui::cli::Options;
use highlighter_gui::data::settings::CustomAction;
use highlighter_gui::data::Workspace;
use highlighter_gui::i18n::Language;
use highlighter_gui::theme::ThemeMode;

fn options(theme: ThemeMode) -> Options {
    Options {
        demo: true,
        theme: Some(theme),
        route: Some("selection-toolbar".to_owned()),
        lang: Some(Language::ZhCn),
        width: Some(1120.0),
        height: Some(760.0),
        ..Default::default()
    }
}

fn build(theme: ThemeMode, workspace: Workspace) -> Harness<'static, AppState> {
    let options = options(theme);
    Harness::builder()
        .with_size(egui::vec2(1120.0, 760.0))
        .with_pixels_per_point(1.0)
        // A failed bridge call raises a toast, and the toast asks for repaints
        // until it expires; the default four-step budget is too small for that.
        .with_max_steps(64)
        .wgpu()
        .build_eframe(move |cc| AppState::new(workspace, options, cc))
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
    image.save(directory.join(format!("{name}.png"))).unwrap();
}

#[test]
fn selection_toolbar_light_renders() {
    let mut harness = build(ThemeMode::Light, Workspace::demo());
    harness.run();

    assert!(
        harness.get_all_by_label("划词工具").count() >= 2,
        "the page title should appear in the titlebar and page header"
    );
    for label in [
        "启用划词工具栏",
        "剪贴板兼容模式",
        "功能与顺序",
        "复制",
        "搜索",
        "翻译",
        "解释",
        "内置功能设置",
        "翻译提示词",
        "搜索引擎",
        "划词追问",
        "自定义 AI 功能",
        "结果窗口",
        "保存划词工具设置",
    ] {
        assert!(
            harness.get_all_by_label(label).count() >= 1,
            "expected the {label:?} row to render"
        );
    }
    save_screenshot(&mut harness, "selection-toolbar-light");
}

#[test]
fn selection_toolbar_dark_renders() {
    let mut harness = build(ThemeMode::Dark, Workspace::demo());
    harness.run();

    assert!(
        harness.get_all_by_label("划词工具").count() >= 2,
        "the dark page title should appear in the titlebar and page header"
    );
    assert!(
        harness.get_all_by_label("启用划词工具栏").count() >= 1,
        "the enable switch row should render in the dark theme"
    );
    assert!(
        harness.get_all_by_label("功能与顺序").count() >= 1,
        "the action-order section should render in the dark theme"
    );
    save_screenshot(&mut harness, "selection-toolbar-dark");
}

#[test]
fn enable_switch_and_custom_editor_are_interactive() {
    let mut harness = build(ThemeMode::Light, Workspace::demo());
    harness.run();

    {
        let checkbox = harness
            .get_all_by_role_and_label(egui::accesskit::Role::CheckBox, "启用划词工具栏")
            .next()
            .expect("the enable switch should be an accessible checkbox");
        checkbox.click_accesskit();
    }
    // The failed bridge call shows a toast that keeps requesting repaints, so
    // step a fixed number of frames instead of waiting for a stable frame.
    harness.run_steps(4);
    assert_eq!(
        harness.state().selection_toolbar.draft_enabled(),
        Some(false),
        "clicking the switch must flip the local draft before the bridge replies"
    );

    {
        let add = harness
            .get_all_by_role_and_label(egui::accesskit::Role::Button, "＋ 添加功能")
            .next()
            .expect("the add-custom button should be an accessible button");
        add.click_accesskit();
    }
    harness.run_steps(4);
    assert!(
        harness.get_all_by_label("功能名称").count() >= 1,
        "the custom editor should show the name field"
    );
    assert!(
        harness.get_all_by_label("提示词").count() >= 1,
        "the custom editor should show the prompt field"
    );
    assert!(
        harness.get_all_by_label("思考强度").count() >= 1,
        "the custom editor should show the thinking selector"
    );

    {
        let back = harness
            .get_all_by_role_and_label(egui::accesskit::Role::Button, "返回")
            .next()
            .expect("the editor should have a back button");
        back.click_accesskit();
    }
    harness.run_steps(4);
    assert!(
        harness.get_all_by_label("功能与顺序").count() >= 1,
        "returning from the editor should restore the main page"
    );
    assert!(
        harness.get_all_by_label("保存划词工具设置").count() >= 1,
        "the save action should still be present after returning"
    );
}

#[test]
fn custom_action_rows_and_result_window_render() {
    let mut workspace = Workspace::demo();
    workspace
        .settings
        .selection_toolbar
        .custom_actions
        .push(CustomAction {
            id: "polish".to_owned(),
            name: "润色".to_owned(),
            prompt: "润色这段文字，让表达更清晰。".to_owned(),
            thinking: "high".to_owned(),
            enabled: true,
        });
    let mut harness = build(ThemeMode::Light, workspace);
    harness.run();

    assert!(
        harness.get_all_by_label("润色").count() >= 1,
        "the custom action should appear in the order list and the custom list"
    );
    assert!(
        harness.get_all_by_label("编辑").count() >= 1,
        "the custom action row should offer editing"
    );
    assert!(
        harness.get_all_by_label("删除").count() >= 1,
        "the custom action row should offer deletion"
    );
    assert!(
        harness.query_all_by_label("添加功能").next().is_some()
            || harness.query_all_by_label("＋ 添加功能").next().is_some(),
        "the add-custom button should render"
    );
    assert!(
        harness.get_all_by_label("结果窗口").count() >= 1,
        "the result-window section should render"
    );
    assert!(
        harness.get_all_by_label("宽度（像素）").count() >= 1,
        "the result-window width field should render"
    );
    assert!(
        harness.get_all_by_label("高度（像素）").count() >= 1,
        "the result-window height field should render"
    );
}
