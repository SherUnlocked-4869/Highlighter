//! 剪贴板历史设置 (Clipboard settings).

use egui::Ui;

use crate::data::Workspace;
use crate::ui::widgets;
use crate::ui::PageCtx;

#[derive(Default)]
pub struct ClipboardState {
    pub local: Option<crate::data::settings::ClipboardSettings>,
}

pub fn render(ui: &mut Ui, _data: &Workspace, _state: &mut ClipboardState, ctx: &mut PageCtx) {
    let palette = ctx.palette;
    widgets::page_header(
        ui,
        palette,
        crate::ui::Route::Clipboard.title(ctx.lang),
        crate::ui::Route::Clipboard.description(ctx.lang),
        |_ui| {},
    );
    widgets::empty_state(
        ui,
        palette,
        ctx.icons,
        crate::icons::Icon::Clipboard,
        crate::i18n::pick(
            ctx.lang,
            "剪贴板设置正在迁移",
            "Clipboard settings are being ported",
        ),
        crate::i18n::pick(
            ctx.lang,
            "采集范围、容量与保留策略将复用现有表单。",
            "Capture scope, capacity and retention reuse the existing form.",
        ),
    );
}
