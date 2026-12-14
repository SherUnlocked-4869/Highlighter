//! 截图历史 (Capture history): the capture index plus its batch actions.
//!
//! The page keeps the WebView metrics from `config/config.css`: a four-column
//! stats strip, one filter card, the batch bar and the auto-fill thumbnail grid
//! (`minmax(240px, 1fr)`, 16px gap, 158px thumbnail plate). Only local view
//! state (search, filters, selection, pagination) changes here; mutations call
//! the Electron bridge, which remains the only writer of the history store.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use chrono::{Local, TimeZone};
use egui::{
    Align, Color32, CornerRadius, Direction, FontFamily, FontId, Label, Layout, Rect, RichText,
    Sense, Shadow, Stroke, StrokeKind, Ui, UiBuilder, Vec2,
};

use crate::data::history::HistoryEntry;
use crate::data::Workspace;
use crate::i18n::{pick, t, Language};
use crate::icons::{Icon, IconCache};
use crate::theme::{Palette, CONTENT_MAX_WIDTH};
use crate::ui::widgets::{self, ButtonKind};
use crate::ui::PageCtx;

const PAGE_SIZE: usize = 24;
const GRID_GAP: f32 = 16.0;
const GRID_MIN_COLUMN: f32 = 240.0;
const THUMBNAIL_HEIGHT: f32 = 158.0;
const META_HEIGHT: f32 = 32.0;
const ACTIONS_HEIGHT: f32 = 46.0;
const CARD_HEIGHT: f32 = THUMBNAIL_HEIGHT + META_HEIGHT + ACTIONS_HEIGHT;
const STATS_HEIGHT: f32 = 72.0;
const FILTERS_HEIGHT: f32 = 58.0;
const BATCH_HEIGHT: f32 = 46.0;
const SECTION_GAP: f32 = 14.0;
pub struct HistoryState {
    pub query: String,
    pub source: String,
    pub tag: String,
    pub limit: usize,
    pub selected: std::collections::BTreeSet<String>,
    pub stats: Option<HistoryStats>,
    pub confirm_clear: bool,
    pending: Vec<(u64, String)>,
}

impl Default for HistoryState {
    fn default() -> Self {
        Self {
            query: String::new(),
            source: String::new(),
            tag: String::new(),
            limit: PAGE_SIZE,
            selected: Default::default(),
            stats: None,
            confirm_clear: false,
            pending: Vec::new(),
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct HistoryStats {
    pub space_bytes: u64,
    pub available: usize,
    pub missing: usize,
    pub total: usize,
}

pub fn render(ui: &mut Ui, data: &Workspace, state: &mut HistoryState, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    poll_requests(state, ctx);
    if !state.pending.is_empty() {
        ui.ctx()
            .request_repaint_after(std::time::Duration::from_millis(60));
    }

    widgets::page_header(
        ui,
        palette,
        crate::ui::Route::History.title(lang),
        crate::ui::Route::History.description(lang),
        |ui| {
            if widgets::button(
                ui,
                palette,
                t(lang, "config.history.clear-all"),
                ButtonKind::Danger,
            )
            .clicked()
            {
                state.confirm_clear = true;
            }
            if widgets::button(
                ui,
                palette,
                t(lang, "config.history.cleanup-invalid"),
                ButtonKind::Subtle,
            )
            .clicked()
            {
                request(
                    ctx,
                    state,
                    "history.cleanup",
                    serde_json::json!({}),
                    pick(lang, "已清理失效记录", "Invalid records cleaned up"),
                );
            }
        },
    );

    if state.confirm_clear {
        ui.add_space(8.0);
        widgets::card(ui, palette, |ui| {
            ui.add_space(10.0);
            widgets::section_note(
                ui,
                palette,
                pick(
                    lang,
                    "确定清空全部截图历史？文件与记录都会被删除，此操作不可撤销。",
                    "Clear all capture history? Files and records are deleted; this cannot be undone.",
                ),
            );
            ui.add_space(8.0);
            widgets::action_row(ui, |ui| {
                if widgets::button(
                    ui,
                    palette,
                    pick(lang, "确认清空", "Clear everything"),
                    ButtonKind::Danger,
                )
                .clicked()
                {
                    request(
                        ctx,
                        state,
                        "history.clear",
                        serde_json::json!({}),
                        pick(lang, "截图历史已清空", "Capture history cleared"),
                    );
                    state.confirm_clear = false;
                }
                if widgets::button(
                    ui,
                    palette,
                    pick(lang, "取消", "Cancel"),
                    ButtonKind::Subtle,
                )
                .clicked()
                {
                    state.confirm_clear = false;
                }
            });
            ui.add_space(10.0);
        });
    }

    if state.stats.is_none() {
        state.stats = Some(collect_stats(data));
    }
    let stats = state.stats.unwrap_or_default();
    state
        .selected
        .retain(|id| data.history.iter().any(|entry| &entry.id == id));

    stats_card(ui, palette, lang, stats);
    ui.add_space(SECTION_GAP);

    filters_card(ui, data, state, ctx);
    ui.add_space(SECTION_GAP);

    let filtered = filtered_entries(data, state, lang);
    let loaded_count = filtered.len().min(state.limit.max(PAGE_SIZE));
    batch_bar(ui, palette, lang, &filtered[..loaded_count], state, ctx);
    ui.add_space(SECTION_GAP);

    history_grid(
        ui,
        &filtered[..loaded_count],
        data.history.is_empty(),
        state,
        ctx,
        lang,
    );

    if filtered.len() > loaded_count {
        ui.add_space(20.0);
        ui.vertical_centered(|ui| {
            if widgets::button(
                ui,
                palette,
                t(lang, "config.history.load-more"),
                ButtonKind::Default,
            )
            .clicked()
            {
                state.limit = state.limit.saturating_add(PAGE_SIZE);
            }
        });
        ui.add_space(20.0);
    }
}

fn stats_card(ui: &mut Ui, palette: &Palette, lang: Language, stats: HistoryStats) {
    let cells = [
        (
            widgets::format_bytes(stats.space_bytes),
            t(lang, "config.history.stats-space").to_owned(),
            palette.ink,
        ),
        (
            widgets::format_int(stats.available as i64),
            t(lang, "config.history.stats-available").to_owned(),
            palette.ink,
        ),
        (
            widgets::format_int(stats.missing as i64),
            t(lang, "config.history.stats-missing").to_owned(),
            if stats.missing > 0 {
                palette.danger
            } else {
                palette.ink
            },
        ),
        (
            "—".to_owned(),
            t(lang, "config.history.stats-orphan").replace("{size}", "—"),
            palette.ink,
        ),
    ];

    widgets::card(ui, palette, |ui| {
        let width = ui.available_width();
        let (rect, _) = ui.allocate_exact_size(Vec2::new(width, STATS_HEIGHT), Sense::hover());
        let cell_width = width / cells.len() as f32;
        for (index, (value, label, value_color)) in cells.iter().enumerate() {
            let cell = Rect::from_min_size(
                rect.min + Vec2::new(cell_width * index as f32, 0.0),
                Vec2::new(cell_width, STATS_HEIGHT),
            );
            if index > 0 {
                ui.painter().vline(
                    cell.left(),
                    cell.y_range(),
                    Stroke::new(1.0_f32, palette.line),
                );
            }
            let mut cell_ui = ui.new_child(
                UiBuilder::new()
                    .max_rect(Rect::from_min_max(
                        cell.min + Vec2::new(16.0, 15.0),
                        cell.max - Vec2::new(16.0, 10.0),
                    ))
                    .layout(Layout::top_down(Align::Min)),
            );
            cell_ui.spacing_mut().item_spacing.y = 4.0;
            cell_ui.label(
                RichText::new(value.as_str())
                    .font(FontId::new(19.0, FontFamily::Monospace))
                    .color(*value_color),
            );
            cell_ui.add(
                Label::new(
                    RichText::new(label.as_str())
                        .size(11.0)
                        .color(palette.muted),
                )
                .truncate(),
            );
        }
    });
}

fn filters_card(ui: &mut Ui, data: &Workspace, state: &mut HistoryState, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    let sources = source_values(data);
    if !state.source.is_empty() && !sources.iter().any(|source| source == &state.source) {
        state.source.clear();
    }
    let tags = tag_values(data);
    if !state.tag.is_empty() && !tags.iter().any(|tag| tag == &state.tag) {
        state.tag.clear();
    }

    let all_sources = t(lang, "config.history.all-sources");
    let all_tags = t(lang, "config.history.all-tags");
    let mut source_labels: Vec<String> = Vec::with_capacity(sources.len() + 1);
    source_labels.push(all_sources.to_owned());
    source_labels.extend(sources.iter().map(|source| source_label(lang, source)));
    let mut tag_labels: Vec<String> = Vec::with_capacity(tags.len() + 1);
    tag_labels.push(all_tags.to_owned());
    tag_labels.extend(tags.iter().cloned());
    let source_current = if state.source.is_empty() {
        all_sources.to_owned()
    } else {
        source_label(lang, &state.source)
    };
    let tag_current = if state.tag.is_empty() {
        all_tags.to_owned()
    } else {
        state.tag.clone()
    };
    let source_refs: Vec<&str> = source_labels.iter().map(String::as_str).collect();
    let tag_refs: Vec<&str> = tag_labels.iter().map(String::as_str).collect();

    widgets::card(ui, palette, |ui| {
        let width = ui.available_width();
        ui.allocate_ui_with_layout(
            Vec2::new(width, FILTERS_HEIGHT),
            Layout::left_to_right(Align::Center),
            |ui| {
                ui.spacing_mut().item_spacing.x = 10.0;
                ui.add_space(14.0);
                let search_width = (width - 28.0 - 300.0 - 64.0 - 30.0).max(120.0);
                widgets::search_field(
                    ui,
                    palette,
                    ctx.icons,
                    &mut state.query,
                    t(lang, "config.history.search-placeholder"),
                    search_width,
                    false,
                );
                let source_choice = ui
                    .allocate_ui_with_layout(
                        Vec2::new(150.0, 34.0),
                        Layout::left_to_right(Align::Center),
                        |ui| {
                            widgets::select_box(
                                ui,
                                palette,
                                150.0,
                                &source_current,
                                &source_refs,
                                "history-source-filter",
                            )
                        },
                    )
                    .inner;
                if let Some(index) = source_choice {
                    state.source = if index == 0 {
                        String::new()
                    } else {
                        sources[index - 1].clone()
                    };
                }
                let tag_choice = ui
                    .allocate_ui_with_layout(
                        Vec2::new(150.0, 34.0),
                        Layout::left_to_right(Align::Center),
                        |ui| {
                            widgets::select_box(
                                ui,
                                palette,
                                150.0,
                                &tag_current,
                                &tag_refs,
                                "history-tag-filter",
                            )
                        },
                    )
                    .inner;
                if let Some(index) = tag_choice {
                    state.tag = if index == 0 {
                        String::new()
                    } else {
                        tags[index - 1].clone()
                    };
                }

                let filtered = filtered_entries(data, state, lang);
                let total = filtered.len();
                let loaded = total.min(state.limit.max(PAGE_SIZE));
                let count_text = if total > loaded {
                    t(lang, "config.history.count-of-total")
                        .replace("{loaded}", &loaded.to_string())
                        .replace("{total}", &total.to_string())
                } else {
                    t(lang, "config.history.count-total").replace("{total}", &total.to_string())
                };
                ui.allocate_ui_with_layout(
                    Vec2::new(64.0, 34.0),
                    Layout::right_to_left(Align::Center),
                    |ui| {
                        ui.add(
                            Label::new(RichText::new(count_text).size(12.0).color(palette.muted))
                                .truncate(),
                        );
                    },
                );
            },
        );
    });
}

fn batch_bar(
    ui: &mut Ui,
    palette: &Palette,
    lang: Language,
    loaded: &[&HistoryEntry],
    state: &mut HistoryState,
    ctx: &mut PageCtx,
) {
    let all_selected = !loaded.is_empty()
        && loaded
            .iter()
            .all(|entry| state.selected.contains(&entry.id));
    let selected_count = state.selected.len();
    widgets::card(ui, palette, |ui| {
        let width = ui.available_width();
        ui.allocate_ui_with_layout(
            Vec2::new(width, BATCH_HEIGHT),
            Layout::left_to_right(Align::Center),
            |ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                ui.add_space(14.0);
                if selection_box(ui, palette, ctx.icons, all_selected, false).clicked() {
                    if all_selected {
                        for entry in loaded {
                            state.selected.remove(&entry.id);
                        }
                    } else {
                        for entry in loaded {
                            state.selected.insert(entry.id.clone());
                        }
                    }
                }
                ui.label(
                    RichText::new(t(lang, "config.history.select-all"))
                        .size(13.0)
                        .color(palette.ink),
                );
                ui.label(
                    RichText::new(
                        t(lang, "config.history.selected-count")
                            .replace("{count}", &selected_count.to_string()),
                    )
                    .size(12.0)
                    .color(palette.muted),
                );
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    ui.add_space(14.0);
                    if widgets::button(
                        ui,
                        palette,
                        t(lang, "config.history.delete-selected"),
                        ButtonKind::Danger,
                    )
                    .clicked()
                    {
                        if selected_count == 0 {
                            ctx.toast(pick(lang, "请先选择截图", "Select a capture first"));
                        } else {
                            let ids = state.selected.iter().cloned().collect::<Vec<_>>();
                            request(
                                ctx,
                                state,
                                "history.delete-many",
                                serde_json::json!({ "ids": ids }),
                                pick(lang, "已删除所选截图", "Selected captures deleted"),
                            );
                            state.selected.clear();
                        }
                    }
                    if widgets::button(
                        ui,
                        palette,
                        t(lang, "config.history.export-pdf"),
                        ButtonKind::Default,
                    )
                    .clicked()
                    {
                        if selected_count == 0 {
                            ctx.toast(pick(lang, "请先选择截图", "Select a capture first"));
                        } else {
                            let ids = state.selected.iter().cloned().collect::<Vec<_>>();
                            request(
                                ctx,
                                state,
                                "history.export-pdf",
                                serde_json::json!({ "ids": ids }),
                                pick(lang, "PDF 已导出", "PDF exported"),
                            );
                        }
                    }
                    if widgets::button(
                        ui,
                        palette,
                        t(lang, "config.history.export-selected"),
                        ButtonKind::Default,
                    )
                    .clicked()
                    {
                        if selected_count == 0 {
                            ctx.toast(pick(lang, "请先选择截图", "Select a capture first"));
                        } else {
                            let ids = state.selected.iter().cloned().collect::<Vec<_>>();
                            request(
                                ctx,
                                state,
                                "history.export",
                                serde_json::json!({ "ids": ids }),
                                pick(lang, "所选截图已导出", "Selected captures exported"),
                            );
                        }
                    }
                });
            },
        );
    });
}

fn history_grid(
    ui: &mut Ui,
    entries: &[&HistoryEntry],
    workspace_empty: bool,
    state: &mut HistoryState,
    ctx: &mut PageCtx,
    lang: Language,
) {
    let palette = ctx.palette;
    if entries.is_empty() {
        let body = if workspace_empty {
            pick(
                lang,
                "完成一次截图后会自动记录在这里。",
                "A finished capture shows up here automatically.",
            )
        } else {
            pick(
                lang,
                "调整搜索或筛选条件后再试。",
                "Try a different search or filter.",
            )
        };
        widgets::empty_state(
            ui,
            palette,
            ctx.icons,
            Icon::History,
            t(lang, "config.history.empty"),
            body,
        );
        return;
    }

    let available = ui.available_width().min(CONTENT_MAX_WIDTH);
    let columns = (((available + GRID_GAP) / (GRID_MIN_COLUMN + GRID_GAP)).floor() as usize).max(1);
    let column_width =
        ((available - GRID_GAP * (columns - 1) as f32) / columns as f32).max(GRID_MIN_COLUMN);

    ui.scope(|ui| {
        ui.spacing_mut().item_spacing.y = 0.0;
        for (row_index, row) in entries.chunks(columns).enumerate() {
            if row_index > 0 {
                ui.add_space(GRID_GAP);
            }
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = GRID_GAP;
                for entry in row {
                    history_card(ui, entry, column_width, palette, lang, state, ctx);
                }
            });
        }
    });
}

fn history_card(
    ui: &mut Ui,
    entry: &HistoryEntry,
    width: f32,
    palette: &Palette,
    lang: Language,
    state: &mut HistoryState,
    ctx: &mut PageCtx,
) {
    let _ = ui.push_id(entry.id.as_str(), |ui| {
        let (rect, _) = ui.allocate_exact_size(Vec2::new(width, CARD_HEIGHT), Sense::hover());
        let hovered = ui.rect_contains_pointer(rect);
        let selected = state.selected.contains(&entry.id);
        let radius = CornerRadius::same(palette.radius_lg);
        ui.painter().add(
            Shadow {
                offset: [0, 2],
                blur: 10,
                spread: 0,
                color: palette.shadow,
            }
            .as_shape(rect, radius),
        );
        let fill = if hovered {
            palette.surface_2
        } else {
            palette.surface
        };
        ui.painter().rect_filled(rect, radius, fill);

        let original_path = entry.original().to_string_lossy().into_owned();
        let thumb_rect = Rect::from_min_size(rect.min, Vec2::new(width, THUMBNAIL_HEIGHT));
        let thumb_response = ui.interact(thumb_rect, ui.id().with("thumbnail"), Sense::click());
        let top_radius = CornerRadius {
            nw: palette.radius_lg,
            ne: palette.radius_lg,
            sw: 0,
            se: 0,
        };
        ui.painter()
            .rect_filled(thumb_rect, top_radius, palette.surface_2);
        if let Some(texture) = ctx.images.texture(ui.ctx(), entry.thumbnail(), 480) {
            let texture_size = texture.size_vec2();
            if texture_size.x > 0.0 && texture_size.y > 0.0 {
                let scale =
                    (thumb_rect.width() / texture_size.x).min(thumb_rect.height() / texture_size.y);
                let image_rect = Rect::from_center_size(thumb_rect.center(), texture_size * scale);
                ui.painter().image(
                    texture.id(),
                    image_rect,
                    Rect::from_min_max(egui::pos2(0.0, 0.0), egui::pos2(1.0, 1.0)),
                    Color32::WHITE,
                );
            }
        } else {
            let mut unavailable_ui = ui.new_child(
                UiBuilder::new()
                    .max_rect(thumb_rect)
                    .layout(Layout::centered_and_justified(Direction::LeftToRight)),
            );
            unavailable_ui.add(
                Label::new(
                    RichText::new(t(lang, "config.history.thumbnail-unavailable"))
                        .size(12.0)
                        .color(palette.muted),
                )
                .truncate(),
            );
        }
        ui.painter().rect_stroke(
            thumb_rect,
            top_radius,
            Stroke::new(1.0_f32, palette.line),
            StrokeKind::Inside,
        );

        let plate_rect = Rect::from_min_size(
            egui::pos2(thumb_rect.right() - 9.0 - 28.0, thumb_rect.top() + 9.0),
            Vec2::splat(28.0),
        );
        let mut checkbox_ui = ui.new_child(
            UiBuilder::new()
                .max_rect(plate_rect)
                .layout(Layout::centered_and_justified(Direction::LeftToRight)),
        );
        let checkbox = selection_box(&mut checkbox_ui, palette, ctx.icons, selected, true);
        if checkbox.clicked() {
            if selected {
                state.selected.remove(&entry.id);
            } else {
                state.selected.insert(entry.id.clone());
            }
        } else if thumb_response.clicked() {
            ctx.preview(original_path.clone());
        }
        if ui.rect_contains_pointer(thumb_rect) {
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }

        let meta_rect = Rect::from_min_size(
            egui::pos2(rect.left(), thumb_rect.bottom()),
            Vec2::new(width, META_HEIGHT),
        );
        let meta_inner = Rect::from_min_max(
            meta_rect.min + Vec2::new(13.0, 0.0),
            egui::pos2(meta_rect.right() - 13.0, meta_rect.bottom()),
        );
        let mut meta_ui = ui.new_child(
            UiBuilder::new()
                .max_rect(meta_inner)
                .layout(Layout::left_to_right(Align::Center)),
        );
        meta_ui.spacing_mut().item_spacing.x = 10.0;
        let dimensions = if entry.width > 0 && entry.height > 0 {
            format!("{}×{}", entry.width, entry.height)
        } else {
            String::new()
        };
        meta_ui.add_sized(
            [104.0, 18.0],
            Label::new(
                RichText::new(format_time(entry.created_at))
                    .size(12.5)
                    .strong()
                    .color(palette.ink),
            )
            .wrap_mode(egui::TextWrapMode::Truncate),
        );
        meta_ui.add_sized(
            [(meta_inner.width() - 114.0).max(40.0), 18.0],
            Label::new(
                RichText::new(format!(
                    "{} · {}",
                    source_label(lang, &entry.source),
                    dimensions
                ))
                .size(11.0)
                .family(FontFamily::Monospace)
                .color(palette.muted),
            )
            .wrap_mode(egui::TextWrapMode::Truncate),
        );

        let actions_rect = Rect::from_min_size(
            egui::pos2(rect.left(), meta_rect.bottom()),
            Vec2::new(width, ACTIONS_HEIGHT),
        );
        let actions_inner = Rect::from_min_max(
            actions_rect.min + Vec2::new(10.0, 0.0),
            egui::pos2(actions_rect.right() - 10.0, actions_rect.bottom()),
        );
        let mut actions_ui = ui.new_child(
            UiBuilder::new()
                .max_rect(actions_inner)
                .layout(Layout::left_to_right(Align::Center)),
        );
        actions_ui.spacing_mut().item_spacing.x = 6.0;
        if widgets::button(
            &mut actions_ui,
            palette,
            pick(lang, "预览", "Preview"),
            ButtonKind::Subtle,
        )
        .clicked()
        {
            ctx.preview(original_path.clone());
        }
        if widgets::button(
            &mut actions_ui,
            palette,
            t(lang, "config.history.action-copy"),
            ButtonKind::Subtle,
        )
        .clicked()
        {
            request(
                ctx,
                state,
                "history.copy",
                serde_json::json!({ "id": entry.id }),
                pick(
                    lang,
                    "截图已复制到剪贴板",
                    "Capture copied to the clipboard",
                ),
            );
        }
        if widgets::button(
            &mut actions_ui,
            palette,
            pick(lang, "打开位置", "Reveal"),
            ButtonKind::Subtle,
        )
        .clicked()
        {
            request(
                ctx,
                state,
                "history.reveal",
                serde_json::json!({ "id": entry.id }),
                pick(lang, "已在资源管理器中定位", "Revealed in Explorer"),
            );
        }
        if widgets::button(
            &mut actions_ui,
            palette,
            t(lang, "config.history.action-delete"),
            ButtonKind::Danger,
        )
        .clicked()
        {
            request(
                ctx,
                state,
                "history.delete",
                serde_json::json!({ "id": entry.id }),
                pick(lang, "截图已删除", "Capture deleted"),
            );
            state.selected.remove(&entry.id);
        }

        let stroke = if selected {
            Stroke::new(2.0_f32, palette.primary)
        } else if hovered {
            Stroke::new(1.0_f32, palette.line_2)
        } else {
            Stroke::new(1.0_f32, palette.line)
        };
        ui.painter()
            .rect_stroke(rect, radius, stroke, StrokeKind::Inside);
    });
}

fn selection_box(
    ui: &mut Ui,
    palette: &Palette,
    icons: &mut IconCache,
    checked: bool,
    plate: bool,
) -> egui::Response {
    let hit_size = if plate { 28.0 } else { 16.0 };
    let (rect, response) = ui.allocate_exact_size(Vec2::splat(hit_size), Sense::click());
    let box_rect = if plate {
        ui.painter().add(
            Shadow {
                offset: [0, 1],
                blur: 4,
                spread: 0,
                color: palette.shadow,
            }
            .as_shape(rect, CornerRadius::same(palette.radius_sm)),
        );
        ui.painter().rect(
            rect,
            CornerRadius::same(palette.radius_sm),
            crate::theme::with_alpha(palette.surface, 235),
            Stroke::new(1.0_f32, palette.line),
            StrokeKind::Inside,
        );
        Rect::from_center_size(rect.center(), Vec2::splat(16.0))
    } else {
        rect
    };
    let fill = if checked {
        palette.primary
    } else if response.hovered() {
        palette.surface_2
    } else {
        palette.surface
    };
    let stroke = if checked || response.hovered() {
        palette.primary
    } else {
        palette.line_2
    };
    ui.painter().rect(
        box_rect,
        CornerRadius::same(4),
        fill,
        Stroke::new(1.0_f32, stroke),
        StrokeKind::Inside,
    );
    if checked {
        let mut icon_ui = ui.new_child(
            UiBuilder::new()
                .max_rect(box_rect)
                .layout(Layout::centered_and_justified(Direction::LeftToRight)),
        );
        let _ = icons.show(&mut icon_ui, Icon::Check, palette.on_primary, 11.0);
    }
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    response
}

fn request(
    ctx: &mut PageCtx,
    state: &mut HistoryState,
    method: &str,
    params: serde_json::Value,
    success: &str,
) {
    let id = ctx.bridge.call(method, params);
    state.pending.push((id, success.to_owned()));
}

fn poll_requests(state: &mut HistoryState, ctx: &mut PageCtx) {
    let mut remaining = Vec::new();
    for (id, success) in std::mem::take(&mut state.pending) {
        match ctx.bridge.take(id) {
            Some(crate::bridge::Reply::Ok(_)) => ctx.toast(success),
            Some(crate::bridge::Reply::Err(message)) => ctx.toast(message),
            None => remaining.push((id, success)),
        }
    }
    state.pending = remaining;
}

fn filtered_entries<'a>(
    data: &'a Workspace,
    state: &HistoryState,
    lang: Language,
) -> Vec<&'a HistoryEntry> {
    let query = state.query.trim().to_lowercase();
    let tag_wanted = state.tag.to_lowercase();
    data.history
        .iter()
        .filter(|entry| {
            if !state.source.is_empty() && entry.source != state.source {
                return false;
            }
            if !tag_wanted.is_empty()
                && !entry
                    .tags
                    .iter()
                    .any(|tag| tag.trim().to_lowercase() == tag_wanted)
            {
                return false;
            }
            if query.is_empty() {
                return true;
            }
            let haystack = format!(
                "{} {} {} {} {} {} {}",
                entry.id,
                entry.file_path,
                entry.source,
                entry.action,
                source_label(lang, &entry.source),
                entry.tags.join(" "),
                format_time(entry.created_at)
            );
            haystack.to_lowercase().contains(&query)
        })
        .collect()
}

fn source_values(data: &Workspace) -> Vec<String> {
    let mut values = BTreeSet::new();
    for entry in &data.history {
        if !entry.source.is_empty() {
            values.insert(entry.source.clone());
        }
    }
    values.into_iter().collect()
}

fn tag_values(data: &Workspace) -> Vec<String> {
    let mut values = BTreeSet::new();
    for entry in &data.history {
        for tag in &entry.tags {
            let tag = tag.trim();
            if !tag.is_empty() {
                values.insert(tag.to_owned());
            }
        }
    }
    values.into_iter().collect()
}

fn source_label(lang: Language, source: &str) -> String {
    match source {
        "capture" | "region" => t(lang, "config.history.source.region"),
        "long" | "long-capture" => t(lang, "config.history.source.long-capture"),
        "window" => pick(lang, "窗口截图", "Window capture"),
        "focused-window" => t(lang, "config.history.source.focused-window"),
        "file" => t(lang, "config.history.source.file"),
        "history" => t(lang, "config.history.source.history"),
        "quick-save" => t(lang, "config.history.source.quick-save"),
        "save-as" => t(lang, "config.history.source.save-as"),
        "fullscreen" | "full-screen" => pick(lang, "全屏截图", "Full-screen capture"),
        "" => pick(lang, "截图", "Capture"),
        other => other,
    }
    .to_owned()
}

fn format_time(created_at: i64) -> String {
    if created_at <= 0 {
        return "—".to_owned();
    }
    Local
        .timestamp_millis_opt(created_at)
        .single()
        .map(|time| time.format("%Y/%m/%d %H:%M").to_string())
        .unwrap_or_else(|| "—".to_owned())
}

fn collect_stats(data: &Workspace) -> HistoryStats {
    let mut counted: BTreeSet<PathBuf> = BTreeSet::new();
    let mut space_bytes = 0u64;
    let mut available = 0usize;
    for entry in &data.history {
        let original = entry.original();
        if original.is_file() {
            available += 1;
            if counted.insert(original.clone()) {
                space_bytes += file_len(&original);
            }
        }
        let thumbnail = entry.thumbnail();
        if thumbnail != original && thumbnail.is_file() && counted.insert(thumbnail.clone()) {
            space_bytes += file_len(&thumbnail);
        }
    }
    HistoryStats {
        space_bytes,
        available,
        missing: data.history.len().saturating_sub(available),
        total: data.history.len(),
    }
}

fn file_len(path: &Path) -> u64 {
    std::fs::metadata(path)
        .map(|metadata| metadata.len())
        .unwrap_or(0)
}
