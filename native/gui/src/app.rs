//! The eframe application state: window chrome, theme lifecycle and routing.

use std::time::{Duration, Instant};

use egui::Color32;

use crate::cli::Options;
use crate::data::Workspace;
use crate::fonts;
use crate::i18n::Language;
use crate::icons::IconCache;
use crate::theme::{parse_hex_color, Theme, ThemeMode};
use crate::ui::images::ImageCache;
use crate::ui::{shell, AppAction, Route};

pub struct Toast {
    pub text: String,
    pub until: Instant,
}

pub struct AppState {
    pub workspace: Workspace,
    pub options: Options,
    pub route: Route,
    pub lang: Language,
    pub theme_mode: ThemeMode,
    pub theme: Theme,
    pub accent_hex: String,
    pub radius: f32,
    pub icons: IconCache,
    pub images: ImageCache,
    pub home: crate::ui::pages::home::HomeState,
    pub history: crate::ui::pages::history::HistoryState,
    pub usage: crate::ui::pages::usage::UsageState,
    pub settings_page: crate::ui::pages::settings::SettingsState,
    pub clipboard: crate::ui::pages::clipboard::ClipboardState,
    pub search: String,
    pub search_focus: bool,
    pub preview: Option<String>,
    pub toast: Option<Toast>,
    pub initialized: bool,
    pub frame_count: u64,
    pub hwnd: Option<isize>,
}

impl AppState {
    pub fn new(workspace: Workspace, options: Options, cc: &eframe::CreationContext<'_>) -> Self {
        // Install the system font stack before the first layout pass. egui
        // swaps font definitions at the end of a frame, and the display family
        // is referenced by the very first heading, so waiting until `update`
        // would leave that frame with an unbound family.
        fonts::install(&cc.egui_ctx);
        let lang = options
            .lang
            .unwrap_or_else(|| Language::from_setting(&workspace.settings.language));
        let theme_mode = options
            .theme
            .unwrap_or_else(|| ThemeMode::from_setting(&workspace.settings.theme));
        let accent_hex = if workspace.settings.main_color.trim().is_empty() {
            "#c2410c".to_owned()
        } else {
            workspace.settings.main_color.clone()
        };
        let accent = parse_hex_color(&accent_hex).unwrap_or(Color32::from_rgb(0xc2, 0x41, 0x0c));
        let radius = workspace.settings.radius();
        let mode = Theme::resolve_mode(theme_mode, &cc.egui_ctx);
        let hwnd = crate::windows::attach(cc);
        crate::windows::set_dark_mode(hwnd, mode == crate::theme::Mode::Dark);
        let route = options
            .route
            .as_deref()
            .and_then(Route::parse)
            .unwrap_or(Route::Home);
        Self {
            workspace,
            options,
            route,
            lang,
            theme_mode,
            theme: Theme::new(mode, accent, radius),
            accent_hex,
            radius,
            icons: IconCache::default(),
            images: ImageCache::default(),
            home: crate::ui::pages::home::HomeState::default(),
            history: crate::ui::pages::history::HistoryState::default(),
            usage: crate::ui::pages::usage::UsageState::default(),
            settings_page: crate::ui::pages::settings::SettingsState::default(),
            clipboard: crate::ui::pages::clipboard::ClipboardState::default(),
            search: String::new(),
            search_focus: false,
            preview: None,
            toast: None,
            initialized: true,
            frame_count: 0,
            hwnd,
        }
    }

    pub fn toast(&mut self, text: impl Into<String>) {
        self.toast = Some(Toast {
            text: text.into(),
            until: Instant::now() + Duration::from_millis(2800),
        });
    }

    pub fn apply_action(&mut self, ctx: &egui::Context, action: AppAction) {
        match action {
            AppAction::Toast(text) => self.toast(text),
            AppAction::Navigate(route) => {
                self.route = route;
                self.search.clear();
            }
            AppAction::Preview(path) => self.preview = Some(path),
            AppAction::SetThemeMode(mode) => {
                self.theme_mode = mode;
                self.rebuild_theme(ctx);
            }
            AppAction::SetLanguage(lang) => {
                self.lang = lang;
                self.workspace.settings.language = lang.code().to_owned();
            }
            AppAction::SetRadius(radius) => {
                self.radius = radius.clamp(6.0, 16.0);
                self.workspace.settings.border_radius = self.radius;
                self.rebuild_theme(ctx);
            }
            AppAction::SetAccent(hex) => {
                if let Some(color) = parse_hex_color(&hex) {
                    self.accent_hex = hex.clone();
                    self.workspace.settings.main_color = hex;
                    self.theme = Theme::new(self.theme.mode, color, self.radius);
                }
            }
        }
    }

    fn rebuild_theme(&mut self, ctx: &egui::Context) {
        let mode = Theme::resolve_mode(self.theme_mode, ctx);
        let accent =
            parse_hex_color(&self.accent_hex).unwrap_or(Color32::from_rgb(0xc2, 0x41, 0x0c));
        self.theme = Theme::new(mode, accent, self.radius);
    }
}

impl eframe::App for AppState {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        let _ = self.initialized;
        self.frame_count = self.frame_count.wrapping_add(1);
        let mode = Theme::resolve_mode(self.theme_mode, ctx);
        if mode != self.theme.mode {
            self.theme = Theme::new(mode, self.theme.accent, self.radius);
            crate::windows::set_dark_mode(self.hwnd, mode == crate::theme::Mode::Dark);
        }
        self.theme.apply(ctx);
        shell::render(ctx, self);

        if self.options.smoke {
            ctx.request_repaint();
            if self.frame_count >= 60 {
                ctx.send_viewport_cmd(egui::ViewportCommand::Close);
            }
        }

        if let Some(toast) = &self.toast {
            if Instant::now() >= toast.until {
                self.toast = None;
            } else {
                ctx.request_repaint_after(Duration::from_millis(100));
            }
        }
    }
}
