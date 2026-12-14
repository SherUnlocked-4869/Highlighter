//! Headless render checks for the usage page.
//!
//! The screenshots are evidence, not golden images: the assertions only require
//! that the page painted real content, that the key copy is reachable through the
//! accessibility tree and that the empty state is explicit.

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
        route: Some("usage".to_owned()),
        lang: Some(Language::ZhCn),
        width: Some(1120.0),
        height: Some(760.0),
        ..Default::default()
    }
}

fn build(theme: ThemeMode, workspace: Workspace) -> egui_kittest::Harness<'static, AppState> {
    build_sized(theme, workspace, 1120, 760)
}

fn build_sized(
    theme: ThemeMode,
    workspace: Workspace,
    width: u32,
    height: u32,
) -> egui_kittest::Harness<'static, AppState> {
    egui_kittest::Harness::builder()
        .with_size(egui::vec2(width as f32, height as f32))
        .with_pixels_per_point(1.0)
        .wgpu()
        .build_eframe(move |cc| AppState::new(workspace, options(theme), cc))
}

fn screenshot_directory() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join("screenshots")
}

fn save(image: &image::RgbaImage, name: &str) {
    let directory = screenshot_directory();
    std::fs::create_dir_all(&directory).unwrap();
    image.save(directory.join(format!("{name}.png"))).unwrap();
}

fn distinct_colours(image: &image::RgbaImage) -> usize {
    image
        .pixels()
        .map(|pixel| (u32::from(pixel[0]) << 16) | (u32::from(pixel[1]) << 8) | u32::from(pixel[2]))
        .collect::<std::collections::BTreeSet<_>>()
        .len()
}

fn render_demo(theme: ThemeMode, name: &str) {
    let mut harness = build(theme, Workspace::demo());
    harness.run();

    assert!(
        harness.query_all_by_label("用量").count() >= 1,
        "the usage page title should be reachable"
    );
    let heatmap = harness
        .query_by_label("活跃热力图")
        .expect("the activity heatmap card should render");
    assert!(heatmap.rect().width() > 0.0);
    assert!(harness.query_by_label("使用趋势").is_some());
    assert!(harness.query_all_by_label("TOKEN 总数").count() >= 1);

    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    assert_eq!(image.width(), 1120);
    assert_eq!(image.height(), 760);
    let colours = distinct_colours(&image);
    assert!(
        colours > 40,
        "{name} rendered too few colours ({colours}); the window is probably blank"
    );
    save(&image, name);
}

#[test]
fn usage_light_renders() {
    render_demo(ThemeMode::Light, "usage-light");
}

#[test]
fn usage_dark_renders() {
    render_demo(ThemeMode::Dark, "usage-dark");
}

/// Taller viewport used only as review evidence: the default 760px window
/// scrolls, so this shot shows the total card and the model ranking as well.
#[test]
fn usage_light_full_page_renders() {
    let mut harness = build_sized(ThemeMode::Light, Workspace::demo(), 1120, 1180);
    harness.run();
    let total = harness
        .query_by_label("TOKEN 总数")
        .expect("the token total card should render");
    assert!(total.rect().bottom() <= 1180.0);
    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    assert_eq!(image.width(), 1120);
    assert_eq!(image.height(), 1180);
    assert!(distinct_colours(&image) > 40);
    save(&image, "usage-light-full");
}

#[test]
fn usage_empty_state_renders() {
    let workspace = Workspace::load_root(
        Path::new("Z:/definitely/missing/highlighter"),
        &Options::default(),
    );
    let mut harness = build(ThemeMode::Light, workspace);
    harness.run();

    assert!(
        harness.query_by_label("暂无用量数据").is_some(),
        "the empty state headline should render"
    );
    assert!(
        harness.query_by_label("活跃热力图").is_none(),
        "the heatmap should stay hidden without usage data"
    );
    assert!(
        harness.query_all_by_label_contains("已检测 0/3").count() >= 1,
        "the coverage strip should still explain that no tool was detected"
    );

    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    assert_eq!(image.width(), 1120);
    assert_eq!(image.height(), 760);
    assert!(distinct_colours(&image) > 20);
    save(&image, "usage-empty");
}
