//! Render evidence for the native capture-history page.
//!
//! The screenshots are written under `target/screenshots` and are compared by
//! their content signals (size, colour variety, accessible labels), not by
//! pixels: the hosted GPU rasteriser differs from the developer machine.

use std::collections::BTreeSet;
use std::path::Path;

use egui_kittest::kittest::Queryable;
use highlighter_gui::app::AppState;
use highlighter_gui::cli::Options;
use highlighter_gui::data::Workspace;
use highlighter_gui::i18n::Language;
use highlighter_gui::theme::ThemeMode;

fn options(theme: ThemeMode) -> Options {
    Options {
        demo: true,
        theme: Some(theme),
        route: Some("history".to_owned()),
        lang: Some(Language::ZhCn),
        ..Default::default()
    }
}

fn harness(theme: ThemeMode) -> egui_kittest::Harness<'static, AppState> {
    egui_kittest::Harness::builder()
        .with_size(egui::vec2(1120.0, 760.0))
        .with_pixels_per_point(1.0)
        .wgpu()
        .build_eframe(|cc| AppState::new(Workspace::demo(), options(theme), cc))
}

fn render_history(theme: ThemeMode, name: &str) {
    let mut harness = harness(theme);
    harness.run();

    assert!(
        harness.query_all_by_label_contains("截图历史").count() >= 2,
        "the sidebar, titlebar and page heading should all expose 截图历史"
    );
    assert!(
        harness
            .query_by_label("搜索、筛选和批量管理截图。")
            .is_some(),
        "the page header description is missing"
    );

    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    assert_eq!(image.width(), 1120);
    assert_eq!(image.height(), 760);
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
fn history_light_renders() {
    render_history(ThemeMode::Light, "history-light");
}

#[test]
fn history_dark_renders() {
    render_history(ThemeMode::Dark, "history-dark");
}

#[test]
fn delete_action_reports_an_offline_bridge() {
    let mut harness = harness(ThemeMode::Light);
    harness.run();
    {
        let delete = harness
            .get_all_by_label("删除")
            .next()
            .expect("a per-card delete action");
        delete.click();
    }
    // The toast keeps requesting a repaint, so a single event-draining step is
    // enough here; `run()` would keep chasing the 100ms toast repaint.
    harness.step();
    harness.step();
    assert!(
        harness.query_all_by_label_contains("未连接").count() >= 1,
        "deleting without a bridge must surface the offline error instead of pretending to delete"
    );
}
