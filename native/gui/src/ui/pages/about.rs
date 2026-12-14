//! 关于 (About): the single-card brand page.

use egui::{RichText, Ui};

use crate::data::Workspace;
use crate::i18n::{pick, t};
use crate::theme::{display_font, Palette};
use crate::ui::widgets;
use crate::ui::{AppAction, PageCtx, Route};

pub fn render(ui: &mut Ui, data: &Workspace, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    let version = env!("HIGHLIGHTER_VERSION");
    widgets::card(ui, palette, |ui| {
        ui.add_space(38.0);
        ui.vertical_centered(|ui| {
            ui.label(brand_job(palette, 36.0));
            ui.add_space(10.0);
            ui.label(
                RichText::new(t(lang, "config.about.tagline"))
                    .font(display_font(20.0))
                    .color(palette.ink),
            );
            ui.add_space(8.0);
            let version_line = t(lang, "config.about.version-line")
                .replace("{version}", version)
                .replace("{platform}", "win32")
                .replace("{installType}", t(lang, "config.about.install-development"))
                + pick(lang, " · Rust GUI 预览", " · Rust GUI preview");
            ui.label(RichText::new(version_line).size(13.0).color(palette.muted));
            ui.add_space(14.0);
            ui.add(
                egui::Label::new(
                    RichText::new(t(lang, "config.about.intro"))
                        .size(13.0)
                        .color(palette.ink_2),
                )
                .wrap_mode(egui::TextWrapMode::Wrap),
            );
            ui.add_space(18.0);
            if widgets::button(
                ui,
                palette,
                t(lang, "config.about.project-home"),
                widgets::ButtonKind::Default,
            )
            .clicked()
            {
                ui.ctx().open_url(egui::OpenUrl::new_tab(
                    "https://github.com/SherUnlocked-4869/Highlighter",
                ));
            }
            ui.add_space(26.0);
            ui.separator();
            ui.add_space(18.0);
            ui.label(
                RichText::new(t(lang, "config.about.update-moved"))
                    .size(13.0)
                    .color(palette.muted),
            );
            ui.add_space(8.0);
            if widgets::button(
                ui,
                palette,
                t(lang, "config.about.update-section"),
                widgets::ButtonKind::Default,
            )
            .clicked()
            {
                ctx.actions
                    .push(AppAction::Navigate(Route::SettingsGeneral));
            }
            if let Some(root) = &data.data_root {
                ui.add_space(20.0);
                ui.label(
                    RichText::new(format!(
                        "{}: {}",
                        pick(lang, "数据目录", "Data directory"),
                        root.display()
                    ))
                    .size(11.0)
                    .color(palette.faint),
                );
            }
        });
        ui.add_space(36.0);
    });
}

fn brand_job(palette: &Palette, size: f32) -> egui::text::LayoutJob {
    let mut job = egui::text::LayoutJob::default();
    for (text, color) in [("High", palette.primary_text), ("lighter", palette.ink)] {
        job.append(
            text,
            0.0,
            egui::TextFormat {
                font_id: display_font(size),
                color,
                ..Default::default()
            },
        );
    }
    job
}
