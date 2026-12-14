//! 截图历史 (Capture history). The rich implementation is being landed by the
//! history workstream; this page already keeps the header, stats, filters and
//! grid skeleton so the shell can route to it.

use egui::Ui;

use crate::data::Workspace;
use crate::ui::widgets;
use crate::ui::PageCtx;

pub struct HistoryState {
    pub query: String,
    pub source: String,
    pub tag: String,
    pub limit: usize,
    pub selected: std::collections::BTreeSet<String>,
    pub stats: Option<HistoryStats>,
}

impl Default for HistoryState {
    fn default() -> Self {
        Self {
            query: String::new(),
            source: String::new(),
            tag: String::new(),
            limit: 24,
            selected: Default::default(),
            stats: None,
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

pub fn render(ui: &mut Ui, data: &Workspace, _state: &mut HistoryState, ctx: &mut PageCtx) {
    let palette = ctx.palette;
    widgets::page_header(
        ui,
        palette,
        crate::ui::Route::History.title(ctx.lang),
        crate::ui::Route::History.description(ctx.lang),
        |_ui| {},
    );
    widgets::section_note(
        ui,
        palette,
        format!(
            "{}: {}",
            crate::i18n::pick(ctx.lang, "已载入历史记录", "History entries loaded"),
            data.history.len()
        )
        .as_str(),
    );
    ui.add_space(12.0);
    widgets::empty_state(
        ui,
        palette,
        ctx.icons,
        crate::icons::Icon::History,
        crate::i18n::pick(ctx.lang, "历史页正在迁移", "History page is being ported"),
        crate::i18n::pick(
            ctx.lang,
            "统计、筛选、缩略图网格与批量操作将在同一布局内接入。",
            "Stats, filters, the thumbnail grid and batch actions land in the existing layout.",
        ),
    );
}
