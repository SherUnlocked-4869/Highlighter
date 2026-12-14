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
    let viewport = egui::ViewportBuilder::default()
        .with_title("Highlighter")
        .with_app_id("highlighter-gui")
        .with_inner_size(options.window_size())
        .with_min_inner_size([880.0, 620.0])
        .with_decorations(false)
        .with_resizable(true);

    let native_options = eframe::NativeOptions {
        viewport,
        ..Default::default()
    };

    eframe::run_native(
        "Highlighter",
        native_options,
        Box::new(move |cc| Ok(Box::new(AppState::new(workspace, options, cc)))),
    )
}
