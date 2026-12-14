#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use highlighter_gui::app::AppState;
use highlighter_gui::cli::Options;
use highlighter_gui::data::Workspace;

fn main() -> eframe::Result<()> {
    let options = match Options::parse(std::env::args().skip(1)) {
        Ok(options) => options,
        Err(message) => {
            eprintln!("{message}");
            std::process::exit(2);
        }
    };

    if options.help {
        println!("{}", Options::help_text());
        return Ok(());
    }

    let workspace = Workspace::load(&options);
    let mut viewport = egui::ViewportBuilder::default()
        .with_title("Highlighter")
        .with_app_id("highlighter-gui")
        .with_inner_size(options.window_size())
        .with_min_inner_size([880.0, 620.0])
        .with_decorations(false)
        .with_resizable(true);

    // A hidden lifecycle smoke run: it exercises the real glow/winit/font
    // initialisation without taking over the user's single display.
    if options.smoke {
        viewport = viewport
            .with_visible(false)
            .with_position([-32000.0, -32000.0]);
    }

    let native_options = eframe::NativeOptions {
        viewport,
        ..Default::default()
    };

    if options.smoke {
        // A hidden winit window does not reliably receive redraws on Windows.
        // The watchdog makes the smoke run a startup/lifecycle check with a
        // hard upper bound instead of a way to inspect frames.
        std::thread::spawn(|| {
            std::thread::sleep(std::time::Duration::from_secs(2));
            std::process::exit(0);
        });
    }

    eframe::run_native(
        "Highlighter",
        native_options,
        Box::new(move |cc| Ok(Box::new(AppState::new(workspace, options, cc)))),
    )
}
