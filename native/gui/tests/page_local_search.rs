//! Headless render and interaction tests for the local search settings page.
//!
//! The PNGs under `target/screenshots` are evidence, not golden images: they
//! only prove the page painted real content (many distinct colours) and that
//! the page title is reachable through the accessibility tree. The interaction
//! tests drive the real widgets so the bridge save path, the inline category
//! editor and the offline notice are exercised end to end. Demo mode uses
//! `Bridge::offline()`, which is exactly the read-only state the page must
//! explain instead of pretending a save succeeded.

use std::collections::BTreeSet;
use std::path::Path;

use egui_kittest::kittest::Queryable;
use egui_kittest::Harness;
use highlighter_gui::app::AppState;
use highlighter_gui::cli::Options;
use highlighter_gui::data::Workspace;
use highlighter_gui::i18n::Language;
use highlighter_gui::theme::ThemeMode;

/// The reply `Bridge::offline()` returns for every call; the page turns it into
/// a toast when a save or the "open search" action cannot reach the host.
const OFFLINE_REPLY: &str = "未连接 Highlighter 主进程（只读模式）";

fn options(theme: ThemeMode) -> Options {
    Options {
        demo: true,
        theme: Some(theme),
        route: Some("local-search".to_owned()),
        lang: Some(Language::ZhCn),
        width: Some(1120.0),
        height: Some(760.0),
        ..Default::default()
    }
}

fn build(theme: ThemeMode) -> Harness<'static, AppState> {
    build_sized(theme, 760.0)
}

fn build_sized(theme: ThemeMode, height: f32) -> Harness<'static, AppState> {
    egui_kittest::Harness::builder()
        .with_size(egui::vec2(1120.0, height))
        .with_pixels_per_point(1.0)
        .wgpu()
        .build_eframe(move |cc| AppState::new(Workspace::demo(), options(theme), cc))
}

fn save_screenshot(harness: &mut Harness<'_, AppState>, name: &str, height: u32) {
    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    assert_eq!(image.width(), 1120, "{name} width");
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

/// ComboBox buttons expose the selected text, not a stable label, so the tests
/// address them by role and index (0 = page size, 1 = sort order). The helpers
/// use `step` rather than `run`: every selection saves immediately, and in demo
/// mode the failed save raises a toast whose 100 ms repaint would make `run`
/// chase the simulated clock past its step budget.
fn click_combo(harness: &mut Harness<'_, AppState>, index: usize) {
    {
        let combos: Vec<_> = harness
            .get_all_by_role(egui::accesskit::Role::ComboBox)
            .collect();
        assert!(
            index < combos.len(),
            "combo box #{index} missing; found {}",
            combos.len()
        );
        combos[index].click_accesskit();
    }
    harness.run_steps(2);
}

/// Combo-box options are plain labels in some frames and plain values in others
/// (AccessKit only maps `Role::Label` text to `value`); accept both.
fn click_option(harness: &mut Harness<'_, AppState>, text: &str) {
    {
        let mut clicked = false;
        {
            let mut nodes = harness.query_all_by_label(text);
            if let Some(node) = nodes.next() {
                node.click();
                clicked = true;
            }
        }
        if !clicked {
            let mut nodes = harness.query_all_by_value(text);
            if let Some(node) = nodes.next() {
                node.click();
                clicked = true;
            }
        }
        assert!(clicked, "no accessible option named {text}");
    }
    harness.run_steps(2);
}

#[test]
fn local_search_light_renders() {
    let mut harness = build(ThemeMode::Light);
    harness.run();

    assert!(
        harness.get_all_by_label("本地搜索").count() >= 2,
        "the sidebar, titlebar and page header should expose 本地搜索"
    );
    assert!(
        harness.get_all_by_label("运行状态").count() >= 1,
        "the Everything status row should render"
    );
    assert!(
        harness.get_all_by_label("匹配路径").count() >= 1,
        "the match-path switch row should render"
    );
    assert!(
        harness.get_all_by_label("搜索分类").count() >= 1,
        "the category section should render"
    );
    assert!(
        harness.get_all_by_label("暂无分类").count() >= 1,
        "the demo config has no categories, so the empty state must be explicit"
    );
    assert!(
        harness.get_all_by_label("未连接主进程").count() >= 1,
        "demo mode has no bridge, so the status card must say so"
    );
    assert!(
        harness.get_all_by_label("Alt+F").count() >= 1,
        "the configured localSearch shortcut should be shown read-only"
    );
    assert!(
        harness
            .get_all_by_label("使用 Everything 快速搜索本地文件，按 Ctrl+Enter 打开文件所在目录。")
            .count()
            >= 1,
        "the page description from the WebView copy should render"
    );

    save_screenshot(&mut harness, "local-search-light", 760);
}

#[test]
fn local_search_dark_renders() {
    let mut harness = build(ThemeMode::Dark);
    harness.run();

    assert!(harness.get_all_by_label("本地搜索").count() >= 2);
    assert!(harness.get_all_by_label("运行状态").count() >= 1);
    assert!(
        harness.get_all_by_label("未连接主进程").count() >= 1,
        "the dark theme keeps the offline notice"
    );

    save_screenshot(&mut harness, "local-search-dark", 760);
}

#[test]
fn add_category_opens_the_editor_and_cancel_returns() {
    let mut harness = build_sized(ThemeMode::Light, 1200.0);
    harness.run();
    assert!(
        harness.state().local_search.categories().is_empty(),
        "the demo config starts without categories"
    );

    harness.get_by_label("添加分类").click();
    harness.run();
    assert!(
        harness.state().local_search.editing_category(),
        "the add button must open the inline editor"
    );
    assert!(
        harness.get_all_by_label("新增分类").count() >= 1,
        "the editor card title should render"
    );
    assert!(
        harness.get_all_by_label("取消").count() >= 1,
        "the editor should offer a cancel action"
    );

    // Evidence for the inline editor layout (not a required deliverable).
    save_screenshot(&mut harness, "local-search-editor-light", 1200);

    harness.get_by_label("取消").click();
    harness.run();
    assert!(
        !harness.state().local_search.editing_category(),
        "cancel must close the editor without adding a category"
    );
    assert!(
        harness.query_by_label("取消").is_none(),
        "the editor actions should be gone after cancel"
    );
    assert!(harness.state().local_search.categories().is_empty());
    assert!(harness.get_all_by_label("添加分类").count() >= 1);
}

#[test]
fn match_path_switch_toggles_and_reports_the_offline_save() {
    let mut harness = build_sized(ThemeMode::Light, 1200.0);
    harness.run();
    assert_eq!(
        harness.state().local_search.match_path(),
        Some(true),
        "SearchSettings::default() matches paths"
    );

    {
        let switch = harness
            .query_by_role_and_label(egui::accesskit::Role::CheckBox, "匹配路径")
            .expect("the match-path switch should expose a CheckBox role");
        switch.click();
    }
    // One step drains the queued pointer events, the next one polls the bridge
    // and raises the failure toast. `run` would keep chasing that toast.
    harness.run_steps(2);

    assert_eq!(
        harness.state().local_search.match_path(),
        Some(false),
        "clicking the switch must toggle the draft"
    );
    assert!(
        harness.query_all_by_label(OFFLINE_REPLY).count() >= 1,
        "a failed save must surface the bridge error as a toast"
    );
}

#[test]
fn page_size_and_sort_dropdowns_update_the_draft() {
    let mut harness = build_sized(ThemeMode::Light, 1200.0);
    harness.run();
    assert_eq!(harness.state().local_search.page_size(), Some(30));
    assert_eq!(
        harness.state().local_search.sort_mode(),
        Some("modified-desc")
    );

    click_combo(&mut harness, 0);
    click_option(&mut harness, "50");
    assert_eq!(
        harness.state().local_search.page_size(),
        Some(50),
        "choosing 50 must update the local draft and save immediately"
    );

    click_combo(&mut harness, 1);
    click_option(&mut harness, "按名称升序");
    assert_eq!(
        harness.state().local_search.sort_mode(),
        Some("name-asc"),
        "the sort choice must persist the WebView sortMode value"
    );
}

#[test]
fn restore_default_categories_and_edit_prefills_the_name() {
    let mut harness = build_sized(ThemeMode::Light, 1500.0);
    harness.run();

    harness.get_by_label("恢复默认分类").click();
    harness.run_steps(2);
    let categories = harness.state().local_search.categories();
    assert_eq!(
        categories.len(),
        10,
        "the WebView default category list should be restored"
    );
    assert_eq!(categories[0].id, "all");
    assert_eq!(categories[2].rule, "ext:xls;xlsx;xlsm;csv");
    assert!(
        harness.get_all_by_label("文件夹").count() >= 1,
        "the localized label of the folder category should render"
    );

    {
        let edit = harness
            .get_all_by_label("编辑")
            .next()
            .expect("each restored category row should offer an edit action");
        edit.click();
    }
    harness.run_steps(2);
    assert!(harness.state().local_search.editing_category());
    assert!(
        harness.get_all_by_label("编辑分类").count() >= 1,
        "the editor title should switch to the edit copy"
    );
    assert!(
        harness.get_all_by_value("全部").count() >= 1,
        "the editor must prefill the resolved category name"
    );
}
