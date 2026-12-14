//! 剪贴板历史设置 (Clipboard settings).
//!
//! Mirrors `config/routes/clipboard.js`: privacy note, capture switches,
//! numeric limits, release policy, excluded applications, save, management
//! actions and the capacity card. Settings save on change through the Electron
//! bridge; management actions call the same clipboard service the WebView panel
//! used, with the main process remaining the only writer.

use egui::{
    Align, CornerRadius, DragValue, Frame, Label, Layout, Margin, Rect, Response, RichText, Sense,
    Stroke, TextWrapMode, Ui, UiBuilder, Vec2,
};

use crate::data::clipboard::ClipboardStats;
use crate::data::settings::ClipboardSettings;
use crate::data::Workspace;
use crate::i18n::{pick, t, Language};
use crate::theme::{display_font, Palette};
use crate::ui::widgets::{self, ButtonKind};
use crate::ui::{PageCtx, Route};

pub const HISTORY_MIN: u32 = 100;
pub const HISTORY_MAX: u32 = 5000;
pub const RETENTION_MIN: u32 = 1;
pub const RETENTION_MAX: u32 = 365;
pub const PAYLOAD_MIN: u32 = 64;
pub const PAYLOAD_MAX: u32 = 1024;
pub const DISK_MIN: u32 = 128;
pub const DISK_MAX: u32 = 2048;
pub const THUMBNAIL_MIN: u32 = 16;
pub const THUMBNAIL_MAX: u32 = 256;

#[derive(Default)]
pub struct ClipboardState {
    pub local: Option<ClipboardSettings>,
    excluded_text: Option<String>,
    /// A pending destructive action waiting for the inline confirmation.
    confirm_clear: Option<&'static str>,
    /// Bridge requests in flight; the second field is the success toast.
    pending: Vec<(u64, String)>,
}

pub fn render(ui: &mut Ui, data: &Workspace, state: &mut ClipboardState, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    poll_requests(state, ctx);
    if !state.pending.is_empty() {
        ui.ctx()
            .request_repaint_after(std::time::Duration::from_millis(60));
    }
    let stats = data.clipboard_stats.clone();
    state
        .local
        .get_or_insert_with(|| data.settings.clipboard.clone());
    state
        .excluded_text
        .get_or_insert_with(|| data.settings.clipboard.excluded_apps.join("\n"));
    let enabled = state.local.as_ref().is_some_and(|draft| draft.enabled);

    widgets::page_header(
        ui,
        palette,
        Route::Clipboard.title(lang),
        Route::Clipboard.description(lang),
        |_ui| {},
    );

    widgets::section_note(ui, palette, t(lang, "clipboard.privacy"));
    ui.add_space(14.0);

    // Keep the destructive-action confirmation and the in-flight requests out
    // of the draft borrow so management can render between the form and the
    // capacity card without a second mutable borrow of the page state.
    let mut confirm_clear = state.confirm_clear.take();
    let mut pending = std::mem::take(&mut state.pending);
    {
        let Some(draft) = state.local.as_mut() else {
            return;
        };
        let Some(excluded) = state.excluded_text.as_mut() else {
            return;
        };
        clamp_draft(draft);
        let mut changed = false;
        widgets::form_card(ui, palette, |ui| {
            changed |= switch_row(
                ui,
                palette,
                ctx,
                t(lang, "clipboard.enabled"),
                &mut draft.enabled,
            );
            ui.add_enabled_ui(enabled, |ui| {
                changed |= switch_row(
                    ui,
                    palette,
                    ctx,
                    t(lang, "clipboard.pause"),
                    &mut draft.paused,
                );
                changed |= switch_row(
                    ui,
                    palette,
                    ctx,
                    t(lang, "clipboard.capture-text"),
                    &mut draft.capture_text,
                );
                changed |= switch_row(
                    ui,
                    palette,
                    ctx,
                    t(lang, "clipboard.capture-images"),
                    &mut draft.capture_images,
                );
                changed |= switch_row(
                    ui,
                    palette,
                    ctx,
                    t(lang, "clipboard.capture-files"),
                    &mut draft.capture_files,
                );
                changed |= number_row(
                    ui,
                    palette,
                    ctx,
                    t(lang, "clipboard.history-limit"),
                    &mut draft.history_limit,
                    HISTORY_MIN,
                    HISTORY_MAX,
                );
                changed |= number_row(
                    ui,
                    palette,
                    ctx,
                    t(lang, "clipboard.retention-days"),
                    &mut draft.retention_days,
                    RETENTION_MIN,
                    RETENTION_MAX,
                );
                changed |= number_row(
                    ui,
                    palette,
                    ctx,
                    t(lang, "clipboard.max-payload"),
                    &mut draft.max_payload_mib,
                    PAYLOAD_MIN,
                    PAYLOAD_MAX,
                );
                changed |= number_row(
                    ui,
                    palette,
                    ctx,
                    t(lang, "clipboard.max-disk"),
                    &mut draft.max_disk_mib,
                    DISK_MIN,
                    DISK_MAX,
                );
                changed |= number_row(
                    ui,
                    palette,
                    ctx,
                    t(lang, "clipboard.max-thumbnails"),
                    &mut draft.max_thumbnail_mib,
                    THUMBNAIL_MIN,
                    THUMBNAIL_MAX,
                );

                let immediate = t(lang, "clipboard.immediate");
                let one_minute = t(lang, "clipboard.one-minute");
                let five_minutes = t(lang, "clipboard.five-minutes");
                let current = match draft.release_after_ms {
                    0 => immediate,
                    60_000 => one_minute,
                    _ => five_minutes,
                };
                widgets::form_row(ui, palette, t(lang, "clipboard.release"), None, |ui| {
                    if let Some(index) = widgets::select_box(
                        ui,
                        palette,
                        200.0,
                        current,
                        &[immediate, one_minute, five_minutes],
                        "clipboard-release",
                    ) {
                        draft.release_after_ms = [0, 60_000, 300_000][index];
                        changed = true;
                    }
                });

                tall_row(
                    ui,
                    palette,
                    t(lang, "clipboard.excluded"),
                    Some(t(lang, "clipboard.excluded-hint")),
                    478.0,
                    104.0,
                    |ui| {
                        let response =
                            multi_line_input(ui, palette, excluded, "keepass.exe", 460.0, 78.0);
                        if response.lost_focus() {
                            draft.excluded_apps = parse_excluded(excluded);
                            changed = true;
                        }
                    },
                );
            });
        });
        if changed {
            save_draft(ctx, draft, excluded);
        }

        ui.add_space(10.0);
        ui.horizontal(|ui| {
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if widgets::button(ui, palette, t(lang, "clipboard.save"), ButtonKind::Primary)
                    .clicked()
                {
                    draft.excluded_apps = parse_excluded(excluded);
                    save_draft(ctx, draft, excluded);
                }
            });
        });
    }

    ui.add_space(18.0);
    management(ui, palette, ctx, enabled, &mut confirm_clear, &mut pending);
    state.confirm_clear = confirm_clear;
    state.pending = pending;
    ui.add_space(18.0);
    if let Some(draft) = state.local.as_mut() {
        capacity(ui, palette, draft, &stats, enabled, ctx);
    }
}

fn management(
    ui: &mut Ui,
    palette: &Palette,
    ctx: &mut PageCtx,
    enabled: bool,
    confirm_clear: &mut Option<&'static str>,
    pending: &mut Vec<(u64, String)>,
) {
    let lang = ctx.lang;
    widgets::card(ui, palette, |ui| {
        ui.add_space(16.0);
        padded(ui, |ui| {
            ui.horizontal(|ui| {
                ui.label(
                    RichText::new(t(lang, "clipboard.status"))
                        .size(14.0)
                        .strong()
                        .color(palette.ink),
                );
                ui.add_space(8.0);
                let online = ctx.bridge.online();
                let _ = widgets::pill(
                    ui,
                    palette,
                    if online {
                        pick(lang, "已连接主进程", "Main process connected")
                    } else {
                        pick(lang, "未连接主进程", "Main process offline")
                    },
                    if online {
                        widgets::PillTone::Ok
                    } else {
                        widgets::PillTone::Neutral
                    },
                );
            });
            ui.add_space(4.0);
            widgets::section_note(
                ui,
                palette,
                pick(
                    lang,
                    "管理操作由主进程执行；清空是两步确认，不会直接丢失数据。",
                    "Management actions run in the main process; clearing asks for confirmation and never drops data immediately.",
                ),
            );
        });
        ui.add_space(12.0);
        padded(ui, |ui| {
            widgets::action_row(ui, |ui| {
                ui.add_enabled_ui(enabled, |ui| {
                    if widgets::button(ui, palette, t(lang, "clipboard.open"), ButtonKind::Default)
                        .clicked()
                    {
                        request(
                            ctx,
                            pending,
                            "clipboard.open-panel",
                            serde_json::json!({}),
                            pick(lang, "已请求打开剪贴板面板", "Clipboard panel requested"),
                        );
                    }
                });
                if widgets::button(
                    ui,
                    palette,
                    t(lang, "clipboard.refresh"),
                    ButtonKind::Subtle,
                )
                .clicked()
                {
                    request(
                        ctx,
                        pending,
                        "clipboard.status",
                        serde_json::json!({}),
                        pick(lang, "剪贴板状态已刷新", "Clipboard status refreshed"),
                    );
                }
            });
        });
        ui.add_space(8.0);
        padded(ui, |ui| {
            ui.add_enabled_ui(enabled, |ui| {
                widgets::action_row(ui, |ui| {
                    if widgets::button(
                        ui,
                        palette,
                        t(lang, "clipboard.clear-ordinary"),
                        ButtonKind::Subtle,
                    )
                    .clicked()
                    {
                        *confirm_clear = Some("ordinary");
                    }
                    if widgets::button(
                        ui,
                        palette,
                        t(lang, "clipboard.clear-all"),
                        ButtonKind::Danger,
                    )
                    .clicked()
                    {
                        *confirm_clear = Some("all");
                    }
                });
            });
        });
        if let Some(scope) = *confirm_clear {
            ui.add_space(6.0);
            padded(ui, |ui| {
                widgets::section_note(
                    ui,
                    palette,
                    if scope == "all" {
                        pick(
                            lang,
                            "确定清空全部记录（包括固定项）？此操作不可撤销。",
                            "Clear every entry, including pinned ones? This cannot be undone.",
                        )
                    } else {
                        pick(
                            lang,
                            "确定清空未固定记录？固定项会保留。",
                            "Clear unpinned entries? Pinned entries are kept.",
                        )
                    },
                );
                ui.add_space(6.0);
                widgets::action_row(ui, |ui| {
                    if widgets::button(
                        ui,
                        palette,
                        pick(lang, "确认清空", "Clear now"),
                        ButtonKind::Danger,
                    )
                    .clicked()
                    {
                        request(
                            ctx,
                            pending,
                            "clipboard.clear",
                            serde_json::json!({ "scope": scope }),
                            pick(lang, "剪贴板记录已清空", "Clipboard entries cleared"),
                        );
                        *confirm_clear = None;
                    }
                    if widgets::button(
                        ui,
                        palette,
                        pick(lang, "取消", "Cancel"),
                        ButtonKind::Subtle,
                    )
                    .clicked()
                    {
                        *confirm_clear = None;
                    }
                });
            });
        }
        ui.add_space(16.0);
    });
}

fn capacity(
    ui: &mut Ui,
    palette: &Palette,
    draft: &mut ClipboardSettings,
    stats: &ClipboardStats,
    enabled: bool,
    ctx: &mut PageCtx,
) {
    let lang = ctx.lang;
    widgets::card(ui, palette, |ui| {
        ui.add_space(16.0);
        padded(ui, |ui| {
            ui.label(
                RichText::new(t(lang, "clipboard.capacity.title"))
                    .font(display_font(16.0))
                    .color(palette.ink),
            );
            ui.add_space(2.0);
            widgets::section_note(ui, palette, t(lang, "clipboard.capacity.hint"));
        });
        ui.add_space(12.0);
        if !enabled {
            padded(ui, |ui| {
                widgets::section_note(ui, palette, t(lang, "clipboard.capacity.disabled"));
            });
        } else if stats.available {
            capacity_tiles(ui, palette, stats, draft, lang);
            ui.add_space(10.0);
            widgets::form_row(
                ui,
                palette,
                t(lang, "clipboard.capacity.disk"),
                None,
                |ui| {
                    let value = format!(
                        "≈ {} / {} MiB",
                        widgets::format_bytes(stats.disk_bytes),
                        draft.max_disk_mib
                    );
                    ui.label(RichText::new(value).size(13.0).color(palette.ink));
                },
            );
            ui.add_space(6.0);
            padded(ui, |ui| {
                widgets::section_note(ui, palette, t(lang, "clipboard.capacity.bytes-shared"));
            });
            ui.add_space(10.0);
            widgets::form_row(
                ui,
                palette,
                t(lang, "clipboard.capacity.preview-title"),
                Some(t(lang, "clipboard.capacity.preview-estimate")),
                |ui| {
                    let mut limit = draft.history_limit as f32;
                    let response = widgets::slider(ui, palette, &mut limit, 100.0..=5000.0, 220.0);
                    if response.changed() {
                        draft.history_limit = limit.round().clamp(100.0, 5000.0) as u32;
                        save_fields(ctx, draft);
                    }
                },
            );
            padded(ui, |ui| {
                let evicted = stats.ordinary.saturating_sub(draft.history_limit as u64);
                let text = if evicted > 0 {
                    t(lang, "clipboard.capacity.preview-evict")
                        .replace("{limit}", &draft.history_limit.to_string())
                        .replace("{count}", &evicted.to_string())
                        .replace("{pinned}", &stats.pinned.to_string())
                } else {
                    t(lang, "clipboard.capacity.preview-none")
                        .replace("{limit}", &draft.history_limit.to_string())
                        .replace("{pinned}", &stats.pinned.to_string())
                };
                widgets::section_note(ui, palette, &text);
            });
        } else {
            padded(ui, |ui| {
                widgets::section_note(
                    ui,
                    palette,
                    pick(
                        lang,
                        "容量状态将由主进程提供",
                        "Capacity status will be provided by the main process",
                    ),
                );
            });
        }
        ui.add_space(16.0);
    });
}

fn capacity_tiles(
    ui: &mut Ui,
    palette: &Palette,
    stats: &ClipboardStats,
    draft: &ClipboardSettings,
    lang: Language,
) {
    let remaining = (draft.history_limit as u64).saturating_sub(stats.ordinary);
    let tiles: [(String, &'static str, String); 4] = [
        (
            format!(
                "{} / {}",
                widgets::format_int(stats.ordinary as i64),
                widgets::format_int(draft.history_limit as i64)
            ),
            t(lang, "clipboard.capacity.ordinary"),
            t(lang, "clipboard.capacity.remaining").replace("{count}", &remaining.to_string()),
        ),
        (
            widgets::format_int(stats.pinned as i64),
            t(lang, "clipboard.capacity.pinned"),
            t(lang, "clipboard.capacity.pinned-kept").to_owned(),
        ),
        (
            format!(
                "{} / {} MiB",
                widgets::format_bytes(stats.payload_bytes),
                draft.max_payload_mib
            ),
            t(lang, "clipboard.capacity.payload"),
            pick(lang, "精确字节", "Exact bytes").to_owned(),
        ),
        (
            format!(
                "≈ {} / {} MiB",
                widgets::format_bytes(stats.thumbnail_bytes),
                draft.max_thumbnail_mib
            ),
            t(lang, "clipboard.capacity.thumbnails"),
            pick(lang, "磁盘减原件估算", "Estimated from disk minus payload").to_owned(),
        ),
    ];
    ui.horizontal(|ui| {
        ui.add_space(18.0);
        let total = (ui.available_width() - 18.0).max(320.0);
        let gap = 10.0;
        let width = ((total - gap * 3.0) / 4.0).max(120.0);
        for (index, (value, label, note)) in tiles.iter().enumerate() {
            if index > 0 {
                ui.add_space(gap);
            }
            ui.allocate_ui_with_layout(
                Vec2::new(width, 66.0),
                Layout::top_down(Align::Min),
                |ui| {
                    ui.set_width(width);
                    ui.label(
                        RichText::new(value.as_str())
                            .font(display_font(20.0))
                            .color(palette.ink),
                    );
                    ui.add_space(2.0);
                    ui.label(RichText::new(*label).size(11.5).color(palette.muted));
                    ui.add(
                        Label::new(RichText::new(note.as_str()).size(11.0).color(palette.faint))
                            .wrap_mode(TextWrapMode::Wrap),
                    );
                },
            );
        }
    });
}

fn switch_row(
    ui: &mut Ui,
    palette: &Palette,
    _ctx: &mut PageCtx,
    label: &str,
    value: &mut bool,
) -> bool {
    let mut clicked = false;
    widgets::form_row(ui, palette, label, None, |ui| {
        if widgets::switch(ui, palette, value).clicked() {
            clicked = true;
        }
    });
    clicked
}

fn number_row(
    ui: &mut Ui,
    palette: &Palette,
    _ctx: &mut PageCtx,
    label: &str,
    value: &mut u32,
    min: u32,
    max: u32,
) -> bool {
    let mut changed = false;
    widgets::form_row(ui, palette, label, None, |ui| {
        if number_input(ui, palette, value, min, max, 100.0).changed() {
            changed = true;
        }
    });
    changed
}

fn number_input(
    ui: &mut Ui,
    palette: &Palette,
    value: &mut u32,
    min: u32,
    max: u32,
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
                DragValue::new(value)
                    .range(min..=max)
                    .speed(1.0)
                    .update_while_editing(true),
            )
        })
        .inner
}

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
        .inner_margin(Margin::symmetric(9, 6))
        .show(ui, |ui| {
            ui.add_sized(
                Vec2::new(width, height),
                egui::TextEdit::multiline(value)
                    .frame(false)
                    .hint_text(RichText::new(hint).size(12.5).color(palette.faint))
                    .text_color(palette.ink)
                    .font(egui::FontId::new(12.5, egui::FontFamily::Proportional))
                    .desired_width(width),
            )
        })
        .inner
}

fn padded(ui: &mut Ui, add: impl FnOnce(&mut Ui)) {
    ui.horizontal(|ui| {
        ui.add_space(18.0);
        let width = (ui.available_width() - 18.0).max(0.0);
        ui.vertical(|ui| {
            ui.set_width(width);
            add(ui);
        });
    });
}

fn clamp_draft(draft: &mut ClipboardSettings) {
    draft.history_limit = draft.history_limit.clamp(HISTORY_MIN, HISTORY_MAX);
    draft.retention_days = draft.retention_days.clamp(RETENTION_MIN, RETENTION_MAX);
    draft.max_payload_mib = draft.max_payload_mib.clamp(PAYLOAD_MIN, PAYLOAD_MAX);
    draft.max_disk_mib = draft.max_disk_mib.clamp(DISK_MIN, DISK_MAX);
    draft.max_thumbnail_mib = draft.max_thumbnail_mib.clamp(THUMBNAIL_MIN, THUMBNAIL_MAX);
}

fn parse_excluded(text: &str) -> Vec<String> {
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_owned)
        .collect()
}

fn save_draft(ctx: &mut PageCtx, draft: &ClipboardSettings, excluded: &str) {
    let mut next = draft.clone();
    next.excluded_apps = parse_excluded(excluded);
    save_fields(ctx, &next);
}

fn save_fields(ctx: &mut PageCtx, draft: &ClipboardSettings) {
    ctx.save_settings(serde_json::json!({
        "clipboard": {
            "enabled": draft.enabled,
            "paused": draft.paused,
            "captureText": draft.capture_text,
            "captureImages": draft.capture_images,
            "captureFiles": draft.capture_files,
            "historyLimit": draft.history_limit,
            "retentionDays": draft.retention_days,
            "maxPayloadMiB": draft.max_payload_mib,
            "maxDiskMiB": draft.max_disk_mib,
            "maxThumbnailMiB": draft.max_thumbnail_mib,
            "releaseAfterMs": draft.release_after_ms,
            "excludedApps": draft.excluded_apps,
        }
    }));
}

fn request(
    ctx: &mut PageCtx,
    pending: &mut Vec<(u64, String)>,
    method: &str,
    params: serde_json::Value,
    success: &str,
) {
    let id = ctx.bridge.call(method, params);
    pending.push((id, success.to_owned()));
}

fn poll_requests(state: &mut ClipboardState, ctx: &mut PageCtx) {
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
