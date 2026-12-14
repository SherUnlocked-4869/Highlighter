//! 通用设置 (General settings): appearance, interface, startup/tray and modules.
//!
//! The page keeps the WebView section order and 48px form rhythm. Theme,
//! language, radius and accent apply immediately through [`AppAction`]; every
//! other field is a local draft and says so in a toast, because the Electron
//! main process still owns `config.json` in this milestone.

use egui::{
    Align, Color32, CornerRadius, FontId, Frame, Label, Layout, Margin, Rect, Response, RichText,
    Sense, Stroke, StrokeKind, TextEdit, TextWrapMode, Ui, UiBuilder, Vec2,
};

use crate::data::settings::Settings;
use crate::data::Workspace;
use crate::i18n::{pick, t, Language};
use crate::theme::{self, parse_hex_color, Palette, ThemeMode};
use crate::ui::widgets;
use crate::ui::{AppAction, PageCtx, Route};

/// Accent presets shown next to the editable hex field. The first two are the
/// Arke orange and the amber the WebView build shipped before the rewrite.
const ACCENT_PRESETS: [&str; 5] = ["#c2410c", "#e5a44c", "#2563eb", "#15803d", "#b91c1c"];

#[derive(Default)]
pub struct SettingsState {
    pub section: usize,
    draft: Option<SettingsDraft>,
}

struct SettingsDraft {
    theme: ThemeMode,
    accent_hex: String,
    radius: f32,
    compact: bool,
    skin_path: String,
    skin_opacity: f32,
    custom_css: String,
    language: Language,
    auto_start: bool,
    enable_tray: bool,
    run_log: bool,
    game_mode: bool,
    update_channel: String,
    auto_check_updates: bool,
    clipboard_enabled: bool,
    usage_enabled: bool,
    ocr_enabled: bool,
    ai_enabled: bool,
    record_enabled: bool,
    local_search_enabled: bool,
}

impl SettingsDraft {
    fn from_settings(settings: &Settings, theme: ThemeMode, radius: f32, lang: Language) -> Self {
        Self {
            theme,
            accent_hex: if settings.main_color.trim().is_empty() {
                "#c2410c".to_owned()
            } else {
                settings.main_color.clone()
            },
            radius,
            compact: settings.compact,
            skin_path: settings.skin_path.clone(),
            skin_opacity: settings.skin_opacity.clamp(0.0, 100.0),
            custom_css: settings.custom_css.clone(),
            language: lang,
            auto_start: settings.system.auto_start,
            enable_tray: settings.system.enable_tray,
            run_log: settings.system.run_log,
            game_mode: settings.system.game_mode,
            update_channel: if settings.system.update_channel.is_empty() {
                "stable".to_owned()
            } else {
                settings.system.update_channel.clone()
            },
            auto_check_updates: settings.system.auto_check_updates,
            clipboard_enabled: settings.clipboard.enabled,
            usage_enabled: settings.usage.enabled,
            ocr_enabled: settings.ocr.hot_start,
            ai_enabled: true,
            record_enabled: true,
            local_search_enabled: settings.search.use_bundled_everything,
        }
    }
}

impl SettingsState {
    fn draft(
        &mut self,
        settings: &Settings,
        theme: ThemeMode,
        radius: f32,
        lang: Language,
    ) -> &mut SettingsDraft {
        self.draft
            .get_or_insert_with(|| SettingsDraft::from_settings(settings, theme, radius, lang))
    }
}

pub fn render(ui: &mut Ui, data: &Workspace, state: &mut SettingsState, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    widgets::page_header(
        ui,
        palette,
        Route::SettingsGeneral.title(lang),
        Route::SettingsGeneral.description(lang),
        |_ui| {},
    );

    let theme_mode = ctx.theme_mode;
    let radius = ctx.radius;
    let draft = state.draft(&data.settings, theme_mode, radius, lang);

    appearance(ui, palette, draft, ctx);
    ui.add_space(widgets::SECTION_GAP);
    interface(ui, palette, draft, ctx);
    ui.add_space(widgets::SECTION_GAP);
    startup(ui, palette, draft, ctx);
    ui.add_space(widgets::SECTION_GAP);
    modules(ui, palette, draft, ctx);
}

fn appearance(ui: &mut Ui, palette: &Palette, draft: &mut SettingsDraft, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    widgets::section_title(ui, palette, t(lang, "config.general.appearance-section"));
    widgets::form_card(ui, palette, |ui| {
        let current = draft.theme.label(lang);
        let options = [
            ThemeMode::Auto.label(lang),
            ThemeMode::Light.label(lang),
            ThemeMode::Dark.label(lang),
        ];
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.appearance.theme"),
            Some(t(lang, "config.appearance.theme-hint")),
            |ui| {
                if let Some(index) =
                    widgets::select_box(ui, palette, 260.0, current, &options, "settings-theme")
                {
                    let mode = [ThemeMode::Auto, ThemeMode::Light, ThemeMode::Dark][index];
                    draft.theme = mode;
                    ctx.actions.push(AppAction::SetThemeMode(mode));
                }
            },
        );

        widgets::form_row(
            ui,
            palette,
            t(lang, "config.appearance.main-color"),
            Some(t(lang, "config.appearance.main-color-hint")),
            |ui| {
                let response =
                    single_line_input(ui, palette, &mut draft.accent_hex, "#c2410c", 96.0);
                if response.changed() && parse_hex_color(&draft.accent_hex).is_some() {
                    ctx.actions
                        .push(AppAction::SetAccent(draft.accent_hex.trim().to_owned()));
                }
                ui.add_space(4.0);
                for preset in ACCENT_PRESETS.iter().rev() {
                    let color = parse_hex_color(preset).unwrap_or(palette.primary);
                    let selected = parse_hex_color(&draft.accent_hex) == Some(color);
                    if swatch(ui, palette, color, selected)
                        .on_hover_text(*preset)
                        .clicked()
                    {
                        draft.accent_hex = (*preset).to_owned();
                        ctx.actions.push(AppAction::SetAccent((*preset).to_owned()));
                    }
                    ui.add_space(4.0);
                }
            },
        );

        widgets::form_row(
            ui,
            palette,
            t(lang, "config.appearance.border-radius"),
            None,
            |ui| {
                let mut value = draft.radius;
                let response = widgets::slider(ui, palette, &mut value, 6.0..=16.0, 240.0);
                if response.changed() {
                    let next = value.round().clamp(6.0, 16.0);
                    draft.radius = next;
                    ctx.actions.push(AppAction::SetRadius(next));
                }
            },
        );

        if switch_row(
            ui,
            palette,
            t(lang, "config.appearance.compact"),
            None,
            &mut draft.compact,
        ) {
            ctx.save_settings(serde_json::json!({ "compact": draft.compact }));
        }

        widgets::form_row(
            ui,
            palette,
            t(lang, "config.appearance.skin-path"),
            Some(t(lang, "config.appearance.skin-path-hint")),
            |ui| {
                let response = single_line_input(
                    ui,
                    palette,
                    &mut draft.skin_path,
                    r"D:\Pictures\skin.jpg",
                    360.0,
                );
                if response.lost_focus() {
                    ctx.save_settings(serde_json::json!({ "skinPath": draft.skin_path.trim() }));
                }
            },
        );

        widgets::form_row(
            ui,
            palette,
            t(lang, "config.appearance.skin-opacity"),
            None,
            |ui| {
                let mut value = draft.skin_opacity;
                let response = widgets::slider(ui, palette, &mut value, 0.0..=100.0, 240.0);
                if response.changed() {
                    draft.skin_opacity = value.clamp(0.0, 100.0);
                    ctx.save_settings(serde_json::json!({ "skinOpacity": draft.skin_opacity }));
                }
            },
        );

        tall_row(
            ui,
            palette,
            t(lang, "config.appearance.custom-css"),
            Some(t(lang, "config.appearance.custom-css-hint")),
            558.0,
            168.0,
            |ui| {
                let response = multi_line_input(
                    ui,
                    palette,
                    &mut draft.custom_css,
                    "/* .card { ... } */",
                    540.0,
                    130.0,
                );
                if response.lost_focus() {
                    ctx.save_settings(serde_json::json!({ "customCss": draft.custom_css }));
                }
            },
        );
    });
}

fn interface(ui: &mut Ui, palette: &Palette, draft: &mut SettingsDraft, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    widgets::section_title(ui, palette, t(lang, "config.general.interface-section"));
    widgets::form_card(ui, palette, |ui| {
        let options = [
            t(lang, "common.language.zh"),
            t(lang, "common.language.en"),
            t(lang, "common.language.zh-hant"),
        ];
        let current = match draft.language {
            Language::ZhCn => options[0],
            Language::EnUs => options[1],
            Language::ZhTw => options[2],
        };
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.setting.language"),
            None,
            |ui| {
                if let Some(index) =
                    widgets::select_box(ui, palette, 260.0, current, &options, "settings-language")
                {
                    let next = [Language::ZhCn, Language::EnUs, Language::ZhTw][index];
                    draft.language = next;
                    ctx.actions.push(AppAction::SetLanguage(next));
                }
            },
        );
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.settings-general.zoom"),
            Some(t(lang, "config.settings-general.zoom-hint")),
            |ui| {
                ui.label(
                    RichText::new(t(lang, "config.settings-general.zoom-auto"))
                        .size(13.0)
                        .color(palette.muted),
                );
            },
        );
    });
}

fn startup(ui: &mut Ui, palette: &Palette, draft: &mut SettingsDraft, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    widgets::section_title(ui, palette, t(lang, "config.general.startup-section"));
    widgets::form_card(ui, palette, |ui| {
        if switch_row(
            ui,
            palette,
            t(lang, "config.settings-system.auto-start"),
            None,
            &mut draft.auto_start,
        ) {
            ctx.save_settings(serde_json::json!({ "system": { "autoStart": draft.auto_start } }));
        }
        if switch_row(
            ui,
            palette,
            t(lang, "config.settings-system.enable-tray"),
            None,
            &mut draft.enable_tray,
        ) {
            ctx.save_settings(serde_json::json!({ "system": { "enableTray": draft.enable_tray } }));
        }
        if switch_row(
            ui,
            palette,
            t(lang, "config.settings-system.run-log"),
            None,
            &mut draft.run_log,
        ) {
            ctx.save_settings(serde_json::json!({ "system": { "runLog": draft.run_log } }));
        }
        if switch_row(
            ui,
            palette,
            t(lang, "config.settings-system.game-mode"),
            Some(t(lang, "config.settings-system.game-mode-hint")),
            &mut draft.game_mode,
        ) {
            ctx.save_settings(serde_json::json!({ "system": { "gameMode": draft.game_mode } }));
        }

        let stable = t(lang, "config.about.channel-stable");
        let beta = t(lang, "config.about.channel-beta");
        let current = if draft.update_channel == "beta" {
            beta
        } else {
            stable
        };
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.about.update-channel"),
            None,
            |ui| {
                if let Some(index) = widgets::select_box(
                    ui,
                    palette,
                    200.0,
                    current,
                    &[stable, beta],
                    "settings-update-channel",
                ) {
                    draft.update_channel = if index == 1 { "beta" } else { "stable" }.to_owned();
                    ctx.save_settings(
                        serde_json::json!({ "system": { "updateChannel": draft.update_channel } }),
                    );
                }
            },
        );
        if switch_row(
            ui,
            palette,
            t(lang, "config.about.auto-check-updates"),
            Some(t(lang, "config.about.auto-check-updates-hint")),
            &mut draft.auto_check_updates,
        ) {
            ctx.save_settings(
                serde_json::json!({ "system": { "autoCheckUpdates": draft.auto_check_updates } }),
            );
        }
    });
}

fn modules(ui: &mut Ui, palette: &Palette, draft: &mut SettingsDraft, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    widgets::section_title(ui, palette, t(lang, "config.general.modules-section"));
    widgets::section_note(ui, palette, t(lang, "config.plugins.description"));
    ui.add_space(10.0);
    widgets::form_card(ui, palette, |ui| {
        if switch_row(
            ui,
            palette,
            t(lang, "config.plugin.ocr-title"),
            Some(t(lang, "config.plugin.ocr-description")),
            &mut draft.ocr_enabled,
        ) {
            ctx.save_settings(serde_json::json!({ "plugins": { "ocr": draft.ocr_enabled } }));
        }
        if switch_row(
            ui,
            palette,
            t(lang, "config.plugin.ai-title"),
            Some(t(lang, "config.plugin.ai-description")),
            &mut draft.ai_enabled,
        ) {
            ctx.save_settings(serde_json::json!({ "plugins": { "ai": draft.ai_enabled } }));
        }
        if switch_row(
            ui,
            palette,
            t(lang, "config.plugin.video-title"),
            Some(t(lang, "config.plugin.video-description")),
            &mut draft.record_enabled,
        ) {
            ctx.save_settings(serde_json::json!({ "plugins": { "video": draft.record_enabled } }));
        }
        if switch_row(
            ui,
            palette,
            t(lang, "clipboard.title"),
            Some(pick(
                lang,
                "启用本机剪贴板历史采集与容量管理。",
                "Local clipboard history capture and capacity management.",
            )),
            &mut draft.clipboard_enabled,
        ) {
            ctx.save_settings(
                serde_json::json!({ "clipboard": { "enabled": draft.clipboard_enabled } }),
            );
        }
        if switch_row(
            ui,
            palette,
            t(lang, "config.route.usage"),
            Some(pick(
                lang,
                "统计本机 AI CLI 的 Token 用量。",
                "Token usage from local AI CLIs.",
            )),
            &mut draft.usage_enabled,
        ) {
            ctx.save_settings(serde_json::json!({ "usage": { "enabled": draft.usage_enabled } }));
        }
        if switch_row(
            ui,
            palette,
            t(lang, "config.route.local-search"),
            Some(pick(
                lang,
                "通过 Everything 搜索本机文件名与路径。",
                "Search local file names and paths through Everything.",
            )),
            &mut draft.local_search_enabled,
        ) {
            ctx.save_settings(
                serde_json::json!({ "search": { "useBundledEverything": draft.local_search_enabled } }),
            );
        }
    });
    ui.add_space(10.0);
    widgets::section_note(
        ui,
        palette,
        pick(
            lang,
            "所有开关即时保存到 config.json；主题、语言、圆角和主色也会同步到主进程。",
            "Every switch saves to config.json immediately; theme, language, radius and accent sync to the main process too.",
        ),
    );
}

fn switch_row(
    ui: &mut Ui,
    palette: &Palette,
    label: &str,
    hint: Option<&str>,
    value: &mut bool,
) -> bool {
    let mut clicked = false;
    widgets::form_row(ui, palette, label, hint, |ui| {
        if widgets::switch(ui, palette, value).clicked() {
            clicked = true;
        }
    });
    clicked
}

/// A form row whose control needs more than the 48px rhythm (textareas).
fn tall_row(
    ui: &mut Ui,
    palette: &Palette,
    label: &str,
    hint: Option<&str>,
    control_width: f32,
    height: f32,
    control: impl FnOnce(&mut Ui),
) {
    let width = ui.available_width();
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, height), Sense::hover());
    let left = rect.left() + widgets::CARD_MARGIN_X;
    let right = rect.right() - widgets::CARD_MARGIN_X;
    let label_width = (right - left - control_width - 16.0).max(140.0);
    let label_rect = Rect::from_min_size(
        egui::pos2(left, rect.top() + 14.0),
        Vec2::new(label_width, (height - 20.0).max(0.0)),
    );
    let mut label_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(label_rect)
            .layout(Layout::top_down(Align::Min)),
    );
    label_ui.set_width(label_width);
    label_ui.label(RichText::new(label).size(14.0).color(palette.ink));
    if let Some(hint) = hint {
        label_ui.add(
            Label::new(RichText::new(hint).size(12.0).color(palette.muted))
                .wrap_mode(TextWrapMode::Wrap),
        );
    }
    let control_rect = Rect::from_min_max(
        egui::pos2(right - control_width, rect.top() + 8.0),
        egui::pos2(right, rect.bottom() - 6.0),
    );
    let mut control_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(control_rect)
            .layout(Layout::top_down(Align::Max)),
    );
    control_ui.set_width(control_width);
    control(&mut control_ui);
    widgets::divider(ui, palette);
}

fn single_line_input(
    ui: &mut Ui,
    palette: &Palette,
    value: &mut String,
    hint: &str,
    width: f32,
) -> Response {
    Frame::new()
        .fill(palette.surface_3)
        .stroke(Stroke::new(1.0_f32, palette.line_2))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .inner_margin(Margin::symmetric(9, 4))
        .show(ui, |ui| {
            ui.add_sized(
                Vec2::new(width, 22.0),
                TextEdit::singleline(value)
                    .frame(false)
                    .hint_text(RichText::new(hint).size(12.5).color(palette.faint))
                    .text_color(palette.ink)
                    .font(FontId::new(13.0, egui::FontFamily::Proportional))
                    .vertical_align(Align::Center),
            )
        })
        .inner
}

fn multi_line_input(
    ui: &mut Ui,
    palette: &Palette,
    value: &mut String,
    hint: &str,
    width: f32,
    height: f32,
) -> Response {
    Frame::new()
        .fill(palette.surface_3)
        .stroke(Stroke::new(1.0_f32, palette.line_2))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .inner_margin(Margin::symmetric(9, 7))
        .show(ui, |ui| {
            ui.add_sized(
                Vec2::new(width, height),
                TextEdit::multiline(value)
                    .frame(false)
                    .hint_text(RichText::new(hint).size(12.5).color(palette.faint))
                    .text_color(palette.ink)
                    .font(FontId::new(12.5, egui::FontFamily::Monospace))
                    .desired_width(width),
            )
        })
        .inner
}

fn swatch(ui: &mut Ui, palette: &Palette, color: Color32, selected: bool) -> Response {
    let (rect, response) = ui.allocate_exact_size(Vec2::splat(24.0), Sense::click());
    ui.painter().rect(
        rect,
        CornerRadius::same(6),
        color,
        Stroke::new(
            if selected { 2.0_f32 } else { 1.0_f32 },
            if selected {
                palette.ink
            } else {
                palette.line_2
            },
        ),
        StrokeKind::Inside,
    );
    if selected {
        let mark = if theme::relative_luminance(color) > 0.5 {
            palette.ink
        } else {
            Color32::WHITE
        };
        ui.painter().circle_filled(rect.center(), 3.0, mark);
    }
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    response
}
