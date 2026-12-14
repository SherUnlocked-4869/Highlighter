//! Command line used by the GUI host and by the screenshot/test harness.

use std::path::PathBuf;

use crate::i18n::Language;
use crate::theme::ThemeMode;

#[derive(Clone, Debug, Default)]
pub struct Options {
    pub data_root: Option<PathBuf>,
    /// Path to the Electron-issued bridge locator (`gui-bridge.json`).
    pub bridge: Option<PathBuf>,
    pub demo: bool,
    pub readonly: bool,
    /// Hide the main window on close instead of exiting; Electron keeps the tray
    /// (and the bridge) alive, and a later `window.open` event restores it.
    pub hide_on_close: bool,
    /// Electron PID. Accepted now so the host can supervise the child; the
    /// native side uses the bridge quit event for a clean shutdown.
    pub parent_pid: Option<u32>,
    /// Auxiliary native window kind (clipboard, search, recognition, ...).
    pub window: Option<String>,
    /// Optional JSON payload prepared by the Electron host for an aux window.
    pub payload: Option<PathBuf>,
    pub theme: Option<ThemeMode>,
    pub route: Option<String>,
    pub lang: Option<Language>,
    pub width: Option<f32>,
    pub height: Option<f32>,
    pub smoke: bool,
    pub help: bool,
}

impl Options {
    pub fn parse(args: impl Iterator<Item = String>) -> Result<Self, String> {
        let mut options = Self::default();
        let mut args = args.peekable();
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "--help" | "-h" => options.help = true,
                "--demo" => options.demo = true,
                "--smoke" => options.smoke = true,
                "--readonly" | "--read-only" => options.readonly = true,
                "--hide-on-close" => options.hide_on_close = true,
                "--bridge" => {
                    let value = args.next().ok_or("--bridge needs a locator path")?;
                    options.bridge = Some(PathBuf::from(value));
                }
                "--parent-pid" => {
                    let value = args.next().ok_or("--parent-pid needs a number")?;
                    options.parent_pid = Some(value.parse().map_err(|_| "invalid --parent-pid")?);
                }
                "--window" => {
                    options.window = Some(args.next().ok_or("--window needs a kind")?);
                }
                "--payload" => {
                    options.payload = Some(PathBuf::from(
                        args.next().ok_or("--payload needs a JSON path")?,
                    ));
                }
                "--data-root" => {
                    let value = args.next().ok_or("--data-root needs a path")?;
                    options.data_root = Some(PathBuf::from(value));
                }
                "--theme" => {
                    let value = args.next().ok_or("--theme needs light|dark|auto")?;
                    options.theme = Some(
                        ThemeMode::parse(&value)
                            .ok_or_else(|| format!("unknown theme: {value}"))?,
                    );
                }
                "--route" => {
                    options.route = Some(args.next().ok_or("--route needs a route name")?);
                }
                "--lang" | "--language" => {
                    let value = args.next().ok_or("--lang needs a language code")?;
                    options.lang = Some(
                        Language::parse(&value)
                            .ok_or_else(|| format!("unknown language: {value}"))?,
                    );
                }
                "--size" => {
                    let value = args.next().ok_or("--size needs WIDTHxHEIGHT")?;
                    let (width, height) = value
                        .split_once('x')
                        .ok_or_else(|| format!("invalid --size: {value}"))?;
                    options.width = Some(width.parse().map_err(|_| "invalid --size width")?);
                    options.height = Some(height.parse().map_err(|_| "invalid --size height")?);
                }
                "--width" => {
                    options.width = Some(
                        args.next()
                            .ok_or("--width needs a number")?
                            .parse()
                            .map_err(|_| "invalid --width")?,
                    );
                }
                "--height" => {
                    options.height = Some(
                        args.next()
                            .ok_or("--height needs a number")?
                            .parse()
                            .map_err(|_| "invalid --height")?,
                    );
                }
                other => {
                    return Err(format!(
                        "unknown argument: {other}\n\n{}",
                        Self::help_text()
                    ));
                }
            }
        }
        Ok(options)
    }

    pub fn window_size(&self) -> [f32; 2] {
        [self.width.unwrap_or(1120.0), self.height.unwrap_or(760.0)]
    }

    pub fn help_text() -> &'static str {
        "Highlighter native GUI (Rust + egui)\n\n\
         Usage: highlighter-gui [options]\n\n\
         Options:\n\
           --data-root <path>   Use a specific Highlighter data root\n\
           --bridge <path>      Electron bridge locator (gui-bridge.json)\n\
           --demo               Use deterministic demo data (no user data)\n\
           --smoke              Open a hidden window for ~60 frames, then exit\n\
           --hide-on-close      Hide instead of exiting (Electron tray owns quit)\n\
           --window <kind>      Run one auxiliary native window (clipboard, ...)\n\
           --payload <path>     JSON payload prepared by the Electron host\n\
           --readonly           Never write settings back\n\
           --theme <mode>       light | dark | auto\n\
           --route <name>       Initial page (home, history, usage, ...)\n\
           --lang <code>        zh-CN | zh-TW | en-US\n\
           --size <WxH>         Initial window size, e.g. 1120x760\n\
           -h, --help           Print this help"
    }
}
