//! Layout-parity contracts.
//!
//! The native window must keep the WebView dimensions while the material and
//! type treatment change. These checks pin the metric constants and, through
//! kittest, verify the real rendered geometry of the shell.

use egui_kittest::kittest::Queryable;
use highlighter_gui::app::AppState;
use highlighter_gui::cli::Options;
use highlighter_gui::data::Workspace;
use highlighter_gui::theme::{
    BRAND_HEIGHT, DEFAULT_WINDOW_HEIGHT, DEFAULT_WINDOW_WIDTH, SIDEBAR_WIDTH, STATUS_RAIL_HEIGHT,
    TITLEBAR_HEIGHT,
};

fn harness() -> egui_kittest::Harness<'static, AppState> {
    egui_kittest::Harness::builder()
        .with_size(egui::vec2(DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT))
        .with_pixels_per_point(1.0)
        .wgpu()
        .build_eframe(|cc| {
            AppState::new(
                Workspace::demo(),
                Options {
                    demo: true,
                    route: Some("home".to_owned()),
                    lang: Some(highlighter_gui::i18n::Language::ZhCn),
                    ..Default::default()
                },
                cc,
            )
        })
}

#[test]
fn webview_metrics_are_pinned() {
    assert_eq!(SIDEBAR_WIDTH, 224.0);
    assert_eq!(BRAND_HEIGHT, 76.0);
    assert_eq!(TITLEBAR_HEIGHT, 48.0);
    assert_eq!(STATUS_RAIL_HEIGHT, 34.0);
    assert_eq!(DEFAULT_WINDOW_WIDTH, 1120.0);
    assert_eq!(DEFAULT_WINDOW_HEIGHT, 760.0);
    assert_eq!(highlighter_gui::theme::MIN_WINDOW_WIDTH, 880.0);
    assert_eq!(highlighter_gui::theme::MIN_WINDOW_HEIGHT, 620.0);
    assert_eq!(highlighter_gui::theme::CONTENT_MAX_WIDTH, 980.0);
    assert_eq!(highlighter_gui::theme::NAV_ROW_HEIGHT, 40.0);
    assert_eq!(highlighter_gui::theme::FORM_ROW_HEIGHT, 48.0);
}

#[test]
fn sidebar_stays_left_of_the_224px_rail() {
    let mut harness = harness();
    harness.run();
    for label in ["快捷功能", "截图历史", "用量", "通用", "关于"] {
        let rects: Vec<_> = harness
            .get_all_by_label(label)
            .map(|node| node.rect())
            .collect();
        let sidebar_hit = rects
            .iter()
            .find(|rect| rect.left() < SIDEBAR_WIDTH && rect.right() <= SIDEBAR_WIDTH);
        assert!(
            sidebar_hit.is_some(),
            "{label} missing from sidebar: {rects:?}"
        );
    }
}

#[test]
fn titlebar_and_status_rail_keep_their_rows() {
    let mut harness = harness();
    harness.run();
    let title = harness
        .get_all_by_label("快捷功能")
        .map(|node| node.rect())
        .find(|rect| rect.top() < TITLEBAR_HEIGHT && rect.left() > SIDEBAR_WIDTH)
        .expect("titlebar title");
    assert!(title.height() < TITLEBAR_HEIGHT);
    // The page heading sits below 48px titlebar + 34px status rail + padding.
    let heading = harness
        .get_all_by_label("快捷功能")
        .map(|node| node.rect())
        .find(|rect| rect.left() > SIDEBAR_WIDTH && rect.top() > TITLEBAR_HEIGHT)
        .expect("page heading");
    assert!(heading.top() >= TITLEBAR_HEIGHT + STATUS_RAIL_HEIGHT);
    let rail = harness.get_by_label("识别引擎").rect();
    assert!(rail.top() >= TITLEBAR_HEIGHT);
    assert!(rail.bottom() <= TITLEBAR_HEIGHT + STATUS_RAIL_HEIGHT);
}

#[test]
fn content_column_is_centered_inside_the_workspace() {
    let mut harness = harness();
    harness.run();
    let heading = harness
        .get_all_by_label("快捷功能")
        .map(|node| node.rect())
        .find(|rect| {
            rect.top() > TITLEBAR_HEIGHT + STATUS_RAIL_HEIGHT && rect.left() > SIDEBAR_WIDTH
        })
        .expect("page heading");
    let workspace_left = SIDEBAR_WIDTH;
    let workspace_width = DEFAULT_WINDOW_WIDTH - SIDEBAR_WIDTH;
    let expected_left = workspace_left + (workspace_width - 848.0) / 2.0;
    assert!(
        (heading.left() - expected_left).abs() <= 4.0,
        "content should start at {expected_left}, got {}",
        heading.left()
    );
}
