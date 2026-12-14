//! 划词工具栏设置 page.
//!
//! Mirrors `config/routes/selection-toolbar.js` and
//! `config/routes/selection-toolbar-editor.js`: the toolbar switches, the action
//! order, the built-in prompts/thinking/languages, follow-up conversation and the
//! custom AI actions. Every control writes through the loopback bridge with
//! `settings.update`; switches and selects save immediately, free-text fields
//! save when they lose focus, and numeric fields commit on Enter or focus loss.
//! The local draft is updated before the request is queued, so a failed save
//! keeps the preview the user just made.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use egui::{
    Align, CornerRadius, Direction, FontId, Frame, Label, Layout, Margin, Response, RichText,
    Sense, Stroke, StrokeKind, TextEdit, TextWrapMode, Ui, UiBuilder, Vec2,
};
use serde_json::{json, Map, Value};

use crate::bridge::{Bridge, Reply};
use crate::data::settings::{CustomAction, SelectionToolbarSettings};
use crate::data::Workspace;
use crate::i18n::{format_count, pick, t, Language};
use crate::icons::{Icon, IconCache};
use crate::theme::{display_font, Palette};
use crate::ui::widgets::{self, ButtonKind};
use crate::ui::{PageCtx, Route};

const DEFAULT_TRANSLATE_PROMPT: &str = "你是一个专业的翻译助手。请按照设置的语言方向翻译用户输入的文本，只输出翻译结果，不要添加任何额外说明或解释。";
const DEFAULT_EXPLAIN_PROMPT: &str = "你是一个知识渊博的解说专家。请对用户提供的文本进行深入分析和解读：\n\n### 核心要点\n先用一句话概括核心内容。\n\n### 详细解释\n对文本中的关键概念、术语、背景进行详细解释，帮助用户全面理解。如果涉及专业知识，请进行通俗易懂的说明。\n\n### 延伸知识\n补充相关的背景信息、实际应用场景或有趣的引申知识点。\n\n请使用中文回答，内容充实但不冗长，层次分明。";

const BUILTIN_ACTIONS: [&str; 4] = ["copy", "search", "translate", "explain"];
const OPTIONAL_OPEN: &str = "open";
const CUSTOM_PREFIX: &str = "custom:";
const THINKING_LEVELS: [&str; 4] = ["off", "low", "high", "max"];
const SEARCH_ENGINES: [&str; 3] = ["bing", "baidu", "google"];
const TRANSLATE_SOURCES: [&str; 5] = ["auto", "中文", "日文", "英文", "韩文"];
const TRANSLATE_TARGETS: [&str; 3] = ["中文", "日文", "英文"];
const CONVERSATION_TURNS: [u32; 4] = [3, 5, 10, 20];
const MAX_CUSTOM_ACTIONS: usize = 12;
const MAX_CUSTOM_NAME_LENGTH: usize = 16;
const MAX_PROMPT_LENGTH: usize = 6000;
const RESULT_WIDTH_MIN: u32 = 380;
const RESULT_WIDTH_MAX: u32 = 10_000;
const RESULT_HEIGHT_MIN: u32 = 340;
const RESULT_HEIGHT_MAX: u32 = 10_000;
const RESULT_WIDTH_DEFAULT: u32 = 550;
const RESULT_HEIGHT_DEFAULT: u32 = 560;

static ACTION_ID_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
pub struct SelectionToolbarState {
    draft: Option<ToolbarDraft>,
    editor: Option<CustomEditor>,
    /// Request id currently owned by the bridge.
    pending: Option<u64>,
    /// Newest patch that arrived while a request was in flight.
    queued: Option<Value>,
}

impl SelectionToolbarState {
    /// Current local value of the enable switch (tests read this after a click).
    pub fn draft_enabled(&self) -> Option<bool> {
        self.draft.as_ref().map(|draft| draft.enabled)
    }

    /// Queue one settings patch, merging it with a patch that is already waiting.
    fn queue(&mut self, bridge: &Bridge, patch: Value) {
        if let Some(mut queued) = self.queued.take() {
            merge_patch(&mut queued, patch);
            self.queued = Some(queued);
        } else {
            self.queued = Some(patch);
        }
        if self.pending.is_none() {
            if let Some(next) = self.queued.take() {
                let id = bridge.call("settings.update", json!({ "patch": next }));
                self.pending = Some(id);
            }
        }
    }
}

pub fn render(ui: &mut Ui, data: &Workspace, state: &mut SelectionToolbarState, ctx: &mut PageCtx) {
    poll_pending(ui.ctx(), state, ctx);

    if state.draft.is_none() {
        state.draft = Some(ToolbarDraft::from_settings(
            &data.settings.selection_toolbar,
            &data.settings.toolbar_thinking,
        ));
    }

    if let Some(mut editor) = state.editor.take() {
        let outcome = {
            let mut env = PageUi {
                palette: ctx.palette,
                lang: ctx.lang,
                icons: &mut *ctx.icons,
            };
            editor_view(ui, &mut env, &mut editor)
        };
        let mut patches = Vec::new();
        match outcome {
            EditorOutcome::None => state.editor = Some(editor),
            EditorOutcome::Cancel => {}
            EditorOutcome::Delete => {
                if let Some(draft) = state.draft.as_mut() {
                    patches.extend(delete_custom_action(draft, &editor.id));
                }
            }
            EditorOutcome::Save => {
                if editor.name.trim().is_empty() || editor.prompt.trim().is_empty() {
                    let lang = ctx.lang;
                    ctx.toast(t(lang, "config.selection-toolbar.custom-required").to_owned());
                    state.editor = Some(editor);
                } else if let Some(draft) = state.draft.as_mut() {
                    patches.extend(apply_custom_editor(draft, &editor));
                }
            }
        }
        for patch in patches {
            state.queue(ctx.bridge, patch);
        }
        return;
    }

    let mut patches = Vec::new();
    let mut toasts = Vec::new();
    let mut open_editor = None;
    let mut delete_id = None;
    {
        let Some(draft) = state.draft.as_mut() else {
            return;
        };
        let mut env = PageUi {
            palette: ctx.palette,
            lang: ctx.lang,
            icons: &mut *ctx.icons,
        };
        main_page(
            ui,
            &mut env,
            draft,
            &mut patches,
            &mut toasts,
            &mut open_editor,
            &mut delete_id,
        );
    }
    if let Some(editor) = open_editor {
        state.editor = Some(editor);
    }
    if let Some(id) = delete_id {
        if let Some(draft) = state.draft.as_mut() {
            patches.extend(delete_custom_action(draft, &id));
        }
    }
    for toast in toasts {
        ctx.toast(toast);
    }
    for patch in patches {
        state.queue(ctx.bridge, patch);
    }
}

fn poll_pending(ui_ctx: &egui::Context, state: &mut SelectionToolbarState, ctx: &mut PageCtx) {
    let Some(id) = state.pending else {
        return;
    };
    match ctx.bridge.take(id) {
        Some(Reply::Ok(_)) => {
            state.pending = None;
            if let Some(next) = state.queued.take() {
                let next_id = ctx.bridge.call("settings.update", json!({ "patch": next }));
                state.pending = Some(next_id);
            }
        }
        Some(Reply::Err(message)) => {
            state.pending = None;
            state.queued = None;
            ctx.toast(message);
        }
        None => ui_ctx.request_repaint_after(Duration::from_millis(50)),
    }
}

/// Deep-merge a settings patch into another one. Arrays are replaced, objects
/// are merged; this is the same rule the Electron `mergeSettings` applies.
fn merge_patch(base: &mut Value, patch: Value) {
    match (base, patch) {
        (Value::Object(base_map), Value::Object(patch_map)) => {
            for (key, value) in patch_map {
                if value.is_object() && base_map.get(&key).is_some_and(Value::is_object) {
                    let mut existing = base_map.remove(&key).unwrap_or(Value::Null);
                    merge_patch(&mut existing, value);
                    base_map.insert(key, existing);
                } else {
                    base_map.insert(key, value);
                }
            }
        }
        (base, patch) => *base = patch,
    }
}

struct PageUi<'a> {
    palette: &'a Palette,
    lang: Language,
    icons: &'a mut IconCache,
}

impl PageUi<'_> {
    fn icon_badge(&mut self, ui: &mut Ui, icon: Icon) {
        let (rect, _) = ui.allocate_exact_size(Vec2::splat(30.0), Sense::hover());
        ui.painter().rect_filled(
            rect,
            CornerRadius::same(self.palette.radius_sm),
            self.palette.primary_soft,
        );
        let mut child = ui.new_child(
            UiBuilder::new()
                .max_rect(rect)
                .layout(Layout::centered_and_justified(Direction::LeftToRight)),
        );
        let _ = self
            .icons
            .show(&mut child, icon, self.palette.primary_text, 16.0);
    }
}

#[derive(Clone)]
struct ToolbarDraft {
    enabled: bool,
    clipboard_fallback: bool,
    buttons: BTreeMap<String, bool>,
    order: Vec<String>,
    prompts_translate: String,
    prompts_explain: String,
    custom_actions: Vec<CustomActionDraft>,
    search_engine: String,
    translate_source: String,
    translate_target: String,
    conversation_enabled: bool,
    conversation_turns: u32,
    conversation_persist: bool,
    result_width: u32,
    result_height: u32,
    thinking_translate: String,
    thinking_explain: String,
}

#[derive(Clone)]
struct CustomActionDraft {
    id: String,
    name: String,
    prompt: String,
    thinking: String,
    enabled: bool,
}

impl ToolbarDraft {
    fn from_settings(settings: &SelectionToolbarSettings, thinking: &Value) -> Self {
        let mut buttons = BTreeMap::new();
        for action in BUILTIN_ACTIONS {
            let enabled = settings
                .buttons
                .get(action)
                .and_then(Value::as_bool)
                .unwrap_or(true);
            buttons.insert(action.to_owned(), enabled);
        }

        let custom_actions: Vec<CustomActionDraft> = settings
            .custom_actions
            .iter()
            .map(CustomActionDraft::from_setting)
            .collect();

        let mut order = Vec::new();
        for action in &settings.order {
            if action_is_known(action, &custom_actions) && !order.contains(action) {
                order.push(action.clone());
            }
        }
        for action in BUILTIN_ACTIONS {
            let action = action.to_owned();
            if !order.contains(&action) {
                order.push(action);
            }
        }
        for item in &custom_actions {
            let key = custom_key(&item.id);
            if !order.contains(&key) {
                order.push(key);
            }
        }

        let prompts = &settings.prompts;
        let translate_source = json_choice(
            settings.translate_languages.get("source"),
            &TRANSLATE_SOURCES,
            "auto",
        );
        let translate_target = json_choice(
            settings.translate_languages.get("target"),
            &TRANSLATE_TARGETS,
            "中文",
        );
        let conversation_turns = settings
            .conversation
            .get("maxFollowUpTurns")
            .and_then(Value::as_u64)
            .and_then(|value| u32::try_from(value).ok())
            .filter(|value| CONVERSATION_TURNS.contains(value))
            .unwrap_or(10);

        Self {
            enabled: settings.enabled,
            clipboard_fallback: settings.clipboard_fallback,
            buttons,
            order,
            prompts_translate: json_text(prompts.get("translate"), DEFAULT_TRANSLATE_PROMPT),
            prompts_explain: json_text(prompts.get("explain"), DEFAULT_EXPLAIN_PROMPT),
            custom_actions,
            search_engine: if SEARCH_ENGINES.contains(&settings.search_engine.as_str()) {
                settings.search_engine.clone()
            } else {
                "bing".to_owned()
            },
            translate_source,
            translate_target,
            conversation_enabled: settings
                .conversation
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(true),
            conversation_turns,
            conversation_persist: settings
                .conversation
                .get("persist")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            result_width: json_dimension(
                settings.result_window.get("width"),
                RESULT_WIDTH_DEFAULT,
                RESULT_WIDTH_MIN,
                RESULT_WIDTH_MAX,
            ),
            result_height: json_dimension(
                settings.result_window.get("height"),
                RESULT_HEIGHT_DEFAULT,
                RESULT_HEIGHT_MIN,
                RESULT_HEIGHT_MAX,
            ),
            thinking_translate: json_thinking(thinking.get("translate"), "off"),
            thinking_explain: json_thinking(thinking.get("explain"), "high"),
        }
    }
}

impl CustomActionDraft {
    fn from_setting(item: &CustomAction) -> Self {
        Self {
            id: item.id.clone(),
            name: item.name.clone(),
            prompt: item.prompt.clone(),
            thinking: if THINKING_LEVELS.contains(&item.thinking.as_str()) {
                item.thinking.clone()
            } else {
                "high".to_owned()
            },
            // `data::settings::CustomAction` does not deserialize the WebView's
            // `enabled` flag yet; a missing flag means enabled.
            enabled: true,
        }
    }
}

fn json_text(value: Option<&Value>, fallback: &str) -> String {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .unwrap_or(fallback)
        .to_owned()
}

fn json_choice(value: Option<&Value>, allowed: &[&str], fallback: &str) -> String {
    let candidate = value.and_then(Value::as_str).unwrap_or(fallback);
    if allowed.contains(&candidate) {
        candidate.to_owned()
    } else {
        fallback.to_owned()
    }
}

fn json_thinking(value: Option<&Value>, fallback: &str) -> String {
    let candidate = value.and_then(Value::as_str).unwrap_or(fallback);
    if THINKING_LEVELS.contains(&candidate) {
        candidate.to_owned()
    } else {
        fallback.to_owned()
    }
}

fn json_dimension(value: Option<&Value>, fallback: u32, min: u32, max: u32) -> u32 {
    value
        .and_then(Value::as_u64)
        .and_then(|number| u32::try_from(number).ok())
        .map(|number| number.clamp(min, max))
        .unwrap_or(fallback)
}

fn action_is_known(action: &str, custom_actions: &[CustomActionDraft]) -> bool {
    BUILTIN_ACTIONS.contains(&action)
        || action == OPTIONAL_OPEN
        || custom_index(action, custom_actions).is_some()
}

fn custom_index(action: &str, custom_actions: &[CustomActionDraft]) -> Option<usize> {
    let id = action.strip_prefix(CUSTOM_PREFIX)?;
    custom_actions.iter().position(|item| item.id == id)
}

fn custom_key(id: &str) -> String {
    format!("{CUSTOM_PREFIX}{id}")
}

fn preview(text: &str, maximum: usize) -> String {
    let trimmed = text.trim();
    let mut out: String = trimmed.chars().take(maximum).collect();
    if trimmed.chars().count() > maximum {
        out.push('…');
    }
    out
}

fn truncate_chars(text: &str, maximum: usize) -> String {
    text.trim().chars().take(maximum).collect()
}

struct ActionRow {
    label: String,
    description: String,
    icon: Icon,
    enabled: bool,
}

fn action_row(draft: &ToolbarDraft, key: &str, lang: Language) -> Option<ActionRow> {
    if let Some(meta) = builtin_meta(key, lang) {
        let enabled = if key == OPTIONAL_OPEN {
            true
        } else {
            draft.buttons.get(key).copied().unwrap_or(true)
        };
        return Some(ActionRow {
            label: meta.0.to_owned(),
            description: meta.1.to_owned(),
            icon: meta.2,
            enabled,
        });
    }
    let index = custom_index(key, &draft.custom_actions)?;
    let item = &draft.custom_actions[index];
    Some(ActionRow {
        label: item.name.clone(),
        description: t(lang, "config.selection-toolbar.custom-description")
            .replace("{prompt}", &preview(&item.prompt, 120)),
        icon: Icon::Robot,
        enabled: item.enabled,
    })
}

fn builtin_meta(action: &str, lang: Language) -> Option<(&'static str, &'static str, Icon)> {
    match action {
        "copy" => Some((
            t(lang, "toolbar.action.copy.label"),
            t(lang, "toolbar.action.copy.description"),
            Icon::Copy,
        )),
        "search" => Some((
            t(lang, "toolbar.action.search.label"),
            t(lang, "toolbar.action.search.description"),
            Icon::Search,
        )),
        "translate" => Some((
            t(lang, "toolbar.action.translate.label"),
            t(lang, "toolbar.action.translate.description"),
            Icon::Translate,
        )),
        "explain" => Some((
            t(lang, "toolbar.action.explain.label"),
            t(lang, "toolbar.action.explain.description"),
            Icon::Info,
        )),
        "open" => Some((
            t(lang, "toolbar.action.open.label"),
            t(lang, "toolbar.action.open.description"),
            Icon::External,
        )),
        _ => None,
    }
}

fn main_page(
    ui: &mut Ui,
    env: &mut PageUi<'_>,
    draft: &mut ToolbarDraft,
    patches: &mut Vec<Value>,
    toasts: &mut Vec<String>,
    open_editor: &mut Option<CustomEditor>,
    delete_id: &mut Option<String>,
) {
    let palette = env.palette;
    let lang = env.lang;
    widgets::page_header(
        ui,
        palette,
        Route::SelectionToolbar.title(lang),
        Route::SelectionToolbar.description(lang),
        |_ui| {},
    );

    toolbar_section(ui, env, draft, patches);
    ui.add_space(widgets::SECTION_GAP);
    order_section(ui, env, draft, patches);
    ui.add_space(widgets::SECTION_GAP);
    builtin_section(ui, env, draft, patches, toasts);
    ui.add_space(widgets::SECTION_GAP);
    conversation_section(ui, env, draft, patches);
    ui.add_space(widgets::SECTION_GAP);
    custom_section(ui, env, draft, patches, open_editor, delete_id);
    ui.add_space(widgets::SECTION_GAP);
    result_window_section(ui, env, draft, patches);
    ui.add_space(16.0);
    ui.horizontal(|ui| {
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if widgets::button(
                ui,
                palette,
                t(lang, "config.selection-toolbar.save"),
                ButtonKind::Primary,
            )
            .clicked()
            {
                patches.push(content_patch(draft));
            }
        });
    });
}

fn toolbar_section(
    ui: &mut Ui,
    env: &PageUi<'_>,
    draft: &mut ToolbarDraft,
    patches: &mut Vec<Value>,
) {
    let palette = env.palette;
    let lang = env.lang;
    widgets::section_title(
        ui,
        palette,
        t(lang, "config.selection-toolbar.toolbar-section"),
    );
    widgets::form_card(ui, palette, |ui| {
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.selection-toolbar.enable-toolbar"),
            Some(t(lang, "config.selection-toolbar.enable-toolbar-hint")),
            |ui| {
                if switch_with_label(
                    ui,
                    palette,
                    &mut draft.enabled,
                    t(lang, "config.selection-toolbar.enable-toolbar"),
                )
                .clicked()
                {
                    patches.push(toolbar_bool_patch("enabled", draft.enabled));
                }
            },
        );
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.selection-toolbar.clipboard-fallback"),
            Some(t(lang, "config.selection-toolbar.clipboard-fallback-hint")),
            |ui| {
                if switch_with_label(
                    ui,
                    palette,
                    &mut draft.clipboard_fallback,
                    t(lang, "config.selection-toolbar.clipboard-fallback"),
                )
                .clicked()
                {
                    patches.push(toolbar_bool_patch(
                        "clipboardFallback",
                        draft.clipboard_fallback,
                    ));
                }
            },
        );
    });
}

fn order_section(
    ui: &mut Ui,
    env: &mut PageUi<'_>,
    draft: &mut ToolbarDraft,
    patches: &mut Vec<Value>,
) {
    let palette = env.palette;
    let lang = env.lang;
    ui.add_space(6.0);
    ui.horizontal(|ui| {
        ui.label(
            RichText::new(t(lang, "config.selection-toolbar.order-section"))
                .font(display_font(17.0))
                .color(palette.ink),
        );
        ui.add_space(8.0);
        ui.label(
            RichText::new(t(lang, "config.selection-toolbar.order-hint"))
                .size(12.0)
                .color(palette.muted),
        );
    });
    ui.add_space(10.0);

    let order_count = draft.order.len();
    let mut move_request = None;
    let mut toggled_action: Option<String> = None;
    widgets::card(ui, palette, |ui| {
        for index in 0..order_count {
            let Some(key) = draft.order.get(index).cloned() else {
                continue;
            };
            let Some(row) = action_row(draft, &key, lang) else {
                continue;
            };
            let outcome = order_row(
                ui,
                env,
                &row,
                index > 0,
                index + 1 < order_count,
                index + 1 == order_count,
            );
            if outcome.toggle {
                toggled_action = Some(key);
            }
            if outcome.up {
                move_request = Some((index, -1));
            } else if outcome.down {
                move_request = Some((index, 1));
            }
        }
    });

    if let Some(action) = toggled_action {
        patches.push(toggle_action(draft, &action));
    }
    if let Some((index, delta)) = move_request {
        if let Some((from, to)) = checked_swap(index, delta, draft.order.len()) {
            draft.order.swap(from, to);
            patches.push(order_patch(draft));
        }
    }
}

fn checked_swap(index: usize, delta: isize, length: usize) -> Option<(usize, usize)> {
    let target = index.checked_add_signed(delta)?;
    (target < length && target != index).then_some((index, target))
}

fn toggle_action(draft: &mut ToolbarDraft, action: &str) -> Value {
    if let Some(id) = action.strip_prefix(CUSTOM_PREFIX) {
        if let Some(item) = draft.custom_actions.iter_mut().find(|item| item.id == id) {
            item.enabled = !item.enabled;
        }
        return custom_actions_patch(draft);
    }
    if action == OPTIONAL_OPEN {
        draft.order.retain(|key| key != OPTIONAL_OPEN);
        return order_patch(draft);
    }
    let value = !draft.buttons.get(action).copied().unwrap_or(true);
    draft.buttons.insert(action.to_owned(), value);
    buttons_patch(action, value)
}

fn builtin_section(
    ui: &mut Ui,
    env: &mut PageUi<'_>,
    draft: &mut ToolbarDraft,
    patches: &mut Vec<Value>,
    toasts: &mut Vec<String>,
) {
    let palette = env.palette;
    let lang = env.lang;
    widgets::section_title(
        ui,
        palette,
        t(lang, "config.selection-toolbar.builtin-section"),
    );
    widgets::form_card(ui, palette, |ui| {
        let control_width = (ui.available_width() - 250.0).clamp(280.0, 560.0);
        let input_width = control_width - 20.0;

        tall_row(
            ui,
            palette,
            t(lang, "config.selection-toolbar.translate-prompt"),
            Some(t(lang, "config.selection-toolbar.translate-prompt-hint")),
            control_width,
            164.0,
            |ui| {
                let response = multi_line_input(
                    ui,
                    palette,
                    &mut draft.prompts_translate,
                    input_width,
                    136.0,
                    MAX_PROMPT_LENGTH,
                    "selection-translate-prompt",
                );
                if response.lost_focus() {
                    if draft.prompts_translate.trim().is_empty() {
                        toasts
                            .push(t(lang, "config.selection-toolbar.prompts-required").to_owned());
                    } else {
                        patches.push(prompts_patch(draft));
                    }
                }
            },
        );
        tall_row(
            ui,
            palette,
            t(lang, "config.selection-toolbar.explain-prompt"),
            Some(t(lang, "config.selection-toolbar.explain-prompt-hint")),
            control_width,
            164.0,
            |ui| {
                let response = multi_line_input(
                    ui,
                    palette,
                    &mut draft.prompts_explain,
                    input_width,
                    136.0,
                    MAX_PROMPT_LENGTH,
                    "selection-explain-prompt",
                );
                if response.lost_focus() {
                    if draft.prompts_explain.trim().is_empty() {
                        toasts
                            .push(t(lang, "config.selection-toolbar.prompts-required").to_owned());
                    } else {
                        patches.push(prompts_patch(draft));
                    }
                }
            },
        );

        widgets::form_row(
            ui,
            palette,
            t(lang, "config.selection-toolbar.translate-thinking"),
            Some(t(lang, "config.selection-toolbar.translate-thinking-hint")),
            |ui| {
                if thinking_select(
                    ui,
                    palette,
                    lang,
                    &mut draft.thinking_translate,
                    "selection-translate-thinking",
                ) {
                    patches.push(thinking_patch("translate", &draft.thinking_translate));
                }
            },
        );
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.selection-toolbar.explain-thinking"),
            Some(t(lang, "config.selection-toolbar.explain-thinking-hint")),
            |ui| {
                if thinking_select(
                    ui,
                    palette,
                    lang,
                    &mut draft.thinking_explain,
                    "selection-explain-thinking",
                ) {
                    patches.push(thinking_patch("explain", &draft.thinking_explain));
                }
            },
        );

        let source_labels = [
            t(lang, "config.selection-toolbar.source-auto"),
            t(lang, "config.language.zh"),
            t(lang, "config.language.ja"),
            t(lang, "config.language.en"),
            t(lang, "config.language.ko"),
        ];
        let source_index = TRANSLATE_SOURCES
            .iter()
            .position(|value| *value == draft.translate_source)
            .unwrap_or(0);
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.selection-toolbar.translate-source"),
            Some(t(lang, "config.selection-toolbar.translate-source-hint")),
            |ui| {
                if let Some(index) = widgets::select_box(
                    ui,
                    palette,
                    200.0,
                    source_labels[source_index],
                    &source_labels,
                    "selection-translate-source",
                ) {
                    draft.translate_source = TRANSLATE_SOURCES[index].to_owned();
                    patches.push(toolbar_nested_patch(
                        "translateLanguages",
                        json!({ "source": TRANSLATE_SOURCES[index] }),
                    ));
                }
            },
        );

        let target_labels = [
            t(lang, "config.language.zh"),
            t(lang, "config.language.ja"),
            t(lang, "config.language.en"),
        ];
        let target_index = TRANSLATE_TARGETS
            .iter()
            .position(|value| *value == draft.translate_target)
            .unwrap_or(0);
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.selection-toolbar.translate-target"),
            Some(t(lang, "config.selection-toolbar.translate-target-hint")),
            |ui| {
                if let Some(index) = widgets::select_box(
                    ui,
                    palette,
                    200.0,
                    target_labels[target_index],
                    &target_labels,
                    "selection-translate-target",
                ) {
                    draft.translate_target = TRANSLATE_TARGETS[index].to_owned();
                    patches.push(toolbar_nested_patch(
                        "translateLanguages",
                        json!({ "target": TRANSLATE_TARGETS[index] }),
                    ));
                }
            },
        );

        let engine_labels = [
            "Bing",
            t(lang, "config.selection-toolbar.search-engine-baidu"),
            "Google",
        ];
        let engine_index = SEARCH_ENGINES
            .iter()
            .position(|value| *value == draft.search_engine)
            .unwrap_or(0);
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.selection-toolbar.search-engine"),
            Some(t(lang, "config.selection-toolbar.search-engine-hint")),
            |ui| {
                if let Some(index) = widgets::select_box(
                    ui,
                    palette,
                    200.0,
                    engine_labels[engine_index],
                    &engine_labels,
                    "selection-search-engine",
                ) {
                    draft.search_engine = SEARCH_ENGINES[index].to_owned();
                    patches.push(toolbar_nested_patch(
                        "searchEngine",
                        json!(SEARCH_ENGINES[index]),
                    ));
                }
            },
        );
    });
}

fn conversation_section(
    ui: &mut Ui,
    env: &PageUi<'_>,
    draft: &mut ToolbarDraft,
    patches: &mut Vec<Value>,
) {
    let palette = env.palette;
    let lang = env.lang;
    widgets::section_title(
        ui,
        palette,
        t(lang, "config.selection-toolbar.conversation-section"),
    );
    widgets::form_card(ui, palette, |ui| {
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.selection-toolbar.conversation-enabled"),
            Some(t(
                lang,
                "config.selection-toolbar.conversation-enabled-hint",
            )),
            |ui| {
                if switch_with_label(
                    ui,
                    palette,
                    &mut draft.conversation_enabled,
                    t(lang, "config.selection-toolbar.conversation-enabled"),
                )
                .clicked()
                {
                    patches.push(toolbar_nested_patch(
                        "conversation",
                        json!({ "enabled": draft.conversation_enabled }),
                    ));
                }
            },
        );

        let labels: Vec<String> = CONVERSATION_TURNS
            .iter()
            .map(|count| {
                format_count(
                    lang,
                    "config.selection-toolbar.conversation-turns-option",
                    *count as usize,
                )
            })
            .collect();
        let label_refs: Vec<&str> = labels.iter().map(String::as_str).collect();
        let current_index = CONVERSATION_TURNS
            .iter()
            .position(|value| *value == draft.conversation_turns)
            .unwrap_or(1);
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.selection-toolbar.conversation-turns"),
            Some(t(lang, "config.selection-toolbar.conversation-turns-hint")),
            |ui| {
                if let Some(index) = widgets::select_box(
                    ui,
                    palette,
                    160.0,
                    label_refs[current_index],
                    &label_refs,
                    "selection-conversation-turns",
                ) {
                    draft.conversation_turns = CONVERSATION_TURNS[index];
                    patches.push(toolbar_nested_patch(
                        "conversation",
                        json!({ "maxFollowUpTurns": CONVERSATION_TURNS[index] }),
                    ));
                }
            },
        );

        widgets::form_row(
            ui,
            palette,
            t(lang, "config.selection-toolbar.conversation-persist"),
            Some(t(
                lang,
                "config.selection-toolbar.conversation-persist-hint",
            )),
            |ui| {
                if switch_with_label(
                    ui,
                    palette,
                    &mut draft.conversation_persist,
                    t(lang, "config.selection-toolbar.conversation-persist"),
                )
                .clicked()
                {
                    patches.push(toolbar_nested_patch(
                        "conversation",
                        json!({ "persist": draft.conversation_persist }),
                    ));
                }
            },
        );
    });
}

fn custom_section(
    ui: &mut Ui,
    env: &mut PageUi<'_>,
    draft: &mut ToolbarDraft,
    patches: &mut Vec<Value>,
    open_editor: &mut Option<CustomEditor>,
    delete_id: &mut Option<String>,
) {
    let palette = env.palette;
    let lang = env.lang;
    ui.add_space(6.0);
    ui.horizontal(|ui| {
        ui.label(
            RichText::new(t(lang, "config.selection-toolbar.custom-section"))
                .font(display_font(17.0))
                .color(palette.ink),
        );
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            let at_limit = draft.custom_actions.len() >= MAX_CUSTOM_ACTIONS;
            ui.add_enabled_ui(!at_limit, |ui| {
                if widgets::button(
                    ui,
                    palette,
                    t(lang, "config.selection-toolbar.add-custom"),
                    ButtonKind::Default,
                )
                .clicked()
                {
                    *open_editor = Some(CustomEditor::new(lang));
                }
            });
        });
    });
    ui.add_space(10.0);

    widgets::card(ui, palette, |ui| {
        if draft.custom_actions.is_empty() {
            ui.add_space(18.0);
            ui.horizontal(|ui| {
                ui.add_space(widgets::CARD_MARGIN_X);
                widgets::section_note(
                    ui,
                    palette,
                    t(lang, "config.selection-toolbar.empty-custom"),
                );
            });
            ui.add_space(18.0);
            return;
        }
        let count = draft.custom_actions.len();
        for index in 0..count {
            let Some(item) = draft.custom_actions.get(index) else {
                continue;
            };
            let id = item.id.clone();
            let label = item.name.clone();
            let description = t(lang, "config.selection-toolbar.custom-description")
                .replace("{prompt}", &preview(&item.prompt, 120));
            let enabled = item.enabled;
            let outcome = custom_row(ui, env, &label, &description, enabled, index + 1 == count);
            if outcome.toggle {
                if let Some(item) = draft.custom_actions.get_mut(index) {
                    item.enabled = !item.enabled;
                }
                patches.push(custom_actions_patch(draft));
            }
            if outcome.edit {
                if let Some(item) = draft.custom_actions.get(index) {
                    *open_editor = Some(CustomEditor::from_draft(item));
                }
            }
            if outcome.delete {
                *delete_id = Some(id);
            }
        }
    });
    if draft.custom_actions.len() >= MAX_CUSTOM_ACTIONS {
        ui.add_space(6.0);
        widgets::section_note(
            ui,
            palette,
            t(lang, "config.selection-toolbar.custom-limit"),
        );
    }
}

fn result_window_section(
    ui: &mut Ui,
    env: &PageUi<'_>,
    draft: &mut ToolbarDraft,
    patches: &mut Vec<Value>,
) {
    let palette = env.palette;
    let lang = env.lang;
    widgets::section_title(ui, palette, pick(lang, "结果窗口", "Result window"));
    widgets::form_card(ui, palette, |ui| {
        widgets::form_row(
            ui,
            palette,
            pick(lang, "宽度（像素）", "Width (px)"),
            None,
            |ui| {
                if number_input(
                    ui,
                    palette,
                    &mut draft.result_width,
                    RESULT_WIDTH_MIN,
                    RESULT_WIDTH_MAX,
                    110.0,
                )
                .changed()
                {
                    patches.push(result_window_patch(draft));
                }
            },
        );
        widgets::form_row(
            ui,
            palette,
            pick(lang, "高度（像素）", "Height (px)"),
            None,
            |ui| {
                if number_input(
                    ui,
                    palette,
                    &mut draft.result_height,
                    RESULT_HEIGHT_MIN,
                    RESULT_HEIGHT_MAX,
                    110.0,
                )
                .changed()
                {
                    patches.push(result_window_patch(draft));
                }
            },
        );
    });
    ui.add_space(6.0);
    widgets::section_note(
        ui,
        palette,
        pick(
            lang,
            "翻译、解释和自定义功能的结果窗口尺寸；宽度最小 380，高度最小 340。",
            "Size of the result window used by translate, explain and custom actions; the minimum is 380 × 340.",
        ),
    );
}

#[derive(Default)]
struct OrderOutcome {
    toggle: bool,
    up: bool,
    down: bool,
}

fn order_row(
    ui: &mut Ui,
    env: &mut PageUi<'_>,
    row: &ActionRow,
    can_up: bool,
    can_down: bool,
    last: bool,
) -> OrderOutcome {
    let palette = env.palette;
    let lang = env.lang;
    let width = ui.available_width();
    let fixed = widgets::CARD_MARGIN_X * 2.0 + 30.0 + 8.0 + 38.0 + 60.0 + 40.0;
    let label_width = (width - fixed).max(140.0);
    let mut outcome = OrderOutcome::default();

    ui.allocate_ui_with_layout(
        Vec2::new(width, 58.0),
        Layout::left_to_right(Align::Center),
        |ui| {
            ui.add_space(widgets::CARD_MARGIN_X);
            env.icon_badge(ui, row.icon);
            ui.add_space(8.0);
            ui.allocate_ui_with_layout(
                Vec2::new(label_width, 44.0),
                Layout::top_down(Align::Min),
                |ui| {
                    ui.add_space(3.0);
                    ui.add(
                        Label::new(RichText::new(&row.label).size(14.0).color(palette.ink))
                            .truncate(),
                    );
                    ui.add(
                        Label::new(
                            RichText::new(&row.description)
                                .size(12.0)
                                .color(palette.muted),
                        )
                        .truncate(),
                    );
                },
            );
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.add_space(widgets::CARD_MARGIN_X);
                let down = ui
                    .add_enabled_ui(can_down, |ui| {
                        widgets::button(ui, palette, "↓", ButtonKind::Subtle)
                    })
                    .inner;
                annotate_label(ui, &down, t(lang, "config.selection-toolbar.move-down"));
                outcome.down = down.clicked();
                ui.add_space(4.0);
                let up = ui
                    .add_enabled_ui(can_up, |ui| {
                        widgets::button(ui, palette, "↑", ButtonKind::Subtle)
                    })
                    .inner;
                annotate_label(ui, &up, t(lang, "config.selection-toolbar.move-up"));
                outcome.up = up.clicked();
                ui.add_space(6.0);
                let mut enabled = row.enabled;
                outcome.toggle = switch_with_label(ui, palette, &mut enabled, &row.label).clicked();
            });
        },
    );
    if !last {
        widgets::divider(ui, palette);
    }
    outcome
}

#[derive(Default)]
struct CustomRowOutcome {
    toggle: bool,
    edit: bool,
    delete: bool,
}

fn custom_row(
    ui: &mut Ui,
    env: &mut PageUi<'_>,
    label: &str,
    description: &str,
    enabled: bool,
    last: bool,
) -> CustomRowOutcome {
    let palette = env.palette;
    let lang = env.lang;
    let width = ui.available_width();
    let fixed = widgets::CARD_MARGIN_X * 2.0 + 30.0 + 8.0 + 38.0 + 120.0 + 32.0;
    let label_width = (width - fixed).max(140.0);
    let mut outcome = CustomRowOutcome::default();

    ui.allocate_ui_with_layout(
        Vec2::new(width, 62.0),
        Layout::left_to_right(Align::Center),
        |ui| {
            ui.add_space(widgets::CARD_MARGIN_X);
            env.icon_badge(ui, Icon::Robot);
            ui.add_space(8.0);
            ui.allocate_ui_with_layout(
                Vec2::new(label_width, 48.0),
                Layout::top_down(Align::Min),
                |ui| {
                    ui.add_space(4.0);
                    ui.add(
                        Label::new(RichText::new(label).size(14.0).color(palette.ink)).truncate(),
                    );
                    ui.add(
                        Label::new(RichText::new(description).size(12.0).color(palette.muted))
                            .truncate(),
                    );
                },
            );
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.add_space(widgets::CARD_MARGIN_X);
                if widgets::button(
                    ui,
                    palette,
                    t(lang, "config.selection-toolbar.delete"),
                    ButtonKind::Danger,
                )
                .clicked()
                {
                    outcome.delete = true;
                }
                ui.add_space(2.0);
                if widgets::button(ui, palette, pick(lang, "编辑", "Edit"), ButtonKind::Subtle)
                    .clicked()
                {
                    outcome.edit = true;
                }
                ui.add_space(6.0);
                let mut value = enabled;
                outcome.toggle = switch_with_label(ui, palette, &mut value, label).clicked();
            });
        },
    );
    if !last {
        widgets::divider(ui, palette);
    }
    outcome
}

fn switch_with_label(ui: &mut Ui, palette: &Palette, value: &mut bool, label: &str) -> Response {
    let response = widgets::switch(ui, palette, value);
    let _ = ui.ctx().accesskit_node_builder(response.id, |builder| {
        builder.set_role(egui::accesskit::Role::CheckBox);
        builder.set_label(label.to_owned());
    });
    if response.has_focus() {
        paint_focus_ring(ui, palette, response.rect, 13);
    }
    response
}

fn paint_focus_ring(ui: &Ui, palette: &Palette, rect: egui::Rect, radius: u8) {
    ui.painter().rect_stroke(
        rect.expand(2.0),
        CornerRadius::same(radius),
        Stroke::new(1.5_f32, palette.primary_text),
        StrokeKind::Outside,
    );
}

fn annotate_label(ui: &Ui, response: &Response, label: &str) {
    let _ = ui.ctx().accesskit_node_builder(response.id, |builder| {
        builder.set_label(label.to_owned());
    });
}

fn thinking_select(
    ui: &mut Ui,
    palette: &Palette,
    lang: Language,
    current: &mut String,
    id_source: &str,
) -> bool {
    let labels = [
        t(lang, "config.selection-toolbar.thinking-off"),
        t(lang, "config.selection-toolbar.thinking-low"),
        t(lang, "config.selection-toolbar.thinking-high"),
        t(lang, "config.selection-toolbar.thinking-max"),
    ];
    let index = THINKING_LEVELS
        .iter()
        .position(|value| *value == current.as_str())
        .unwrap_or(0);
    let Some(next) = widgets::select_box(ui, palette, 180.0, labels[index], &labels, id_source)
    else {
        return false;
    };
    *current = THINKING_LEVELS[next].to_owned();
    true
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
    let label_rect = egui::Rect::from_min_size(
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
    let control_rect = egui::Rect::from_min_max(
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

fn single_line_input(
    ui: &mut Ui,
    palette: &Palette,
    value: &mut String,
    hint: &str,
    width: f32,
    limit: usize,
) -> Response {
    let output = Frame::new()
        .fill(palette.surface_3)
        .stroke(Stroke::new(1.0_f32, palette.line_2))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .inner_margin(Margin::symmetric(9, 4))
        .show(ui, |ui| {
            ui.add_sized(
                Vec2::new(width, 22.0),
                TextEdit::singleline(value)
                    .frame(false)
                    .hint_text(RichText::new(hint).size(12.5).color(palette.faint))
                    .text_color(palette.ink)
                    .char_limit(limit)
                    .font(FontId::new(13.0, egui::FontFamily::Proportional))
                    .vertical_align(Align::Center),
            )
        });
    if output.inner.has_focus() {
        paint_focus_ring(ui, palette, output.response.rect, palette.radius_sm);
    }
    output.inner
}

fn multi_line_input(
    ui: &mut Ui,
    palette: &Palette,
    value: &mut String,
    width: f32,
    height: f32,
    limit: usize,
    id_source: &str,
) -> Response {
    let output = Frame::new()
        .fill(palette.surface_3)
        .stroke(Stroke::new(1.0_f32, palette.line_2))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .inner_margin(Margin::symmetric(9, 7))
        .show(ui, |ui| {
            egui::ScrollArea::vertical()
                .id_salt(id_source)
                .auto_shrink([false, false])
                .max_height(height)
                .show(ui, |ui| {
                    ui.add(
                        TextEdit::multiline(value)
                            .frame(false)
                            .text_color(palette.ink)
                            .char_limit(limit)
                            .font(FontId::new(12.5, egui::FontFamily::Monospace))
                            .desired_width(width)
                            .desired_rows(((height / 18.0) as usize).max(3)),
                    )
                })
                .inner
        });
    if output.inner.has_focus() {
        paint_focus_ring(ui, palette, output.response.rect, palette.radius_sm);
    }
    output.inner
}

fn number_input(
    ui: &mut Ui,
    palette: &Palette,
    value: &mut u32,
    min: u32,
    max: u32,
    width: f32,
) -> Response {
    let output = Frame::new()
        .fill(palette.surface_3)
        .stroke(Stroke::new(1.0_f32, palette.line_2))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .inner_margin(Margin::symmetric(9, 4))
        .show(ui, |ui| {
            ui.add_sized(
                Vec2::new(width, 22.0),
                egui::DragValue::new(value)
                    .range(min..=max)
                    .speed(1.0)
                    .update_while_editing(false),
            )
        });
    if output.inner.has_focus() {
        paint_focus_ring(ui, palette, output.response.rect, palette.radius_sm);
    }
    output.inner
}

#[derive(Clone)]
struct CustomEditor {
    is_new: bool,
    id: String,
    name: String,
    prompt: String,
    thinking: String,
    enabled: bool,
}

impl CustomEditor {
    fn new(lang: Language) -> Self {
        Self {
            is_new: true,
            id: new_action_id(),
            name: t(lang, "config.selection-toolbar.new-custom-name").to_owned(),
            prompt: t(lang, "config.selection-toolbar.new-custom-prompt").to_owned(),
            thinking: "high".to_owned(),
            enabled: true,
        }
    }

    fn from_draft(item: &CustomActionDraft) -> Self {
        Self {
            is_new: false,
            id: item.id.clone(),
            name: item.name.clone(),
            prompt: item.prompt.clone(),
            thinking: item.thinking.clone(),
            enabled: item.enabled,
        }
    }
}

enum EditorOutcome {
    None,
    Save,
    Cancel,
    Delete,
}

fn editor_view(ui: &mut Ui, env: &mut PageUi<'_>, editor: &mut CustomEditor) -> EditorOutcome {
    let palette = env.palette;
    let lang = env.lang;
    let title = if editor.is_new {
        pick(lang, "新建自定义功能", "New custom action")
    } else {
        pick(lang, "编辑自定义功能", "Edit custom action")
    };
    let mut outcome = EditorOutcome::None;
    widgets::page_header(
        ui,
        palette,
        title,
        pick(
            lang,
            "名称、提示词和思考强度会写入划词工具栏的配置。",
            "The name, prompt and thinking effort are saved to the selection toolbar configuration.",
        ),
        |ui| {
            if widgets::button(ui, palette, pick(lang, "返回", "Back"), ButtonKind::Subtle).clicked()
            {
                outcome = EditorOutcome::Cancel;
            }
        },
    );

    widgets::form_card(ui, palette, |ui| {
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.selection-toolbar.custom-name"),
            None,
            |ui| {
                single_line_input(
                    ui,
                    palette,
                    &mut editor.name,
                    t(lang, "config.selection-toolbar.custom-name-placeholder"),
                    360.0,
                    MAX_CUSTOM_NAME_LENGTH,
                );
            },
        );
        let control_width = (ui.available_width() - 250.0).clamp(280.0, 560.0);
        let input_width = control_width - 20.0;
        tall_row(
            ui,
            palette,
            t(lang, "config.selection-toolbar.custom-prompt"),
            Some(t(lang, "config.selection-toolbar.custom-execution-hint")),
            control_width,
            184.0,
            |ui| {
                multi_line_input(
                    ui,
                    palette,
                    &mut editor.prompt,
                    input_width,
                    156.0,
                    MAX_PROMPT_LENGTH,
                    "selection-custom-prompt",
                );
            },
        );
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.selection-toolbar.custom-thinking"),
            Some(t(lang, "config.selection-toolbar.custom-thinking-title")),
            |ui| {
                thinking_select(
                    ui,
                    palette,
                    lang,
                    &mut editor.thinking,
                    "selection-custom-thinking",
                );
            },
        );
        widgets::form_row(
            ui,
            palette,
            pick(lang, "启用此功能", "Enable this action"),
            None,
            |ui| {
                switch_with_label(
                    ui,
                    palette,
                    &mut editor.enabled,
                    pick(lang, "启用此功能", "Enable this action"),
                );
            },
        );
    });

    ui.add_space(12.0);
    ui.horizontal(|ui| {
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if widgets::button(
                ui,
                palette,
                pick(lang, "保存功能", "Save action"),
                ButtonKind::Primary,
            )
            .clicked()
            {
                outcome = EditorOutcome::Save;
            }
            ui.add_space(8.0);
            if widgets::button(ui, palette, pick(lang, "返回", "Back"), ButtonKind::Default)
                .clicked()
            {
                outcome = EditorOutcome::Cancel;
            }
            if !editor.is_new {
                ui.add_space(8.0);
                if widgets::button(
                    ui,
                    palette,
                    t(lang, "config.selection-toolbar.delete"),
                    ButtonKind::Danger,
                )
                .clicked()
                {
                    outcome = EditorOutcome::Delete;
                }
            }
        });
    });
    outcome
}

fn new_action_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    let counter = ACTION_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("c{nanos:x}{counter:x}")
}

fn apply_custom_editor(draft: &mut ToolbarDraft, editor: &CustomEditor) -> Vec<Value> {
    let item = CustomActionDraft {
        id: editor.id.clone(),
        name: truncate_chars(&editor.name, MAX_CUSTOM_NAME_LENGTH),
        prompt: truncate_chars(&editor.prompt, MAX_PROMPT_LENGTH),
        thinking: editor.thinking.clone(),
        enabled: editor.enabled,
    };
    if let Some(existing) = draft
        .custom_actions
        .iter_mut()
        .find(|action| action.id == editor.id)
    {
        *existing = item;
    } else {
        draft.custom_actions.push(item);
        let key = custom_key(&editor.id);
        if !draft.order.contains(&key) {
            draft.order.push(key);
        }
    }
    vec![custom_actions_patch(draft), order_patch(draft)]
}

fn delete_custom_action(draft: &mut ToolbarDraft, id: &str) -> Vec<Value> {
    draft.custom_actions.retain(|action| action.id != id);
    let key = custom_key(id);
    draft.order.retain(|action| action != &key);
    vec![custom_actions_patch(draft), order_patch(draft)]
}

fn custom_actions_value(actions: &[CustomActionDraft]) -> Value {
    Value::Array(
        actions
            .iter()
            .map(|item| {
                json!({
                    "id": &item.id,
                    "name": &item.name,
                    "prompt": &item.prompt,
                    "enabled": item.enabled,
                    "thinking": &item.thinking,
                })
            })
            .collect(),
    )
}

fn toolbar_bool_patch(key: &str, value: bool) -> Value {
    let mut toolbar = Map::new();
    toolbar.insert(key.to_owned(), Value::Bool(value));
    json!({ "selectionToolbar": Value::Object(toolbar) })
}

fn toolbar_nested_patch(key: &str, value: Value) -> Value {
    let mut toolbar = Map::new();
    toolbar.insert(key.to_owned(), value);
    json!({ "selectionToolbar": Value::Object(toolbar) })
}

fn buttons_patch(action: &str, value: bool) -> Value {
    let mut buttons = Map::new();
    buttons.insert(action.to_owned(), Value::Bool(value));
    toolbar_nested_patch("buttons", Value::Object(buttons))
}

fn order_patch(draft: &ToolbarDraft) -> Value {
    toolbar_nested_patch("order", json!(draft.order.clone()))
}

fn prompts_patch(draft: &ToolbarDraft) -> Value {
    toolbar_nested_patch(
        "prompts",
        json!({
            "translate": &draft.prompts_translate,
            "explain": &draft.prompts_explain,
        }),
    )
}

fn custom_actions_patch(draft: &ToolbarDraft) -> Value {
    toolbar_nested_patch("customActions", custom_actions_value(&draft.custom_actions))
}

fn thinking_patch(key: &str, value: &str) -> Value {
    let mut thinking = Map::new();
    thinking.insert(key.to_owned(), Value::String(value.to_owned()));
    json!({ "toolbarThinking": Value::Object(thinking) })
}

fn result_window_patch(draft: &ToolbarDraft) -> Value {
    toolbar_nested_patch(
        "resultWindow",
        json!({
            "width": draft.result_width,
            "height": draft.result_height,
        }),
    )
}

fn content_patch(draft: &ToolbarDraft) -> Value {
    let mut toolbar = Map::new();
    toolbar.insert("enabled".to_owned(), Value::Bool(draft.enabled));
    toolbar.insert(
        "clipboardFallback".to_owned(),
        Value::Bool(draft.clipboard_fallback),
    );
    toolbar.insert("order".to_owned(), json!(draft.order.clone()));
    toolbar.insert(
        "prompts".to_owned(),
        json!({
            "translate": &draft.prompts_translate,
            "explain": &draft.prompts_explain,
        }),
    );
    toolbar.insert(
        "customActions".to_owned(),
        custom_actions_value(&draft.custom_actions),
    );
    toolbar.insert(
        "searchEngine".to_owned(),
        Value::String(draft.search_engine.clone()),
    );
    toolbar.insert(
        "translateLanguages".to_owned(),
        json!({
            "source": &draft.translate_source,
            "target": &draft.translate_target,
        }),
    );
    toolbar.insert(
        "conversation".to_owned(),
        json!({
            "enabled": draft.conversation_enabled,
            "maxFollowUpTurns": draft.conversation_turns,
            "persist": draft.conversation_persist,
        }),
    );
    toolbar.insert(
        "resultWindow".to_owned(),
        json!({
            "width": draft.result_width,
            "height": draft.result_height,
        }),
    );
    json!({
        "selectionToolbar": Value::Object(toolbar),
        "toolbarThinking": {
            "translate": &draft.thinking_translate,
            "explain": &draft.thinking_explain,
        },
    })
}
