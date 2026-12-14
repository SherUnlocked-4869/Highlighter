//! 本地搜索设置 (Local search settings).
//!
//! Mirrors `config/routes/local-search.js`: the Everything status card, the
//! search-window shortcut, the match-path / result-limit / page-size / sort
//! behaviour rows and the category editor. Every write travels through the
//! Electron bridge (`settings.update`) — the native GUI never writes
//! `config.json` itself. Switches and drop-downs save immediately; text fields
//! commit on Enter or focus loss so a half-typed value never reaches the main
//! process. Category edits keep their own draft and are written as one array.

use std::collections::BTreeSet;
use std::time::Duration;

use egui::{
    Align, Color32, CornerRadius, FontId, Frame, Label, Layout, Margin, Response, RichText, Stroke,
    TextWrapMode, Ui, Vec2, WidgetInfo, WidgetType,
};
use serde_json::{json, Value};

use crate::bridge::{Bridge, Reply};
use crate::data::settings::{SearchCategory, SearchSettings, Settings};
use crate::data::Workspace;
use crate::i18n::{pick, t, Language};
use crate::icons::{Icon, IconCache};
use crate::theme::Palette;
use crate::ui::widgets::{self, ButtonKind, PillTone};
use crate::ui::{PageCtx, Route};

/// `main/services/everything-service.js` clamps the sidecar request to 1..=2000
/// and the WebView number input uses min/max 100/2000, so the editor keeps the
/// same bounds; a larger value would be silently reduced by the main process.
pub const MAX_RESULTS_MIN: u32 = 100;
pub const MAX_RESULTS_MAX: u32 = 2000;
pub const MAX_RESULTS_DEFAULT: u32 = 600;

/// Page sizes offered by the search window. `pageSize` is a plain number in the
/// config, so an out-of-list value is snapped to the closest option on load.
pub const PAGE_SIZES: [u32; 5] = [10, 20, 30, 50, 100];
pub const PAGE_SIZE_DEFAULT: u32 = 30;

/// Persisted value and locale key pairs, in the order `search-utils.js` exports.
pub const SORT_MODES: [(&str, &str); 8] = [
    ("modified-desc", "search.sort.modified-desc"),
    ("modified-asc", "search.sort.modified-asc"),
    ("name-asc", "search.sort.name-asc"),
    ("name-desc", "search.sort.name-desc"),
    ("path-asc", "search.sort.path-asc"),
    ("path-desc", "search.sort.path-desc"),
    ("size-asc", "search.sort.size-asc"),
    ("size-desc", "search.sort.size-desc"),
];

/// The category editor mirrors the WebView inputs, which have no `maxlength`.
/// Keeping a bound here stops a pasted rule from turning the settings patch into
/// an unbounded document while still leaving room for a long Everything query.
pub const LABEL_MAX_CHARS: usize = 40;
pub const RULE_MAX_CHARS: usize = 240;

/// `search/search-utils.js` DEFAULT_CATEGORIES. `label` is an i18n key (or a
/// literal for the office formats) and `id` is the persisted identifier.
pub const DEFAULT_CATEGORIES: [(&str, &str, &str); 10] = [
    ("all", "search.category.all", ""),
    ("folder", "search.category.folder", "folder:"),
    ("excel", "EXCEL", "ext:xls;xlsx;xlsm;csv"),
    ("word", "WORD", "ext:doc;docx;rtf"),
    ("ppt", "PPT", "ext:ppt;pptx"),
    ("pdf", "PDF", "ext:pdf"),
    (
        "image",
        "search.category.image",
        "ext:jpg;jpeg;png;gif;webp;bmp;svg;ico",
    ),
    (
        "video",
        "search.category.video",
        "ext:mp4;mkv;avi;mov;wmv;flv;webm",
    ),
    (
        "audio",
        "search.category.audio",
        "ext:mp3;wav;flac;aac;ogg;m4a",
    ),
    (
        "archive",
        "search.category.archive",
        "ext:zip;rar;7z;tar;gz;iso",
    ),
];

const CATEGORY_NAME_WIDTH: f32 = 200.0;
const CATEGORY_ACTIONS_WIDTH: f32 = 132.0;

#[derive(Default)]
pub struct LocalSearchState {
    draft: Option<SearchDraft>,
    engine: EngineStatus,
    status_request: Option<u64>,
    status_requested: bool,
    saves: Vec<PendingSave>,
    open_request: Option<u64>,
    editor: Option<CategoryEditor>,
}

impl LocalSearchState {
    /// The match-path switch value of the local draft.
    pub fn match_path(&self) -> Option<bool> {
        self.draft.as_ref().map(|draft| draft.match_path)
    }

    /// The draft categories, including edits that are not saved yet.
    pub fn categories(&self) -> &[SearchCategory] {
        self.draft
            .as_ref()
            .map_or(&[], |draft| draft.categories.as_slice())
    }

    /// The page-size value of the local draft.
    pub fn page_size(&self) -> Option<u32> {
        self.draft.as_ref().map(|draft| draft.page_size)
    }

    /// The sort mode of the local draft.
    pub fn sort_mode(&self) -> Option<&str> {
        self.draft.as_ref().map(|draft| draft.sort_mode.as_str())
    }

    /// Whether the inline category editor is open.
    pub fn editing_category(&self) -> bool {
        self.editor.is_some()
    }

    fn ensure_draft(&mut self, search: &SearchSettings) {
        if self.draft.is_none() {
            self.draft = Some(SearchDraft::from_settings(search));
        }
    }

    /// Consume completed bridge replies and keep polling while something is in
    /// flight. Runs before the draft is borrowed by the render body.
    fn tick(&mut self, ui: &Ui, ctx: &mut PageCtx) {
        self.poll_saves(ctx);
        self.poll_open(ctx);
        if !self.status_requested {
            self.status_requested = true;
            self.refresh_status(ctx.bridge);
        }
        self.poll_status(ctx);
        if self.status_request.is_some() || self.open_request.is_some() || !self.saves.is_empty() {
            ui.ctx().request_repaint_after(Duration::from_millis(50));
        }
    }

    fn poll_saves(&mut self, ctx: &mut PageCtx) {
        let mut remaining = Vec::new();
        for pending in std::mem::take(&mut self.saves) {
            match ctx.bridge.take(pending.id) {
                Some(Reply::Ok(_)) => {
                    if let Some(success) = pending.success {
                        ctx.toast(success);
                    }
                }
                Some(Reply::Err(message)) => ctx.toast(message),
                None => remaining.push(pending),
            }
        }
        self.saves = remaining;
    }

    fn poll_open(&mut self, ctx: &mut PageCtx) {
        let Some(id) = self.open_request else {
            return;
        };
        match ctx.bridge.take(id) {
            Some(Reply::Ok(_)) => self.open_request = None,
            Some(Reply::Err(message)) => {
                self.open_request = None;
                ctx.toast(message);
            }
            None => {}
        }
    }

    fn poll_status(&mut self, ctx: &mut PageCtx) {
        let Some(id) = self.status_request else {
            return;
        };
        match ctx.bridge.take(id) {
            Some(Reply::Ok(value)) => {
                self.engine = EngineStatus::Report(EngineReport::from_value(&value));
                self.status_request = None;
            }
            Some(Reply::Err(_)) => {
                self.engine = EngineStatus::Offline;
                self.status_request = None;
            }
            None => {}
        }
    }

    fn refresh_status(&mut self, bridge: &Bridge) {
        if self.status_request.is_some() {
            return;
        }
        self.engine = EngineStatus::Unknown;
        self.status_request = Some(bridge.call("search.status", json!({})));
    }

    fn open_window(&mut self, ctx: &mut PageCtx) {
        if self.open_request.is_some() {
            return;
        }
        let id = ctx
            .bridge
            .call("app.execute-function", json!({ "name": "localSearch" }));
        self.open_request = Some(id);
    }

    fn engine_view(&self, lang: Language) -> StatusView {
        match &self.engine {
            EngineStatus::Unknown => StatusView {
                label: t(lang, "config.local-search.status-checking"),
                detail: t(lang, "config.local-search.status-detecting").to_owned(),
                tone: PillTone::Neutral,
            },
            EngineStatus::Offline => StatusView {
                label: pick(lang, "未连接主进程", "Main process not connected"),
                detail: pick(
                    lang,
                    "未连接 Highlighter 主进程（只读模式），改动无法保存。",
                    "The Highlighter main process is unreachable (read-only mode); changes cannot be saved.",
                )
                .to_owned(),
                tone: PillTone::Danger,
            },
            EngineStatus::Report(report) => report.view(lang),
        }
    }
}

pub fn render(ui: &mut Ui, data: &Workspace, state: &mut LocalSearchState, ctx: &mut PageCtx) {
    state.ensure_draft(&data.settings.search);
    state.tick(ui, ctx);

    let lang = ctx.lang;
    let palette = ctx.palette;
    widgets::page_header(
        ui,
        palette,
        Route::LocalSearch.title(lang),
        t(lang, "config.local-search.description"),
        |_ui| {},
    );

    let Some(mut draft) = state.draft.take() else {
        return;
    };
    body(ui, &data.settings, &mut draft, state, ctx);
    state.draft = Some(draft);
}

fn body(
    ui: &mut Ui,
    settings: &Settings,
    draft: &mut SearchDraft,
    state: &mut LocalSearchState,
    ctx: &mut PageCtx,
) {
    let lang = ctx.lang;
    let palette = ctx.palette;

    widgets::section_title(ui, palette, t(lang, "config.local-search.search-section"));
    widgets::form_card(ui, palette, |ui| {
        status_row(ui, palette, state, ctx);
        open_row(ui, palette, settings, state, ctx);
        if switch_row(
            ui,
            palette,
            t(lang, "config.local-search.auto-start"),
            Some(t(lang, "config.local-search.auto-start-hint")),
            &mut draft.use_bundled_everything,
        ) {
            save_search(
                &mut state.saves,
                ctx,
                json!({ "useBundledEverything": draft.use_bundled_everything }),
                None,
            );
        }
    });

    ui.add_space(widgets::SECTION_GAP);
    behaviour(ui, palette, draft, &mut state.saves, ctx);
    ui.add_space(widgets::SECTION_GAP);
    categories(ui, palette, draft, state, &settings.search.categories, ctx);
}

fn status_row(ui: &mut Ui, palette: &Palette, state: &mut LocalSearchState, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let view = state.engine_view(lang);
    let color = view.color(palette);
    let pending = state.status_request.is_some();
    widgets::form_row(
        ui,
        palette,
        t(lang, "config.local-search.status"),
        Some(view.detail.as_str()),
        |ui| {
            // The control area is right-to-left, so the visual order is built in
            // reverse: refresh button, then the label, then the status dot.
            ui.add_enabled_ui(!pending, |ui| {
                if widgets::button(
                    ui,
                    palette,
                    t(lang, "clipboard.refresh"),
                    ButtonKind::Subtle,
                )
                .clicked()
                {
                    state.refresh_status(ctx.bridge);
                }
            });
            ui.add_space(8.0);
            ui.label(RichText::new(view.label).size(13.0).strong().color(color));
            ui.add_space(6.0);
            widgets::dot(ui, color, 8.0);
        },
    );
}

fn open_row(
    ui: &mut Ui,
    palette: &Palette,
    settings: &Settings,
    state: &mut LocalSearchState,
    ctx: &mut PageCtx,
) {
    let lang = ctx.lang;
    let shortcut = settings
        .shortcuts
        .get("localSearch")
        .map(String::as_str)
        .unwrap_or("");
    widgets::form_row(
        ui,
        palette,
        t(lang, "config.local-search.open-window"),
        Some(t(lang, "config.local-search.open-window-hint")),
        |ui| {
            if widgets::button(
                ui,
                palette,
                t(lang, "config.local-search.open"),
                ButtonKind::Default,
            )
            .clicked()
            {
                state.open_window(ctx);
            }
            ui.add_space(6.0);
            // Read-only: the hotkey itself is edited on the shortcut settings page.
            shortcut_chip(ui, palette, lang, shortcut);
        },
    );
}

/// A non-interactive keycap for the configured search-window shortcut. Unlike
/// `widgets::shortcut_badge` it is a real label, so the value is exposed to
/// assistive technology and cannot be mistaken for an editable control.
fn shortcut_chip(ui: &mut Ui, palette: &Palette, lang: Language, shortcut: &str) {
    let text = if shortcut.trim().is_empty() {
        t(lang, "config.shortcut.unset")
    } else {
        shortcut
    };
    Frame::new()
        .fill(palette.surface_3)
        .stroke(Stroke::new(1.0_f32, palette.line_2))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .inner_margin(Margin::symmetric(10, 3))
        .show(ui, |ui| {
            ui.label(
                RichText::new(text)
                    .size(11.5)
                    .font(FontId::new(11.5, egui::FontFamily::Monospace))
                    .color(palette.ink),
            );
        });
}

fn behaviour(
    ui: &mut Ui,
    palette: &Palette,
    draft: &mut SearchDraft,
    saves: &mut Vec<PendingSave>,
    ctx: &mut PageCtx,
) {
    let lang = ctx.lang;
    widgets::form_card(ui, palette, |ui| {
        if switch_row(
            ui,
            palette,
            t(lang, "config.local-search.match-path"),
            Some(t(lang, "config.local-search.match-path-hint")),
            &mut draft.match_path,
        ) {
            save_search(saves, ctx, json!({ "matchPath": draft.match_path }), None);
        }

        widgets::form_row(
            ui,
            palette,
            t(lang, "config.local-search.max-results"),
            Some(t(lang, "config.local-search.max-results-hint")),
            |ui| {
                let response =
                    single_line_input(ui, palette, &mut draft.max_results_text, "600", 96.0, 6);
                let entered =
                    response.has_focus() && ui.input(|input| input.key_pressed(egui::Key::Enter));
                if response.lost_focus() || entered {
                    commit_max_results(draft, saves, ctx);
                }
            },
        );

        let page_labels: Vec<String> = PAGE_SIZES
            .iter()
            .copied()
            .map(|size| size.to_string())
            .collect();
        let page_options: Vec<&str> = page_labels.iter().map(String::as_str).collect();
        let page_current = draft.page_size.to_string();
        widgets::form_row(
            ui,
            palette,
            pick(lang, "每页数量", "Results per page"),
            Some(pick(
                lang,
                "搜索窗口中每次加载的结果数量",
                "How many results each page of the search window loads",
            )),
            |ui| {
                if let Some(index) = widgets::select_box(
                    ui,
                    palette,
                    120.0,
                    &page_current,
                    &page_options,
                    "local-search-page-size",
                ) {
                    if let Some(size) = PAGE_SIZES.get(index).copied() {
                        draft.page_size = size;
                        save_search(saves, ctx, json!({ "pageSize": size }), None);
                    }
                }
            },
        );

        let sort_labels: Vec<&str> = SORT_MODES.iter().map(|(_, key)| t(lang, key)).collect();
        let sort_current = SORT_MODES
            .iter()
            .position(|(mode, _)| *mode == draft.sort_mode)
            .map_or(sort_labels[0], |index| sort_labels[index]);
        widgets::form_row(ui, palette, t(lang, "search.sort.label"), None, |ui| {
            if let Some(index) = widgets::select_box(
                ui,
                palette,
                200.0,
                sort_current,
                &sort_labels,
                "local-search-sort",
            ) {
                if let Some((mode, _)) = SORT_MODES.get(index).copied() {
                    draft.sort_mode = mode.to_owned();
                    save_search(saves, ctx, json!({ "sortMode": mode }), None);
                }
            }
        });
    });
}

fn categories(
    ui: &mut Ui,
    palette: &Palette,
    draft: &mut SearchDraft,
    state: &mut LocalSearchState,
    persisted: &[SearchCategory],
    ctx: &mut PageCtx,
) {
    let lang = ctx.lang;
    widgets::section_title(
        ui,
        palette,
        t(lang, "config.local-search.categories-section"),
    );

    let mut editor = state.editor.take();
    let mut outcome = EditorOutcome::None;
    let mut edit_request = None;
    let mut delete_request = None;
    widgets::form_card(ui, palette, |ui| match editor.as_mut() {
        Some(current) => outcome = category_editor(ui, palette, current, lang),
        None => {
            let (edit, delete) = category_list(ui, palette, &draft.categories, ctx.icons, lang);
            edit_request = edit;
            delete_request = delete;
        }
    });

    if let Some(index) = edit_request.filter(|index| *index < draft.categories.len()) {
        let category = &draft.categories[index];
        editor = Some(CategoryEditor::existing(index, category, lang));
    }
    if let Some(index) = delete_request {
        let count = draft.categories.len();
        if count <= 1 {
            ctx.toast(t(lang, "config.local-search.keep-one-category"));
        } else if index < count {
            draft.categories.remove(index);
        }
    }
    match outcome {
        EditorOutcome::Cancel => editor = None,
        EditorOutcome::Save => {
            if let Some(current) = editor.as_ref() {
                if commit_editor(draft, current, state, ctx) {
                    editor = None;
                }
            }
        }
        EditorOutcome::Delete => {
            if let Some(index) = editor.as_ref().and_then(|current| current.index) {
                let count = draft.categories.len();
                if count <= 1 {
                    ctx.toast(t(lang, "config.local-search.keep-one-category"));
                } else if index < count {
                    draft.categories.remove(index);
                    save_categories(
                        draft,
                        &mut state.saves,
                        ctx,
                        Some(t(lang, "config.local-search.categories-saved").to_owned()),
                    );
                    editor = None;
                }
            }
        }
        EditorOutcome::None => {}
    }
    state.editor = editor;

    if state.editor.is_some() {
        return;
    }
    if categories_dirty(&draft.categories, persisted) {
        ui.add_space(8.0);
        widgets::section_note(
            ui,
            palette,
            pick(
                lang,
                "有未保存的分类改动，点击“保存分类”写回配置。",
                "Unsaved category changes; click “Save categories” to write them back.",
            ),
        );
    }
    ui.add_space(10.0);

    let mut add = false;
    let mut save = false;
    let mut reset = false;
    ui.horizontal(|ui| {
        if widgets::button(
            ui,
            palette,
            t(lang, "config.local-search.add-category"),
            ButtonKind::Default,
        )
        .clicked()
        {
            add = true;
        }
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if widgets::button(
                ui,
                palette,
                t(lang, "config.local-search.save-categories"),
                ButtonKind::Primary,
            )
            .clicked()
            {
                save = true;
            }
            ui.add_space(8.0);
            if widgets::button(
                ui,
                palette,
                t(lang, "config.local-search.reset-categories"),
                ButtonKind::Subtle,
            )
            .clicked()
            {
                reset = true;
            }
        });
    });

    if add {
        state.editor = Some(CategoryEditor::new(lang));
    }
    if reset {
        draft.categories = default_categories();
        save_categories(
            draft,
            &mut state.saves,
            ctx,
            Some(t(lang, "config.local-search.categories-restored").to_owned()),
        );
    }
    if save {
        save_categories(
            draft,
            &mut state.saves,
            ctx,
            Some(t(lang, "config.local-search.categories-saved").to_owned()),
        );
    }
}

fn category_list(
    ui: &mut Ui,
    palette: &Palette,
    categories: &[SearchCategory],
    icons: &mut IconCache,
    lang: Language,
) -> (Option<usize>, Option<usize>) {
    if categories.is_empty() {
        widgets::empty_state(
            ui,
            palette,
            icons,
            Icon::Search,
            t(lang, "config.local-search.no-categories"),
            pick(
                lang,
                "点击下方“添加分类”创建第一个分类。",
                "Use “Add category” below to create the first one.",
            ),
        );
        return (None, None);
    }

    padded(ui, |ui| {
        ui.horizontal(|ui| {
            ui.allocate_ui_with_layout(
                Vec2::new(CATEGORY_NAME_WIDTH, 16.0),
                Layout::left_to_right(Align::Center),
                |ui| {
                    ui.label(
                        RichText::new(t(lang, "config.local-search.category-name"))
                            .size(11.5)
                            .color(palette.muted),
                    );
                },
            );
            ui.label(
                RichText::new(t(lang, "config.local-search.category-rule-label"))
                    .size(11.5)
                    .color(palette.muted),
            );
        });
    });
    widgets::divider(ui, palette);

    let mut edit = None;
    let mut delete = None;
    for (index, category) in categories.iter().enumerate() {
        let (row_edit, row_delete) = category_row(ui, palette, category, lang);
        if row_edit && edit.is_none() {
            edit = Some(index);
        }
        if row_delete && delete.is_none() {
            delete = Some(index);
        }
    }
    (edit, delete)
}

fn category_row(
    ui: &mut Ui,
    palette: &Palette,
    category: &SearchCategory,
    lang: Language,
) -> (bool, bool) {
    let mut edit = false;
    let mut delete = false;
    padded(ui, |ui| {
        let width = ui.available_width();
        ui.allocate_ui_with_layout(
            Vec2::new(width, 46.0),
            Layout::left_to_right(Align::Center),
            |ui| {
                ui.add_sized(
                    Vec2::new(CATEGORY_NAME_WIDTH, 24.0),
                    Label::new(
                        RichText::new(category_display(lang, &category.label))
                            .size(13.5)
                            .color(palette.ink),
                    )
                    .truncate(),
                );
                let rule_width =
                    (width - CATEGORY_NAME_WIDTH - CATEGORY_ACTIONS_WIDTH - 16.0).max(80.0);
                let rule = if category.rule.trim().is_empty() {
                    pick(lang, "全部文件", "All files").to_owned()
                } else {
                    category.rule.trim().to_owned()
                };
                ui.add_sized(
                    Vec2::new(rule_width, 24.0),
                    Label::new(
                        RichText::new(rule)
                            .size(12.0)
                            .font(FontId::new(12.0, egui::FontFamily::Monospace))
                            .color(palette.muted),
                    )
                    .truncate(),
                );
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if widgets::button(
                        ui,
                        palette,
                        t(lang, "config.local-search.delete-category"),
                        ButtonKind::Subtle,
                    )
                    .clicked()
                    {
                        delete = true;
                    }
                    if widgets::button(
                        ui,
                        palette,
                        t(lang, "config.history.action-edit"),
                        ButtonKind::Subtle,
                    )
                    .clicked()
                    {
                        edit = true;
                    }
                });
            },
        );
    });
    widgets::divider(ui, palette);
    (edit, delete)
}

fn category_editor(
    ui: &mut Ui,
    palette: &Palette,
    editor: &mut CategoryEditor,
    lang: Language,
) -> EditorOutcome {
    let mut outcome = EditorOutcome::None;
    padded(ui, |ui| {
        ui.add_space(6.0);
        let title = if editor.index.is_some() {
            pick(lang, "编辑分类", "Edit category")
        } else {
            pick(lang, "新增分类", "New category")
        };
        ui.label(RichText::new(title).size(14.0).strong().color(palette.ink));
        ui.add_space(8.0);

        let control_width = (ui.available_width() - 22.0).max(120.0);
        let name_label = ui.label(
            RichText::new(t(lang, "config.local-search.category-name"))
                .size(12.0)
                .color(palette.muted),
        );
        let response = single_line_input(
            ui,
            palette,
            &mut editor.label,
            t(lang, "config.local-search.new-category"),
            control_width,
            LABEL_MAX_CHARS,
        );
        if editor.focus {
            response.request_focus();
            editor.focus = false;
        }
        let _ = response.labelled_by(name_label.id);

        ui.add_space(8.0);
        let rule_label = ui.label(
            RichText::new(t(lang, "config.local-search.category-rule-label"))
                .size(12.0)
                .color(palette.muted),
        );
        let rule_response = single_line_input(
            ui,
            palette,
            &mut editor.rule,
            t(lang, "config.local-search.category-rule"),
            control_width,
            RULE_MAX_CHARS,
        );
        let _ = rule_response.labelled_by(rule_label.id);
        let rule_chars = editor.rule.chars().count();
        ui.add_space(4.0);
        ui.horizontal(|ui| {
            ui.add(
                Label::new(
                    RichText::new(t(lang, "config.local-search.category-rule"))
                        .size(11.5)
                        .color(palette.muted),
                )
                .wrap_mode(TextWrapMode::Wrap),
            );
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.label(
                    RichText::new(format!("{rule_chars}/{RULE_MAX_CHARS}"))
                        .size(11.0)
                        .color(palette.faint),
                );
            });
        });

        ui.add_space(10.0);
        ui.horizontal(|ui| {
            if widgets::button(
                ui,
                palette,
                t(lang, "common.button.save"),
                ButtonKind::Primary,
            )
            .clicked()
            {
                outcome = EditorOutcome::Save;
            }
            if widgets::button(
                ui,
                palette,
                t(lang, "common.button.cancel"),
                ButtonKind::Default,
            )
            .clicked()
            {
                outcome = EditorOutcome::Cancel;
            }
            if editor.index.is_some() {
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if widgets::button(
                        ui,
                        palette,
                        t(lang, "config.local-search.delete-category"),
                        ButtonKind::Danger,
                    )
                    .clicked()
                    {
                        outcome = EditorOutcome::Delete;
                    }
                });
            }
        });
        ui.add_space(6.0);
    });
    outcome
}

fn switch_row(
    ui: &mut Ui,
    palette: &Palette,
    label: &str,
    hint: Option<&str>,
    value: &mut bool,
) -> bool {
    let mut toggled = false;
    widgets::form_row(ui, palette, label, hint, |ui| {
        let enabled = ui.is_enabled();
        let response = widgets::switch(ui, palette, value);
        // The shared switch paints itself; registering widget info gives it a
        // CheckBox role, the row label and a toggled state for assistive tech
        // (and lets the headless tests locate it by role instead of pixel).
        response.widget_info(|| WidgetInfo::selected(WidgetType::Checkbox, enabled, *value, label));
        toggled = response.clicked();
    });
    toggled
}

fn commit_max_results(draft: &mut SearchDraft, saves: &mut Vec<PendingSave>, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let previous = draft.max_results;
    match draft.max_results_text.trim().parse::<u32>() {
        Ok(value) if (MAX_RESULTS_MIN..=MAX_RESULTS_MAX).contains(&value) => {
            draft.max_results = value;
            draft.max_results_text = value.to_string();
            if value != previous {
                save_search(saves, ctx, json!({ "maxResults": value }), None);
            }
        }
        Ok(value) => {
            let clamped = value.clamp(MAX_RESULTS_MIN, MAX_RESULTS_MAX);
            draft.max_results = clamped;
            draft.max_results_text = clamped.to_string();
            ctx.toast(pick(
                lang,
                "结果上限已限制在 100 - 2000",
                "The result limit is clamped to 100 - 2000",
            ));
            if clamped != previous {
                save_search(saves, ctx, json!({ "maxResults": clamped }), None);
            }
        }
        Err(_) => {
            draft.max_results_text = previous.to_string();
            ctx.toast(pick(
                lang,
                "请输入 100 - 2000 之间的数字",
                "Enter a number between 100 and 2000",
            ));
        }
    }
}

fn commit_editor(
    draft: &mut SearchDraft,
    editor: &CategoryEditor,
    state: &mut LocalSearchState,
    ctx: &mut PageCtx,
) -> bool {
    let lang = ctx.lang;
    let label_text = editor.label.trim();
    let rule_text = editor.rule.trim();
    if label_text.is_empty() {
        ctx.toast(pick(
            lang,
            "分类名称不能为空",
            "The category name cannot be empty",
        ));
        return false;
    }
    if label_text.chars().count() > LABEL_MAX_CHARS {
        ctx.toast(pick(
            lang,
            "分类名称过长（最多 40 个字符）",
            "The category name is too long (40 characters maximum)",
        ));
        return false;
    }
    if rule_text.chars().count() > RULE_MAX_CHARS {
        ctx.toast(pick(
            lang,
            "规则最多 240 个字符",
            "The rule is limited to 240 characters",
        ));
        return false;
    }

    // A built-in category keeps its locale key as the persisted label until the
    // user actually renames it, so switching the interface language still
    // translates the default categories.
    let unchanged_builtin =
        editor.index.is_some() && label_text == category_display(lang, &editor.original_label);
    let label = if unchanged_builtin {
        editor.original_label.clone()
    } else {
        label_text.to_owned()
    };

    match editor.index {
        Some(index) if index < draft.categories.len() => {
            let id = if draft.categories[index].id.trim().is_empty() {
                let used: BTreeSet<String> = draft
                    .categories
                    .iter()
                    .enumerate()
                    .filter(|(position, _)| *position != index)
                    .map(|(_, category)| category.id.clone())
                    .collect();
                unique_category_id(&label, &used)
            } else {
                draft.categories[index].id.clone()
            };
            draft.categories[index] = SearchCategory {
                id,
                label,
                rule: rule_text.to_owned(),
            };
        }
        _ => {
            let used: BTreeSet<String> = draft
                .categories
                .iter()
                .map(|category| category.id.clone())
                .collect();
            let id = unique_category_id(&label, &used);
            draft.categories.push(SearchCategory {
                id,
                label,
                rule: rule_text.to_owned(),
            });
        }
    }

    save_categories(
        draft,
        &mut state.saves,
        ctx,
        Some(t(lang, "config.local-search.categories-saved").to_owned()),
    );
    true
}

fn save_categories(
    draft: &mut SearchDraft,
    saves: &mut Vec<PendingSave>,
    ctx: &mut PageCtx,
    success: Option<String>,
) {
    let lang = ctx.lang;
    let mut used: BTreeSet<String> = BTreeSet::new();
    let mut cleaned = Vec::with_capacity(draft.categories.len());
    for category in &draft.categories {
        let label = category.label.trim();
        if label.is_empty() {
            continue;
        }
        let rule = category.rule.trim();
        let mut id = category.id.trim().to_owned();
        if id.is_empty() || used.contains(&id) {
            id = unique_category_id(label, &used);
        }
        used.insert(id.clone());
        cleaned.push(SearchCategory {
            id,
            label: label.to_owned(),
            rule: rule.to_owned(),
        });
    }
    if cleaned.is_empty() {
        ctx.toast(t(lang, "config.local-search.keep-one-category"));
        return;
    }
    draft.categories = cleaned;
    let list: Vec<Value> = draft
        .categories
        .iter()
        .map(|category| {
            json!({
                "id": category.id,
                "label": category.label,
                "rule": category.rule,
            })
        })
        .collect();
    save_search(saves, ctx, json!({ "categories": list }), success);
}

fn save_search(
    saves: &mut Vec<PendingSave>,
    ctx: &mut PageCtx,
    search: Value,
    success: Option<String>,
) {
    let patch = json!({ "search": search });
    let id = ctx
        .bridge
        .call("settings.update", json!({ "patch": patch }));
    saves.push(PendingSave { id, success });
}

/// Resolve the persisted category label. Built-in categories store locale keys;
/// office formats store a literal (`EXCEL`, `WORD`, ...). `t()` only accepts a
/// `&'static str`, so the known keys are mapped explicitly.
fn category_display(lang: Language, label: &str) -> String {
    let resolved = match label {
        "search.category.all" => t(lang, "search.category.all"),
        "search.category.folder" => t(lang, "search.category.folder"),
        "search.category.image" => t(lang, "search.category.image"),
        "search.category.video" => t(lang, "search.category.video"),
        "search.category.audio" => t(lang, "search.category.audio"),
        "search.category.archive" => t(lang, "search.category.archive"),
        _ => label,
    };
    resolved.to_owned()
}

fn default_categories() -> Vec<SearchCategory> {
    DEFAULT_CATEGORIES
        .iter()
        .map(|(id, label, rule)| SearchCategory {
            id: (*id).to_owned(),
            label: (*label).to_owned(),
            rule: (*rule).to_owned(),
        })
        .collect()
}

fn categories_dirty(draft: &[SearchCategory], persisted: &[SearchCategory]) -> bool {
    draft.len() != persisted.len()
        || draft.iter().zip(persisted).any(|(left, right)| {
            left.id != right.id || left.label != right.label || left.rule != right.rule
        })
}

fn slugify(label: &str) -> String {
    let mut slug = String::new();
    let mut separator = false;
    for character in label.trim().chars() {
        if character.is_ascii_alphanumeric() {
            if separator && !slug.is_empty() {
                slug.push('-');
            }
            separator = false;
            slug.extend(character.to_lowercase());
        } else if character.is_alphanumeric() {
            // Non-ASCII names still get a deterministic ASCII key (`中` ->
            // `u4e2d`), which keeps a category id stable across runs.
            if separator && !slug.is_empty() {
                slug.push('-');
            }
            separator = false;
            slug.push_str(&format!("u{:x}", character as u32));
        } else {
            separator = true;
        }
    }
    if slug.is_empty() {
        "custom".to_owned()
    } else {
        slug
    }
}

fn unique_category_id(label: &str, used: &BTreeSet<String>) -> String {
    let base = slugify(label);
    if !used.contains(&base) {
        return base;
    }
    let mut suffix = 2u32;
    loop {
        let candidate = format!("{base}-{suffix}");
        if !used.contains(&candidate) {
            return candidate;
        }
        suffix += 1;
    }
}

fn normalize_max_results(value: u32) -> u32 {
    if value == 0 {
        MAX_RESULTS_DEFAULT
    } else {
        value.clamp(MAX_RESULTS_MIN, MAX_RESULTS_MAX)
    }
}

fn normalize_page_size(value: u32) -> u32 {
    if PAGE_SIZES.contains(&value) {
        return value;
    }
    if value == 0 {
        return PAGE_SIZE_DEFAULT;
    }
    PAGE_SIZES
        .iter()
        .copied()
        .min_by_key(|option| option.abs_diff(value))
        .unwrap_or(PAGE_SIZE_DEFAULT)
}

fn normalize_sort_mode(value: &str) -> String {
    if SORT_MODES.iter().any(|(mode, _)| *mode == value) {
        value.to_owned()
    } else {
        "modified-desc".to_owned()
    }
}

fn single_line_input(
    ui: &mut Ui,
    palette: &Palette,
    value: &mut String,
    hint: &str,
    width: f32,
    char_limit: usize,
) -> Response {
    Frame::new()
        .fill(palette.surface_3)
        .stroke(Stroke::new(1.0_f32, palette.line_2))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .inner_margin(Margin::symmetric(9, 4))
        .show(ui, |ui| {
            ui.add_sized(
                Vec2::new(width, 22.0),
                egui::TextEdit::singleline(value)
                    .frame(false)
                    .char_limit(char_limit)
                    .hint_text(RichText::new(hint).size(12.5).color(palette.faint))
                    .text_color(palette.ink)
                    .font(FontId::new(13.0, egui::FontFamily::Proportional))
                    .vertical_align(Align::Center),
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

#[derive(Clone, Debug, Default)]
enum EngineStatus {
    #[default]
    Unknown,
    Offline,
    Report(EngineReport),
}

/// The subset of `searchController.getStatus()` the settings page renders:
/// `{ phase, running, available, ipcAvailable, version, probeTotal, message }`.
#[derive(Clone, Debug, Default)]
struct EngineReport {
    phase: String,
    running: bool,
    available: bool,
    ipc_available: Option<bool>,
    version: Option<String>,
    probe_total: Option<u64>,
    message: Option<String>,
}

impl EngineReport {
    fn from_value(value: &Value) -> Self {
        Self {
            phase: value
                .get("phase")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            running: value
                .get("running")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            available: value
                .get("available")
                .and_then(Value::as_bool)
                .unwrap_or(true),
            ipc_available: value.get("ipcAvailable").and_then(Value::as_bool),
            version: text_field(value, "version"),
            probe_total: value.get("probeTotal").and_then(Value::as_u64),
            message: text_field(value, "message"),
        }
    }

    fn view(&self, lang: Language) -> StatusView {
        if !self.running {
            let detail = if self.available {
                t(lang, "config.local-search.detail-not-detected")
            } else {
                t(lang, "config.local-search.detail-missing")
            };
            return StatusView {
                label: t(lang, "config.local-search.status-not-running"),
                detail: detail.to_owned(),
                tone: if self.available {
                    PillTone::Muted
                } else {
                    PillTone::Warn
                },
            };
        }
        if self.ipc_available == Some(false) {
            return StatusView {
                label: t(lang, "config.local-search.status-running"),
                detail: t(lang, "config.local-search.detail-ipc-unavailable").to_owned(),
                tone: PillTone::Warn,
            };
        }
        match self.phase.as_str() {
            "ready" => {
                let mut detail = t(lang, "config.local-search.everything-running").to_owned();
                if let Some(version) = self.version.as_deref() {
                    detail = t(lang, "config.local-search.version").replace("{version}", version);
                    if self.probe_total == Some(0) {
                        detail.push_str(t(lang, "config.local-search.index-empty"));
                    }
                }
                StatusView {
                    label: t(lang, "config.local-search.status-ready"),
                    detail,
                    tone: PillTone::Ok,
                }
            }
            "error" => StatusView {
                label: t(lang, "config.local-search.status-error"),
                detail: self
                    .message
                    .clone()
                    .unwrap_or_else(|| t(lang, "config.local-search.check-failed").to_owned()),
                tone: PillTone::Danger,
            },
            "waiting" | "starting" => StatusView {
                label: t(lang, "config.local-search.status-starting"),
                detail: self.message.clone().unwrap_or_else(|| {
                    t(lang, "config.local-search.everything-running").to_owned()
                }),
                tone: PillTone::Warn,
            },
            _ => StatusView {
                label: t(lang, "config.local-search.status-detecting-short"),
                detail: self
                    .message
                    .clone()
                    .unwrap_or_else(|| t(lang, "config.local-search.status-detecting").to_owned()),
                tone: PillTone::Neutral,
            },
        }
    }
}

fn text_field(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

struct StatusView {
    label: &'static str,
    detail: String,
    tone: PillTone,
}

impl StatusView {
    fn color(&self, palette: &Palette) -> Color32 {
        match self.tone {
            PillTone::Ok => palette.ok,
            PillTone::Warn => palette.warn,
            PillTone::Danger => palette.danger,
            _ => palette.muted,
        }
    }
}

struct PendingSave {
    id: u64,
    success: Option<String>,
}

struct SearchDraft {
    match_path: bool,
    max_results: u32,
    max_results_text: String,
    page_size: u32,
    sort_mode: String,
    use_bundled_everything: bool,
    categories: Vec<SearchCategory>,
}

impl SearchDraft {
    fn from_settings(settings: &SearchSettings) -> Self {
        let max_results = normalize_max_results(settings.max_results);
        Self {
            match_path: settings.match_path,
            max_results,
            max_results_text: max_results.to_string(),
            page_size: normalize_page_size(settings.page_size),
            sort_mode: normalize_sort_mode(&settings.sort_mode),
            use_bundled_everything: settings.use_bundled_everything,
            categories: settings.categories.clone(),
        }
    }
}

struct CategoryEditor {
    /// `None` creates a new category; `Some(index)` edits a draft row.
    index: Option<usize>,
    label: String,
    rule: String,
    /// The persisted label the editor opened with. Built-in categories store an
    /// i18n key here, so an untouched name is written back unchanged.
    original_label: String,
    focus: bool,
}

impl CategoryEditor {
    fn new(lang: Language) -> Self {
        let label = t(lang, "config.local-search.new-category").to_owned();
        Self {
            index: None,
            label: label.clone(),
            rule: "ext:".to_owned(),
            original_label: label,
            focus: true,
        }
    }

    fn existing(index: usize, category: &SearchCategory, lang: Language) -> Self {
        Self {
            index: Some(index),
            label: category_display(lang, &category.label),
            rule: category.rule.clone(),
            original_label: category.label.clone(),
            focus: true,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum EditorOutcome {
    None,
    Save,
    Cancel,
    Delete,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs_are_stable_and_ascii() {
        assert_eq!(slugify("PDF"), "pdf");
        assert_eq!(slugify("My Docs"), "my-docs");
        assert_eq!(slugify("图片"), "u56feu7247");
        assert_eq!(slugify("!!!"), "custom");
    }

    #[test]
    fn duplicate_labels_get_unique_ids() {
        let mut used = BTreeSet::new();
        let first = unique_category_id("PDF", &used);
        used.insert(first.clone());
        let second = unique_category_id("PDF", &used);
        assert_eq!(first, "pdf");
        assert_eq!(second, "pdf-2");
    }

    #[test]
    fn page_sizes_snap_to_the_dropdown() {
        assert_eq!(normalize_page_size(30), 30);
        assert_eq!(normalize_page_size(0), PAGE_SIZE_DEFAULT);
        assert_eq!(normalize_page_size(60), 50);
        assert_eq!(normalize_page_size(1000), 100);
    }

    #[test]
    fn result_limit_defaults_and_clamps() {
        assert_eq!(normalize_max_results(0), MAX_RESULTS_DEFAULT);
        assert_eq!(normalize_max_results(600), 600);
        assert_eq!(normalize_max_results(50), MAX_RESULTS_MIN);
        assert_eq!(normalize_max_results(9000), MAX_RESULTS_MAX);
    }

    #[test]
    fn default_categories_match_the_webview_contract() {
        let defaults = default_categories();
        assert_eq!(defaults.len(), DEFAULT_CATEGORIES.len());
        assert_eq!(defaults[0].id, "all");
        assert_eq!(defaults[0].rule, "");
        assert_eq!(defaults[2].rule, "ext:xls;xlsx;xlsm;csv");
    }

    #[test]
    fn sort_modes_round_trip() {
        assert_eq!(normalize_sort_mode("name-asc"), "name-asc");
        assert_eq!(normalize_sort_mode("nope"), "modified-desc");
        assert_eq!(SORT_MODES.len(), 8);
    }
}
