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
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let directory = root.join("target").join("screenshots");
    std::fs::create_dir_all(&directory).unwrap();
    image.save(directory.join(format!("{name}.png"))).unwrap();
    let docs = root
        .join("..")
        .join("..")
        .join("docs")
        .join("gui-rewrite")
        .join("screenshots");
    std::fs::create_dir_all(&docs).unwrap();
    image.save(docs.join(format!("{name}.png"))).unwrap();
}

#[test]
#[ignore = "writes the documentation screenshot gallery"]
fn refresh_gallery() {
    let routes = [
        ("home", "home"),
        ("translation", "translation"),
        ("chat", "chat"),
        ("history", "history"),
        ("recording", "recording"),
        ("device-battery", "device-battery"),
        ("selection-toolbar", "selection-toolbar"),
        ("local-search", "local-search"),
        ("clipboard-history", "clipboard"),
        ("usage", "usage"),
        ("settings-general", "settings-general"),
        ("settings-function", "settings-function"),
        ("models", "models"),
        ("settings-system", "settings-system"),
        ("about", "about"),
    ];
    for (theme, suffix) in [(ThemeMode::Light, "light"), (ThemeMode::Dark, "dark")] {
        for (route, name) in routes {
            capture(route, theme, &format!("{name}-{suffix}"), |_| {});
        }
        capture("home", theme, &format!("home-shortcuts-{suffix}"), |app| {
            app.home.tab = HomeTab::Shortcuts
        });
    }
}
