//! 用量 (AI CLI token usage): coverage strip, activity heatmap, daily trend and totals.
//!
//! Every number comes from Workspace.usage, a read-only aggregate of the local
//! usage/usage.db. Period tabs and source chips only change what is drawn; they
//! never mutate or re-query the snapshot.

use chrono::{DateTime, Datelike, Local};
use egui::{
    Align, Align2, Color32, CornerRadius, FontId, Layout, Mesh, Rect, Response, RichText, Sense,
    Shape, Stroke, StrokeKind, Ui, UiBuilder, Vec2, WidgetInfo, WidgetType,
};

use crate::data::usage::{DailyUsage, ModelUsage, UsageSource, UsageSummary};
use crate::data::Workspace;
use crate::i18n::{pick, Language};
use crate::icons::Icon;
use crate::theme::{blend, display_font, with_alpha, Mode, Palette};
use crate::ui::widgets;
use crate::ui::PageCtx;

const HEAT_WEEKS: usize = 26;
const CARD_PAD_X: f32 = 18.0;
const PAIR_CARD_MIN_HEIGHT: f32 = 224.0;
const BOTTOM_CARD_MIN_HEIGHT: f32 = 356.0;
const SUPPORTED_SOURCES: [(&str, &str); 3] = [
    ("codex", "Codex"),
    ("dsh", "DeepSeek Harness"),
    ("opencode", "OpenCode"),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UsagePeriod {
    Day,
    Week,
    Month,
    Total,
    Custom,
}

pub struct UsageState {
    pub period: UsagePeriod,
    pub source_filter: Option<String>,
    pub confirm_clear: bool,
    pending: Vec<(u64, String)>,
}

impl Default for UsageState {
    fn default() -> Self {
        Self {
            period: UsagePeriod::Total,
            source_filter: None,
            confirm_clear: false,
            pending: Vec::new(),
        }
    }
}

impl UsagePeriod {
    const ORDER: [UsagePeriod; 5] = [
        UsagePeriod::Day,
        UsagePeriod::Week,
        UsagePeriod::Month,
        UsagePeriod::Total,
        UsagePeriod::Custom,
    ];

    fn label(self, lang: Language) -> &'static str {
        match self {
            Self::Day => pick(lang, "日", "Day"),
            Self::Week => pick(lang, "周", "Week"),
            Self::Month => pick(lang, "月", "Month"),
            Self::Total => pick(lang, "总计", "Total"),
            Self::Custom => pick(lang, "自定义", "Custom"),
        }
    }

    fn window(self) -> Option<usize> {
        match self {
            Self::Day => Some(1),
            Self::Week => Some(7),
            Self::Month => Some(30),
            Self::Total | Self::Custom => None,
        }
    }
}

pub fn render(ui: &mut Ui, data: &Workspace, state: &mut UsageState, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    poll_requests(state, ctx);
    if !state.pending.is_empty() {
        ui.ctx()
            .request_repaint_after(std::time::Duration::from_millis(80));
    }
    widgets::page_header(
        ui,
        palette,
        crate::ui::Route::Usage.title(lang),
        crate::ui::Route::Usage.description(lang),
        |ui| {
            let response = widgets::icon_button(
                ui,
                palette,
                ctx.icons,
                Icon::Refresh,
                16.0,
                pick(lang, "刷新用量", "Refresh usage"),
            );
            if response.clicked() {
                request(
                    ctx,
                    state,
                    "usage.refresh",
                    serde_json::json!({}),
                    pick(lang, "用量扫描完成", "Usage scan finished"),
                );
            }
        },
    );
    if state.confirm_clear {
        ui.add_space(10.0);
        widgets::card(ui, palette, |ui| {
            ui.add_space(10.0);
            widgets::section_note(
                ui,
                palette,
                pick(
                    lang,
                    "确定删除本地用量数据库？统计数据会被清空，扫描源文件不受影响。",
                    "Delete the local usage database? Counters are cleared; the source logs are untouched.",
                ),
            );
            ui.add_space(8.0);
            widgets::action_row(ui, |ui| {
                if widgets::button(
                    ui,
                    palette,
                    pick(lang, "确认清除", "Clear usage data"),
                    widgets::ButtonKind::Danger,
                )
                .clicked()
                {
                    request(
                        ctx,
                        state,
                        "usage.clear",
                        serde_json::json!({}),
                        pick(lang, "用量数据已清除", "Usage data cleared"),
                    );
                    state.confirm_clear = false;
                }
                if widgets::button(
                    ui,
                    palette,
                    pick(lang, "取消", "Cancel"),
                    widgets::ButtonKind::Subtle,
                )
                .clicked()
                {
                    state.confirm_clear = false;
                }
            });
            ui.add_space(10.0);
        });
    }
    coverage_card(ui, data, state, ctx);
    if !data.usage.has_data() {
        ui.add_space(14.0);
        empty_card(ui, data, ctx);
        return;
    }
    ui.add_space(14.0);
    period_toolbar(ui, data, state, ctx);
    ui.add_space(14.0);
    pair_cards(ui, data, state, ctx);
    ui.add_space(16.0);
    bottom_cards(ui, data, state, ctx);
}

struct CoverageSource {
    id: String,
    label: String,
    state: String,
    present: bool,
}

fn coverage_sources(usage: &UsageSummary) -> Vec<CoverageSource> {
    let mut rows: Vec<CoverageSource> = SUPPORTED_SOURCES
        .iter()
        .map(|(id, fallback)| {
            match usage
                .sources
                .iter()
                .find(|source| source.id.as_str() == *id)
            {
                Some(source) => CoverageSource {
                    id: (*id).to_owned(),
                    label: if source.label.trim().is_empty() {
                        (*fallback).to_owned()
                    } else {
                        source.label.clone()
                    },
                    state: source.state.clone(),
                    present: source.detected || source.tokens > 0,
                },
                None => CoverageSource {
                    id: (*id).to_owned(),
                    label: (*fallback).to_owned(),
                    state: "absent".to_owned(),
                    present: false,
                },
            }
        })
        .collect();
    for source in &usage.sources {
        if SUPPORTED_SOURCES
            .iter()
            .any(|(id, _)| source.id.as_str() == *id)
        {
            continue;
        }
        rows.push(CoverageSource {
            id: source.id.clone(),
            label: source.label.clone(),
            state: source.state.clone(),
            present: source.detected || source.tokens > 0,
        });
    }
    rows
}

fn coverage_state(lang: Language, palette: &Palette, state: &str) -> (&'static str, Color32) {
    let state = state.to_ascii_lowercase();
    match state.as_str() {
        "ok" | "ready" | "available" => (pick(lang, "正常", "Ready"), palette.ok),
        "empty" => (pick(lang, "空", "Empty"), palette.faint),
        "absent" | "" => (pick(lang, "未检测", "Not detected"), palette.faint),
        "unreadable" | "error" => (pick(lang, "读取失败", "Unreadable"), palette.danger),
        "unsupported" => (pick(lang, "不支持", "Unsupported"), palette.faint),
        _ => (pick(lang, "未知", "Unknown"), palette.warn),
    }
}

fn coverage_chip(
    ui: &mut Ui,
    palette: &Palette,
    lang: Language,
    source: &CoverageSource,
) -> Response {
    let (state_text, dot) = coverage_state(lang, palette, &source.state);
    let name = ui.painter().layout_no_wrap(
        source.label.clone(),
        FontId::new(12.0, egui::FontFamily::Proportional),
        palette.ink,
    );
    let state = ui.painter().layout_no_wrap(
        state_text.to_owned(),
        FontId::new(11.0, egui::FontFamily::Proportional),
        palette.muted,
    );
    let width = 10.0 + 6.0 + name.size().x + 6.0 + state.size().x + 10.0;
    let (rect, response) = ui.allocate_exact_size(Vec2::new(width, 24.0), Sense::hover());
    ui.painter().rect(
        rect,
        CornerRadius::same(12),
        palette.surface_2,
        Stroke::new(1.0_f32, palette.line),
        StrokeKind::Inside,
    );
    let center = rect.center();
    ui.painter()
        .circle_filled(egui::pos2(rect.min.x + 10.0, center.y), 3.0, dot);
    let name_pos = egui::pos2(rect.min.x + 16.0, center.y - name.size().y / 2.0);
    let state_pos = egui::pos2(
        name_pos.x + name.size().x + 6.0,
        center.y - state.size().y / 2.0,
    );
    ui.painter().galley(name_pos, name.clone(), palette.ink);
    ui.painter().galley(state_pos, state, palette.muted);
    let label = format!("{} {}", source.label, state_text);
    response.widget_info(|| WidgetInfo::labeled(WidgetType::Label, true, label.clone()));
    response
}

fn coverage_card(ui: &mut Ui, data: &Workspace, state: &mut UsageState, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    let usage = &data.usage;
    let sources = coverage_sources(usage);
    let detected = sources.iter().filter(|source| source.present).count();
    let total = sources.len();
    widgets::card(ui, palette, |ui| {
        ui.spacing_mut().item_spacing.y = 0.0;
        ui.add_space(12.0);
        ui.horizontal_wrapped(|ui| {
            ui.add_space(CARD_PAD_X);
            ui.label(
                RichText::new(pick(lang, "覆盖状态", "Coverage"))
                    .size(13.5)
                    .strong()
                    .color(palette.ink),
            );
            ui.add_space(8.0);
            let count = if lang.is_english() {
                format!("{detected}/{total} detected")
            } else {
                format!("已检测 {detected}/{total}")
            };
            ui.label(RichText::new(count).size(11.0).color(palette.muted));
            ui.add_space(12.0);
            for source in &sources {
                coverage_chip(ui, palette, lang, source);
                ui.add_space(2.0);
            }
        });
        ui.add_space(10.0);
        ui.horizontal(|ui| {
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.add_space(CARD_PAD_X);
                let clear = link_button(ui, pick(lang, "清除数据", "Clear data"), palette.danger);
                if clear.clicked() {
                    state.confirm_clear = true;
                }
                meta_separator(ui, palette);
                meta_label(ui, palette, pick(lang, "保留 24 个月", "Kept 24 months"));
                meta_separator(ui, palette);
                let database = format!(
                    "{} {}",
                    pick(lang, "数据库大小", "Database"),
                    widgets::format_bytes(usage.database_bytes)
                );
                meta_label(ui, palette, &database);
                meta_separator(ui, palette);
                meta_label(ui, palette, &last_scan_text(lang, usage));
            });
        });
        ui.add_space(12.0);
    });
}

fn empty_card(ui: &mut Ui, data: &Workspace, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    let title = pick(lang, "暂无用量数据", "No usage data yet");
    let body = if data.usage.available {
        pick(
            lang,
            "用量数据库为空。完成一次 AI CLI 会话后，这里会出现覆盖状态、活跃热力图和趋势。",
            "The usage database is empty. Run an AI CLI session and the coverage, heatmap and trend appear here.",
        )
    } else {
        pick(
            lang,
            "未找到 usage/usage.db。运行一次 Codex、DeepSeek Harness 或 OpenCode 后会生成只读计数。",
            "usage/usage.db is missing. Running Codex, DeepSeek Harness or OpenCode creates the read-only counters.",
        )
    };
    widgets::card(ui, palette, |ui| {
        ui.spacing_mut().item_spacing.y = 0.0;
        widgets::empty_state(ui, palette, ctx.icons, Icon::Usage, title, body);
        ui.add_space(4.0);
        ui.vertical_centered(|ui| {
            ui.label(
                RichText::new(pick(
                    lang,
                    "只读 · 仅计数 · 不上传",
                    "Read-only · counts only · nothing uploaded",
                ))
                .size(11.0)
                .color(palette.faint),
            );
        });
        ui.add_space(18.0);
    });
}

fn period_toolbar(ui: &mut Ui, data: &Workspace, state: &mut UsageState, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    let labels: Vec<&str> = UsagePeriod::ORDER
        .iter()
        .map(|period| period.label(lang))
        .collect();
    let mut selected = UsagePeriod::ORDER
        .iter()
        .position(|period| *period == state.period)
        .unwrap_or(3);
    ui.horizontal(|ui| {
        if widgets::tabs(ui, palette, &labels, &mut selected) {
            let period = UsagePeriod::ORDER[selected];
            state.period = period;
            if period == UsagePeriod::Custom {
                ctx.toast(pick(
                    lang,
                    "自定义区间后续接入，当前显示全部数据。",
                    "Custom ranges arrive later; showing all data for now.",
                ));
            }
        }
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            let sources = coverage_sources(&data.usage);
            for source in sources.iter().rev() {
                let is_selected = state.source_filter.as_deref() == Some(source.id.as_str());
                if filter_chip(ui, palette, &source.label, is_selected).clicked() {
                    state.source_filter = if is_selected {
                        None
                    } else {
                        Some(source.id.clone())
                    };
                }
            }
            let all_selected = state.source_filter.is_none();
            if filter_chip(ui, palette, pick(lang, "全部", "All"), all_selected).clicked() {
                state.source_filter = None;
            }
            ui.label(
                RichText::new(pick(lang, "AI 工具", "AI tools"))
                    .size(11.0)
                    .color(palette.muted),
            );
        });
    });
    if state.period == UsagePeriod::Custom {
        ui.add_space(6.0);
        widgets::section_note(
            ui,
            palette,
            pick(
                lang,
                "自定义区间后续接入，当前显示全部数据。",
                "Custom ranges arrive later; showing all data for now.",
            ),
        );
    } else if let Some(id) = state.source_filter.as_deref() {
        ui.add_space(6.0);
        let note = if lang.is_english() {
            format!(
                "Source filter: {}. Coverage and model totals follow it; the trend keeps every source.",
                source_label(&data.usage, id)
            )
        } else {
            format!(
                "来源筛选：{}。覆盖状态与模型统计跟随筛选，趋势图保持全量。",
                source_label(&data.usage, id)
            )
        };
        widgets::section_note(ui, palette, &note);
    }
}

fn filter_chip(ui: &mut Ui, palette: &Palette, label: &str, selected: bool) -> Response {
    let text_color = if selected {
        palette.primary_text
    } else {
        palette.ink_2
    };
    let galley = ui.painter().layout_no_wrap(
        label.to_owned(),
        FontId::new(11.5, egui::FontFamily::Proportional),
        text_color,
    );
    let width = 24.0 + galley.size().x;
    let (rect, response) = ui.allocate_exact_size(Vec2::new(width, 24.0), Sense::click());
    let fill = if selected {
        accent_soft(palette)
    } else if response.hovered() {
        palette.surface_2
    } else {
        palette.surface
    };
    let stroke = if selected {
        palette.primary
    } else {
        palette.line_2
    };
    ui.painter().rect(
        rect,
        CornerRadius::same(12),
        fill,
        Stroke::new(1.0_f32, stroke),
        StrokeKind::Inside,
    );
    ui.painter().circle_filled(
        egui::pos2(rect.min.x + 10.0, rect.center().y),
        3.0,
        if selected {
            palette.primary_text
        } else {
            palette.faint
        },
    );
    ui.painter().galley(
        egui::pos2(rect.min.x + 17.0, rect.center().y - galley.size().y / 2.0),
        galley,
        text_color,
    );
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    response.widget_info(|| WidgetInfo::labeled(WidgetType::Button, true, label.to_owned()));
    response
}

fn pair_cards(ui: &mut Ui, data: &Workspace, state: &UsageState, ctx: &mut PageCtx) {
    let gap = 16.0;
    let total = ui.available_width();
    let left_width = ((total - gap) * 0.58).floor();
    let right_width = total - gap - left_width;
    ui.horizontal_top(|ui| {
        ui.spacing_mut().item_spacing.x = 0.0;
        let _ = ui.allocate_ui_with_layout(
            Vec2::new(left_width, PAIR_CARD_MIN_HEIGHT),
            Layout::top_down(Align::Min),
            |ui| heatmap_card(ui, data, ctx),
        );
        ui.add_space(gap);
        let _ = ui.allocate_ui_with_layout(
            Vec2::new(right_width, PAIR_CARD_MIN_HEIGHT),
            Layout::top_down(Align::Min),
            |ui| trend_card(ui, data, state, ctx),
        );
    });
}

fn heatmap_card(ui: &mut Ui, data: &Workspace, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    let usage = &data.usage;
    widgets::card(ui, palette, |ui| {
        ui.spacing_mut().item_spacing.y = 0.0;
        ui.set_min_height(PAIR_CARD_MIN_HEIGHT);
        ui.add_space(14.0);
        ui.horizontal(|ui| {
            ui.add_space(CARD_PAD_X);
            ui.label(
                RichText::new(pick(lang, "活跃热力图", "Activity heatmap"))
                    .font(display_font(15.0))
                    .color(palette.ink),
            );
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.add_space(CARD_PAD_X);
                let meta = if lang.is_english() {
                    format!(
                        "{} · last {HEAT_WEEKS} weeks · {} active days",
                        timezone_label(),
                        usage.active_days
                    )
                } else {
                    format!(
                        "{} · 近 {HEAT_WEEKS} 周 · {} 个活跃日",
                        timezone_label(),
                        usage.active_days
                    )
                };
                ui.label(RichText::new(meta).size(10.5).color(palette.muted));
            });
        });
        ui.add_space(8.0);
        ui.horizontal(|ui| {
            ui.add_space(CARD_PAD_X);
            let width = (ui.available_width() - CARD_PAD_X).max(120.0);
            heat_grid(ui, usage, lang, palette, width);
        });
        ui.add_space(8.0);
        ui.horizontal(|ui| {
            ui.add_space(CARD_PAD_X);
            let left = round_arrow(
                ui,
                palette,
                "‹",
                false,
                pick(lang, "已显示全部 26 周", "All 26 weeks are visible"),
            );
            if left.clicked() {
                ctx.toast(pick(
                    lang,
                    "已显示全部 26 周。",
                    "All 26 weeks are visible.",
                ));
            }
            ui.add_space(6.0);
            ui.label(
                RichText::new(pick(lang, "少", "Less"))
                    .size(10.5)
                    .color(palette.muted),
            );
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 3.0;
                for level in 1..=5 {
                    heat_swatch(ui, palette, level);
                }
            });
            ui.label(
                RichText::new(pick(lang, "多", "More"))
                    .size(10.5)
                    .color(palette.muted),
            );
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.add_space(CARD_PAD_X);
                let right = round_arrow(
                    ui,
                    palette,
                    "›",
                    false,
                    pick(lang, "已显示全部 26 周", "All 26 weeks are visible"),
                );
                if right.clicked() {
                    ctx.toast(pick(
                        lang,
                        "已显示全部 26 周。",
                        "All 26 weeks are visible.",
                    ));
                }
            });
        });
        ui.add_space(12.0);
    });
}

fn heat_grid(
    ui: &mut Ui,
    usage: &UsageSummary,
    lang: Language,
    palette: &Palette,
    available_width: f32,
) {
    let gap = 2.0;
    let label_width = 14.0;
    let weeks = HEAT_WEEKS as f32;
    let cell =
        ((available_width - label_width - 8.0 - gap * (weeks - 1.0)) / weeks).clamp(6.0, 11.0);
    let grid_width = weeks * cell + (weeks - 1.0) * gap;
    let grid_height = 7.0 * cell + 6.0 * gap;
    let height = 20.0 + grid_height;
    let (rect, _) = ui.allocate_exact_size(Vec2::new(available_width, height), Sense::hover());
    let content_width = label_width + 8.0 + grid_width;
    let offset = ((available_width - content_width) / 2.0).max(0.0);
    let grid_left = rect.min.x + offset + label_width + 8.0;
    let grid_top = rect.min.y + 20.0;
    let peak = usage.peak_day().max(1);
    let painter = ui.painter().with_clip_rect(rect);

    let mut last_month = 0u32;
    let mut last_label_right = f32::NEG_INFINITY;
    for (column, week) in usage.daily.chunks(7).enumerate().take(HEAT_WEEKS) {
        let Some(day) = week.first() else {
            continue;
        };
        let month = day.date.month();
        if month == last_month {
            continue;
        }
        last_month = month;
        let x = grid_left + column as f32 * (cell + gap);
        let galley = painter.layout_no_wrap(
            month_label(lang, month),
            FontId::new(9.5, egui::FontFamily::Proportional),
            palette.muted,
        );
        if x >= last_label_right + 4.0 {
            last_label_right = x + galley.size().x;
            painter.galley(egui::pos2(x, rect.min.y), galley, palette.muted);
        }
    }

    for row in 0..7 {
        let y = grid_top + row as f32 * (cell + gap) + cell / 2.0;
        painter.text(
            egui::pos2(grid_left - 5.0, y),
            Align2::RIGHT_CENTER,
            weekday_label(lang, row),
            FontId::new(9.0, egui::FontFamily::Proportional),
            palette.faint,
        );
    }

    for (index, day) in usage.daily.iter().enumerate() {
        let column = index / 7;
        if column >= HEAT_WEEKS {
            break;
        }
        let row = day.date.weekday().num_days_from_monday() as usize;
        let cell_rect = Rect::from_min_size(
            egui::pos2(
                grid_left + column as f32 * (cell + gap),
                grid_top + row as f32 * (cell + gap),
            ),
            Vec2::splat(cell),
        );
        painter.rect_filled(
            cell_rect,
            CornerRadius::same(2),
            heat_color(palette, day.tokens, peak),
        );
        let response = ui.interact(
            cell_rect,
            ui.id().with(("usage-heat", index)),
            Sense::hover(),
        );
        if response.hovered() {
            painter.rect_stroke(
                cell_rect,
                CornerRadius::same(2),
                Stroke::new(1.0_f32, palette.ink_2),
                StrokeKind::Outside,
            );
        }
        let label = format!(
            "{} · {}",
            day.date.format("%Y-%m-%d"),
            widgets::format_tokens(lang, day.tokens)
        );
        let _ = response.on_hover_text(label);
    }
}

fn heat_color(palette: &Palette, tokens: u64, peak: u64) -> Color32 {
    if tokens == 0 || peak == 0 {
        return palette.surface_2;
    }
    let ratio = (tokens as f32 / peak as f32).sqrt();
    let level = (ratio * 5.0).ceil().clamp(1.0, 5.0) as u8;
    heat_level_color(palette, level)
}

fn heat_level_color(palette: &Palette, level: u8) -> Color32 {
    let t = 0.16 + 0.21 * f32::from(level.saturating_sub(1));
    blend(palette.surface, palette.primary_text, t.min(1.0))
}

fn heat_swatch(ui: &mut Ui, palette: &Palette, level: u8) {
    let (rect, _) = ui.allocate_exact_size(Vec2::splat(10.0), Sense::hover());
    ui.painter().rect_filled(
        rect,
        CornerRadius::same(2),
        heat_level_color(palette, level),
    );
}

fn round_arrow(
    ui: &mut Ui,
    palette: &Palette,
    glyph: &str,
    enabled: bool,
    tooltip: &str,
) -> Response {
    let (rect, response) = ui.allocate_exact_size(Vec2::splat(22.0), Sense::click());
    let fill = if response.hovered() && enabled {
        palette.surface_2
    } else {
        palette.surface
    };
    let stroke = if enabled {
        palette.line_2
    } else {
        palette.line
    };
    ui.painter().rect(
        rect,
        CornerRadius::same(11),
        fill,
        Stroke::new(1.0_f32, stroke),
        StrokeKind::Inside,
    );
    ui.painter().text(
        rect.center(),
        Align2::CENTER_CENTER,
        glyph,
        FontId::new(12.0, egui::FontFamily::Proportional),
        if enabled { palette.ink } else { palette.faint },
    );
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    response.on_hover_text(tooltip)
}

fn trend_card(ui: &mut Ui, data: &Workspace, state: &UsageState, ctx: &PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    let rows = trend_rows(&data.usage, state.period);
    widgets::card(ui, palette, |ui| {
        ui.spacing_mut().item_spacing.y = 0.0;
        ui.set_min_height(PAIR_CARD_MIN_HEIGHT);
        ui.add_space(14.0);
        ui.horizontal(|ui| {
            ui.add_space(CARD_PAD_X);
            ui.label(
                RichText::new(pick(lang, "使用趋势", "Usage trend"))
                    .font(display_font(15.0))
                    .color(palette.ink),
            );
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.add_space(CARD_PAD_X);
                trend_legend(ui, palette, lang);
            });
        });
        ui.add_space(8.0);
        ui.horizontal(|ui| {
            ui.add_space(CARD_PAD_X);
            let width = (ui.available_width() - CARD_PAD_X).max(140.0);
            trend_chart(ui, palette, lang, rows, width);
        });
        ui.add_space(5.0);
        ui.horizontal(|ui| {
            ui.add_space(CARD_PAD_X);
            ui.label(
                RichText::new(pick(lang, "每日总量", "Daily total"))
                    .size(10.5)
                    .color(palette.faint),
            );
        });
        ui.add_space(12.0);
    });
}

fn trend_rows(usage: &UsageSummary, period: UsagePeriod) -> &[DailyUsage] {
    match period.window() {
        Some(days) if usage.daily.len() > days => &usage.daily[usage.daily.len() - days..],
        _ => &usage.daily,
    }
}

fn trend_legend(ui: &mut Ui, palette: &Palette, lang: Language) {
    let items = [
        (
            pick(lang, "输出", "Output"),
            blend(palette.primary, palette.surface, 0.72),
        ),
        (
            pick(lang, "缓存", "Cache"),
            blend(palette.primary, palette.surface, 0.45),
        ),
        (pick(lang, "输入", "Input"), palette.primary),
    ];
    // Called inside a right-to-left row: widgets are placed from the right,
    // so adding each label first and its dot second reads as [dot] label.
    ui.spacing_mut().item_spacing.x = 4.0;
    for (index, (label, color)) in items.iter().enumerate() {
        ui.label(RichText::new(*label).size(10.5).color(palette.muted));
        widgets::dot(ui, *color, 6.0);
        if index + 1 < items.len() {
            ui.add_space(6.0);
        }
    }
}

fn trend_chart(ui: &mut Ui, palette: &Palette, lang: Language, rows: &[DailyUsage], width: f32) {
    let height = 150.0;
    let (rect, response) = ui.allocate_exact_size(Vec2::new(width, height), Sense::hover());
    let peak = rows.iter().map(|day| day.tokens).max().unwrap_or(0);
    if rows.is_empty() || peak == 0 {
        ui.painter().text(
            rect.center(),
            Align2::CENTER_CENTER,
            pick(lang, "当前区间没有每日数据", "No daily data in this range"),
            FontId::new(12.5, egui::FontFamily::Proportional),
            palette.muted,
        );
        return;
    }
    let plot = Rect::from_min_max(
        egui::pos2(rect.min.x, rect.min.y + 6.0),
        egui::pos2(rect.max.x, rect.max.y - 20.0),
    );
    for step in 0..=2 {
        let y = plot.bottom() - plot.height() * step as f32 / 2.0;
        ui.painter()
            .hline(plot.x_range(), y, Stroke::new(1.0_f32, palette.line));
    }
    let point_at = |index: usize| -> egui::Pos2 {
        let x = if rows.len() <= 1 {
            plot.center().x
        } else {
            plot.left() + plot.width() * index as f32 / (rows.len() - 1) as f32
        };
        let y = plot.bottom() - plot.height() * (rows[index].tokens as f32 / peak as f32);
        egui::pos2(x, y)
    };
    let points: Vec<egui::Pos2> = (0..rows.len()).map(point_at).collect();
    let fill = with_alpha(
        palette.primary,
        if palette.mode == Mode::Dark { 46 } else { 26 },
    );
    let mut mesh = Mesh::default();
    for point in &points {
        mesh.colored_vertex(egui::pos2(point.x, plot.bottom()), fill);
        mesh.colored_vertex(*point, fill);
    }
    for index in 0..points.len() - 1 {
        let base = (index * 2) as u32;
        mesh.add_triangle(base, base + 2, base + 1);
        mesh.add_triangle(base + 1, base + 2, base + 3);
    }
    ui.painter().add(Shape::mesh(mesh));
    if points.len() == 1 {
        ui.painter().vline(
            points[0].x,
            plot.y_range(),
            Stroke::new(1.0_f32, palette.line_2),
        );
        ui.painter()
            .circle_filled(points[0], 3.0, palette.primary_text);
    } else {
        ui.painter().add(Shape::line(
            points.clone(),
            Stroke::new(1.8_f32, palette.primary_text),
        ));
        ui.painter()
            .circle_filled(points[points.len() - 1], 2.5, palette.primary_text);
    }

    let mut label_indexes = vec![0];
    if points.len() > 2 {
        label_indexes.push(points.len() / 2);
    }
    if points.len() > 1 {
        label_indexes.push(points.len() - 1);
    }
    label_indexes.dedup();
    for (position, index) in label_indexes.iter().enumerate() {
        let align = if label_indexes.len() == 1 {
            Align2::CENTER_CENTER
        } else if position == 0 {
            Align2::LEFT_CENTER
        } else if position + 1 == label_indexes.len() {
            Align2::RIGHT_CENTER
        } else {
            Align2::CENTER_CENTER
        };
        let x = if label_indexes.len() == 1 {
            rect.center().x
        } else if position == 0 {
            rect.left()
        } else if position + 1 == label_indexes.len() {
            rect.right()
        } else {
            points[*index].x
        };
        let format = if lang.is_english() { "%b %d" } else { "%m-%d" };
        ui.painter().text(
            egui::pos2(x, rect.bottom() - 8.0),
            align,
            rows[*index].date.format(format).to_string(),
            FontId::new(9.5, egui::FontFamily::Proportional),
            palette.faint,
        );
    }

    if let Some(pointer) = response.hover_pos() {
        if plot.contains(pointer) {
            let ratio = ((pointer.x - plot.left()) / plot.width().max(1.0)).clamp(0.0, 1.0);
            let index = if points.len() <= 1 {
                0
            } else {
                (ratio * (points.len() - 1) as f32).round() as usize
            };
            let index = index.min(points.len() - 1);
            let point = points[index];
            ui.painter().vline(
                point.x,
                plot.y_range(),
                Stroke::new(1.0_f32, palette.line_2),
            );
            ui.painter().circle_filled(point, 3.0, palette.primary_text);
            let text = format!(
                "{} · {} Token",
                rows[index].date.format("%Y-%m-%d"),
                widgets::format_tokens(lang, rows[index].tokens)
            );
            let _ = response.on_hover_text(text);
        }
    }
}

fn bottom_cards(ui: &mut Ui, data: &Workspace, state: &UsageState, ctx: &PageCtx) {
    let gap = 16.0;
    let total = ui.available_width();
    let left_width = ((total - gap) * 0.58).floor();
    let right_width = total - gap - left_width;
    ui.horizontal_top(|ui| {
        ui.spacing_mut().item_spacing.x = 0.0;
        let _ = ui.allocate_ui_with_layout(
            Vec2::new(left_width, BOTTOM_CARD_MIN_HEIGHT),
            Layout::top_down(Align::Min),
            |ui| stats_card(ui, data, ctx),
        );
        ui.add_space(gap);
        let _ = ui.allocate_ui_with_layout(
            Vec2::new(right_width, BOTTOM_CARD_MIN_HEIGHT),
            Layout::top_down(Align::Min),
            |ui| token_card(ui, data, state, ctx),
        );
    });
}

fn stats_card(ui: &mut Ui, data: &Workspace, ctx: &PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    let usage = &data.usage;
    let last7 = sum_recent(&usage.daily, 7);
    let last30 = sum_recent(&usage.daily, 30);
    let average = if usage.active_days > 0 {
        usage.total_tokens / u64::from(usage.active_days)
    } else {
        0
    };
    let values = [
        (
            widgets::format_tokens(lang, last7),
            pick(lang, "7 天", "7 days"),
        ),
        (
            widgets::format_tokens(lang, last30),
            pick(lang, "30 天", "30 days"),
        ),
        (
            widgets::format_tokens(lang, average),
            pick(lang, "平均", "Average"),
        ),
        (
            widgets::format_int(usage.conversations as i64),
            pick(lang, "对话", "Conversations"),
        ),
    ];
    widgets::card(ui, palette, |ui| {
        ui.spacing_mut().item_spacing.y = 0.0;
        ui.set_min_height(BOTTOM_CARD_MIN_HEIGHT);
        ui.add_space(16.0);
        let width = ui.available_width();
        let tile_width = ((width - CARD_PAD_X * 2.0 - 12.0) / 2.0).max(80.0);
        for (row, pair) in values.chunks(2).enumerate() {
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 0.0;
                ui.add_space(CARD_PAD_X);
                stat_tile(ui, palette, tile_width, &pair[0].0, pair[0].1);
                ui.add_space(12.0);
                stat_tile(ui, palette, tile_width, &pair[1].0, pair[1].1);
            });
            if row == 0 {
                ui.add_space(12.0);
            }
        }
        ui.add_space(18.0);
        inset_divider(ui, palette);
        ui.add_space(12.0);
        let notes = [
            pick(
                lang,
                "平均 = 全部 Token ÷ 活跃天数",
                "Average = all tokens / active days",
            ),
            pick(
                lang,
                "7 天与 30 天为固定窗口，不随周期切换",
                "7-day and 30-day windows stay fixed when the period changes",
            ),
            pick(
                lang,
                "只读统计 · 仅计数 · 不上传",
                "Read-only · counts only · nothing uploaded",
            ),
        ];
        for (index, note) in notes.iter().enumerate() {
            if index > 0 {
                ui.add_space(6.0);
            }
            ui.horizontal(|ui| {
                ui.add_space(CARD_PAD_X);
                ui.label(RichText::new(*note).size(10.5).color(palette.faint));
            });
        }
        ui.add_space(16.0);
    });
}

fn stat_tile(ui: &mut Ui, palette: &Palette, width: f32, value: &str, label: &str) {
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, 82.0), Sense::hover());
    ui.painter().rect(
        rect,
        CornerRadius::same(palette.radius),
        palette.surface_2,
        Stroke::new(1.0_f32, palette.line),
        StrokeKind::Inside,
    );
    let mut child = ui.new_child(
        UiBuilder::new()
            .max_rect(rect)
            .layout(Layout::top_down(Align::Center)),
    );
    child.add_space(18.0);
    child.label(
        RichText::new(value)
            .font(display_font(23.0))
            .color(palette.ink),
    );
    child.add_space(2.0);
    child.label(RichText::new(label).size(11.5).color(palette.muted));
}

fn token_card(ui: &mut Ui, data: &Workspace, state: &UsageState, ctx: &PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    let usage = &data.usage;
    let selected = state.source_filter.as_deref();
    widgets::card(ui, palette, |ui| {
        ui.spacing_mut().item_spacing.y = 0.0;
        ui.set_min_height(BOTTOM_CARD_MIN_HEIGHT);
        ui.add_space(14.0);
        ui.horizontal(|ui| {
            ui.add_space(CARD_PAD_X);
            ui.label(
                RichText::new(pick(lang, "TOKEN 总数", "TOTAL TOKENS"))
                    .size(10.5)
                    .strong()
                    .color(palette.muted),
            );
        });
        ui.add_space(2.0);
        ui.horizontal(|ui| {
            ui.add_space(CARD_PAD_X);
            ui.label(
                RichText::new(widgets::format_tokens(lang, usage.total_tokens))
                    .font(display_font(30.0))
                    .color(palette.ink),
            );
        });
        ui.add_space(2.0);
        ui.horizontal(|ui| {
            ui.add_space(CARD_PAD_X);
            ui.label(
                RichText::new(date_range(usage))
                    .size(10.5)
                    .color(palette.muted),
            );
        });
        ui.add_space(1.0);
        ui.horizontal(|ui| {
            ui.add_space(CARD_PAD_X);
            let active = if lang.is_english() {
                format!("{} active days", usage.active_days)
            } else {
                format!("{} 个活跃日", usage.active_days)
            };
            ui.label(RichText::new(active).size(10.5).color(palette.faint));
        });
        ui.add_space(14.0);
        token_bar(ui, palette, usage, selected);
        ui.add_space(8.0);
        source_legend(ui, palette, usage, selected);
        ui.add_space(14.0);
        inset_divider(ui, palette);
        ui.add_space(8.0);
        ui.horizontal(|ui| {
            ui.add_space(CARD_PAD_X);
            ui.label(
                RichText::new(pick(lang, "模型排行", "Model ranking"))
                    .size(11.5)
                    .strong()
                    .color(palette.ink_2),
            );
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.add_space(CARD_PAD_X);
                ui.label(
                    RichText::new(pick(lang, "按 Token", "by tokens"))
                        .size(10.0)
                        .color(palette.faint),
                );
            });
        });
        ui.add_space(4.0);
        let models: Vec<&ModelUsage> = usage
            .models
            .iter()
            .filter(|model| selected.is_none_or(|id| model.source_id == id))
            .collect();
        if models.is_empty() {
            ui.add_space(6.0);
            ui.horizontal(|ui| {
                ui.add_space(CARD_PAD_X);
                ui.label(
                    RichText::new(pick(
                        lang,
                        "该来源暂无模型数据",
                        "No models for this source",
                    ))
                    .size(11.5)
                    .color(palette.muted),
                );
            });
        } else {
            let shown = models.len().min(5);
            for (index, model) in models.iter().take(shown).enumerate() {
                model_row(ui, palette, lang, index + 1, model, index + 1 == shown);
            }
            if models.len() > shown {
                ui.horizontal(|ui| {
                    ui.add_space(CARD_PAD_X);
                    ui.label(
                        RichText::new(other_models_text(lang, models.len() - shown))
                            .size(11.0)
                            .color(palette.muted),
                    );
                });
            }
        }
        ui.add_space(14.0);
    });
}

fn token_bar(ui: &mut Ui, palette: &Palette, usage: &UsageSummary, selected: Option<&str>) {
    ui.horizontal(|ui| {
        ui.add_space(CARD_PAD_X);
        let width = (ui.available_width() - CARD_PAD_X).max(80.0);
        let (rect, _) = ui.allocate_exact_size(Vec2::new(width, 8.0), Sense::hover());
        ui.painter()
            .rect_filled(rect, CornerRadius::same(4), palette.surface_2);
        let visible: Vec<(usize, &UsageSource)> = usage
            .sources
            .iter()
            .enumerate()
            .filter(|(_, source)| source.tokens > 0 && selected.is_none_or(|id| source.id == id))
            .collect();
        if visible.is_empty() {
            return;
        }
        let gap = if visible.len() > 1 { 2.0 } else { 0.0 };
        let inner = rect.width() - gap * (visible.len() - 1) as f32;
        let total_pct: f32 = visible
            .iter()
            .map(|(_, source)| source.percent.max(0.0))
            .sum();
        let mut x = rect.min.x;
        for (position, (index, source)) in visible.iter().enumerate() {
            let share = if total_pct > 0.0 {
                source.percent.max(0.0) / total_pct
            } else {
                1.0 / visible.len() as f32
            };
            let last = position + 1 == visible.len();
            let segment = if last { rect.max.x - x } else { inner * share };
            if segment > 0.5 {
                let segment_rect = Rect::from_min_size(
                    egui::pos2(x, rect.min.y),
                    Vec2::new(segment, rect.height()),
                );
                ui.painter().rect_filled(
                    segment_rect,
                    CornerRadius::same(3),
                    source_tint(palette, *index),
                );
            }
            x += segment + gap;
        }
    });
}

fn source_legend(ui: &mut Ui, palette: &Palette, usage: &UsageSummary, selected: Option<&str>) {
    ui.horizontal(|ui| {
        ui.add_space(CARD_PAD_X);
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = Vec2::new(10.0, 4.0);
            let visible: Vec<(usize, &UsageSource)> = usage
                .sources
                .iter()
                .enumerate()
                .filter(|(_, source)| {
                    source.tokens > 0 && selected.is_none_or(|id| source.id == id)
                })
                .collect();
            if visible.is_empty() {
                ui.label(RichText::new("—").size(11.0).color(palette.faint));
            }
            for (index, source) in visible {
                ui.horizontal(|ui| {
                    ui.spacing_mut().item_spacing.x = 4.0;
                    widgets::dot(ui, source_tint(palette, index), 6.0);
                    ui.label(
                        RichText::new(format!("{} {}", source.label, percent_text(source.percent)))
                            .size(10.5)
                            .color(palette.muted),
                    );
                });
            }
        });
    });
}

fn model_row(
    ui: &mut Ui,
    palette: &Palette,
    lang: Language,
    rank: usize,
    model: &ModelUsage,
    last: bool,
) {
    let width = ui.available_width();
    let (rect, response) = ui.allocate_exact_size(Vec2::new(width, 30.0), Sense::hover());
    if response.hovered() {
        ui.painter().rect_filled(
            rect,
            CornerRadius::same(palette.radius_sm),
            palette.surface_2,
        );
    }
    let center = rect.center();
    let rank_center = egui::pos2(rect.min.x + CARD_PAD_X + 9.0, center.y);
    if rank == 1 {
        ui.painter()
            .circle_filled(rank_center, 9.0, palette.primary_soft);
    }
    ui.painter().text(
        rank_center,
        Align2::CENTER_CENTER,
        rank.to_string(),
        FontId::new(10.5, egui::FontFamily::Proportional),
        if rank == 1 {
            palette.primary_text
        } else {
            palette.muted
        },
    );
    let percent_width = 44.0;
    let name_left = rect.min.x + CARD_PAD_X + 26.0;
    let percent_left = rect.max.x - CARD_PAD_X - percent_width;
    let show_tag = percent_left - name_left > 160.0;
    let tag_left = if show_tag {
        let tag = ui.painter().layout_no_wrap(
            model.source.clone(),
            FontId::new(9.5, egui::FontFamily::Proportional),
            palette.muted,
        );
        let tag_width = (tag.size().x + 12.0).clamp(28.0, percent_left - name_left - 90.0);
        let left = percent_left - tag_width - 8.0;
        let tag_rect =
            Rect::from_min_size(egui::pos2(left, center.y - 8.0), Vec2::new(tag_width, 16.0));
        ui.painter().rect(
            tag_rect,
            CornerRadius::same(8),
            palette.surface_2,
            Stroke::new(1.0_f32, palette.line),
            StrokeKind::Inside,
        );
        let text_pos = egui::pos2(
            tag_rect.center().x - tag.size().x / 2.0,
            tag_rect.center().y - tag.size().y / 2.0,
        );
        ui.painter()
            .with_clip_rect(tag_rect)
            .galley(text_pos, tag, palette.muted);
        left
    } else {
        percent_left
    };
    let name_rect = Rect::from_min_max(
        egui::pos2(name_left, rect.min.y),
        egui::pos2(tag_left - 6.0, rect.max.y),
    );
    let name = ui.painter().layout_no_wrap(
        model.name.clone(),
        FontId::new(12.0, egui::FontFamily::Proportional),
        palette.ink,
    );
    let name_y = center.y - name.size().y / 2.0;
    ui.painter().with_clip_rect(name_rect).galley(
        egui::pos2(name_rect.min.x, name_y),
        name,
        palette.ink,
    );
    ui.painter().text(
        egui::pos2(rect.max.x - CARD_PAD_X, center.y),
        Align2::RIGHT_CENTER,
        percent_text(model.percent),
        FontId::new(11.5, egui::FontFamily::Proportional),
        palette.ink,
    );
    if !last {
        ui.painter().hline(
            egui::Rangef::new(rect.min.x + CARD_PAD_X, rect.max.x - CARD_PAD_X),
            rect.bottom() - 0.5,
            Stroke::new(1.0_f32, palette.line),
        );
    }
    let label = format!(
        "{} · {} · {} Token",
        model.name,
        percent_text(model.percent),
        widgets::format_tokens(lang, model.tokens)
    );
    let _ = response.on_hover_text(label);
}

fn sum_recent(daily: &[DailyUsage], days: usize) -> u64 {
    let start = daily.len().saturating_sub(days);
    daily[start..].iter().map(|day| day.tokens).sum()
}

fn date_range(usage: &UsageSummary) -> String {
    match (usage.first_day, usage.last_day) {
        (Some(first), Some(last)) => {
            format!("{} – {}", first.format("%Y-%m-%d"), last.format("%Y-%m-%d"))
        }
        _ => "—".to_owned(),
    }
}

fn source_label(usage: &UsageSummary, id: &str) -> String {
    usage
        .sources
        .iter()
        .find(|source| source.id == id)
        .map(|source| source.label.clone())
        .or_else(|| {
            SUPPORTED_SOURCES
                .iter()
                .find(|(supported, _)| *supported == id)
                .map(|(_, label)| (*label).to_owned())
        })
        .unwrap_or_else(|| id.to_owned())
}

fn source_tint(palette: &Palette, index: usize) -> Color32 {
    match index {
        0 => palette.primary,
        1 => blend(palette.primary, palette.surface, 0.38),
        2 => blend(palette.primary, palette.surface, 0.62),
        _ => blend(palette.primary, palette.surface, 0.8),
    }
}

/// A quiet accent wash for selected chips. The theme primary_soft keeps the
/// accent dominant, which is too strong behind 11px text on a paper surface.
fn accent_soft(palette: &Palette) -> Color32 {
    let strength = if palette.mode == Mode::Dark {
        0.3
    } else {
        0.14
    };
    blend(palette.surface, palette.primary, strength)
}

fn percent_text(value: f32) -> String {
    if value > 0.0 && value < 0.1 {
        "<0.1%".to_owned()
    } else {
        format!("{value:.1}%")
    }
}

fn other_models_text(lang: Language, count: usize) -> String {
    if lang.is_english() {
        format!("{count} more models")
    } else {
        format!("其他 {count} 个模型")
    }
}

fn month_label(lang: Language, month: u32) -> String {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    if lang.is_english() {
        MONTHS
            .get(month.saturating_sub(1) as usize)
            .copied()
            .unwrap_or("")
            .to_owned()
    } else {
        format!("{month}月")
    }
}

fn weekday_label(lang: Language, index: usize) -> &'static str {
    if lang.is_english() {
        const EN: [&str; 7] = ["M", "T", "W", "T", "F", "S", "S"];
        EN[index]
    } else {
        const ZH: [&str; 7] = ["一", "二", "三", "四", "五", "六", "日"];
        ZH[index]
    }
}

fn timezone_label() -> String {
    format!("UTC{}", Local::now().offset())
}

fn last_scan_text(lang: Language, usage: &UsageSummary) -> String {
    let label = pick(lang, "上次扫描", "Last scan");
    match usage.last_scan_at.as_deref() {
        Some(raw) => {
            let formatted = DateTime::parse_from_rfc3339(raw)
                .map(|time| {
                    time.with_timezone(&Local)
                        .format("%Y/%m/%d %H:%M")
                        .to_string()
                })
                .unwrap_or_else(|_| raw.to_owned());
            format!("{label} {formatted}")
        }
        None => format!("{label} —"),
    }
}

fn request(
    ctx: &mut PageCtx,
    state: &mut UsageState,
    method: &str,
    params: serde_json::Value,
    success: &str,
) {
    let id = ctx.bridge.call(method, params);
    state.pending.push((id, success.to_owned()));
}

fn poll_requests(state: &mut UsageState, ctx: &mut PageCtx) {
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

fn meta_label(ui: &mut Ui, palette: &Palette, text: &str) {
    ui.label(RichText::new(text).size(11.0).color(palette.muted));
}

fn meta_separator(ui: &mut Ui, palette: &Palette) {
    ui.add_space(8.0);
    let (rect, _) = ui.allocate_exact_size(Vec2::new(1.0, 12.0), Sense::hover());
    ui.painter().vline(
        rect.center().x,
        rect.y_range(),
        Stroke::new(1.0_f32, palette.line),
    );
    ui.add_space(8.0);
}

fn inset_divider(ui: &mut Ui, palette: &Palette) {
    let width = ui.available_width();
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, 1.0), Sense::hover());
    ui.painter().hline(
        egui::Rangef::new(rect.min.x + CARD_PAD_X, rect.max.x - CARD_PAD_X),
        rect.center().y,
        Stroke::new(1.0_f32, palette.line),
    );
}

fn link_button(ui: &mut Ui, label: &str, color: Color32) -> Response {
    let response =
        ui.add(egui::Button::new(RichText::new(label).size(11.0).color(color)).frame(false));
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    response
}
