//! Shared Arke-flavoured widgets.
//!
//! Every page is built from these primitives so the visual language stays in
//! one file: cards are quietly raised, the accent is reserved for selection and
//! the primary action, keycaps use the mono face and form rows keep the 48px
//! rhythm of the WebView build.

use egui::{
    Align, Color32, CornerRadius, FontId, Frame, Label, Layout, Margin, Response, RichText, Sense,
    Shadow, Stroke, StrokeKind, TextWrapMode, Ui, UiBuilder, Vec2,
};

use crate::i18n::Language;
use crate::icons::{Icon, IconCache};
use crate::theme::{
    blend, display_font, Palette, ACTION_MIN_HEIGHT, CONTENT_MAX_WIDTH, FORM_ROW_HEIGHT,
};

pub const CARD_MARGIN_X: f32 = 18.0;
pub const CARD_MARGIN_Y: f32 = 14.0;
pub const SECTION_GAP: f32 = 22.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ButtonKind {
    Primary,
    Default,
    Subtle,
    Danger,
    Ghost,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PillTone {
    Neutral,
    Accent,
    Ok,
    Warn,
    Danger,
    Muted,
}

pub fn content_width(ui: &Ui) -> f32 {
    CONTENT_MAX_WIDTH
        .min((ui.available_width() - 48.0).max(320.0))
        .max(320.0)
}

pub fn page_header(
    ui: &mut Ui,
    palette: &Palette,
    title: &str,
    subtitle: &str,
    actions: impl FnOnce(&mut Ui),
) {
    ui.horizontal(|ui| {
        ui.vertical(|ui| {
            ui.add_space(2.0);
            ui.label(
                RichText::new(title)
                    .font(display_font(24.0))
                    .color(palette.ink),
            );
            ui.add_space(5.0);
            ui.add(
                Label::new(RichText::new(subtitle).size(13.0).color(palette.muted))
                    .wrap_mode(TextWrapMode::Wrap),
            );
        });
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            actions(ui);
        });
    });
    ui.add_space(20.0);
}

pub fn section_title(ui: &mut Ui, palette: &Palette, title: &str) {
    ui.add_space(6.0);
    ui.label(
        RichText::new(title)
            .font(display_font(17.0))
            .color(palette.ink),
    );
    ui.add_space(10.0);
}

pub fn section_note(ui: &mut Ui, palette: &Palette, text: &str) {
    ui.add(
        Label::new(RichText::new(text).size(12.0).color(palette.muted))
            .wrap_mode(TextWrapMode::Wrap),
    );
}

pub fn card(ui: &mut Ui, palette: &Palette, add: impl FnOnce(&mut Ui)) -> Response {
    let width = ui.available_width();
    let frame = Frame::new()
        .fill(palette.surface)
        .stroke(Stroke::new(1.0_f32, palette.line))
        .corner_radius(CornerRadius::same(palette.radius_lg))
        .shadow(Shadow {
            offset: [0, 2],
            blur: 10,
            spread: 0,
            color: palette.shadow,
        })
        .inner_margin(Margin::same(0));
    frame
        .show(ui, |ui| {
            ui.set_width(width);
            add(ui);
        })
        .response
}

pub fn form_card(ui: &mut Ui, palette: &Palette, add: impl FnOnce(&mut Ui)) -> Response {
    let width = ui.available_width();
    let frame = Frame::new()
        .fill(palette.surface)
        .stroke(Stroke::new(1.0_f32, palette.line))
        .corner_radius(CornerRadius::same(palette.radius_lg))
        .shadow(Shadow {
            offset: [0, 2],
            blur: 10,
            spread: 0,
            color: palette.shadow,
        })
        .inner_margin(Margin::symmetric(0, 6));
    frame
        .show(ui, |ui| {
            ui.set_width(width);
            ui.spacing_mut().item_spacing.y = 0.0;
            add(ui);
        })
        .response
}

pub fn divider(ui: &mut Ui, palette: &Palette) {
    let width = ui.available_width();
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, 1.0), Sense::hover());
    ui.painter().hline(
        rect.x_range(),
        rect.center().y,
        Stroke::new(1.0_f32, palette.line),
    );
}

/// A settings row: label (and optional hint) on the left, control on the right.
pub fn form_row(
    ui: &mut Ui,
    palette: &Palette,
    label: &str,
    hint: Option<&str>,
    control: impl FnOnce(&mut Ui),
) {
    let height = if hint.is_some() {
        58.0
    } else {
        FORM_ROW_HEIGHT
    };
    let width = ui.available_width();
    ui.allocate_ui_with_layout(
        Vec2::new(width, height),
        Layout::left_to_right(Align::Center),
        |ui| {
            ui.add_space(CARD_MARGIN_X);
            ui.vertical(|ui| {
                ui.add_space(if hint.is_some() { 9.0 } else { 13.0 });
                ui.label(RichText::new(label).size(14.0).color(palette.ink));
                if let Some(hint) = hint {
                    ui.add(
                        Label::new(RichText::new(hint).size(12.0).color(palette.muted))
                            .wrap_mode(TextWrapMode::Wrap),
                    );
                }
            });
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.add_space(CARD_MARGIN_X);
                control(ui);
            });
        },
    );
    divider(ui, palette);
}

pub fn button(ui: &mut Ui, palette: &Palette, label: &str, kind: ButtonKind) -> Response {
    let (fill, stroke, text, hover_text) = match kind {
        ButtonKind::Primary => (
            palette.primary,
            palette.primary,
            palette.on_primary,
            palette.on_primary,
        ),
        ButtonKind::Default => (palette.surface_3, palette.line_2, palette.ink, palette.ink),
        ButtonKind::Subtle => (palette.surface_2, palette.line, palette.ink_2, palette.ink),
        ButtonKind::Danger => (
            palette.surface,
            palette.danger,
            palette.danger,
            palette.danger,
        ),
        ButtonKind::Ghost => (
            Color32::TRANSPARENT,
            Color32::TRANSPARENT,
            palette.muted,
            palette.ink,
        ),
    };
    let mut text = RichText::new(label).size(13.0).color(text);
    if kind == ButtonKind::Primary {
        text = text.strong();
    }
    let button = egui::Button::new(text)
        .fill(fill)
        .stroke(Stroke::new(1.0_f32, stroke))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .min_size(Vec2::new(0.0, ACTION_MIN_HEIGHT));
    let response = ui.add(button);
    if response.hovered() && kind != ButtonKind::Primary {
        ui.painter().rect_stroke(
            response.rect,
            CornerRadius::same(palette.radius_sm),
            Stroke::new(1.0_f32, palette.primary_text),
            StrokeKind::Inside,
        );
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    if kind == ButtonKind::Primary && response.hovered() {
        ui.painter().rect_stroke(
            response.rect,
            CornerRadius::same(palette.radius_sm),
            Stroke::new(1.0_f32, palette.on_primary),
            StrokeKind::Inside,
        );
    }
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    if hover_text != palette.ink && response.hovered() {
        // The painter cannot recolour the button text after the fact; the
        // border shift is the hover affordance, matching the WebView buttons.
    }
    response
}

pub fn icon_button(
    ui: &mut Ui,
    palette: &Palette,
    icons: &mut IconCache,
    icon: Icon,
    size: f32,
    tooltip: &str,
) -> Response {
    let button_size = 30.0;
    let (rect, response) = ui.allocate_exact_size(Vec2::splat(button_size), Sense::click());
    if response.hovered() {
        ui.painter().rect_filled(
            rect,
            CornerRadius::same(palette.radius_sm),
            palette.surface_2,
        );
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    let icon_rect = egui::Rect::from_center_size(rect.center(), Vec2::splat(size));
    let mut child = ui.new_child(
        UiBuilder::new()
            .max_rect(icon_rect)
            .layout(Layout::centered_and_justified(egui::Direction::LeftToRight)),
    );
    let _ = icons.show(&mut child, icon, palette.muted, size);
    response.on_hover_text(tooltip)
}

pub fn tabs(ui: &mut Ui, palette: &Palette, labels: &[&str], selected: &mut usize) -> bool {
    let mut changed = false;
    Frame::new()
        .fill(palette.surface_2)
        .stroke(Stroke::new(1.0_f32, palette.line))
        .corner_radius(CornerRadius::same(palette.radius))
        .inner_margin(Margin::symmetric(4, 3))
        .show(ui, |ui| {
            ui.spacing_mut().item_spacing.x = 4.0;
            ui.horizontal(|ui| {
                for (index, label) in labels.iter().enumerate() {
                    let active = index == *selected;
                    let fill = if active {
                        palette.surface
                    } else {
                        Color32::TRANSPARENT
                    };
                    let stroke = if active {
                        palette.line_2
                    } else {
                        Color32::TRANSPARENT
                    };
                    let text = if active {
                        RichText::new(*label).size(13.0).strong().color(palette.ink)
                    } else {
                        RichText::new(*label).size(13.0).color(palette.muted)
                    };
                    let button = egui::Button::new(text)
                        .fill(fill)
                        .stroke(Stroke::new(1.0_f32, stroke))
                        .corner_radius(CornerRadius::same((ACTION_MIN_HEIGHT as u8) / 2))
                        .min_size(Vec2::new(0.0, ACTION_MIN_HEIGHT));
                    let response = ui.add(button);
                    if response.clicked() && !active {
                        *selected = index;
                        changed = true;
                    }
                    if response.hovered() && !active {
                        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                    }
                }
            });
        });
    changed
}

pub fn shortcut_badge(ui: &mut Ui, palette: &Palette, label: &str, recording: bool) -> Response {
    let text = if label.trim().is_empty() {
        "未设置"
    } else {
        label
    };
    let width = 96.0;
    let (rect, response) =
        ui.allocate_exact_size(Vec2::new(width, ACTION_MIN_HEIGHT), Sense::click());
    let fill = if recording {
        palette.primary_soft
    } else if response.hovered() {
        palette.surface_2
    } else {
        palette.surface_3
    };
    let stroke = if recording {
        palette.primary
    } else if response.hovered() {
        palette.primary_text
    } else {
        palette.line_2
    };
    ui.painter().rect(
        rect,
        CornerRadius::same(palette.radius_sm),
        fill,
        Stroke::new(1.0_f32, stroke),
        StrokeKind::Inside,
    );
    ui.painter().text(
        rect.center(),
        egui::Align2::CENTER_CENTER,
        if recording { "录制中…" } else { text },
        FontId::new(11.5, egui::FontFamily::Monospace),
        if recording {
            palette.primary_text
        } else {
            palette.ink
        },
    );
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    response
}

#[allow(clippy::too_many_arguments)] // One visual row has four copy fields; a builder would add more noise than it removes.
pub fn function_row(
    ui: &mut Ui,
    palette: &Palette,
    icons: &mut IconCache,
    icon: Icon,
    title: &str,
    description: &str,
    shortcut: &str,
    shortcut_recording: bool,
) -> (Response, Response) {
    let width = ui.available_width();
    let height = FORM_ROW_HEIGHT;
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, height), Sense::hover());
    let badge_width = 120.0;
    let click_rect =
        egui::Rect::from_min_max(rect.min, egui::pos2(rect.max.x - badge_width, rect.max.y));
    let response = ui.interact(
        click_rect,
        ui.id().with(("function-row", title)),
        Sense::click(),
    );
    let hovered = response.hovered() || response.is_pointer_button_down_on();
    let fill = if hovered {
        palette.surface_2
    } else {
        palette.surface
    };
    let stroke = if hovered {
        palette.line_2
    } else {
        palette.line
    };
    ui.painter().rect(
        rect,
        CornerRadius::same(palette.radius),
        fill,
        Stroke::new(1.0_f32, stroke),
        StrokeKind::Inside,
    );

    let icon_rect = egui::Rect::from_center_size(
        egui::pos2(rect.min.x + 24.0, rect.center().y),
        Vec2::splat(22.0),
    );
    let mut child = ui.new_child(
        UiBuilder::new()
            .max_rect(icon_rect)
            .layout(Layout::centered_and_justified(egui::Direction::LeftToRight)),
    );
    let icon_color = if hovered {
        palette.primary_text
    } else {
        palette.muted
    };
    let _ = icons.show(&mut child, icon, icon_color, 20.0);

    let mut label_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(egui::Rect::from_min_max(
                egui::pos2(rect.min.x + 44.0, rect.min.y),
                egui::pos2(rect.max.x - badge_width, rect.max.y),
            ))
            .layout(Layout::left_to_right(Align::Center)),
    );
    label_ui.label(RichText::new(title).size(14.0).color(palette.ink));
    if !description.is_empty() {
        label_ui.add_space(2.0);
        label_ui
            .add(Label::new(RichText::new(description).size(12.0).color(palette.muted)).truncate());
    }

    let badge_rect = egui::Rect::from_center_size(
        egui::pos2(rect.max.x - 12.0 - 48.0, rect.center().y),
        Vec2::new(96.0, ACTION_MIN_HEIGHT),
    );
    let badge = ui.interact(
        badge_rect,
        ui.id().with(("shortcut", title)),
        Sense::click(),
    );
    let badge_fill = if shortcut_recording {
        palette.primary_soft
    } else if badge.hovered() {
        palette.surface_2
    } else {
        palette.surface_3
    };
    let badge_stroke = if shortcut_recording {
        palette.primary
    } else if badge.hovered() {
        palette.primary_text
    } else {
        palette.line_2
    };
    ui.painter().rect(
        badge_rect,
        CornerRadius::same(palette.radius_sm),
        badge_fill,
        Stroke::new(1.0_f32, badge_stroke),
        StrokeKind::Inside,
    );
    let badge_text = if shortcut_recording {
        "录制中…".to_owned()
    } else if shortcut.trim().is_empty() {
        "未设置".to_owned()
    } else {
        shortcut.to_owned()
    };
    ui.painter().text(
        badge_rect.center(),
        egui::Align2::CENTER_CENTER,
        badge_text,
        FontId::new(11.5, egui::FontFamily::Monospace),
        if shortcut_recording {
            palette.primary_text
        } else {
            palette.ink
        },
    );
    if hovered || badge.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    (response, badge)
}

pub fn switch(ui: &mut Ui, palette: &Palette, value: &mut bool) -> Response {
    let enabled = ui.is_enabled();
    let size = Vec2::new(38.0, 22.0);
    let sense = if enabled {
        Sense::click()
    } else {
        Sense::hover()
    };
    let (rect, response) = ui.allocate_exact_size(size, sense);
    if enabled && response.clicked() {
        *value = !*value;
    }
    let track = if !enabled {
        blend(palette.line_2, palette.surface, 0.35)
    } else if *value {
        palette.primary
    } else {
        palette.line_2
    };
    ui.painter()
        .rect_filled(rect, CornerRadius::same(11), track);
    let knob_x = if *value {
        rect.max.x - 11.0
    } else {
        rect.min.x + 11.0
    };
    let knob_fill = if enabled {
        palette.surface_3
    } else {
        blend(palette.surface_3, palette.surface_2, 0.45)
    };
    ui.painter()
        .circle_filled(egui::pos2(knob_x, rect.center().y), 8.0, knob_fill);
    ui.painter().circle_stroke(
        egui::pos2(knob_x, rect.center().y),
        8.0,
        Stroke::new(1.0_f32, palette.shadow_strong),
    );
    if enabled && response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    response
}

pub fn slider(
    ui: &mut Ui,
    palette: &Palette,
    value: &mut f32,
    range: std::ops::RangeInclusive<f32>,
    width: f32,
) -> Response {
    let (rect, mut response) =
        ui.allocate_exact_size(Vec2::new(width, 22.0), Sense::click_and_drag());
    let min = *range.start();
    let max = *range.end();
    if response.clicked() || response.dragged() {
        if let Some(pointer) = response.interact_pointer_pos() {
            let track_left = rect.left() + 7.0;
            let track_right = rect.right() - 7.0;
            let ratio =
                ((pointer.x - track_left) / (track_right - track_left).max(1.0)).clamp(0.0, 1.0);
            *value = min + ratio * (max - min);
            response.mark_changed();
        }
    }
    let rail = egui::Rect::from_min_max(
        egui::pos2(rect.left() + 7.0, rect.center().y - 2.0),
        egui::pos2(rect.right() - 7.0, rect.center().y + 2.0),
    );
    ui.painter()
        .rect_filled(rail, CornerRadius::same(2), palette.line_2);
    let value_ratio = if max > min {
        ((*value - min) / (max - min)).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let fill_right = rail.left() + rail.width() * value_ratio;
    ui.painter().rect_filled(
        egui::Rect::from_min_max(rail.min, egui::pos2(fill_right, rail.max.y)),
        CornerRadius::same(2),
        palette.primary,
    );
    let knob = egui::pos2(fill_right, rect.center().y);
    ui.painter().circle_filled(knob, 7.0, palette.surface_3);
    ui.painter()
        .circle_stroke(knob, 7.0, Stroke::new(1.5_f32, palette.primary));
    if response.hovered() || response.dragged() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    response
}

pub fn select_box(
    ui: &mut Ui,
    palette: &Palette,
    width: f32,
    current: &str,
    options: &[&str],
    id_source: impl std::hash::Hash,
) -> Option<usize> {
    let mut selected = options
        .iter()
        .position(|option| *option == current)
        .unwrap_or(0);
    let mut changed = None;
    egui::ComboBox::from_id_salt(id_source)
        .selected_text(
            RichText::new(options.get(selected).copied().unwrap_or(current))
                .size(13.0)
                .color(palette.ink),
        )
        .width(width)
        .show_ui(ui, |ui| {
            for (index, option) in options.iter().enumerate() {
                if ui
                    .selectable_label(index == selected, RichText::new(*option).size(13.0))
                    .clicked()
                {
                    selected = index;
                    changed = Some(index);
                }
            }
        });
    changed
}

pub fn pill(ui: &mut Ui, palette: &Palette, text: &str, tone: PillTone) -> Response {
    let (fill, fg) = match tone {
        PillTone::Neutral => (palette.surface_2, palette.ink_2),
        PillTone::Accent => (palette.primary_soft, palette.primary_text),
        PillTone::Ok => (
            crate::theme::blend(palette.ok, palette.surface, 0.14),
            palette.ok,
        ),
        PillTone::Warn => (
            crate::theme::blend(palette.warn, palette.surface, 0.16),
            palette.warn,
        ),
        PillTone::Danger => (
            crate::theme::blend(palette.danger, palette.surface, 0.12),
            palette.danger,
        ),
        PillTone::Muted => (palette.surface_2, palette.faint),
    };
    let galley = ui.painter().layout_no_wrap(
        text.to_owned(),
        FontId::new(11.0, egui::FontFamily::Proportional),
        fg,
    );
    let size = Vec2::new(galley.size().x + 16.0, 22.0);
    let (rect, response) = ui.allocate_exact_size(size, Sense::hover());
    ui.painter().rect_filled(rect, CornerRadius::same(11), fill);
    ui.painter()
        .galley(rect.center() - galley.size() / 2.0, galley, fg);
    response
}

pub fn dot(ui: &mut Ui, color: Color32, size: f32) {
    let (rect, _) = ui.allocate_exact_size(Vec2::splat(size), Sense::hover());
    ui.painter().circle_filled(rect.center(), size / 2.0, color);
}

pub fn empty_state(
    ui: &mut Ui,
    palette: &Palette,
    icons: &mut IconCache,
    icon: Icon,
    title: &str,
    body: &str,
) {
    ui.add_space(46.0);
    ui.vertical_centered(|ui| {
        let _ = icons.show(ui, icon, palette.faint, 34.0);
        ui.add_space(12.0);
        ui.label(RichText::new(title).size(16.0).color(palette.ink));
        ui.add_space(6.0);
        ui.label(RichText::new(body).size(12.5).color(palette.muted));
    });
    ui.add_space(46.0);
}

pub fn search_field(
    ui: &mut Ui,
    palette: &Palette,
    icons: &mut IconCache,
    query: &mut String,
    hint: &str,
    width: f32,
    focus: bool,
) -> Response {
    search_field_impl(ui, palette, icons, query, hint, width, focus, false)
}

pub fn search_field_with_keycap(
    ui: &mut Ui,
    palette: &Palette,
    icons: &mut IconCache,
    query: &mut String,
    hint: &str,
    width: f32,
    focus: bool,
) -> Response {
    search_field_impl(ui, palette, icons, query, hint, width, focus, true)
}

#[allow(clippy::too_many_arguments)]
fn search_field_impl(
    ui: &mut Ui,
    palette: &Palette,
    icons: &mut IconCache,
    query: &mut String,
    hint: &str,
    width: f32,
    focus: bool,
    keycap: bool,
) -> Response {
    let height = 34.0;
    let (rect, response) = ui.allocate_exact_size(Vec2::new(width, height), Sense::click());
    let focused = ui.memory(|memory| memory.has_focus(response.id));
    let fill = palette.surface;
    let stroke = if focused {
        palette.primary_text
    } else {
        palette.line_2
    };
    ui.painter().rect(
        rect,
        CornerRadius::same(palette.radius_sm),
        fill,
        Stroke::new(1.0_f32, stroke),
        StrokeKind::Inside,
    );
    let icon_rect = egui::Rect::from_center_size(
        egui::pos2(rect.min.x + 17.0, rect.center().y),
        Vec2::splat(14.0),
    );
    let mut icon_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(icon_rect)
            .layout(Layout::centered_and_justified(egui::Direction::LeftToRight)),
    );
    let _ = icons.show(&mut icon_ui, Icon::Search, palette.faint, 14.0);
    let text_right = if keycap {
        rect.max.x - 46.0
    } else {
        rect.max.x - 10.0
    };
    let text_rect = egui::Rect::from_min_max(
        egui::pos2(rect.min.x + 32.0, rect.min.y + 2.0),
        egui::pos2(text_right, rect.max.y - 2.0),
    );
    let mut text_ui = ui.new_child(UiBuilder::new().max_rect(text_rect));
    let edit = egui::TextEdit::singleline(query)
        .frame(false)
        .hint_text(RichText::new(hint).size(12.5).color(palette.faint))
        .font(FontId::new(13.0, egui::FontFamily::Proportional))
        .desired_width(text_rect.width())
        .vertical_align(Align::Center);
    let edit_response = text_ui.add(edit);
    if focus {
        edit_response.request_focus();
    }
    if keycap {
        let key_text = "Ctrl K";
        let key_galley = ui.painter().layout_no_wrap(
            key_text.to_owned(),
            FontId::new(10.0, egui::FontFamily::Monospace),
            palette.muted,
        );
        let key_size = Vec2::new(key_galley.size().x + 8.0, 18.0);
        let key_rect = egui::Rect::from_center_size(
            egui::pos2(rect.max.x - 8.0 - key_size.x / 2.0, rect.center().y),
            key_size,
        );
        ui.painter().rect(
            key_rect,
            CornerRadius::same(5),
            palette.surface,
            Stroke::new(1.0_f32, palette.line_2),
            StrokeKind::Inside,
        );
        ui.painter().galley(
            key_rect.center() - key_galley.size() / 2.0,
            key_galley,
            palette.muted,
        );
    }
    response | edit_response
}

pub fn keycap(ui: &mut Ui, palette: &Palette, text: &str) {
    let galley = ui.painter().layout_no_wrap(
        text.to_owned(),
        FontId::new(10.5, egui::FontFamily::Monospace),
        palette.muted,
    );
    let size = Vec2::new(galley.size().x + 10.0, 18.0);
    let (rect, _) = ui.allocate_exact_size(size, Sense::hover());
    ui.painter().rect(
        rect,
        CornerRadius::same(5),
        palette.surface,
        Stroke::new(1.0_f32, palette.line_2),
        StrokeKind::Inside,
    );
    ui.painter()
        .galley(rect.center() - galley.size() / 2.0, galley, palette.muted);
}

pub fn format_int(value: i64) -> String {
    let negative = value < 0;
    let mut digits = value.unsigned_abs().to_string();
    let mut out = String::new();
    while digits.len() > 3 {
        let split = digits.len() - 3;
        out.insert_str(0, &format!(",{}", &digits[split..]));
        digits.truncate(split);
    }
    out.insert_str(0, &digits);
    if negative {
        out.insert(0, '-');
    }
    out
}

pub fn format_tokens(lang: Language, value: u64) -> String {
    if lang.is_english() {
        if value >= 1_000_000_000 {
            format!("{:.1}B", value as f64 / 1_000_000_000.0)
        } else if value >= 1_000_000 {
            format!("{:.1}M", value as f64 / 1_000_000.0)
        } else if value >= 1_000 {
            format!("{:.1}K", value as f64 / 1_000.0)
        } else {
            value.to_string()
        }
    } else if value >= 100_000_000 {
        format!("{:.1}亿", value as f64 / 100_000_000.0)
    } else if value >= 10_000 {
        format!("{:.1}万", value as f64 / 10_000.0)
    } else {
        format_int(value as i64)
    }
}

pub fn format_bytes(bytes: u64) -> String {
    const UNITS: [&str; 4] = ["B", "KiB", "MiB", "GiB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} B")
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

pub fn centered_content(ui: &mut Ui, add: impl FnOnce(&mut Ui)) {
    let width = content_width(ui);
    let side = ((ui.available_width() - width) / 2.0).max(0.0);
    ui.horizontal(|ui| {
        ui.add_space(side);
        ui.vertical(|ui| {
            ui.set_width(width);
            add(ui);
        });
    });
}

pub fn page_shell(ui: &mut Ui, add: impl FnOnce(&mut Ui)) {
    egui::ScrollArea::vertical()
        .auto_shrink([false, false])
        .scroll_bar_visibility(egui::scroll_area::ScrollBarVisibility::VisibleWhenNeeded)
        .show(ui, |ui| {
            ui.add_space(24.0);
            centered_content(ui, |ui| {
                add(ui);
                ui.add_space(42.0);
            });
        });
}

pub fn action_row(ui: &mut Ui, add: impl FnOnce(&mut Ui)) {
    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 8.0;
        add(ui);
    });
}
