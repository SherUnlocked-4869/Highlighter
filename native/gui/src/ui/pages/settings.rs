//! 通用设置 (General settings). Skeleton until the settings workstream lands.

use egui::Ui;

use crate::data::Workspace;
use crate::ui::widgets;
use crate::ui::PageCtx;

#[derive(Default)]
pub struct SettingsState {
    pub section: usize,
}

pub fn render(ui: &mut Ui, _data: &Workspace, _state: &mut SettingsState, ctx: &mut PageCtx) {
    let palette = ctx.palette;
    widgets::page_header(
        ui,
        palette,
        crate::ui::Route::SettingsGeneral.title(ctx.lang),
        crate::ui::Route::SettingsGeneral.description(ctx.lang),
        |_ui| {},
    );
    widgets::empty_state(
        ui,
        palette,
        ctx.icons,
        crate::icons::Icon::Layout,
        crate::i18n::pick(
            ctx.lang,
            "通用设置正在迁移",
            "General settings are being ported",
        ),
        crate::i18n::pick(
            ctx.lang,
            "外观、界面、启动与托盘将沿用现有分节和行高。",
            "Appearance, interface, startup and tray keep the existing sections and row rhythm.",
        ),
    );
}
