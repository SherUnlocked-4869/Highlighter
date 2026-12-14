//! 用量 (AI CLI token usage). Skeleton until the usage workstream lands.

use egui::Ui;

use crate::data::Workspace;
use crate::ui::widgets;
use crate::ui::PageCtx;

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
}

impl Default for UsageState {
    fn default() -> Self {
        Self {
            period: UsagePeriod::Total,
            source_filter: None,
        }
    }
}

pub fn render(ui: &mut Ui, data: &Workspace, _state: &mut UsageState, ctx: &mut PageCtx) {
    let palette = ctx.palette;
    widgets::page_header(
        ui,
        palette,
        crate::ui::Route::Usage.title(ctx.lang),
        crate::ui::Route::Usage.description(ctx.lang),
        |_ui| {},
    );
    widgets::empty_state(
        ui,
        palette,
        ctx.icons,
        crate::icons::Icon::Usage,
        crate::i18n::pick(ctx.lang, "用量页正在迁移", "Usage page is being ported"),
        &format!(
            "{} · {}",
            widgets::format_tokens(ctx.lang, data.usage.total_tokens),
            crate::i18n::pick(ctx.lang, "已读取用量数据库", "Usage database loaded")
        ),
    );
}
