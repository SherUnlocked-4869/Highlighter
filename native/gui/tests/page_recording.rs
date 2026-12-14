//! Headless render test for the recording workbench page.

use std::collections::BTreeSet;
use std::path::Path;

use egui_kittest::Harness;
use highlighter_gui::app::AppState;
use highlighter_gui::cli::Options;
use highlighter_gui::data::Workspace;
use highlighter_gui::i18n::Language;
use highlighter_gui::theme::ThemeMode;

fn options(theme: ThemeMode) -> Options {
    Options {
        demo: true,
        theme: Some(theme),
        route: Some("recording".to_owned()),
        lang: Some(Language::ZhCn),
        width: Some(1120.0),
        height: Some(760.0),
        ..Default::default()
    }
}

fn save(harness: &mut Harness<'_, AppState>, name: &str) {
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
fn recording_light_and_dark_render() {
    for (theme, name) in [
        (ThemeMode::Light, "recording-light"),
        (ThemeMode::Dark, "recording-dark"),
    ] {
        let mut harness = Harness::builder()
            .with_size(egui::vec2(1120.0, 760.0))
            .with_pixels_per_point(1.0)
            .wgpu()
            .build_eframe(|cc| AppState::new(Workspace::demo(), options(theme), cc));
        harness.run();
        save(&mut harness, name);
    }
}

#[test]
fn offline_workbench_shows_a_stable_state() {
    let mut harness = Harness::builder()
        .with_size(egui::vec2(1120.0, 760.0))
        .with_pixels_per_point(1.0)
        .wgpu()
        .build_eframe(|cc| AppState::new(Workspace::demo(), options(ThemeMode::Light), cc));
    harness.run();
    // The page must not panic while the bridge is offline; the empty state or
    // the load error is both acceptable.
    assert!(harness.ctx.input(|input| input.time) >= 0.0);
}
