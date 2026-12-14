//! Deliberate migration placeholder for routes that still live in the WebView.

use egui::Ui;

use crate::i18n::pick;
use crate::ui::widgets;
use crate::ui::{PageCtx, Route};

pub fn render(ui: &mut Ui, route: Route, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    widgets::page_header(
        ui,
        palette,
        route.title(lang),
        route.description(lang),
        |_ui| {},
    );
    widgets::empty_state(
        ui,
        palette,
        ctx.icons,
        route.icon(),
        pick(lang, "此页面尚未迁移", "This page is not ported yet"),
        pick(
            lang,
            "外壳和导航已经就位；页面内容会在后续批次按现有布局迁入。",
            "The shell and navigation are ready; the page content follows in the next batches, inside the existing layout.",
        ),
    );
}
