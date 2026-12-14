//! The eframe application state: window chrome, theme lifecycle, routing and
//! the Electron bridge.

use std::time::{Duration, Instant};

use egui::{Color32, ViewportCommand};
use serde_json::{json, Value};

use crate::bridge::{Bridge, Reply};
use crate::cli::Options;
use crate::data::Workspace;
use crate::fonts;
use crate::i18n::Language;
use crate::icons::IconCache;
use crate::theme::{parse_hex_color, Theme, ThemeMode};
use crate::ui::images::ImageCache;
use crate::ui::{shell, AppAction, Route};

const SETTINGS_DEBOUNCE: Duration = Duration::from_millis(250);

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
    pub translation: crate::ui::pages::translation::TranslationState,
    pub chat: crate::ui::pages::chat::ChatState,
    pub device_battery: crate::ui::pages::device_battery::DeviceBatteryState,
    pub recording: crate::ui::pages::recording::RecordingState,
    pub selection_toolbar: crate::ui::pages::selection_toolbar::SelectionToolbarState,
    pub local_search: crate::ui::pages::local_search::LocalSearchState,
    pub function_settings: crate::ui::pages::function_settings::FunctionSettingsState,
    pub models: crate::ui::pages::models::ModelsState,
    pub system_settings: crate::ui::pages::system_settings::SystemSettingsState,
    pub search: String,
    pub search_focus: bool,
    pub preview: Option<String>,
    pub toast: Option<Toast>,
    pub initialized: bool,
    pub frame_count: u64,
    pub hwnd: Option<isize>,
    /// Loopback RPC to the Electron main process (single writer).
    pub bridge: Bridge,
    /// Settings patches are debounced so dragging the radius slider does not
    /// write config.json once per frame.
    pending_settings: serde_json::Map<String, Value>,
    settings_deadline: Option<Instant>,
    settings_request: Option<u64>,
    /// Requests whose only failure handling is a toast (open directory, copy...).
    pending_toasts: Vec<u64>,
    quitting: bool,
    hide_on_close: bool,
    last_route: Route,
    window_visible: bool,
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
        let bridge = if options.demo {
            Bridge::offline()
        } else {
            Bridge::discover(&options)
        };
        bridge.attach_context(&cc.egui_ctx);
        let hide_on_close = options.hide_on_close;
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
            translation: crate::ui::pages::translation::TranslationState::default(),
            chat: crate::ui::pages::chat::ChatState::default(),
            device_battery: crate::ui::pages::device_battery::DeviceBatteryState::default(),
            recording: crate::ui::pages::recording::RecordingState::default(),
            selection_toolbar: crate::ui::pages::selection_toolbar::SelectionToolbarState::default(
            ),
            local_search: crate::ui::pages::local_search::LocalSearchState::default(),
            function_settings: crate::ui::pages::function_settings::FunctionSettingsState::default(
            ),
            models: crate::ui::pages::models::ModelsState::default(),
            system_settings: crate::ui::pages::system_settings::SystemSettingsState::default(),
            search: String::new(),
            search_focus: false,
            preview: None,
            toast: None,
            initialized: true,
            frame_count: 0,
            hwnd,
            bridge,
            pending_settings: serde_json::Map::new(),
            settings_deadline: None,
            settings_request: None,
            pending_toasts: Vec::new(),
            quitting: false,
            hide_on_close,
            last_route: route,
            window_visible: true,
        }
    }

    pub fn new_with_defaults(workspace: Workspace, options: Options, ctx: &egui::Context) -> Self {
        // Test/diagnostic constructor: no eframe CreationContext, no DWM handle.
        fonts::install(ctx);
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
        let mode = Theme::resolve_mode(theme_mode, ctx);
        let route = options
            .route
            .as_deref()
            .and_then(Route::parse)
            .unwrap_or(Route::Home);
        Self {
            workspace,
            route,
            lang,
            theme_mode,
            theme: Theme::new(mode, accent, radius),
            accent_hex,
            radius,
            icons: IconCache::default(),
            images: ImageCache::default(),
            home: Default::default(),
            history: Default::default(),
            usage: Default::default(),
            settings_page: Default::default(),
            clipboard: Default::default(),
            translation: Default::default(),
            chat: Default::default(),
            device_battery: Default::default(),
            recording: Default::default(),
            selection_toolbar: Default::default(),
            local_search: Default::default(),
            function_settings: Default::default(),
            models: Default::default(),
            system_settings: Default::default(),
            search: String::new(),
            search_focus: false,
            preview: None,
            toast: None,
            initialized: true,
            frame_count: 0,
            hwnd: None,
            bridge: {
                let bridge = Bridge::offline();
                bridge.attach_context(ctx);
                bridge
            },
            pending_settings: serde_json::Map::new(),
            settings_deadline: None,
            settings_request: None,
            pending_toasts: Vec::new(),
            quitting: false,
            hide_on_close: false,
            last_route: route,
            window_visible: true,
            options,
        }
    }

    pub fn toast(&mut self, text: impl Into<String>) {
        self.toast = Some(Toast {
            text: text.into(),
            until: Instant::now() + Duration::from_millis(3200),
        });
    }

    /// Send a fire-and-forget bridge call whose failure is shown as a toast.
    pub fn call_with_toast(&mut self, method: &str, params: Value) {
        let id = self.bridge.call(method, params);
        self.pending_toasts.push(id);
    }

    /// Queue a persisted settings patch. Repeated calls inside the debounce
    /// window are merged into one `settings.update`.
    pub fn queue_settings(&mut self, patch: Value) {
        // Demo/read-only runs have no bridge endpoint; keep the in-process
        // preview (theme, language, radius) without pretending to persist it.
        if self.bridge.endpoint().is_none() {
            return;
        }
        if let Value::Object(map) = patch {
            for (key, value) in map {
                match (self.pending_settings.get_mut(&key), value) {
                    (Some(Value::Object(current)), Value::Object(next)) => {
                        for (inner_key, inner_value) in next {
                            current.insert(inner_key, inner_value);
                        }
                    }
                    (_, value) => {
                        self.pending_settings.insert(key, value);
                    }
                }
            }
        }
        self.settings_deadline = Some(Instant::now() + SETTINGS_DEBOUNCE);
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
                self.workspace.settings.theme = theme_mode_value(mode).to_owned();
                self.queue_settings(json!({ "theme": theme_mode_value(mode) }));
                self.rebuild_theme(ctx);
            }
            AppAction::SetLanguage(lang) => {
                self.lang = lang;
                self.workspace.settings.language = lang.code().to_owned();
                self.queue_settings(json!({ "language": lang.code() }));
            }
            AppAction::SetRadius(radius) => {
                self.radius = radius.clamp(6.0, 16.0);
                self.workspace.settings.border_radius = self.radius;
                self.queue_settings(json!({ "borderRadius": self.radius }));
                self.rebuild_theme(ctx);
            }
            AppAction::SetAccent(hex) => {
                if let Some(color) = parse_hex_color(&hex) {
                    self.accent_hex = hex.clone();
                    self.workspace.settings.main_color = hex.clone();
                    self.queue_settings(json!({ "mainColor": hex }));
                    self.theme = Theme::new(self.theme.mode, color, self.radius);
                }
            }
            AppAction::SaveSettings(patch) => self.queue_settings(patch),
        }
    }

    fn rebuild_theme(&mut self, ctx: &egui::Context) {
        let mode = Theme::resolve_mode(self.theme_mode, ctx);
        let accent =
            parse_hex_color(&self.accent_hex).unwrap_or(Color32::from_rgb(0xc2, 0x41, 0x0c));
        self.theme = Theme::new(mode, accent, self.radius);
    }

    /// Close requested by the titlebar or the viewport. In native-entry mode the
    /// main window hides into the Electron tray instead of ending the process.
    pub fn request_close(&mut self, ctx: &egui::Context) {
        if self.hide_on_close && !self.quitting {
            ctx.send_viewport_cmd(ViewportCommand::Visible(false));
            self.window_visible = false;
        } else {
            ctx.send_viewport_cmd(ViewportCommand::Close);
        }
    }

    fn show_window(&mut self, ctx: &egui::Context) {
        ctx.send_viewport_cmd(ViewportCommand::Visible(true));
        ctx.send_viewport_cmd(ViewportCommand::Minimized(false));
        ctx.send_viewport_cmd(ViewportCommand::Focus);
        self.window_visible = true;
    }

    fn handle_bridge_events(&mut self, ctx: &egui::Context) {
        for event in self.bridge.drain_events() {
            match event.kind.as_str() {
                "window.open" => {
                    let route = event
                        .payload
                        .get("route")
                        .and_then(Value::as_str)
                        .and_then(Route::parse);
                    if let Some(route) = route {
                        self.route = route;
                    }
                    self.show_window(ctx);
                }
                "window.focus" => {
                    if let Some(route) = event
                        .payload
                        .get("route")
                        .and_then(Value::as_str)
                        .and_then(Route::parse)
                    {
                        self.route = route;
                    }
                    self.show_window(ctx);
                }
                "window.hide" => {
                    ctx.send_viewport_cmd(ViewportCommand::Visible(false));
                    self.window_visible = false;
                }
                "window.toggle" => {
                    if self.window_visible {
                        ctx.send_viewport_cmd(ViewportCommand::Visible(false));
                        self.window_visible = false;
                    } else {
                        self.show_window(ctx);
                    }
                }
                "window.quit" => {
                    self.quitting = true;
                    ctx.send_viewport_cmd(ViewportCommand::Close);
                }
                _ => {}
            }
        }
    }

    fn flush_settings(&mut self, ctx: &egui::Context) {
        if let Some(deadline) = self.settings_deadline {
            if Instant::now() >= deadline {
                self.settings_deadline = None;
                if !self.pending_settings.is_empty() && self.settings_request.is_none() {
                    let patch = Value::Object(std::mem::take(&mut self.pending_settings));
                    self.settings_request = Some(
                        self.bridge
                            .call("settings.update", json!({ "patch": patch })),
                    );
                }
            } else {
                ctx.request_repaint_after(Duration::from_millis(40));
            }
        }
        if let Some(id) = self.settings_request {
            match self.bridge.take(id) {
                Some(Reply::Ok(_)) => {
                    self.settings_request = None;
                }
                Some(Reply::Err(message)) => {
                    self.toast(message);
                    self.settings_request = None;
                }
                None => ctx.request_repaint_after(Duration::from_millis(40)),
            }
        }
    }

    fn poll_toast_requests(&mut self, ctx: &egui::Context) {
        let mut remaining = Vec::new();
        for id in std::mem::take(&mut self.pending_toasts) {
            match self.bridge.take(id) {
                Some(Reply::Ok(_)) => {}
                Some(Reply::Err(message)) => self.toast(message),
                None => {
                    remaining.push(id);
                    ctx.request_repaint_after(Duration::from_millis(50));
                }
            }
        }
        self.pending_toasts = remaining;
    }

    fn reload_workspace(&mut self, ctx: &egui::Context) {
        let Some(root) = self.workspace.data_root.clone() else {
            return;
        };
        let previous_route = self.route;
        let previous_lang = self.lang;
        let previous_mode = self.theme_mode;
        let next = Workspace::load_root(&root, &self.options);
        // A save that is still in flight may briefly expose older settings; keep
        // the user's explicit CLI overrides authoritative.
        let settings = next.settings.clone();
        self.workspace = next;
        if self.options.lang.is_none() {
            self.lang = Language::from_setting(&settings.language);
        } else {
            self.lang = previous_lang;
        }
        if self.options.theme.is_none() {
            self.theme_mode = ThemeMode::from_setting(&settings.theme);
        } else {
            self.theme_mode = previous_mode;
        }
        if settings.main_color.trim().is_empty() {
            self.accent_hex = "#c2410c".to_owned();
        } else {
            self.accent_hex = settings.main_color.clone();
        }
        self.radius = settings.radius();
        self.route = previous_route;
        self.rebuild_theme(ctx);
        crate::windows::set_dark_mode(self.hwnd, self.theme.mode == crate::theme::Mode::Dark);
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

        if ctx.input(|input| input.viewport().close_requested())
            && self.hide_on_close
            && !self.quitting
        {
            ctx.send_viewport_cmd(ViewportCommand::CancelClose);
            ctx.send_viewport_cmd(ViewportCommand::Visible(false));
            self.window_visible = false;
        }

        self.handle_bridge_events(ctx);
        self.flush_settings(ctx);
        self.poll_toast_requests(ctx);
        if self.bridge.take_changed() {
            self.reload_workspace(ctx);
        }
        if self.bridge.pending() {
            ctx.request_repaint_after(Duration::from_millis(50));
        }

        shell::render(ctx, self);

        if self.route != self.last_route {
            if self.bridge.endpoint().is_some() && self.last_route == Route::DeviceBattery {
                self.call_with_toast("device-battery.set-active", json!({ "active": false }));
            }
            if self.bridge.endpoint().is_some() && self.route == Route::DeviceBattery {
                self.call_with_toast("device-battery.set-active", json!({ "active": true }));
            }
            self.last_route = self.route;
        }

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

fn theme_mode_value(mode: ThemeMode) -> &'static str {
    match mode {
        ThemeMode::Auto => "system",
        ThemeMode::Light => "light",
        ThemeMode::Dark => "dark",
    }
}
