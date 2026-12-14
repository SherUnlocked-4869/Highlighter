//! Command line used by the GUI host and by the screenshot/test harness.

use std::path::PathBuf;

use crate::i18n::Language;
use crate::theme::ThemeMode;

#[derive(Clone, Debug)]
pub struct Options {
    pub data_root: Option<PathBuf>,
    pub demo: bool,
    pub readonly: bool,
    pub theme: Option<ThemeMode>,
    pub route: Option<String>,
    pub lang: Option<Language>,
    pub width: Option<f32>,
    pub height: Option<f32>,
    pub help: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            data_root: None,
            demo: false,
            readonly: false,
            theme: None,
            route: None,
            lang: None,
            width: None,
            height: None,
            help: false,
        }
    }
}

impl Options {
    pub fn parse(args: impl Iterator<Item = String>) -> Result<Self, String> {
        let mut options = Self::default();
        let mut args = args.peekable();
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "--help" | "-h" => options.help = true,
                "--demo" => options.demo = true,
                "--readonly" | "--read-only" => options.readonly = true,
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
           --demo               Use deterministic demo data (no user data)\n\
           --readonly           Never write settings back (default for now)\n\
           --theme <mode>       light | dark | auto\n\
           --route <name>       Initial page (home, history, usage, ...)\n\
           --lang <code>        zh-CN | zh-TW | en-US\n\
           --size <WxH>         Initial window size, e.g. 1120x760\n\
           -h, --help           Print this help"
    }
}
