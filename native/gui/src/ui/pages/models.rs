//! 模型 (AI providers + feature assignments + defaults) page.
//!
//! Mirrors `config/routes/models-*.js`: three sub-tabs in the WebView order —
//! providers, feature models and defaults. Every edit is a real save through
//! `settings.update`; the page never persists `config.json` itself. The three
//! sub-trees are deliberately saved separately (`providers`, `ai.assignments`,
//! `ai` sampling values) so an untouched section is never rewritten.
//!
//! The bridge owns the only AI calls: `models.test` with `fetchModels=false`
//! tests a connection and `fetchModels=true` discovers the catalogue. While a
//! probe is in flight the page repaints every 50ms and disables both actions;
//! an offline bridge answers immediately, so the error is shown in the editor
//! instead of a toast that vanishes.

use std::collections::BTreeSet;

use egui::{
    Align, Color32, CornerRadius, DragValue, Frame, Label, Layout, Margin, Response, RichText,
    Sense, Stroke, StrokeKind, TextEdit, TextWrapMode, Ui, UiBuilder, Vec2,
};
use serde_json::{json, Value};

use crate::bridge::Reply;
use crate::data::settings::{AiSettings, ModelSettings, ProviderSettings, Settings};
use crate::data::Workspace;
use crate::i18n::{pick, t, Language};
use crate::icons::Icon;
use crate::theme::{blend, display_font, Palette};
use crate::ui::widgets::{self, ButtonKind};
use crate::ui::{PageCtx, Route};

/// Same ceiling as `main/services/ai-providers.js`.
const MAX_MODELS: usize = 100;
const PROVIDER_LIST_WIDTH: f32 = 248.0;
/// Storage values, exactly as `config/routes/models-render.js` writes them.
const LANGUAGE_VALUES: [&str; 5] = ["中文", "英文", "日文", "韩文", "繁体中文"];
const LANGUAGE_KEYS: [&str; 5] = [
    "config.language.zh",
    "config.language.en",
    "config.language.ja",
    "config.language.ko",
    "config.language.zh-hant",
];
/// `AI_PROTOCOLS` from `main/services/ai-providers.js`.
const PROTOCOLS: [&str; 2] = ["openai-chat", "openai-responses"];

struct FeatureDef {
    id: &'static str,
    label: &'static str,
    description: &'static str,
}

/// `AI_FEATURES` from `main/services/ai-providers.js`, in the same order.
const FEATURES: [FeatureDef; 5] = [
    FeatureDef {
        id: "chat",
        label: "config.models.feature-chat",
        description: "config.models.feature-chat-description",
    },
    FeatureDef {
        id: "translation",
        label: "config.models.feature-translation",
        description: "config.models.feature-translation-description",
    },
    FeatureDef {
        id: "ocr-translate",
        label: "config.models.feature-ocr-translate",
        description: "config.models.feature-ocr-translate-description",
    },
    FeatureDef {
        id: "toolbar:translate",
        label: "config.models.feature-toolbar-translate",
        description: "config.models.feature-toolbar-translate-description",
    },
    FeatureDef {
        id: "toolbar:explain",
        label: "config.models.feature-toolbar-explain",
        description: "config.models.feature-toolbar-explain-description",
    },
];

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ModelsTab {
    #[default]
    Providers,
    Features,
    Defaults,
}

impl ModelsTab {
    fn index(self) -> usize {
        match self {
            Self::Providers => 0,
            Self::Features => 1,
            Self::Defaults => 2,
        }
    }

    fn from_index(index: usize) -> Self {
        match index {
            1 => Self::Features,
            2 => Self::Defaults,
            _ => Self::Providers,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ProbeKind {
    Test,
    Fetch,
}

struct Probe {
    request: u64,
    provider_id: String,
    kind: ProbeKind,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum NoticeTone {
    Ok,
    Error,
}

#[derive(Clone)]
struct Notice {
    tone: NoticeTone,
    text: String,
}

struct ModelDraft {
    id: String,
    name: String,
    /// Preserved from the loaded catalogue so saving never drops the vision /
    /// task flags the WebView stores on a model.
    capabilities: Value,
}

impl ModelDraft {
    fn from_settings(model: &ModelSettings) -> Self {
        Self {
            id: model.id.clone(),
            name: model.name.clone(),
            capabilities: model.capabilities.clone(),
        }
    }
}

impl Default for ModelDraft {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            capabilities: Value::Null,
        }
    }
}

struct ProviderDraft {
    id: String,
    name: String,
    base_url: String,
    protocol: String,
    enabled: bool,
    builtin: bool,
    /// Read-only provenance for the "Coding Plan" badge; it is never written
    /// back because the main process owns preset metadata.
    preset_id: String,
    /// The loaded settings only carry the key when it is a legacy plaintext
    /// value; the public IPC payload replaces it with `hasApiKey`. Either way
    /// the editor must not display it, only use it for the placeholder.
    has_key: bool,
    /// What the user typed in this session. Empty means "keep the stored key"
    /// and the save payload omits `apiKey` entirely.
    api_key_input: String,
    models: Vec<ModelDraft>,
}

impl ProviderDraft {
    fn from_settings(provider: &ProviderSettings) -> Self {
        Self {
            id: provider.id.clone(),
            name: provider.name.clone(),
            base_url: provider.base_url.clone(),
            protocol: if PROTOCOLS.contains(&provider.protocol.as_str()) {
                provider.protocol.clone()
            } else {
                PROTOCOLS[0].to_owned()
            },
            enabled: provider.enabled,
            builtin: provider.builtin,
            preset_id: provider.preset_id.clone(),
            has_key: provider.has_api_key || !provider.api_key.trim().is_empty(),
            api_key_input: String::new(),
            models: provider
                .models
                .iter()
                .map(ModelDraft::from_settings)
                .collect(),
        }
    }

    /// Payload for `models.test`/`settings.update`. The key is only present
    /// when the user typed one in this session; an empty value would otherwise
    /// overwrite the stored credential. Preset metadata (`presetId`, `headers`,
    /// `modelsVerified`) and `hasApiKey` are deliberately absent: the main
    /// process owns them and echoing a stale copy would lose them.
    fn payload(&self) -> Value {
        let models = self
            .models
            .iter()
            .filter(|model| !model.id.trim().is_empty())
            .map(|model| {
                let mut value = json!({
                    "id": model.id.trim(),
                    "name": if model.name.trim().is_empty() { model.id.trim() } else { model.name.trim() },
                });
                if !model.capabilities.is_null() {
                    value["capabilities"] = model.capabilities.clone();
                }
                value
            })
            .collect::<Vec<_>>();
        let mut provider = json!({
            "id": self.id,
            "name": self.name.trim(),
            "baseUrl": self.base_url.trim(),
            "protocol": self.protocol,
            "enabled": self.enabled,
            "models": models,
        });
        if !self.api_key_input.trim().is_empty() {
            provider["apiKey"] = json!(self.api_key_input.trim());
        }
        provider
    }
}

struct FeatureRow {
    feature: String,
    label: String,
    description: String,
    provider_id: String,
    model: String,
}

struct DefaultsDraft {
    max_tokens: u32,
    temperature: f32,
    target_language: String,
}

impl Default for DefaultsDraft {
    fn default() -> Self {
        let ai = AiSettings::default();
        Self::from_ai(&ai)
    }
}

impl DefaultsDraft {
    fn from_ai(ai: &AiSettings) -> Self {
        let target_language = if LANGUAGE_VALUES.contains(&ai.target_language.as_str()) {
            ai.target_language.clone()
        } else {
            LANGUAGE_VALUES[0].to_owned()
        };
        Self {
            max_tokens: ai.max_tokens.clamp(1, 1_000_000),
            temperature: ai.temperature.clamp(0.0, 2.0),
            target_language,
        }
    }
}

/// What the editor's controls asked for this frame. The editor draws from a
/// mutable provider borrow, so the actions that need the whole state are
/// collected here and applied once the borrow ends.
#[derive(Default)]
struct EditorAction {
    dirty: bool,
    test: bool,
    fetch: bool,
    save: bool,
    delete_request: bool,
    delete_confirm: bool,
    delete_cancel: bool,
    add_model: bool,
    remove_model: Option<usize>,
}

#[derive(Default)]
pub struct ModelsState {
    pub tab: ModelsTab,
    providers: Vec<ProviderDraft>,
    selected: Option<String>,
    features: Vec<FeatureRow>,
    defaults: DefaultsDraft,
    probe: Option<Probe>,
    notice: Option<Notice>,
    confirm_delete: Option<String>,
    dirty: bool,
    features_dirty: bool,
    initialized: bool,
}

impl ModelsState {
    fn initialize(&mut self, settings: &Settings, lang: Language) {
        self.providers = settings
            .providers
            .iter()
            .map(ProviderDraft::from_settings)
            .collect();
        self.selected = self.providers.first().map(|provider| provider.id.clone());
        self.features = build_features(settings, &self.providers, lang);
        self.defaults = DefaultsDraft::from_ai(&settings.ai);
        self.initialized = true;
    }

    fn selected_index(&self) -> Option<usize> {
        let id = self.selected.as_deref()?;
        self.providers.iter().position(|provider| provider.id == id)
    }

    /// Whether a `models.test` request is still in flight.
    pub fn is_probing(&self) -> bool {
        self.probe.is_some()
    }

    fn selected_provider(&mut self) -> Option<&mut ProviderDraft> {
        let index = self.selected_index()?;
        self.providers.get_mut(index)
    }

    fn next_provider_id(&self) -> String {
        let mut serial = self.providers.len() + 1;
        loop {
            let candidate = format!("provider-{serial}");
            if !self
                .providers
                .iter()
                .any(|provider| provider.id == candidate)
            {
                return candidate;
            }
            serial += 1;
        }
    }

    fn add_provider(&mut self, lang: Language) {
        let id = self.next_provider_id();
        self.providers.push(ProviderDraft {
            id: id.clone(),
            name: t(lang, "config.models.new-provider").to_owned(),
            base_url: String::new(),
            protocol: PROTOCOLS[0].to_owned(),
            enabled: true,
            builtin: false,
            preset_id: String::new(),
            has_key: false,
            api_key_input: String::new(),
            models: Vec::new(),
        });
        self.selected = Some(id);
        self.confirm_delete = None;
        self.notice = None;
        self.dirty = true;
    }

    fn providers_payload(&self, lang: Language) -> Result<Value, String> {
        let mut providers = Vec::with_capacity(self.providers.len());
        for provider in &self.providers {
            providers.push(provider_payload_checked(provider, lang)?);
        }
        Ok(Value::Array(providers))
    }

    fn assignment_payload(&self) -> Vec<Value> {
        self.features
            .iter()
            .filter(|row| !row.provider_id.is_empty() && !row.model.is_empty())
            .map(|row| {
                json!({
                    "feature": row.feature,
                    "providerId": row.provider_id,
                    "model": row.model,
                })
            })
            .collect()
    }

    fn save_providers(&mut self, ctx: &mut PageCtx) {
        let lang = ctx.lang;
        match self.providers_payload(lang) {
            Ok(providers) => {
                ctx.save_settings(json!({ "providers": providers }));
                self.dirty = false;
                ctx.toast(t(lang, "config.models.providers-saved"));
            }
            Err(message) => ctx.toast(message),
        }
    }

    fn save_features(&mut self, ctx: &mut PageCtx) {
        let lang = ctx.lang;
        if let Some(row) = self
            .features
            .iter()
            .find(|row| row.provider_id.is_empty() || row.model.is_empty())
        {
            let message =
                t(lang, "config.models.no-model-for-feature").replace("{feature}", &row.label);
            ctx.toast(message);
            return;
        }
        let assignments = self.assignment_payload();
        ctx.save_settings(json!({
            "ai": {
                "schemaVersion": 2,
                "assignments": assignments,
            }
        }));
        self.features_dirty = false;
        ctx.toast(t(lang, "config.models.features-saved"));
    }

    fn save_defaults(&self, ctx: &mut PageCtx) {
        ctx.save_settings(json!({
            "ai": {
                "schemaVersion": 2,
                "maxTokens": self.defaults.max_tokens,
                "temperature": self.defaults.temperature,
                "targetLanguage": self.defaults.target_language,
            }
        }));
    }

    fn start_probe(&mut self, ctx: &mut PageCtx, kind: ProbeKind) {
        let Some(provider) = self.selected_provider() else {
            return;
        };
        let provider_id = provider.id.clone();
        let mut payload = provider.payload();
        if kind == ProbeKind::Test {
            if let Some(model) = provider
                .models
                .iter()
                .find(|model| !model.id.trim().is_empty())
            {
                payload["model"] = json!(model.id.trim());
            }
        }
        let params = if kind == ProbeKind::Fetch {
            json!({ "provider": payload, "fetchModels": true })
        } else {
            json!({ "provider": payload })
        };
        let request = ctx.bridge.call("models.test", params);
        let probe_provider_id = provider_id.clone();
        self.notice = None;
        self.probe = Some(Probe {
            request,
            provider_id,
            kind,
        });
        // The offline bridge answers synchronously. Consume that reply now so
        // the failure is already in `notice` (and on the next frame) instead of
        // leaving a spinner that never resolves.
        if let Some(reply) = ctx.bridge.take(request) {
            self.probe = None;
            apply_probe_reply(self, &probe_provider_id, kind, reply, ctx);
        }
    }

    fn delete_provider(&mut self, id: &str, ctx: &mut PageCtx) {
        let lang = ctx.lang;
        let Some(index) = self.providers.iter().position(|provider| provider.id == id) else {
            return;
        };
        if self.providers[index].builtin || self.providers.len() <= 1 {
            return;
        }
        self.providers.remove(index);
        let fallback = self.providers.first().map(|provider| {
            let model = provider
                .models
                .iter()
                .find(|model| !model.id.trim().is_empty())
                .map(|model| model.id.clone())
                .unwrap_or_default();
            (provider.id.clone(), model)
        });
        for row in &mut self.features {
            if row.provider_id != id {
                continue;
            }
            if let Some((provider_id, model)) = &fallback {
                row.provider_id = provider_id.clone();
                row.model = model.clone();
            } else {
                row.provider_id.clear();
                row.model.clear();
            }
        }
        self.selected = self.providers.first().map(|provider| provider.id.clone());
        self.confirm_delete = None;
        self.dirty = true;
        self.features_dirty = true;
        match self.providers_payload(lang) {
            Ok(providers) => {
                let assignments = self.assignment_payload();
                ctx.save_settings(json!({
                    "providers": providers,
                    "ai": { "schemaVersion": 2, "assignments": assignments },
                }));
                ctx.toast(t(lang, "config.models.provider-deleted"));
            }
            Err(message) => ctx.toast(message),
        }
    }
}

pub fn render(ui: &mut Ui, data: &Workspace, state: &mut ModelsState, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    if !state.initialized {
        state.initialize(&data.settings, lang);
    }
    poll_probe(state, ctx);
    if state.probe.is_some() {
        ui.ctx()
            .request_repaint_after(std::time::Duration::from_millis(50));
    }

    let description = if state.providers.is_empty() {
        t(lang, "config.models.description")
    } else {
        t(lang, "config.models.description-managed")
    };
    widgets::page_header(
        ui,
        palette,
        Route::Models.title(lang),
        description,
        |_ui| {},
    );

    let labels = [
        t(lang, "config.models.tab-providers"),
        t(lang, "config.models.tab-features"),
        t(lang, "config.models.tab-defaults"),
    ];
    let mut tab = state.tab.index();
    if widgets::tabs(ui, palette, &labels, &mut tab) {
        state.tab = ModelsTab::from_index(tab);
    }
    ui.add_space(18.0);

    match state.tab {
        ModelsTab::Providers => providers_tab(ui, palette, state, ctx),
        ModelsTab::Features => features_tab(ui, palette, state, ctx),
        ModelsTab::Defaults => defaults_tab(ui, palette, state, ctx),
    }
}

fn poll_probe(state: &mut ModelsState, ctx: &mut PageCtx) {
    let Some((request, provider_id, kind)) = state
        .probe
        .as_ref()
        .map(|probe| (probe.request, probe.provider_id.clone(), probe.kind))
    else {
        return;
    };
    if let Some(reply) = ctx.bridge.take(request) {
        state.probe = None;
        apply_probe_reply(state, &provider_id, kind, reply, ctx);
    }
}

fn apply_probe_reply(
    state: &mut ModelsState,
    provider_id: &str,
    kind: ProbeKind,
    reply: Reply,
    ctx: &mut PageCtx,
) {
    let lang = ctx.lang;
    let index = state
        .providers
        .iter()
        .position(|provider| provider.id == provider_id);
    match (kind, reply) {
        (ProbeKind::Test, Reply::Ok(value)) => {
            let mut correction = String::new();
            if let Some(protocol) = value.get("protocol").and_then(Value::as_str) {
                if PROTOCOLS.contains(&protocol) {
                    if let Some(provider) = index.and_then(|index| state.providers.get_mut(index)) {
                        if provider.protocol != protocol {
                            provider.protocol = protocol.to_owned();
                            correction = t(lang, "config.models.protocol-switched")
                                .replace("{protocol}", protocol_label(protocol));
                        }
                    }
                }
            }
            let text = if correction.is_empty() {
                t(lang, "config.models.connected").to_owned()
            } else {
                format!("{}：{correction}", t(lang, "config.models.connected"))
            };
            state.notice = Some(Notice {
                tone: NoticeTone::Ok,
                text: text.clone(),
            });
            ctx.toast(text);
        }
        (ProbeKind::Test, Reply::Err(message)) => {
            let text = format!("{}：{message}", t(lang, "config.models.connect-failed"));
            state.notice = Some(Notice {
                tone: NoticeTone::Error,
                text: text.clone(),
            });
            ctx.toast(text);
        }
        (ProbeKind::Fetch, Reply::Ok(value)) => {
            let fetched = value
                .get("models")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let added = index
                .and_then(|index| state.providers.get_mut(index))
                .map(|provider| merge_fetched_models(provider, &fetched))
                .unwrap_or(0);
            let text = if added == 0 {
                t(lang, "config.models.catalog-up-to-date").to_owned()
            } else {
                t(lang, "config.models.models-fetched").replace("{count}", &added.to_string())
            };
            if added > 0 {
                state.dirty = true;
            }
            state.notice = Some(Notice {
                tone: NoticeTone::Ok,
                text: text.clone(),
            });
            ctx.toast(text);
        }
        (ProbeKind::Fetch, Reply::Err(message)) => {
            let text = format!(
                "{}：{message}",
                t(lang, "config.models.fetch-models-failed")
            );
            state.notice = Some(Notice {
                tone: NoticeTone::Error,
                text: text.clone(),
            });
            ctx.toast(text);
        }
    }
}

fn providers_tab(ui: &mut Ui, palette: &Palette, state: &mut ModelsState, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let mut add = false;
    ui.horizontal(|ui| {
        let button_width = 168.0;
        let text_width = (ui.available_width() - button_width - 18.0).max(220.0);
        ui.allocate_ui_with_layout(
            Vec2::new(text_width, 0.0),
            Layout::top_down(Align::Min),
            |ui| {
                ui.set_width(text_width);
                ui.label(
                    RichText::new(t(lang, "config.models.providers-section"))
                        .font(display_font(18.0))
                        .color(palette.ink),
                );
                ui.add_space(4.0);
                ui.add(
                    Label::new(
                        RichText::new(t(lang, "config.models.providers-description"))
                            .size(12.0)
                            .color(palette.muted),
                    )
                    .wrap_mode(TextWrapMode::Wrap),
                );
            },
        );
        ui.with_layout(Layout::right_to_left(Align::Min), |ui| {
            if widgets::button(
                ui,
                palette,
                t(lang, "config.models.add-provider"),
                ButtonKind::Primary,
            )
            .clicked()
            {
                add = true;
            }
        });
    });
    if add {
        state.add_provider(lang);
    }
    ui.add_space(14.0);

    if state.providers.is_empty() {
        widgets::empty_state(
            ui,
            palette,
            ctx.icons,
            Icon::Model,
            t(lang, "config.models.no-providers"),
            pick(
                lang,
                "点击“添加供应商”创建第一个供应商，然后填写 API 地址与密钥。",
                "Click “Add provider” to create the first provider, then fill in the API address and key.",
            ),
        );
        return;
    }

    let total = ui.available_width();
    let list_width = PROVIDER_LIST_WIDTH.min((total - 360.0).max(200.0));
    ui.horizontal_top(|ui| {
        ui.vertical(|ui| {
            ui.set_width(list_width);
            ui.spacing_mut().item_spacing.y = 10.0;
            provider_list(ui, palette, state, lang);
        });
        ui.add_space(14.0);
        ui.vertical(|ui| {
            let width = ui.available_width();
            ui.set_width(width);
            provider_editor(ui, palette, state, ctx);
        });
    });
}

fn provider_list(ui: &mut Ui, palette: &Palette, state: &mut ModelsState, lang: Language) {
    let selected_id = state.selected.clone();
    let mut select: Option<String> = None;
    let mut toggled = false;
    for provider in &mut state.providers {
        let selected = selected_id.as_deref() == Some(provider.id.as_str());
        let (choosen, toggle) = provider_card(ui, palette, provider, selected, lang);
        if choosen {
            select = Some(provider.id.clone());
        }
        if toggle {
            provider.enabled = !provider.enabled;
            toggled = true;
        }
    }
    if let Some(id) = select {
        state.selected = Some(id);
        state.confirm_delete = None;
        state.notice = None;
    }
    if toggled {
        state.dirty = true;
    }
}

fn provider_card(
    ui: &mut Ui,
    palette: &Palette,
    provider: &ProviderDraft,
    selected: bool,
    lang: Language,
) -> (bool, bool) {
    let width = ui.available_width();
    let height = 100.0;
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, height), Sense::hover());
    let fill = if selected {
        // `primary_soft` is mostly the accent (a pressed-button fill); a card
        // selection needs the opposite mixture so the muted text stays legible.
        blend(palette.surface, palette.primary, 0.10)
    } else {
        palette.surface
    };
    let stroke = if selected {
        palette.primary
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
    if selected {
        let bar = egui::Rect::from_min_max(
            egui::pos2(rect.left() + 1.0, rect.top() + 12.0),
            egui::pos2(rect.left() + 3.5, rect.bottom() - 12.0),
        );
        ui.painter()
            .rect_filled(bar, CornerRadius::same(1), palette.primary);
    }

    let switch_rect = egui::Rect::from_min_size(
        egui::pos2(rect.right() - 12.0 - 38.0, rect.top() + 11.0),
        Vec2::new(38.0, 22.0),
    );
    let mut enabled = provider.enabled;
    let mut toggle = false;
    {
        let mut switch_ui = ui.new_child(
            UiBuilder::new()
                .max_rect(switch_rect)
                .layout(Layout::left_to_right(Align::Center)),
        );
        if widgets::switch(&mut switch_ui, palette, &mut enabled).clicked() {
            toggle = true;
        }
    }

    let text_rect = egui::Rect::from_min_max(
        egui::pos2(rect.left() + 14.0, rect.top() + 10.0),
        egui::pos2(rect.right() - 14.0, rect.bottom() - 8.0),
    );
    let response = ui.interact(
        text_rect,
        ui.id().with(("models-provider", provider.id.as_str())),
        Sense::click(),
    );
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    let mut text_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(text_rect)
            .layout(Layout::top_down(Align::Min)),
    );
    text_ui.spacing_mut().item_spacing.y = 3.0;
    let head_width = (switch_rect.left() - 8.0 - text_rect.left()).max(80.0);
    let name = if provider.name.trim().is_empty() {
        t(lang, "config.models.new-provider")
    } else {
        provider.name.trim()
    };
    text_ui.allocate_ui_with_layout(
        Vec2::new(head_width, 20.0),
        Layout::left_to_right(Align::Center),
        |ui| {
            ui.add(
                Label::new(RichText::new(name).size(13.5).strong().color(if selected {
                    palette.primary_text
                } else {
                    palette.ink
                }))
                .truncate(),
            );
        },
    );
    let url = if provider.base_url.trim().is_empty() {
        t(lang, "config.models.not-filled")
    } else {
        provider.base_url.trim()
    };
    text_ui.add(Label::new(RichText::new(url).size(11.0).color(palette.muted)).truncate());
    text_ui.horizontal(|ui| {
        if provider.builtin {
            tag(ui, palette, t(lang, "config.models.builtin"), palette.ok);
        } else if !provider.preset_id.is_empty() {
            tag(ui, palette, "Coding Plan", palette.primary_text);
        }
        let status = if provider.enabled {
            t(lang, "config.models.status-enabled")
        } else {
            t(lang, "config.models.status-disabled")
        };
        let meta = format!("{status} · {}", provider.protocol);
        ui.add(Label::new(RichText::new(meta).size(10.5).color(palette.faint)).truncate());
    });
    let count = provider
        .models
        .iter()
        .filter(|model| !model.id.trim().is_empty())
        .count();
    let count_text = t(lang, "config.models.catalog-count").replace("{count}", &count.to_string());
    text_ui.add(Label::new(RichText::new(count_text).size(10.5).color(palette.faint)).truncate());

    (response.clicked(), toggle)
}

fn provider_editor(ui: &mut Ui, palette: &Palette, state: &mut ModelsState, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let Some(index) = state.selected_index() else {
        widgets::card(ui, palette, |ui| {
            ui.add_space(24.0);
            padded(ui, |ui| {
                widgets::section_note(
                    ui,
                    palette,
                    pick(
                        lang,
                        "从左侧选择一个供应商以查看和编辑连接设置。",
                        "Select a provider on the left to view and edit its connection.",
                    ),
                );
            });
            ui.add_space(24.0);
        });
        return;
    };

    let notice = state.notice.clone();
    let dirty = state.dirty;
    let confirming = state.confirm_delete.as_deref() == Some(state.providers[index].id.as_str());
    let probing = state.probe.as_ref().map(|probe| probe.kind);
    let mut action = EditorAction::default();
    {
        let provider = &mut state.providers[index];
        widgets::card(ui, palette, |ui| {
            ui.add_space(16.0);
            padded(ui, |ui| {
                ui.horizontal(|ui| {
                    ui.label(
                        RichText::new(t(lang, "config.models.connection"))
                            .font(display_font(16.0))
                            .color(palette.ink),
                    );
                    ui.add_space(6.0);
                    let (status, color) = if provider.enabled {
                        (t(lang, "config.models.status-enabled"), palette.ok)
                    } else {
                        (t(lang, "config.models.status-disabled"), palette.faint)
                    };
                    tag(ui, palette, status, color);
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if widgets::button(
                            ui,
                            palette,
                            t(lang, "config.models.delete-provider"),
                            ButtonKind::Danger,
                        )
                        .clicked()
                        {
                            action.delete_request = true;
                        }
                    });
                });
                ui.add_space(6.0);

                provider_fields(ui, palette, lang, provider, &mut action);
                ui.add_space(6.0);
                ui.add(
                    Label::new(
                        RichText::new(t(lang, "config.models.api-key-hint"))
                            .size(11.0)
                            .color(palette.faint),
                    )
                    .wrap_mode(TextWrapMode::Wrap),
                );
                ui.add_space(10.0);
                widgets::divider(ui, palette);
                ui.add_space(10.0);

                provider_catalog(ui, palette, lang, provider, probing, &mut action, ctx.icons);

                if let Some(notice) = &notice {
                    ui.add_space(12.0);
                    notice_bar(ui, palette, notice);
                }

                ui.add_space(12.0);
                ui.horizontal(|ui| {
                    if dirty {
                        ui.label(
                            RichText::new(pick(lang, "有未保存更改", "Unsaved changes"))
                                .size(11.5)
                                .color(palette.warn),
                        );
                    }
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if widgets::button(
                            ui,
                            palette,
                            t(lang, "config.models.save-providers"),
                            ButtonKind::Primary,
                        )
                        .clicked()
                        {
                            action.save = true;
                        }
                    });
                });

                if confirming {
                    ui.add_space(10.0);
                    let message = t(lang, "config.models.confirm-delete-provider")
                        .replace("{name}", provider.name.trim());
                    ui.add(
                        Label::new(RichText::new(message).size(12.0).color(palette.danger))
                            .wrap_mode(TextWrapMode::Wrap),
                    );
                    ui.add_space(6.0);
                    widgets::action_row(ui, |ui| {
                        if widgets::button(
                            ui,
                            palette,
                            pick(lang, "确认删除", "Delete now"),
                            ButtonKind::Danger,
                        )
                        .clicked()
                        {
                            action.delete_confirm = true;
                        }
                        if widgets::button(
                            ui,
                            palette,
                            pick(lang, "取消", "Cancel"),
                            ButtonKind::Subtle,
                        )
                        .clicked()
                        {
                            action.delete_cancel = true;
                        }
                    });
                }
            });
            ui.add_space(16.0);
        });
    }

    if action.dirty {
        state.dirty = true;
    }
    if action.add_model {
        if state.providers[index].models.len() >= MAX_MODELS {
            let message =
                t(lang, "config.models.catalog-full").replace("{count}", &MAX_MODELS.to_string());
            ctx.toast(message);
        } else {
            state.providers[index].models.push(ModelDraft::default());
            state.dirty = true;
        }
    }
    if let Some(model_index) = action.remove_model {
        if model_index < state.providers[index].models.len() {
            state.providers[index].models.remove(model_index);
            state.dirty = true;
        }
    }
    if action.test || action.fetch {
        let kind = if action.fetch {
            ProbeKind::Fetch
        } else {
            ProbeKind::Test
        };
        state.start_probe(ctx, kind);
    }
    if action.save {
        state.save_providers(ctx);
    }
    if action.delete_request {
        let provider = &state.providers[index];
        if provider.builtin {
            ctx.toast(pick(
                lang,
                "内置供应商不可删除，只能停用或修改配置。",
                "Built-in providers cannot be deleted; disable or edit them instead.",
            ));
        } else if state.providers.len() <= 1 {
            ctx.toast(t(lang, "config.models.keep-one-provider"));
        } else {
            state.confirm_delete = Some(provider.id.clone());
        }
    }
    if action.delete_confirm {
        if let Some(id) = state.confirm_delete.clone() {
            state.delete_provider(&id, ctx);
        }
    }
    if action.delete_cancel {
        state.confirm_delete = None;
    }
}

fn provider_fields(
    ui: &mut Ui,
    palette: &Palette,
    lang: Language,
    provider: &mut ProviderDraft,
    action: &mut EditorAction,
) {
    field_row(
        ui,
        palette,
        t(lang, "config.models.display-name"),
        None,
        |ui, width| {
            let response = text_input(
                ui,
                palette,
                &mut provider.name,
                t(lang, "config.models.display-name-placeholder"),
                width,
                false,
            );
            if response.changed() {
                action.dirty = true;
            }
        },
    );
    field_row(
        ui,
        palette,
        t(lang, "config.models.api-url"),
        Some(t(lang, "config.models.base-url-hint")),
        |ui, width| {
            let response = text_input(
                ui,
                palette,
                &mut provider.base_url,
                "https://api.example.com/v1",
                width,
                false,
            );
            if response.changed() {
                action.dirty = true;
            }
        },
    );

    field_row(
        ui,
        palette,
        t(lang, "config.models.api-protocol"),
        None,
        |ui, _width| {
            let options = [protocol_label(PROTOCOLS[0]), protocol_label(PROTOCOLS[1])];
            let current = protocol_label(&provider.protocol);
            if let Some(picked) = widgets::select_box(
                ui,
                palette,
                260.0,
                current,
                &options,
                "models-provider-protocol",
            ) {
                provider.protocol = PROTOCOLS[picked].to_owned();
                action.dirty = true;
            }
        },
    );

    field_row(
        ui,
        palette,
        t(lang, "config.models.api-key"),
        None,
        |ui, width| {
            let placeholder = if provider.has_key {
                t(lang, "config.models.api-key-configured-placeholder")
            } else {
                "sk-…"
            };
            let response = text_input(
                ui,
                palette,
                &mut provider.api_key_input,
                placeholder,
                width,
                true,
            );
            if response.changed() {
                action.dirty = true;
            }
        },
    );

    field_row(
        ui,
        palette,
        t(lang, "config.models.enabled-status"),
        None,
        |ui, _width| {
            let response = widgets::switch(ui, palette, &mut provider.enabled);
            if response.clicked() {
                action.dirty = true;
            }
        },
    );
}

fn provider_catalog(
    ui: &mut Ui,
    palette: &Palette,
    lang: Language,
    provider: &mut ProviderDraft,
    probing: Option<ProbeKind>,
    action: &mut EditorAction,
    icons: &mut crate::icons::IconCache,
) {
    let count = provider
        .models
        .iter()
        .filter(|model| !model.id.trim().is_empty())
        .count();
    ui.horizontal(|ui| {
        ui.vertical(|ui| {
            ui.label(
                RichText::new(t(lang, "config.models.catalog"))
                    .size(14.0)
                    .strong()
                    .color(palette.ink),
            );
            let summary = if count == 0 {
                t(lang, "config.models.catalog-empty").to_owned()
            } else {
                t(lang, "config.models.catalog-count").replace("{count}", &count.to_string())
            };
            ui.label(RichText::new(summary).size(11.5).color(palette.muted));
        });
        if probing.is_some() {
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.add(egui::Spinner::new().size(14.0));
                ui.label(
                    RichText::new(pick(lang, "测试中…", "Testing…"))
                        .size(11.5)
                        .color(palette.muted),
                );
            });
        }
    });

    ui.add_space(8.0);
    ui.horizontal(|ui| {
        ui.add_enabled_ui(probing.is_none(), |ui| {
            if widgets::button(
                ui,
                palette,
                pick(lang, "测试连接", "Test connection"),
                ButtonKind::Default,
            )
            .clicked()
            {
                action.test = true;
            }
            if widgets::button(
                ui,
                palette,
                t(lang, "config.models.fetch-models"),
                ButtonKind::Default,
            )
            .clicked()
            {
                action.fetch = true;
            }
        });
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if widgets::button(
                ui,
                palette,
                t(lang, "config.models.add-model"),
                ButtonKind::Subtle,
            )
            .clicked()
            {
                action.add_model = true;
            }
        });
    });
    ui.add_space(10.0);

    if provider.models.is_empty() {
        Frame::new()
            .fill(palette.surface_2)
            .stroke(Stroke::new(1.0_f32, palette.line))
            .corner_radius(CornerRadius::same(palette.radius_sm))
            .inner_margin(Margin::symmetric(12, 14))
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                ui.label(
                    RichText::new(t(lang, "config.models.catalog-empty"))
                        .size(12.0)
                        .color(palette.muted),
                );
                ui.add_space(3.0);
                ui.label(
                    RichText::new(pick(
                        lang,
                        "点击“添加模型”手动填写，或点击“获取可用模型”从供应商拉取。",
                        "Add a model manually, or fetch the provider catalogue.",
                    ))
                    .size(11.0)
                    .color(palette.faint),
                );
            });
        return;
    }

    let model_count = provider.models.len();
    for (index, model) in provider.models.iter_mut().enumerate() {
        let changed = model_row(ui, palette, icons, model, index, lang, action);
        if changed {
            action.dirty = true;
        }
        if index + 1 < model_count {
            ui.add_space(8.0);
        }
    }
}

fn model_row(
    ui: &mut Ui,
    palette: &Palette,
    icons: &mut crate::icons::IconCache,
    model: &mut ModelDraft,
    index: usize,
    lang: Language,
    action: &mut EditorAction,
) -> bool {
    let width = ui.available_width();
    let gap = 8.0;
    let delete_width = 30.0;
    // Each text input sits in a Frame with 9px inner margins on both sides;
    // reserve that chrome so the delete button stays inside the card.
    let input_width = ((width - delete_width - gap * 2.0 - 44.0) / 2.0).max(70.0);
    let mut changed = false;
    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = gap;
        let id_response = text_input(
            ui,
            palette,
            &mut model.id,
            t(lang, "config.models.model-id"),
            input_width,
            false,
        );
        let name_response = text_input(
            ui,
            palette,
            &mut model.name,
            t(lang, "config.models.name-placeholder"),
            input_width,
            false,
        );
        changed = id_response.changed() || name_response.changed();
        if widgets::icon_button(
            ui,
            palette,
            icons,
            Icon::Trash,
            14.0,
            t(lang, "config.models.delete-model"),
        )
        .clicked()
        {
            action.remove_model = Some(index);
        }
    });
    changed
}

fn features_tab(ui: &mut Ui, palette: &Palette, state: &mut ModelsState, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    ui.vertical(|ui| {
        ui.label(
            RichText::new(t(lang, "config.models.features-section"))
                .font(display_font(18.0))
                .color(palette.ink),
        );
        ui.add_space(4.0);
        ui.add(
            Label::new(
                RichText::new(t(lang, "config.models.features-description"))
                    .size(12.0)
                    .color(palette.muted),
            )
            .wrap_mode(TextWrapMode::Wrap),
        );
    });
    ui.add_space(14.0);

    if state.providers.is_empty() {
        widgets::empty_state(
            ui,
            palette,
            ctx.icons,
            Icon::Model,
            t(lang, "config.models.no-features"),
            pick(
                lang,
                "先添加一个供应商，再为每个功能指定模型。",
                "Add a provider first, then pick a model for each feature.",
            ),
        );
        ui.vertical_centered(|ui| {
            if widgets::button(
                ui,
                palette,
                t(lang, "config.models.add-first-provider"),
                ButtonKind::Primary,
            )
            .clicked()
            {
                state.tab = ModelsTab::Providers;
                state.add_provider(lang);
            }
        });
        return;
    }

    let mut changed = false;
    {
        let providers = &state.providers;
        let rows = &mut state.features;
        let row_count = rows.len();
        widgets::card(ui, palette, |ui| {
            ui.add_space(14.0);
            padded(ui, |ui| {
                ui.label(
                    RichText::new(t(lang, "config.models.feature-list"))
                        .size(14.0)
                        .strong()
                        .color(palette.ink),
                );
                ui.label(
                    RichText::new(t(lang, "config.models.feature-list-hint"))
                        .size(11.5)
                        .color(palette.muted),
                );
            });
            ui.add_space(10.0);
            for (position, row) in rows.iter_mut().enumerate() {
                feature_row(ui, palette, row, providers, lang, &mut changed);
                if position + 1 < row_count {
                    ui.add_space(2.0);
                }
            }
            ui.add_space(12.0);
        });
    }
    if changed {
        state.features_dirty = true;
    }

    ui.add_space(12.0);
    ui.horizontal(|ui| {
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            let label = if state.features_dirty {
                t(lang, "config.models.save-features-dirty")
            } else {
                t(lang, "config.models.save-features")
            };
            if widgets::button(ui, palette, label, ButtonKind::Primary).clicked() {
                state.save_features(ctx);
            }
        });
    });
    if !state.features_dirty {
        widgets::section_note(
            ui,
            palette,
            pick(
                lang,
                "更改供应商或模型后点击“保存功能模型”写入 config.json。",
                "Pick a provider and model for each feature, then save to config.json.",
            ),
        );
    }
}

fn feature_row(
    ui: &mut Ui,
    palette: &Palette,
    row: &mut FeatureRow,
    providers: &[ProviderDraft],
    lang: Language,
    changed: &mut bool,
) {
    let width = ui.available_width();
    let row_height = 62.0;
    let select_width = 168.0;
    let model_width = 188.0;
    let label_width = (width - 36.0 - select_width - model_width - 32.0).max(120.0);
    ui.allocate_ui_with_layout(
        Vec2::new(width, row_height),
        Layout::left_to_right(Align::Center),
        |ui| {
            ui.add_space(18.0);
            ui.allocate_ui_with_layout(
                Vec2::new(label_width, row_height),
                Layout::top_down(Align::Min),
                |ui| {
                    ui.add_space(12.0);
                    ui.label(RichText::new(&row.label).size(13.0).color(palette.ink));
                    ui.add(
                        Label::new(
                            RichText::new(&row.description)
                                .size(11.0)
                                .color(palette.muted),
                        )
                        .truncate(),
                    );
                },
            );

            // The two combos are pinned to the right edge (WebView grid:
            // label 1fr | provider 170px | model 210px) so the row reads as
            // one table instead of leaving a ragged gap in the middle.
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.add_space(18.0);

                let provider = providers
                    .iter()
                    .find(|provider| provider.id == row.provider_id);
                let available = provider
                    .map(|provider| models_for_feature(provider, &row.feature))
                    .unwrap_or_default();
                if available.is_empty() {
                    ui.allocate_ui_with_layout(
                        Vec2::new(model_width, row_height),
                        Layout::left_to_right(Align::Center),
                        |ui| {
                            ui.add(
                                Label::new(
                                    RichText::new(t(lang, "config.models.no-applicable-model"))
                                        .size(11.5)
                                        .color(palette.warn),
                                )
                                .truncate(),
                            );
                        },
                    );
                } else {
                    let model_labels = available
                        .iter()
                        .map(|model| {
                            if model.name.trim().is_empty() {
                                model.id.clone()
                            } else {
                                model.name.clone()
                            }
                        })
                        .collect::<Vec<_>>();
                    let model_refs = model_labels.iter().map(String::as_str).collect::<Vec<_>>();
                    let current = available
                        .iter()
                        .position(|model| model.id == row.model)
                        .unwrap_or(0);
                    let current_label = model_refs.get(current).copied().unwrap_or("");
                    if let Some(picked) = widgets::select_box(
                        ui,
                        palette,
                        model_width,
                        current_label,
                        &model_refs,
                        ("models-feature-model", row.feature.as_str()),
                    ) {
                        if let Some(model) = available.get(picked) {
                            row.model = model.id.clone();
                            *changed = true;
                        }
                    }
                }

                ui.add_space(8.0);
                let provider_labels = providers
                    .iter()
                    .map(|provider| {
                        if provider.enabled {
                            provider.name.clone()
                        } else {
                            format!(
                                "{} {}",
                                provider.name,
                                t(lang, "config.models.provider-disabled-suffix")
                            )
                        }
                    })
                    .collect::<Vec<_>>();
                let provider_refs = provider_labels
                    .iter()
                    .map(String::as_str)
                    .collect::<Vec<_>>();
                let current = providers
                    .iter()
                    .position(|provider| provider.id == row.provider_id)
                    .unwrap_or(0);
                let current_label = provider_refs.get(current).copied().unwrap_or("");
                if let Some(picked) = widgets::select_box(
                    ui,
                    palette,
                    select_width,
                    current_label,
                    &provider_refs,
                    ("models-feature-provider", row.feature.as_str()),
                ) {
                    if let Some(provider) = providers.get(picked) {
                        row.provider_id = provider.id.clone();
                        row.model = first_feature_model(provider, &row.feature);
                        *changed = true;
                    }
                }
            });
        },
    );
    widgets::divider(ui, palette);
}

fn defaults_tab(ui: &mut Ui, palette: &Palette, state: &mut ModelsState, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    ui.vertical(|ui| {
        ui.label(
            RichText::new(t(lang, "config.models.tab-defaults"))
                .font(display_font(18.0))
                .color(palette.ink),
        );
        ui.add_space(4.0);
        ui.add(
            Label::new(
                RichText::new(t(lang, "config.models.defaults-description"))
                    .size(12.0)
                    .color(palette.muted),
            )
            .wrap_mode(TextWrapMode::Wrap),
        );
    });
    ui.add_space(14.0);

    let mut changed = false;
    {
        let defaults = &mut state.defaults;
        defaults.max_tokens = defaults.max_tokens.clamp(1, 1_000_000);
        defaults.temperature = defaults.temperature.clamp(0.0, 2.0);
        widgets::form_card(ui, palette, |ui| {
            widgets::form_row(
                ui,
                palette,
                t(lang, "config.function-settings.ai-max-tokens"),
                Some(pick(
                    lang,
                    "单次回复允许生成的最大 Token 数。",
                    "Maximum tokens generated in one reply.",
                )),
                |ui| {
                    if number_input(ui, palette, &mut defaults.max_tokens, 150.0).changed() {
                        changed = true;
                    }
                },
            );
            widgets::form_row(
                ui,
                palette,
                "Temperature",
                Some(pick(
                    lang,
                    "0 更稳定，2 更有创造性；值越高输出波动越大。",
                    "0 is deterministic, 2 is most creative.",
                )),
                |ui| {
                    ui.horizontal(|ui| {
                        if widgets::slider(ui, palette, &mut defaults.temperature, 0.0..=2.0, 220.0)
                            .changed()
                        {
                            defaults.temperature =
                                (defaults.temperature.clamp(0.0, 2.0) * 10.0).round() / 10.0;
                            changed = true;
                        }
                        ui.label(
                            RichText::new(format!("{:.1}", defaults.temperature))
                                .size(13.0)
                                .color(palette.ink),
                        );
                    });
                },
            );

            let labels = LANGUAGE_KEYS
                .iter()
                .map(|key| t(lang, key))
                .collect::<Vec<_>>();
            let current = LANGUAGE_VALUES
                .iter()
                .position(|value| *value == defaults.target_language)
                .unwrap_or(0);
            widgets::form_row(
                ui,
                palette,
                t(lang, "config.function-settings.ai-target-language"),
                Some(pick(
                    lang,
                    "翻译类功能在未指定目标语言时使用。",
                    "Used by translation features when no target is set.",
                )),
                |ui| {
                    if let Some(picked) = widgets::select_box(
                        ui,
                        palette,
                        220.0,
                        labels[current],
                        &labels,
                        "models-target-language",
                    ) {
                        defaults.target_language = LANGUAGE_VALUES[picked].to_owned();
                        changed = true;
                    }
                },
            );
        });
    }
    if changed {
        state.save_defaults(ctx);
    }
    ui.add_space(10.0);
    widgets::section_note(ui, palette, t(lang, "config.models.prompt-settings-link"));
    widgets::section_note(
        ui,
        palette,
        pick(
            lang,
            "更改会立即保存到 config.json。",
            "Changes save to config.json immediately.",
        ),
    );
}

/// One editor field: label on the left, a control of the given width on the
/// right. The control receives the width so every input stays inside the card
/// even at the minimum window size.
fn field_row(
    ui: &mut Ui,
    palette: &Palette,
    label: &str,
    hint: Option<&str>,
    control: impl FnOnce(&mut Ui, f32),
) {
    let width = ui.available_width();
    let height = if hint.is_some() { 56.0 } else { 44.0 };
    let control_width = (width - 150.0).clamp(160.0, 420.0);
    ui.allocate_ui_with_layout(
        Vec2::new(width, height),
        Layout::left_to_right(Align::Center),
        |ui| {
            ui.add_space(14.0);
            ui.allocate_ui_with_layout(
                Vec2::new(108.0, height),
                Layout::top_down(Align::Min),
                |ui| {
                    ui.set_width(108.0);
                    ui.add_space(if hint.is_some() { 9.0 } else { 12.0 });
                    ui.label(RichText::new(label).size(13.0).color(palette.ink));
                    if let Some(hint) = hint {
                        ui.add(
                            Label::new(RichText::new(hint).size(11.0).color(palette.muted))
                                .truncate(),
                        );
                    }
                },
            );
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.add_space(14.0);
                control(ui, control_width);
            });
        },
    );
    widgets::divider(ui, palette);
}

fn text_input(
    ui: &mut Ui,
    palette: &Palette,
    value: &mut String,
    hint: &str,
    width: f32,
    password: bool,
) -> Response {
    Frame::new()
        .fill(palette.surface_3)
        .stroke(Stroke::new(1.0_f32, palette.line_2))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .inner_margin(Margin::symmetric(9, 4))
        .show(ui, |ui| {
            ui.add_sized(
                Vec2::new(width, 22.0),
                TextEdit::singleline(value)
                    .id_salt(("models-input", hint))
                    .frame(false)
                    .password(password)
                    .hint_text(RichText::new(hint).size(11.5).color(palette.faint))
                    .text_color(palette.ink)
                    .font(egui::FontId::new(13.0, egui::FontFamily::Proportional))
                    .vertical_align(Align::Center),
            )
        })
        .inner
}

fn number_input(ui: &mut Ui, palette: &Palette, value: &mut u32, width: f32) -> Response {
    Frame::new()
        .fill(palette.surface_3)
        .stroke(Stroke::new(1.0_f32, palette.line_2))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .inner_margin(Margin::symmetric(9, 4))
        .show(ui, |ui| {
            ui.add_sized(
                Vec2::new(width, 22.0),
                DragValue::new(value)
                    .range(1..=1_000_000)
                    .speed(16.0)
                    .update_while_editing(true),
            )
        })
        .inner
}

/// Small status tag. The shared `widgets::pill` mixes its fill in the wrong
/// direction for this palette (dark fill with same-dark text), so this page
/// paints a surface-tinted tag with a coloured label instead.
fn tag(ui: &mut Ui, palette: &Palette, text: &str, color: Color32) {
    let fill = blend(palette.surface, color, 0.14);
    let stroke = blend(palette.surface, color, 0.42);
    Frame::new()
        .fill(fill)
        .stroke(Stroke::new(1.0_f32, stroke))
        .corner_radius(CornerRadius::same(11))
        .inner_margin(Margin::symmetric(7, 2))
        .show(ui, |ui| {
            ui.label(RichText::new(text).size(11.0).color(color));
        });
}

fn notice_bar(ui: &mut Ui, palette: &Palette, notice: &Notice) {
    let color = match notice.tone {
        NoticeTone::Ok => palette.ok,
        NoticeTone::Error => palette.danger,
    };
    Frame::new()
        .fill(blend(color, palette.surface, 0.9))
        .stroke(Stroke::new(1.0_f32, color))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .inner_margin(Margin::symmetric(10, 7))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.add(
                Label::new(RichText::new(&notice.text).size(12.0).color(color))
                    .wrap_mode(TextWrapMode::Wrap),
            );
        });
}

fn padded(ui: &mut Ui, add: impl FnOnce(&mut Ui)) {
    ui.horizontal(|ui| {
        ui.add_space(16.0);
        let width = (ui.available_width() - 16.0).max(0.0);
        ui.vertical(|ui| {
            ui.set_width(width);
            add(ui);
        });
    });
}

fn protocol_label(protocol: &str) -> &'static str {
    if protocol == PROTOCOLS[1] {
        "OpenAI Responses"
    } else {
        "OpenAI Chat Completions"
    }
}

fn provider_payload_checked(provider: &ProviderDraft, lang: Language) -> Result<Value, String> {
    if provider.name.trim().is_empty() {
        return Err(t(lang, "config.models.provider-name-required").to_owned());
    }
    if provider.base_url.trim().is_empty() {
        return Err(t(lang, "config.models.api-url-required").to_owned());
    }
    let mut ids = BTreeSet::new();
    for model in &provider.models {
        let id = model.id.trim();
        if id.is_empty() {
            if model.name.trim().is_empty() {
                continue;
            }
            return Err(t(lang, "config.models.model-id-required").to_owned());
        }
        if !ids.insert(id.to_owned()) {
            return Err(t(lang, "config.models.model-id-duplicate").replace("{id}", id));
        }
    }
    Ok(provider.payload())
}

fn merge_fetched_models(provider: &mut ProviderDraft, fetched: &[Value]) -> usize {
    let mut added = 0;
    for item in fetched {
        let id = item.get("id").and_then(Value::as_str).unwrap_or("").trim();
        if id.is_empty() || provider.models.iter().any(|model| model.id == id) {
            continue;
        }
        if provider.models.len() >= MAX_MODELS {
            break;
        }
        let name = item
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(id)
            .to_owned();
        provider.models.push(ModelDraft {
            id: id.to_owned(),
            name,
            capabilities: Value::Null,
        });
        added += 1;
    }
    added
}

fn build_features(
    settings: &Settings,
    providers: &[ProviderDraft],
    lang: Language,
) -> Vec<FeatureRow> {
    let mut rows = FEATURES
        .iter()
        .map(|feature| FeatureRow {
            feature: feature.id.to_owned(),
            label: t(lang, feature.label).to_owned(),
            description: t(lang, feature.description).to_owned(),
            provider_id: String::new(),
            model: String::new(),
        })
        .collect::<Vec<_>>();

    for action in &settings.selection_toolbar.custom_actions {
        rows.push(FeatureRow {
            feature: format!("custom:{}", action.id),
            label: t(lang, "config.models.custom-feature-label").replace("{name}", &action.name),
            description: t(lang, "config.models.custom-feature-description")
                .replace("{name}", &action.name),
            provider_id: String::new(),
            model: String::new(),
        });
    }

    // Keep assignments for features this build does not know about so opening
    // the page and saving another tab never silently drops them.
    for assignment in &settings.ai.assignments {
        if rows.iter().any(|row| row.feature == assignment.feature) {
            continue;
        }
        rows.push(FeatureRow {
            feature: assignment.feature.clone(),
            label: assignment.feature.clone(),
            description: pick(lang, "自定义功能", "Custom feature").to_owned(),
            provider_id: String::new(),
            model: String::new(),
        });
    }

    let fallback = providers
        .iter()
        .find(|provider| {
            provider.id == "deepseek" && provider.enabled && !first_model_id(provider).is_empty()
        })
        .or_else(|| {
            providers
                .iter()
                .find(|provider| provider.enabled && !first_model_id(provider).is_empty())
        })
        .or_else(|| {
            providers
                .iter()
                .find(|provider| !first_model_id(provider).is_empty())
        });

    for row in &mut rows {
        if let Some(assignment) = settings
            .ai
            .assignments
            .iter()
            .find(|assignment| assignment.feature == row.feature)
        {
            if let Some(provider) = providers
                .iter()
                .find(|provider| provider.id == assignment.provider_id)
            {
                row.provider_id = provider.id.clone();
                row.model = if provider
                    .models
                    .iter()
                    .any(|model| model.id == assignment.model)
                {
                    assignment.model.clone()
                } else {
                    first_feature_model(provider, &row.feature)
                };
            }
        }
        if row.provider_id.is_empty() {
            if let Some(provider) = fallback {
                row.provider_id = provider.id.clone();
                row.model = first_feature_model(provider, &row.feature);
            }
        }
    }
    rows
}

fn first_model_id(provider: &ProviderDraft) -> String {
    provider
        .models
        .iter()
        .find(|model| !model.id.trim().is_empty())
        .map(|model| model.id.clone())
        .unwrap_or_default()
}

fn first_feature_model(provider: &ProviderDraft, feature: &str) -> String {
    models_for_feature(provider, feature)
        .first()
        .map(|model| model.id.clone())
        .unwrap_or_else(|| first_model_id(provider))
}

fn task_for_feature(feature: &str) -> &'static str {
    match feature {
        "translation" | "ocr-translate" | "toolbar:translate" => "translation",
        "toolbar:explain" => "explain",
        _ if feature.starts_with("custom:") => "explain",
        _ => "chat",
    }
}

fn models_for_feature<'a>(provider: &'a ProviderDraft, feature: &str) -> Vec<&'a ModelDraft> {
    let task = task_for_feature(feature);
    provider
        .models
        .iter()
        .filter(|model| !model.id.trim().is_empty())
        .filter(
            |model| match model.capabilities.get("tasks").and_then(Value::as_array) {
                Some(tasks) => tasks.iter().any(|value| value.as_str() == Some(task)),
                None => {
                    let name = format!("{} {}", model.id, model.name).to_ascii_lowercase();
                    let translation = ["hunyuan-mt", "hy-mt", "qwen-mt", "mt-7b"]
                        .iter()
                        .any(|marker| name.contains(marker));
                    if task == "translation" {
                        translation
                    } else {
                        !translation
                    }
                }
            },
        )
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn provider() -> ProviderDraft {
        ProviderDraft {
            id: "deepseek".to_owned(),
            name: "DeepSeek".to_owned(),
            base_url: "https://api.deepseek.com".to_owned(),
            protocol: "openai-chat".to_owned(),
            enabled: true,
            builtin: true,
            preset_id: String::new(),
            has_key: true,
            api_key_input: String::new(),
            models: vec![ModelDraft {
                id: "deepseek-v4-flash".to_owned(),
                name: "DeepSeek V4 Flash".to_owned(),
                capabilities: Value::Null,
            }],
        }
    }

    #[test]
    fn provider_payload_omits_an_empty_api_key() {
        let mut draft = provider();
        assert!(draft.payload().get("apiKey").is_none());
        draft.api_key_input = "  sk-test  ".to_owned();
        let payload = draft.payload();
        assert_eq!(payload["apiKey"], json!("sk-test"));
    }

    #[test]
    fn fetched_models_merge_without_duplicates() {
        let mut draft = provider();
        let fetched = vec![
            json!({ "id": "deepseek-v4-flash", "name": "deepseek-v4-flash" }),
            json!({ "id": "deepseek-reasoner", "name": "DeepSeek Reasoner" }),
            json!({ "id": "deepseek-reasoner", "name": "duplicate" }),
            json!({ "id": "   ", "name": "blank" }),
        ];
        assert_eq!(merge_fetched_models(&mut draft, &fetched), 1);
        assert_eq!(draft.models.len(), 2);
        assert_eq!(draft.models[1].name, "DeepSeek Reasoner");
    }

    #[test]
    fn provider_ids_stay_unique_after_additions() {
        let mut state = ModelsState::default();
        state.providers.push(provider());
        let first = state.next_provider_id();
        state.providers.push(ProviderDraft {
            id: first.clone(),
            ..provider()
        });
        let second = state.next_provider_id();
        assert_ne!(first, second);
    }

    #[test]
    fn translation_models_follow_capabilities_and_names() {
        let mut draft = provider();
        draft.models = vec![
            ModelDraft {
                id: "chat-model".to_owned(),
                name: "Chat".to_owned(),
                capabilities: Value::Null,
            },
            ModelDraft {
                id: "hunyuan-mt-7b".to_owned(),
                name: "Translation".to_owned(),
                capabilities: Value::Null,
            },
            ModelDraft {
                id: "capped".to_owned(),
                name: "Capped".to_owned(),
                capabilities: json!({ "tasks": ["chat"] }),
            },
        ];
        let translation = models_for_feature(&draft, "translation");
        assert_eq!(
            translation
                .iter()
                .map(|model| model.id.as_str())
                .collect::<Vec<_>>(),
            vec!["hunyuan-mt-7b"]
        );
        let chat = models_for_feature(&draft, "chat");
        assert_eq!(
            chat.iter()
                .map(|model| model.id.as_str())
                .collect::<Vec<_>>(),
            vec!["chat-model", "capped"]
        );
    }
}
