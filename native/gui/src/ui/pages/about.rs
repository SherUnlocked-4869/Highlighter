//! 关于 (About).

use egui::Ui;

use crate::data::Workspace;
use crate::ui::widgets;
use crate::ui::PageCtx;

pub fn render(ui: &mut Ui, data: &Workspace, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    widgets::page_header(
        ui,
        palette,
        crate::ui::Route::About.title(lang),
        crate::ui::Route::About.description(lang),
        |_ui| {},
    );
    widgets::form_card(ui, palette, |ui| {
        widgets::form_row(
            ui,
            palette,
            crate::i18n::pick(lang, "版本", "Version"),
            None,
            |ui| {
                ui.label(
                    egui::RichText::new(env!("CARGO_PKG_VERSION"))
                        .size(13.0)
                        .color(palette.ink),
                );
            },
        );
        widgets::form_row(
            ui,
            palette,
            crate::i18n::pick(lang, "界面", "Interface"),
            None,
            |ui| {
                ui.label(
                    egui::RichText::new("Rust · egui")
                        .size(13.0)
                        .color(palette.ink),
                );
            },
        );
        widgets::form_row(
            ui,
            palette,
            crate::i18n::pick(lang, "数据目录", "Data directory"),
            None,
            |ui| {
                let root = data
                    .data_root
                    .as_ref()
                    .map(|path| path.to_string_lossy().into_owned())
                    .unwrap_or_else(|| crate::i18n::pick(lang, "未找到", "Not found").to_owned());
                ui.label(egui::RichText::new(root).size(12.0).color(palette.muted));
            },
        );
    });
}
