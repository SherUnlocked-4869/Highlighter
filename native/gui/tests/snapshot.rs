//! Headless visual smoke tests.
//!
//! These use egui_kittest's wgpu renderer so the window can be drawn without a
//! visible desktop. The PNGs are written under `target/screenshots`; they are
//! evidence, not golden images (hosted GPUs differ), so the assertions check
//! that each page rendered real content instead of pinning pixels.

use egui_kittest::kittest::Queryable;
use highlighter_gui::app::AppState;
use highlighter_gui::cli::Options;
use highlighter_gui::data::Workspace;
use highlighter_gui::theme::ThemeMode;

fn options(theme: ThemeMode, route: &str) -> Options {
    Options {
        demo: true,
        theme: Some(theme),
        route: Some(route.to_owned()),
        lang: Some(highlighter_gui::i18n::Language::ZhCn),
        width: Some(1120.0),
        height: Some(760.0),
        ..Default::default()
    }
}

fn render_page(theme: ThemeMode, route: &str, name: &str) {
    let mut harness = egui_kittest::Harness::builder()
        .with_size(egui::vec2(1120.0, 760.0))
        .with_pixels_per_point(1.0)
        .wgpu()
        .build_eframe(|cc| AppState::new(Workspace::demo(), options(theme, route), cc));
    harness.run();
    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    assert_eq!(image.width(), 1120);
    assert_eq!(image.height(), 760);
    let distinct = image
        .pixels()
        .map(|pixel| (pixel[0] as u32) << 16 | (pixel[1] as u32) << 8 | pixel[2] as u32)
        .collect::<std::collections::BTreeSet<_>>();
    assert!(
        distinct.len() > 40,
        "{name} rendered too few colours ({}); the window is probably blank",
        distinct.len()
    );
    let directory = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join("screenshots");
    std::fs::create_dir_all(&directory).unwrap();
    image.save(directory.join(format!("{name}.png"))).unwrap();
}

#[test]
fn home_light_renders() {
    render_page(ThemeMode::Light, "home", "home-light");
}

#[test]
fn home_dark_renders() {
    render_page(ThemeMode::Dark, "home", "home-dark");
}

#[test]
fn about_renders_in_both_themes() {
    render_page(ThemeMode::Light, "about", "about-light");
    render_page(ThemeMode::Dark, "about", "about-dark");
}

#[test]
fn sidebar_footer_is_visible() {
    let mut harness = egui_kittest::Harness::builder()
        .with_size(egui::vec2(1120.0, 760.0))
        .with_pixels_per_point(1.0)
        .wgpu()
        .build_eframe(|cc| AppState::new(Workspace::demo(), options(ThemeMode::Light, "home"), cc));
    harness.run();
    let about = harness.get_by_label("关于").rect();
    assert!(about.bottom() <= 760.0, "About row is clipped: {about:?}");
    assert!(about.top() >= 700.0, "About row drifted: {about:?}");
}
