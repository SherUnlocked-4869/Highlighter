//! Window shell: sidebar, titlebar, status rail, page host and overlays.

use egui::{
    Align, Color32, CornerRadius, Direction, FontId, Frame, Id, Label, Layout, Margin, Mesh,
    RichText, Sense, Stroke, StrokeKind, Ui, UiBuilder, Vec2, ViewportCommand,
};

use crate::app::AppState;
use crate::i18n::{format_configured, pick, t, Language};
use crate::icons::Icon;
use crate::theme::{
    background_gradient, blend, display_font, with_alpha, Palette, BRAND_HEIGHT, CONTENT_PADDING,
    NAV_ROW_HEIGHT, SIDEBAR_WIDTH, STATUS_RAIL_HEIGHT, TITLEBAR_HEIGHT,
};
use crate::ui::pages;
use crate::ui::route::NAV_GROUPS;
use crate::ui::widgets;
use crate::ui::PageCtx;

pub fn render(ctx: &egui::Context, app: &mut AppState) {
    let palette = app.theme.palette.clone();
    paint_gradient(ctx, &palette);

    egui::SidePanel::left("highlighter-sidebar")
        .exact_width(SIDEBAR_WIDTH)
        .resizable(false)
        .frame(
            Frame::new()
                .fill(palette.sidebar)
                .inner_margin(Margin::same(0)),
        )
        .show(ctx, |ui| sidebar(ui, app, &palette));

    egui::TopBottomPanel::top("highlighter-titlebar")
        .exact_height(TITLEBAR_HEIGHT)
        .frame(
            Frame::new()
                .fill(palette.titlebar)
                .inner_margin(Margin::same(0)),
        )
        .show(ctx, |ui| titlebar(ui, app, &palette));

    if app.route.shows_status_rail() {
        egui::TopBottomPanel::top("highlighter-status-rail")
            .exact_height(STATUS_RAIL_HEIGHT)
            .frame(
                Frame::new()
                    .fill(palette.rail)
                    .inner_margin(Margin::same(0)),
            )
            .show(ctx, |ui| status_rail(ui, app, &palette));
    }

    egui::CentralPanel::default()
        .frame(
            Frame::new()
                .fill(Color32::TRANSPARENT)
                .inner_margin(Margin::same(0)),
        )
        .show(ctx, |ui| body(ui, app, &palette));

    preview_overlay(ctx, app, &palette);
    toast_overlay(ctx, app, &palette);
}

fn paint_gradient(ctx: &egui::Context, palette: &Palette) {
    let rect = ctx.screen_rect();
    let stops = background_gradient(palette);
    let mut mesh = Mesh::default();
    let rows = stops.len() - 1;
    for (index, color) in stops.iter().enumerate() {
        let y = rect.top() + rect.height() * (index as f32 / rows as f32);
        mesh.colored_vertex(rect.left_top() + Vec2::new(0.0, y - rect.top()), *color);
        mesh.colored_vertex(rect.right_top() + Vec2::new(0.0, y - rect.top()), *color);
    }
    for index in 0..rows {
        let base = (index * 2) as u32;
        mesh.add_triangle(base, base + 1, base + 2);
        mesh.add_triangle(base + 1, base + 2, base + 3);
    }
    ctx.layer_painter(egui::LayerId::background()).add(mesh);
}

fn sidebar(ui: &mut Ui, app: &mut AppState, palette: &Palette) {
    let width = ui.available_width();
    ui.set_width(width);
    ui.spacing_mut().item_spacing = Vec2::ZERO;

    // Brand block: 76px tall in the WebView build, drag region included.
    let (brand_rect, brand_response) =
        ui.allocate_exact_size(Vec2::new(width, BRAND_HEIGHT), Sense::click_and_drag());
    if brand_response.drag_started() {
        ui.ctx().send_viewport_cmd(ViewportCommand::StartDrag);
    }
    let mut brand_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(brand_rect)
            .layout(Layout::top_down(Align::Center)),
    );
    brand_ui.add_space(23.0);
    brand_ui.label(brand_job(palette));

    ui.add_space(2.0);
    let query = app.search.to_lowercase();
    let mut search_changed = false;
    ui.horizontal(|ui| {
        ui.add_space(10.0);
        let response = widgets::search_field_with_keycap(
            ui,
            palette,
            &mut app.icons,
            &mut app.search,
            pick(app.lang, "搜索设置", "Search settings"),
            SIDEBAR_WIDTH - 20.0,
            app.search_focus,
        );
        if app.search_focus {
            app.search_focus = false;
            response.request_focus();
        }
        search_changed = response.changed();
    });
    let _ = search_changed;
    ui.add_space(6.0);

    let footer_height = NAV_ROW_HEIGHT + 18.0;
    let nav_height = (ui.available_height() - footer_height).max(120.0);
    let (nav_rect, _) = ui.allocate_exact_size(Vec2::new(width, nav_height), Sense::hover());
    let mut nav_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(nav_rect)
            .layout(Layout::top_down(Align::Min)),
    );
    nav_ui.set_clip_rect(nav_rect.intersect(ui.clip_rect()));
    nav_ui.set_width(width);
    nav_ui.spacing_mut().item_spacing = Vec2::ZERO;
    egui::ScrollArea::vertical()
        .auto_shrink([false, false])
        .max_height(nav_height)
        .show(&mut nav_ui, |ui| {
            ui.set_width(width);
            ui.spacing_mut().item_spacing = Vec2::ZERO;
            for group in NAV_GROUPS {
                let matches: Vec<_> = group
                    .routes
                    .iter()
                    .filter(|route| {
                        query.is_empty() || route.title(app.lang).to_lowercase().contains(&query)
                    })
                    .copied()
                    .collect();
                if matches.is_empty() {
                    continue;
                }
                if !group.title_key.is_empty() {
                    ui.add_space(14.0);
                    ui.horizontal(|ui| {
                        ui.add_space(22.0);
                        ui.label(
                            RichText::new(t(app.lang, group.title_key))
                                .size(10.5)
                                .strong()
                                .color(palette.faint),
                        );
                    });
                    ui.add_space(4.0);
                } else {
                    ui.add_space(4.0);
                }
                for route in matches {
                    let active = route == app.route;
                    let response = nav_item(ui, palette, &mut app.icons, route, active, app.lang);
                    if response.clicked() {
                        app.route = route;
                    }
                }
            }
            if !query.is_empty()
                && !NAV_GROUPS.iter().any(|group| {
                    group
                        .routes
                        .iter()
                        .any(|route| route.title(app.lang).to_lowercase().contains(&query))
                })
            {
                ui.add_space(18.0);
                ui.horizontal(|ui| {
                    ui.add_space(22.0);
                    ui.label(
                        RichText::new(pick(app.lang, "没有匹配的页面", "No matching page"))
                            .size(12.0)
                            .color(palette.muted),
                    );
                });
            }
        });

    ui.add_space(2.0);
    let separator_y = ui.cursor().top();
    ui.painter().hline(
        10.0..=(width - 10.0),
        separator_y,
        Stroke::new(1.0_f32, palette.line),
    );
    ui.add_space(1.0);
    ui.add_space(4.0);
    let response = nav_item(
        ui,
        palette,
        &mut app.icons,
        crate::ui::Route::About,
        app.route == crate::ui::Route::About,
        app.lang,
    );
    if response.clicked() {
        app.route = crate::ui::Route::About;
    }
    ui.add_space(6.0);

    // The sidebar's right hairline is the shadow separator used by the
    // WebView shell; it is not part of the panel stroke so it stays crisp.
    let rect = ui.max_rect();
    ui.painter().vline(
        rect.right() - 0.5,
        rect.y_range(),
        Stroke::new(1.0_f32, palette.line),
    );
}

fn brand_job(palette: &Palette) -> egui::text::LayoutJob {
    let mut job = egui::text::LayoutJob::default();
    job.append(
        "High",
        0.0,
        egui::TextFormat {
            font_id: display_font(22.0),
            color: palette.primary_text,
            ..Default::default()
        },
    );
    job.append(
        "lighter",
        0.0,
        egui::TextFormat {
            font_id: display_font(22.0),
            color: palette.ink,
            ..Default::default()
        },
    );
    job
}

fn nav_item(
    ui: &mut Ui,
    palette: &Palette,
    icons: &mut crate::icons::IconCache,
    route: crate::ui::Route,
    active: bool,
    lang: Language,
) -> egui::Response {
    let width = (ui.available_width() - 20.0).max(0.0);
    ui.horizontal(|ui| {
        ui.add_space(10.0);
        let (rect, response) =
            ui.allocate_exact_size(Vec2::new(width, NAV_ROW_HEIGHT), Sense::click());
        let hovered = response.hovered();
        if active {
            ui.painter().rect(
                rect,
                CornerRadius::same(palette.radius_sm),
                palette.surface_3,
                Stroke::new(1.0_f32, palette.line),
                StrokeKind::Inside,
            );
        } else if hovered {
            ui.painter().rect_filled(
                rect,
                CornerRadius::same(palette.radius_sm),
                palette.surface_2,
            );
        }
        let icon_rect = egui::Rect::from_center_size(
            egui::pos2(rect.min.x + 20.0, rect.center().y),
            Vec2::splat(20.0),
        );
        let mut icon_ui = ui.new_child(
            UiBuilder::new()
                .max_rect(icon_rect)
                .layout(Layout::centered_and_justified(Direction::LeftToRight)),
        );
        let icon_color = if active {
            palette.primary_text
        } else if hovered {
            palette.ink_2
        } else {
            palette.muted
        };
        let _ = icons.show(&mut icon_ui, route.icon(), icon_color, 20.0);
        let text_rect = egui::Rect::from_min_max(
            egui::pos2(rect.min.x + 40.0, rect.min.y),
            egui::pos2(rect.max.x - 8.0, rect.max.y),
        );
        let mut text_ui = ui.new_child(
            UiBuilder::new()
                .max_rect(text_rect)
                .layout(Layout::left_to_right(Align::Center)),
        );
        let text = if active {
            RichText::new(route.title(lang))
                .size(13.5)
                .strong()
                .color(palette.ink)
        } else {
            RichText::new(route.title(lang))
                .size(13.5)
                .color(if hovered { palette.ink } else { palette.ink_2 })
        };
        text_ui.label(text);
        if hovered {
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }
        response
    })
    .inner
}

fn titlebar(ui: &mut Ui, app: &mut AppState, palette: &Palette) {
    let width = ui.available_width();
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, TITLEBAR_HEIGHT), Sense::hover());
    ui.painter().hline(
        rect.x_range(),
        rect.bottom() - 0.5,
        Stroke::new(1.0_f32, palette.line),
    );

    let drag_rect =
        egui::Rect::from_min_max(rect.left_top(), egui::pos2(rect.max.x - 96.0, rect.max.y));
    let drag = ui.interact(
        drag_rect,
        Id::new("highlighter-titlebar-drag"),
        Sense::click_and_drag(),
    );
    if drag.drag_started() {
        ui.ctx().send_viewport_cmd(ViewportCommand::StartDrag);
    }
    if drag.double_clicked() {
        let maximized = ui.input(|input| input.viewport().maximized.unwrap_or(false));
        ui.ctx()
            .send_viewport_cmd(ViewportCommand::Maximized(!maximized));
    }

    let mut title_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(egui::Rect::from_min_max(
                rect.min + Vec2::new(24.0, 0.0),
                egui::pos2(rect.max.x - 100.0, rect.max.y),
            ))
            .layout(Layout::left_to_right(Align::Center)),
    );
    title_ui.label(
        RichText::new(app.route.title(app.lang))
            .size(14.0)
            .strong()
            .color(palette.ink),
    );

    let mut actions = ui.new_child(
        UiBuilder::new()
            .max_rect(egui::Rect::from_min_max(
                egui::pos2(rect.max.x - 96.0, rect.min.y),
                rect.max,
            ))
            .layout(Layout::right_to_left(Align::Center)),
    );
    if window_action(&mut actions, palette, &mut app.icons, Icon::Close, true).clicked() {
        app.request_close(ui.ctx());
    }
    if window_action(&mut actions, palette, &mut app.icons, Icon::Minus, false).clicked() {
        ui.ctx().send_viewport_cmd(ViewportCommand::Minimized(true));
    }
}

fn window_action(
    ui: &mut Ui,
    palette: &Palette,
    icons: &mut crate::icons::IconCache,
    icon: Icon,
    close: bool,
) -> egui::Response {
    let (rect, response) = ui.allocate_exact_size(Vec2::new(48.0, TITLEBAR_HEIGHT), Sense::click());
    if response.hovered() {
        let fill = if close {
            blend(palette.danger, palette.surface, 0.14)
        } else {
            palette.surface_2
        };
        ui.painter().rect_filled(rect, CornerRadius::same(0), fill);
    }
    let icon_rect = egui::Rect::from_center_size(rect.center(), Vec2::splat(14.0));
    let mut icon_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(icon_rect)
            .layout(Layout::centered_and_justified(Direction::LeftToRight)),
    );
    let color = if response.hovered() {
        if close {
            palette.danger
        } else {
            palette.ink
        }
    } else {
        palette.muted
    };
    let _ = icons.show(&mut icon_ui, icon, color, 13.0);
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    response
}

fn status_rail(ui: &mut Ui, app: &AppState, palette: &Palette) {
    let width = ui.available_width();
    ui.allocate_ui_with_layout(
        Vec2::new(width, STATUS_RAIL_HEIGHT),
        Layout::left_to_right(Align::Center),
        |ui| {
            ui.add_space(CONTENT_PADDING);
            let lang = app.lang;
            status_cell(
                ui,
                palette,
                palette.ok,
                t(lang, "config.status.ocr-engine"),
                app.workspace.ocr_label(),
                false,
            );
            status_cell(
                ui,
                palette,
                palette.primary,
                t(lang, "config.status.model"),
                &app.workspace
                    .chat_model_label()
                    .unwrap_or_else(|| t(lang, "config.status.not-configured").to_owned()),
                false,
            );
            status_cell(
                ui,
                palette,
                palette.ok,
                t(lang, "config.status.hotkey"),
                &format_configured(
                    lang,
                    app.workspace.configured_shortcuts(),
                    app.workspace.total_shortcuts(),
                ),
                false,
            );
            status_cell(
                ui,
                palette,
                if app.workspace.search_ready() {
                    palette.ok
                } else {
                    palette.faint
                },
                t(lang, "config.status.local-search"),
                if app.workspace.search_ready() {
                    t(lang, "config.status.ready")
                } else {
                    t(lang, "config.status.pending")
                },
                true,
            );
        },
    );
    ui.painter().hline(
        ui.max_rect().x_range(),
        ui.max_rect().bottom() - 0.5,
        Stroke::new(1.0_f32, palette.line),
    );
}

fn status_cell(ui: &mut Ui, palette: &Palette, dot: Color32, label: &str, value: &str, last: bool) {
    ui.add_space(0.0);
    let (dot_rect, _) = ui.allocate_exact_size(Vec2::splat(6.0), Sense::hover());
    ui.painter().circle_filled(dot_rect.center(), 3.0, dot);
    ui.add_space(7.0);
    ui.label(RichText::new(label).size(11.5).color(palette.muted));
    ui.add_space(6.0);
    ui.add(Label::new(RichText::new(value).size(11.5).color(palette.ink)).truncate());
    if !last {
        ui.add_space(18.0);
        let (line_rect, _) = ui.allocate_exact_size(Vec2::new(1.0, 18.0), Sense::hover());
        ui.painter().vline(
            line_rect.center().x,
            line_rect.y_range(),
            Stroke::new(1.0_f32, palette.line),
        );
        ui.add_space(18.0);
    }
}

fn body(ui: &mut Ui, app: &mut AppState, palette: &Palette) {
    widgets::page_shell(ui, |ui| {
        let mut page_ctx = PageCtx {
            palette,
            lang: app.lang,
            theme_mode: app.theme_mode,
            radius: app.radius,
            icons: &mut app.icons,
            images: &mut app.images,
            bridge: &app.bridge,
            actions: Vec::new(),
        };
        match app.route {
            crate::ui::Route::Home => {
                pages::home::render(ui, &app.workspace, &mut app.home, &mut page_ctx)
            }
            crate::ui::Route::History => {
                pages::history::render(ui, &app.workspace, &mut app.history, &mut page_ctx)
            }
            crate::ui::Route::Usage => {
                pages::usage::render(ui, &app.workspace, &mut app.usage, &mut page_ctx)
            }
            crate::ui::Route::SettingsGeneral => {
                pages::settings::render(ui, &app.workspace, &mut app.settings_page, &mut page_ctx)
            }
            crate::ui::Route::Clipboard => {
                pages::clipboard::render(ui, &app.workspace, &mut app.clipboard, &mut page_ctx)
            }
            crate::ui::Route::Translation => {
                pages::translation::render(ui, &app.workspace, &mut app.translation, &mut page_ctx)
            }
            crate::ui::Route::Chat => {
                pages::chat::render(ui, &app.workspace, &mut app.chat, &mut page_ctx)
            }
            crate::ui::Route::DeviceBattery => pages::device_battery::render(
                ui,
                &app.workspace,
                &mut app.device_battery,
                &mut page_ctx,
            ),
            crate::ui::Route::Recording => {
                pages::recording::render(ui, &app.workspace, &mut app.recording, &mut page_ctx)
            }
            crate::ui::Route::SelectionToolbar => pages::selection_toolbar::render(
                ui,
                &app.workspace,
                &mut app.selection_toolbar,
                &mut page_ctx,
            ),
            crate::ui::Route::LocalSearch => pages::local_search::render(
                ui,
                &app.workspace,
                &mut app.local_search,
                &mut page_ctx,
            ),
            crate::ui::Route::SettingsFunction => pages::function_settings::render(
                ui,
                &app.workspace,
                &mut app.function_settings,
                &mut page_ctx,
            ),
            crate::ui::Route::Models => {
                pages::models::render(ui, &app.workspace, &mut app.models, &mut page_ctx)
            }
            crate::ui::Route::SettingsSystem => pages::system_settings::render(
                ui,
                &app.workspace,
                &mut app.system_settings,
                &mut page_ctx,
            ),
            crate::ui::Route::About => pages::about::render(ui, &app.workspace, &mut page_ctx),
        }
        let actions = std::mem::take(&mut page_ctx.actions);
        drop(page_ctx);
        for action in actions {
            app.apply_action(ui.ctx(), action);
        }
    });
}

fn preview_overlay(ctx: &egui::Context, app: &mut AppState, palette: &Palette) {
    let Some(path) = app.preview.clone() else {
        return;
    };
    let screen = ctx.screen_rect();
    let mut close = false;
    egui::Area::new(Id::new("highlighter-preview"))
        .order(egui::Order::Foreground)
        .fixed_pos(screen.min)
        .show(ctx, |ui| {
            ui.set_min_size(screen.size());
            ui.painter().rect_filled(
                screen,
                CornerRadius::same(0),
                Color32::from_black_alpha(176),
            );
            let background = ui.allocate_rect(screen, Sense::click());
            if background.clicked() {
                close = true;
            }
            if let Some(texture) = app.images.texture(ctx, &path, 1600) {
                let size = texture.size_vec2();
                let max = screen.size() - Vec2::new(112.0, 112.0);
                let scale = (max.x / size.x).min(max.y / size.y).min(1.0);
                let size = size * scale;
                let rect = egui::Rect::from_center_size(screen.center(), size);
                ui.painter().rect_filled(
                    rect.expand(6.0),
                    CornerRadius::same(palette.radius),
                    with_alpha(palette.surface, 30),
                );
                ui.put(
                    rect,
                    egui::Image::from_texture(egui::load::SizedTexture::from_handle(&texture))
                        .fit_to_exact_size(size),
                );
                let hint = pick(
                    app.lang,
                    "Esc 或点击空白处关闭",
                    "Esc or click outside to close",
                );
                ui.painter().text(
                    egui::pos2(screen.center().x, screen.bottom() - 32.0),
                    egui::Align2::CENTER_CENTER,
                    hint,
                    FontId::new(12.0, egui::FontFamily::Proportional),
                    Color32::from_white_alpha(180),
                );
            } else {
                ui.painter().text(
                    screen.center(),
                    egui::Align2::CENTER_CENTER,
                    pick(
                        app.lang,
                        "无法预览这张图片",
                        "This image cannot be previewed",
                    ),
                    FontId::new(14.0, egui::FontFamily::Proportional),
                    palette.ink,
                );
            }
        });
    if close || ctx.input(|input| input.key_pressed(egui::Key::Escape)) {
        app.preview = None;
    }
}

fn toast_overlay(ctx: &egui::Context, app: &AppState, palette: &Palette) {
    let Some(toast) = &app.toast else {
        return;
    };
    egui::Area::new(Id::new("highlighter-toast"))
        .order(egui::Order::Foreground)
        .anchor(egui::Align2::CENTER_BOTTOM, Vec2::new(0.0, -26.0))
        .show(ctx, |ui| {
            Frame::new()
                .fill(palette.surface_3)
                .stroke(Stroke::new(1.0_f32, palette.line_2))
                .corner_radius(CornerRadius::same(palette.radius))
                .shadow(egui::Shadow {
                    offset: [0, 6],
                    blur: 18,
                    spread: 0,
                    color: palette.shadow_strong,
                })
                .inner_margin(Margin::symmetric(16, 10))
                .show(ui, |ui| {
                    ui.label(RichText::new(&toast.text).size(12.5).color(palette.ink));
                });
        });
}
