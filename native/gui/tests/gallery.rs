//! Generate the committed evidence gallery.
//!
//! This is intentionally ignored by the normal test gate (it writes PNGs), so
//! the fast suite stays fast. Refresh the docs gallery with:
//!
//! ```text
//! cargo test --manifest-path native/gui/Cargo.toml --test gallery -- --ignored
//! ```

use egui_kittest::Harness;
use highlighter_gui::app::AppState;
use highlighter_gui::cli::Options;
use highlighter_gui::data::Workspace;
use highlighter_gui::i18n::Language;
use highlighter_gui::theme::ThemeMode;
use highlighter_gui::ui::pages::home::HomeTab;

fn capture(route: &str, theme: ThemeMode, name: &str, setup: impl FnOnce(&mut AppState)) {
    let route = route.to_owned();
    let mut harness = Harness::builder()
        .with_size(egui::vec2(1120.0, 760.0))
        .with_pixels_per_point(1.0)
        .wgpu()
        .build_eframe(|cc| {
            let mut app = AppState::new(
                Workspace::demo(),
                Options {
                    demo: true,
                    theme: Some(theme),
                    route: Some(route),
                    lang: Some(Language::ZhCn),
                    width: Some(1120.0),
                    height: Some(760.0),
                    ..Default::default()
                },
                cc,
            );
            setup(&mut app);
            app
        });
    harness.run();
    let image = harness.render().expect("gallery render");
    let directory = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join("screenshots");
    std::fs::create_dir_all(&directory).unwrap();
    image.save(directory.join(format!("{name}.png"))).unwrap();
}

#[test]
#[ignore = "writes the documentation screenshot gallery"]
fn refresh_gallery() {
    for (theme, suffix) in [(ThemeMode::Light, "light"), (ThemeMode::Dark, "dark")] {
        capture("home", theme, &format!("gallery-home-{suffix}"), |_| {});
        capture(
            "home",
            theme,
            &format!("gallery-home-shortcuts-{suffix}"),
            |app| app.home.tab = HomeTab::Shortcuts,
        );
        capture(
            "history",
            theme,
            &format!("gallery-history-{suffix}"),
            |_| {},
        );
        capture("usage", theme, &format!("gallery-usage-{suffix}"), |_| {});
        capture(
            "settings-general",
            theme,
            &format!("gallery-settings-{suffix}"),
            |_| {},
        );
        capture(
            "clipboard-history",
            theme,
            &format!("gallery-clipboard-{suffix}"),
            |_| {},
        );
        capture("about", theme, &format!("gallery-about-{suffix}"), |_| {});
        capture(
            "settings-function",
            theme,
            &format!("gallery-placeholder-{suffix}"),
            |_| {},
        );
    }
}
