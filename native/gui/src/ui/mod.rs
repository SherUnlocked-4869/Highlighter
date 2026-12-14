//! Shell, shared widgets and the ported pages.

pub mod images;
pub mod pages;
pub mod route;
pub mod shell;
pub mod widgets;

use crate::i18n::Language;
use crate::icons::IconCache;
use crate::theme::{Palette, ThemeMode};

pub use route::Route;

/// A side effect a page asks the shell to perform after it has finished
/// drawing. Keeping actions explicit avoids pages mutating the window while the
/// panels are still borrowing it.
#[derive(Clone, Debug)]
pub enum AppAction {
    Toast(String),
    Navigate(Route),
    Preview(String),
    SetThemeMode(ThemeMode),
    SetLanguage(Language),
    SetRadius(f32),
    SetAccent(String),
}

pub struct PageCtx<'a> {
    pub palette: &'a Palette,
    pub lang: Language,
    pub theme_mode: ThemeMode,
    pub radius: f32,
    pub icons: &'a mut IconCache,
    pub images: &'a mut images::ImageCache,
    pub actions: Vec<AppAction>,
}

impl PageCtx<'_> {
    pub fn toast(&mut self, message: impl Into<String>) {
        self.actions.push(AppAction::Toast(message.into()));
    }

    pub fn navigate(&mut self, route: Route) {
        self.actions.push(AppAction::Navigate(route));
    }

    pub fn preview(&mut self, path: impl Into<String>) {
        self.actions.push(AppAction::Preview(path.into()));
    }

    pub fn primary_text(&self) -> egui::Color32 {
        self.palette.primary_text
    }
}
