//! Selection-assistant ("action") result window for the native `--window action`
//! process.
//!
//! This module is the native replacement for the `action/` WebView window: it
//! draws the action header, the quoted selection, the conversation turns (plain
//! text, an optional collapsible reasoning block and a streaming cursor) and the
//! follow-up composer. It never reads files, talks to the bridge or touches the
//! clipboard; everything that changes the outside world is returned as an
//! [`ActionIntent`] for the host to execute after the frame is finished.
//!
//! # Host contract
//!
//! The host owns the window, the payload file and the bridge. The module is
//! driven in two ways:
//!
//! * [`render`] draws one frame from the current [`ActionPayload`]. It is
//!   independent of `AppState` and of the auxiliary-window shell, so it can be
//!   mounted by any host that can supply an [`ActionCtx`].
//! * [`apply`] folds one bridge event into [`ActionState`]. The host calls it
//!   when an IPC message arrives and requests a repaint.
//!
//! The bridge channels (`preload-action.js`) map onto [`ActionEvent`] like this:
//!
//! | bridge message      | event |
//! |---------------------|-------|
//! | `action:start`      | [`ActionEvent::Start`] with `ActionPayload::parse` of the IPC value |
//! | `stream:data`       | [`ActionEvent::Delta`] |
//! | `stream:reasoning`  | [`ActionEvent::Reasoning`] |
//! | `stream:done`       | [`ActionEvent::Done`] |
//! | `stream:error`      | [`ActionEvent::Error`] |
//! | `action:appearance` | [`ActionEvent::Appearance`] |
//!
//! [`ActionPayload::parse`] accepts both the nested native payload shape
//! (`{"action": {...}, "text": ...}`) and the flat `action:start` shape
//! (`{"type": ..., "label": ..., "icon": ..., "text": ...}`), and both a numeric
//! and a string `streamId`, so the host can parse either source directly.
//!
//! # Intents
//!
//! The host executes the returned intent after the frame: send the question to
//! the conversation service (`Ask`), cancel the stream (`Stop`), regenerate the
//! last round (`Retry`), copy the whole conversation to the clipboard
//! (`CopyAll`, see [`ActionState::conversation_text`]), close the window
//! (`Close`), persist the pin state (`TogglePin`) or open the model settings
//! (`OpenSettings`). Two shortcuts live in this module: Ctrl+C returns
//! `CopyAll` unless a text selection should copy natively, and Ctrl+Enter sends
//! the composer question.
//!
//! The copy format is the transcript format used by
//! `action/conversation-text.js` (its `【…】` markers are deliberately not
//! localised), so the native window and the Electron window copy the same text.

use std::time::Duration;

use egui::{
    Align, CornerRadius, FontFamily, FontId, Frame, Label, Layout, Margin, Rect, RichText, Sense,
    Stroke, StrokeKind, TextWrapMode, Ui, UiBuilder, Vec2,
};
use serde_json::Value;

use crate::i18n::{pick, t, Language};
use crate::icons::{Icon, IconCache};
use crate::theme::{blend, display_font, Palette};
use crate::ui::images::ImageCache;
use crate::ui::widgets::{self, PillTone};

/// The narrowest window the layout is designed for; the host should not go
/// below it when it creates the action viewport.
pub const MIN_WINDOW_WIDTH: f32 = 560.0;
/// The widest window the layout is designed for; wider viewports centre the
/// conversation column instead of stretching it.
pub const MAX_WINDOW_WIDTH: f32 = 720.0;
/// Header height: action icon/name plus the pin and close buttons.
pub const HEADER_HEIGHT: f32 = 44.0;
/// Height reserved for the composer at the bottom of the window.
pub const COMPOSER_HEIGHT: f32 = 106.0;
/// Maximum number of characters kept from the quoted selection.
pub const MAX_SOURCE_CHARS: usize = 20_000;
/// Maximum number of characters kept from one answer.
pub const MAX_TURN_CHARS: usize = 20_000;
/// Maximum number of characters kept from one reasoning block.
pub const MAX_REASONING_CHARS: usize = 20_000;
/// Maximum number of characters kept from an error message.
pub const MAX_ERROR_CHARS: usize = 2_000;
/// Character limit of the follow-up composer.
pub const MAX_COMPOSER_CHARS: usize = 4_000;
/// Number of history turns kept from one payload.
pub const MAX_HISTORY_TURNS: usize = 40;
/// Lines of the quoted selection shown while the card is collapsed.
pub const SOURCE_COLLAPSED_LINES: usize = 6;

const COLUMN_PAD: f32 = 18.0;
const COMPOSER_INPUT_HEIGHT: f32 = 58.0;
const SEND_BUTTON_WIDTH: f32 = 88.0;
const SEND_BUTTON_HEIGHT: f32 = 32.0;
const SOURCE_EXPANDED_MAX_HEIGHT: f32 = 300.0;
const REASONING_MAX_HEIGHT: f32 = 180.0;
const COPIED_SECONDS: f64 = 1.6;
const COMPOSER_ID: &str = "highlighter-action-composer";

// ---------------------------------------------------------------------------
// Payload
// ---------------------------------------------------------------------------

/// Resolved appearance of the action window.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ThemeChoice {
    Light,
    Dark,
    #[default]
    System,
}

impl ThemeChoice {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "light" => Some(Self::Light),
            "dark" => Some(Self::Dark),
            "system" | "auto" | "default" => Some(Self::System),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Light => "light",
            Self::Dark => "dark",
            Self::System => "system",
        }
    }
}

/// Appearance settings carried by the payload and the `action:appearance`
/// event. The module only stores them: resolving `System` against the OS theme
/// and applying `opacity` to the window are host responsibilities.
#[derive(Clone, Debug, PartialEq)]
pub struct Appearance {
    pub theme: ThemeChoice,
    pub opacity: f32,
}

impl Default for Appearance {
    fn default() -> Self {
        Self {
            theme: ThemeChoice::System,
            opacity: 1.0,
        }
    }
}

impl Appearance {
    /// Read an `appearance` object. A missing or invalid `opacity` falls back
    /// to `1.0`; a live `action:appearance` message carries only the theme, so
    /// the host should keep [`ActionState::appearance`]'s opacity for the event.
    pub fn parse(value: &Value) -> Self {
        let theme = value
            .get("theme")
            .and_then(Value::as_str)
            .and_then(ThemeChoice::parse)
            .unwrap_or_default();
        let opacity = value
            .get("opacity")
            .and_then(Value::as_f64)
            .map(|value| value as f32)
            .filter(|value| value.is_finite())
            .map(|value| value.clamp(0.1, 1.0))
            .unwrap_or(1.0);
        Self { theme, opacity }
    }
}

/// The action identity shown in the header (`translate`, `explain`, a custom
/// AI function, ...).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ActionInfo {
    pub id: String,
    pub label: String,
    pub icon: String,
}

impl ActionInfo {
    fn parse(value: &Value) -> Self {
        if let Some(action) = value.get("action") {
            match action {
                Value::Object(_) => {
                    return Self {
                        id: truncate_chars(string_field(action, "id").trim(), 64),
                        label: truncate_chars(string_field(action, "label").trim(), 128),
                        icon: truncate_chars(string_field(action, "icon").trim(), 64),
                    };
                }
                Value::String(id) => {
                    return Self {
                        id: truncate_chars(id.trim(), 64),
                        ..Self::default()
                    };
                }
                _ => {}
            }
        }
        // The `action:start` IPC message carries the identity as flat fields.
        Self {
            id: truncate_chars(string_field(value, "type").trim(), 64),
            label: truncate_chars(string_field(value, "label").trim(), 128),
            icon: truncate_chars(string_field(value, "icon").trim(), 64),
        }
    }
}

/// Follow-up availability sent by the main process.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FollowUp {
    pub enabled: bool,
    /// Copy supplied by the host (for example "继续提问"). Used as the composer
    /// placeholder when non-empty.
    pub label: String,
}

impl Default for FollowUp {
    fn default() -> Self {
        Self {
            enabled: true,
            label: String::new(),
        }
    }
}

impl FollowUp {
    fn parse(value: &Value) -> Self {
        let enabled = value
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let label = truncate_chars(string_field(value, "label").trim(), 120);
        Self { enabled, label }
    }
}

/// The author of one conversation turn.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TurnRole {
    User,
    Assistant,
}

/// Lifecycle of one assistant turn.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum TurnStatus {
    Streaming,
    #[default]
    Done,
    Stopped,
    Failed,
}

/// One conversation turn: a user question or an assistant answer with its
/// optional reasoning block.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActionTurn {
    pub role: TurnRole,
    pub text: String,
    pub reasoning: String,
    pub status: TurnStatus,
}

impl ActionTurn {
    pub fn user(text: impl Into<String>) -> Self {
        Self {
            role: TurnRole::User,
            text: text.into(),
            reasoning: String::new(),
            status: TurnStatus::Done,
        }
    }

    pub fn assistant(text: impl Into<String>) -> Self {
        Self {
            role: TurnRole::Assistant,
            text: text.into(),
            reasoning: String::new(),
            status: TurnStatus::Done,
        }
    }

    pub fn streaming_assistant() -> Self {
        Self {
            role: TurnRole::Assistant,
            text: String::new(),
            reasoning: String::new(),
            status: TurnStatus::Streaming,
        }
    }

    pub fn with_reasoning(mut self, reasoning: impl Into<String>) -> Self {
        self.reasoning = reasoning.into();
        self
    }

    pub fn is_assistant(&self) -> bool {
        self.role == TurnRole::Assistant
    }

    fn truncate(&mut self) {
        self.text = truncate_chars(self.text.trim(), MAX_TURN_CHARS);
        self.reasoning = truncate_chars(self.reasoning.trim(), MAX_REASONING_CHARS);
    }
}

/// The JSON payload the Electron host prepares before opening `--window action`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ActionPayload {
    pub action: ActionInfo,
    /// The selected text the action answers about.
    pub text: String,
    /// The stream the events belong to; a stream change starts a new window
    /// conversation.
    pub stream_id: String,
    pub appearance: Appearance,
    pub follow_up: FollowUp,
    /// Rounds the host already has when the window opens (oldest first).
    pub history: Vec<ActionTurn>,
    /// A failure the host wants shown in the banner immediately.
    pub error: Option<String>,
}

impl ActionPayload {
    /// Read the payload shape. Unknown or wrongly typed fields fall back to
    /// their empty value instead of failing the whole window.
    pub fn parse(json: &Value) -> Self {
        let action = ActionInfo::parse(json);
        let text = truncate_chars(string_field(json, "text").trim(), MAX_SOURCE_CHARS);
        let stream_id = stream_field(json);
        let appearance = json
            .get("appearance")
            .filter(|value| value.is_object())
            .map(Appearance::parse)
            .unwrap_or_default();
        let follow_up = json
            .get("followUp")
            .or_else(|| json.get("follow_up"))
            .filter(|value| value.is_object())
            .map(FollowUp::parse)
            .unwrap_or_default();
        let history = parse_history(json.get("history"));
        let error = json
            .get("error")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|message| !message.is_empty())
            .map(|message| truncate_chars(message, MAX_ERROR_CHARS));
        Self {
            action,
            text,
            stream_id,
            appearance,
            follow_up,
            history,
            error,
        }
    }

    /// Parse the JSON text read from the host's `--payload` file.
    pub fn from_json_text(text: &str) -> Result<Self, String> {
        let json: Value = serde_json::from_str(text)
            .map_err(|error| format!("invalid action payload: {error}"))?;
        if !json.is_object() {
            return Err("action payload must be a JSON object".to_owned());
        }
        Ok(Self::parse(&json))
    }

    /// The header label in the active language.
    ///
    /// Built-in actions resolve through the exported locale tables; a custom
    /// function keeps the name the host sent. The host may also pass the locale
    /// key (`toolbar.action.translate.label`) exactly like the Electron window
    /// does, which is why the known keys are mapped back to `t()`.
    pub fn action_label(&self, lang: Language) -> String {
        let id = self.action.id.trim().to_ascii_lowercase();
        match id.as_str() {
            "translate" => return t(lang, "action.answer.label.translate").to_owned(),
            "explain" => return t(lang, "action.answer.label.explain").to_owned(),
            _ => {}
        }
        let raw = self.action.label.trim();
        if let Some(label) = known_locale_label(raw, lang) {
            return label.to_owned();
        }
        if !raw.is_empty() {
            return raw.to_owned();
        }
        match id.as_str() {
            "copy" => t(lang, "toolbar.action.copy.label").to_owned(),
            "open" => t(lang, "toolbar.action.open.label").to_owned(),
            "search" => t(lang, "toolbar.action.search.label").to_owned(),
            _ => t(lang, "action.title.window").to_owned(),
        }
    }

    /// The icon drawn in the header for this action.
    pub fn action_icon(&self) -> Icon {
        let icon = self.action.icon.trim().to_ascii_lowercase();
        match icon.as_str() {
            "translate" | "translation" => Icon::Translate,
            "explain" | "reasoning" => Icon::Info,
            "pin" | "pinned" => Icon::Pin,
            "copy" => Icon::Copy,
            "search" => Icon::Search,
            "open" | "open-link" | "external" => Icon::External,
            "custom" | "robot" | "sparkles" => Icon::Robot,
            "" => match self.action.id.trim().to_ascii_lowercase().as_str() {
                "translate" => Icon::Translate,
                "explain" => Icon::Info,
                "copy" => Icon::Copy,
                "open" => Icon::External,
                "search" => Icon::Search,
                _ => Icon::Robot,
            },
            _ => Icon::Robot,
        }
    }

    /// The text "Copy conversation" puts on the clipboard, built from the
    /// payload history (the snapshot form).
    pub fn copyable_text(&self, lang: Language) -> String {
        compose_conversation(&self.text, &self.action_label(lang), &self.history)
    }
}

fn known_locale_label(value: &str, lang: Language) -> Option<&'static str> {
    Some(match value {
        "action.answer.label.translate" => t(lang, "action.answer.label.translate"),
        "action.answer.label.explain" => t(lang, "action.answer.label.explain"),
        "toolbar.action.translate.label" => t(lang, "toolbar.action.translate.label"),
        "toolbar.action.explain.label" => t(lang, "toolbar.action.explain.label"),
        "toolbar.action.copy.label" => t(lang, "toolbar.action.copy.label"),
        "toolbar.action.open.label" => t(lang, "toolbar.action.open.label"),
        "toolbar.action.search.label" => t(lang, "toolbar.action.search.label"),
        "action.title.window" => t(lang, "action.title.window"),
        _ => return None,
    })
}

fn string_field(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

fn stream_field(value: &Value) -> String {
    match value.get("streamId").or_else(|| value.get("stream_id")) {
        Some(Value::String(text)) => truncate_chars(text.trim(), 64),
        Some(Value::Number(number)) => truncate_chars(&number.to_string(), 64),
        _ => String::new(),
    }
}

fn parse_role(value: Option<&Value>) -> Option<TurnRole> {
    match value
        .and_then(Value::as_str)?
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "user" | "human" => Some(TurnRole::User),
        "assistant" | "ai" | "bot" => Some(TurnRole::Assistant),
        _ => None,
    }
}

fn parse_turn_status(value: Option<&Value>) -> TurnStatus {
    match value
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "streaming" => TurnStatus::Streaming,
        "cancelled" | "canceled" | "stopped" => TurnStatus::Stopped,
        "error" | "failed" => TurnStatus::Failed,
        _ => TurnStatus::Done,
    }
}

fn parse_history(value: Option<&Value>) -> Vec<ActionTurn> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut turns = Vec::new();
    for item in items {
        let Some(role) = parse_role(item.get("role")) else {
            continue;
        };
        let text = item
            .get("text")
            .or_else(|| item.get("content"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        let reasoning = item
            .get("reasoning")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let mut turn = ActionTurn {
            role,
            text: truncate_chars(text.trim(), MAX_TURN_CHARS),
            reasoning: truncate_chars(reasoning.trim(), MAX_REASONING_CHARS),
            status: parse_turn_status(item.get("status")),
        };
        if turn.text.is_empty() && turn.reasoning.is_empty() {
            continue;
        }
        turn.truncate();
        turns.push(turn);
    }
    if turns.len() > MAX_HISTORY_TURNS {
        turns.drain(..turns.len() - MAX_HISTORY_TURNS);
    }
    turns
}

/// The transcript format shared with `action/conversation-text.js`.
fn compose_conversation(source: &str, label: &str, turns: &[ActionTurn]) -> String {
    let mut blocks: Vec<String> = Vec::new();
    let source = source.trim();
    if !source.is_empty() {
        blocks.push(format!("【划词原文】\n{source}"));
    }
    let mut follow_up_index = 0usize;
    let mut pending_question = String::new();
    let mut saw_assistant = false;
    for turn in turns {
        if turn.role == TurnRole::User {
            pending_question = turn.text.trim().to_owned();
            continue;
        }
        let heading = if saw_assistant {
            follow_up_index += 1;
            format!("【追问 {follow_up_index}】")
        } else {
            let label = label.trim();
            format!("【{}】", if label.is_empty() { "结果" } else { label })
        };
        let content = turn.text.trim();
        let note = match turn.status {
            TurnStatus::Stopped => "（已停止生成）",
            TurnStatus::Failed => "（生成失败）",
            _ => "",
        };
        let answer = if content.is_empty() {
            if note.is_empty() {
                "（无内容）".to_owned()
            } else {
                note.to_owned()
            }
        } else if note.is_empty() {
            content.to_owned()
        } else {
            format!("{content}\n{note}")
        };
        let body = if saw_assistant && !pending_question.is_empty() {
            format!("{pending_question}\n{answer}")
        } else {
            answer
        };
        blocks.push(format!("{heading}\n{body}"));
        saw_assistant = true;
        pending_question.clear();
    }
    blocks.join("\n\n").trim().to_owned()
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/// Host-owned state that survives between frames of one action window.
///
/// `turns` is the source of truth for the conversation; the streaming answer
/// and its reasoning are the trailing assistant turn, exposed through
/// [`ActionState::streaming_text`] and [`ActionState::streaming_reasoning`].
#[derive(Clone, Debug)]
pub struct ActionState {
    pub turns: Vec<ActionTurn>,
    pub composer: String,
    pub busy: bool,
    pub error: Option<String>,
    pub pinned: bool,
    pub source_expanded: bool,
    follow_up_enabled: bool,
    follow_up_label: String,
    appearance: Appearance,
    copied_until: Option<f64>,
    identity: Option<RunIdentity>,
}

type RunIdentity = (String, String, u64);

impl Default for ActionState {
    fn default() -> Self {
        Self {
            turns: Vec::new(),
            composer: String::new(),
            busy: false,
            error: None,
            pinned: false,
            source_expanded: false,
            follow_up_enabled: true,
            follow_up_label: String::new(),
            appearance: Appearance::default(),
            copied_until: None,
            identity: None,
        }
    }
}

impl ActionState {
    /// Replace the conversation with a payload snapshot (history, error,
    /// appearance and follow-up availability). The host calls this indirectly
    /// through [`render`] when the payload identity changes; it can also call it
    /// directly after replacing the payload file.
    pub fn load(&mut self, payload: &ActionPayload) {
        self.turns = payload.history.clone();
        self.composer.clear();
        self.busy = false;
        self.error = payload.error.clone();
        self.source_expanded = false;
        self.follow_up_enabled = payload.follow_up.enabled;
        self.follow_up_label = payload.follow_up.label.clone();
        self.appearance = payload.appearance.clone();
        self.copied_until = None;
        self.identity = Some(identity(payload));
    }

    /// Whether the composer accepts a new question.
    pub fn follow_up_enabled(&self) -> bool {
        self.follow_up_enabled
    }

    /// Host copy for the follow-up affordance (may be empty).
    pub fn follow_up_label(&self) -> &str {
        &self.follow_up_label
    }

    /// The appearance the host should apply to the window.
    pub fn appearance(&self) -> &Appearance {
        &self.appearance
    }

    /// The answer currently streaming into the last assistant turn.
    pub fn streaming_text(&self) -> &str {
        self.turns
            .last()
            .filter(|turn| turn.is_assistant())
            .map(|turn| turn.text.as_str())
            .unwrap_or_default()
    }

    /// The reasoning currently streaming into the last assistant turn.
    pub fn streaming_reasoning(&self) -> &str {
        self.turns
            .last()
            .filter(|turn| turn.is_assistant())
            .map(|turn| turn.reasoning.as_str())
            .unwrap_or_default()
    }

    /// The last assistant turn, if any.
    pub fn last_assistant(&self) -> Option<&ActionTurn> {
        self.turns.iter().rev().find(|turn| turn.is_assistant())
    }

    /// The full conversation the host should copy for `CopyAll`, including the
    /// live streamed text and the stopped/failed notes.
    pub fn conversation_text(&self, payload: &ActionPayload, lang: Language) -> String {
        compose_conversation(&payload.text, &payload.action_label(lang), &self.turns)
    }

    fn sync(&mut self, payload: &ActionPayload) {
        let identity = identity(payload);
        if self.identity.as_ref() == Some(&identity) {
            return;
        }
        self.load(payload);
    }

    fn start(&mut self, payload: &ActionPayload) {
        self.load(payload);
        self.busy = true;
        self.turns.push(ActionTurn::streaming_assistant());
    }

    fn apply_event(&mut self, event: &ActionEvent) {
        match event {
            ActionEvent::Start { payload } => self.start(payload),
            ActionEvent::Delta { text } => {
                let text = truncate_chars(text, MAX_TURN_CHARS);
                if text.is_empty() {
                    return;
                }
                let index = self.ensure_streaming_assistant();
                append_bounded(&mut self.turns[index].text, &text, MAX_TURN_CHARS);
                self.turns[index].status = TurnStatus::Streaming;
            }
            ActionEvent::Reasoning { text } => {
                let text = truncate_chars(text, MAX_REASONING_CHARS);
                if text.is_empty() {
                    return;
                }
                let index = self.ensure_streaming_assistant();
                append_bounded(&mut self.turns[index].reasoning, &text, MAX_REASONING_CHARS);
            }
            ActionEvent::Done => {
                self.busy = false;
                if let Some(turn) = self.turns.iter_mut().rev().find(|turn| turn.is_assistant()) {
                    turn.status = TurnStatus::Done;
                }
            }
            ActionEvent::Error(message) => {
                self.error = Some(truncate_chars(message.trim(), MAX_ERROR_CHARS));
                self.busy = false;
                if let Some(turn) = self
                    .turns
                    .iter_mut()
                    .rev()
                    .find(|turn| turn.is_assistant() && turn.status == TurnStatus::Streaming)
                {
                    turn.status = TurnStatus::Failed;
                }
            }
            ActionEvent::Appearance { theme, opacity } => {
                self.appearance.theme = *theme;
                self.appearance.opacity = normalize_opacity(*opacity);
            }
        }
    }

    fn ensure_streaming_assistant(&mut self) -> usize {
        if let Some(last) = self.turns.last() {
            if last.is_assistant() && last.status == TurnStatus::Streaming {
                return self.turns.len() - 1;
            }
        }
        self.turns.push(ActionTurn::streaming_assistant());
        self.turns.len() - 1
    }

    fn question(&self) -> Option<String> {
        let text = self.composer.trim();
        if text.is_empty() {
            return None;
        }
        Some(truncate_chars(text, MAX_COMPOSER_CHARS))
    }

    fn clamp_composer(&mut self) {
        if self.composer.chars().count() > MAX_COMPOSER_CHARS {
            self.composer = self.composer.chars().take(MAX_COMPOSER_CHARS).collect();
        }
    }

    fn mark_copied(&mut self, now: f64) {
        self.copied_until = Some(now + COPIED_SECONDS);
    }

    fn copied_visible(&self, now: f64) -> bool {
        self.copied_until.is_some_and(|until| now < until)
    }

    fn copied_remaining(&self, now: f64) -> Option<f64> {
        self.copied_until
            .map(|until| (until - now).clamp(0.0, COPIED_SECONDS))
    }
}

fn identity(payload: &ActionPayload) -> RunIdentity {
    let action = payload.action.id.trim().to_ascii_lowercase();
    let stream = payload.stream_id.trim().to_owned();
    let text_hash = if stream.is_empty() {
        fnv1a(payload.text.as_bytes())
    } else {
        0
    };
    (action, stream, text_hash)
}

fn normalize_opacity(value: f32) -> f32 {
    if value.is_finite() {
        value.clamp(0.1, 1.0)
    } else {
        1.0
    }
}

fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// One bridge event the host folds into [`ActionState`] with [`apply`].
#[derive(Clone, Debug, PartialEq)]
pub enum ActionEvent {
    /// `action:start`: a new run replaces the previous conversation. `payload`
    /// is the host's freshly parsed start data; `payload.history` seeds the
    /// earlier rounds. Render from a payload with the same `action.id` and
    /// `streamId` after this event, or [`render`] would reload the conversation
    /// from the other snapshot.
    Start { payload: ActionPayload },
    /// `stream:data`: append answer text to the active assistant turn.
    Delta { text: String },
    /// `stream:reasoning`: append reasoning text to the active assistant turn.
    Reasoning { text: String },
    /// `stream:done`: the answer is complete.
    Done,
    /// `stream:error`: show the banner and finish the active turn as failed.
    Error(String),
    /// `action:appearance`: a live theme or opacity change.
    Appearance { theme: ThemeChoice, opacity: f32 },
}

/// Fold one bridge event into the window state.
pub fn apply(state: &mut ActionState, event: &ActionEvent) {
    state.apply_event(event);
}

/// The side effect the host should perform after rendering.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum ActionIntent {
    #[default]
    None,
    /// Send the trimmed question to the conversation service.
    Ask(String),
    /// Cancel the active stream.
    Stop,
    /// Regenerate the last completed round.
    Retry,
    /// Copy [`ActionState::conversation_text`] to the clipboard. The text
    /// starts with the quoted selection, so the source card's copy chip uses
    /// this intent as well.
    CopyAll,
    /// Close the action window.
    Close,
    /// Persist the new pin state of the window.
    TogglePin(bool),
    /// Open the model/action settings (offered from the error banner).
    OpenSettings,
}

/// Borrowed host services needed by [`render`].
pub struct ActionCtx<'a> {
    pub palette: &'a Palette,
    pub lang: Language,
    pub icons: &'a mut IconCache,
    /// Reserved for action icons the host may supply as images; the built-in
    /// actions use [`IconCache`] only.
    pub images: &'a mut ImageCache,
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

/// Draw one frame of the selection-assistant window.
///
/// The UI fills the whole available rectangle of `ui`; the host only needs to
/// place it inside its window (a `CentralPanel` or a bare `Ui` both work).
pub fn render(
    ui: &mut Ui,
    payload: &ActionPayload,
    state: &mut ActionState,
    ctx: &mut ActionCtx<'_>,
) -> ActionIntent {
    state.sync(payload);
    state.clamp_composer();
    let now = ui.input(|input| input.time);
    let mut intent = ActionIntent::None;

    ui.spacing_mut().item_spacing = Vec2::ZERO;
    ui.painter()
        .rect_filled(ui.max_rect(), CornerRadius::same(0), ctx.palette.bg);

    if ui.input(|input| input.key_pressed(egui::Key::Escape)) {
        intent = ActionIntent::Close;
    }

    header(ui, payload, state, ctx, &mut intent);

    let body_height = (ui.available_height() - COMPOSER_HEIGHT).max(0.0);
    let width = ui.available_width();
    let (body_rect, _) = ui.allocate_exact_size(Vec2::new(width, body_height), Sense::hover());
    transcript(ui, body_rect, payload, state, ctx, now, &mut intent);

    composer(ui, payload, state, ctx, now, &mut intent);

    // Ctrl+C is only ours when no native copy target is selected: a label
    // selection or a composer selection must keep egui's own copy behaviour.
    if intent == ActionIntent::None && copy_shortcut(ui) {
        let composer_id = egui::Id::new(COMPOSER_ID);
        let composer_selection = ui.memory(|memory| memory.has_focus(composer_id))
            && egui::TextEdit::load_state(ui.ctx(), composer_id)
                .and_then(|edit| edit.cursor.char_range())
                .is_some_and(|range| range.primary != range.secondary);
        let label_selection =
            egui::text_selection::LabelSelectionState::load(ui.ctx()).has_selection();
        if !composer_selection && !label_selection {
            state.mark_copied(now);
            intent = ActionIntent::CopyAll;
        }
    }

    if let Some(remaining) = state.copied_remaining(now) {
        if remaining > 0.0 {
            ui.ctx()
                .request_repaint_after(Duration::from_secs_f64(remaining));
        }
    }
    intent
}

fn header(
    ui: &mut Ui,
    payload: &ActionPayload,
    state: &mut ActionState,
    ctx: &mut ActionCtx<'_>,
    intent: &mut ActionIntent,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let width = ui.available_width();
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, HEADER_HEIGHT), Sense::hover());
    if rect.width() <= 2.0 {
        return;
    }
    let painter = ui.painter();
    painter.rect_filled(rect, CornerRadius::same(0), palette.titlebar);
    painter.hline(
        rect.x_range(),
        rect.bottom() - 0.5,
        Stroke::new(1.0_f32, palette.line),
    );

    let actions_width = 84.0;
    let mut left = ui.new_child(
        UiBuilder::new()
            .max_rect(Rect::from_min_max(
                rect.min + Vec2::new(14.0, 0.0),
                egui::pos2(rect.right() - actions_width, rect.bottom()),
            ))
            .layout(Layout::left_to_right(Align::Center)),
    );
    left.spacing_mut().item_spacing.x = 8.0;
    let _ = ctx
        .icons
        .show(&mut left, payload.action_icon(), palette.primary_text, 18.0);
    left.add(
        Label::new(
            RichText::new(payload.action_label(lang))
                .font(display_or_default(ui.ctx(), 15.0))
                .color(palette.ink),
        )
        .truncate(),
    );

    let mut right = ui.new_child(
        UiBuilder::new()
            .max_rect(Rect::from_min_max(
                egui::pos2(rect.right() - actions_width + 4.0, rect.top()),
                rect.max - Vec2::new(6.0, 0.0),
            ))
            .layout(Layout::right_to_left(Align::Center)),
    );
    right.spacing_mut().item_spacing.x = 4.0;
    if close_button(&mut right, ctx) {
        offer(intent, ActionIntent::Close);
    }
    if pin_button(&mut right, ctx, state.pinned) {
        state.pinned = !state.pinned;
        offer(intent, ActionIntent::TogglePin(state.pinned));
    }
}

fn transcript(
    ui: &mut Ui,
    rect: Rect,
    payload: &ActionPayload,
    state: &mut ActionState,
    ctx: &mut ActionCtx<'_>,
    now: f64,
    intent: &mut ActionIntent,
) {
    if rect.width() <= 2.0 || rect.height() <= 2.0 {
        return;
    }
    let mut area = ui.new_child(
        UiBuilder::new()
            .max_rect(rect)
            .layout(Layout::top_down(Align::Min)),
    );
    area.spacing_mut().item_spacing = Vec2::ZERO;
    let width = area.available_width();
    let column = width.min(MAX_WINDOW_WIDTH);
    let side = ((width - column) * 0.5).max(0.0);
    let inner_width = (column - 2.0 * COLUMN_PAD).max(160.0);

    egui::ScrollArea::vertical()
        .id_salt("highlighter-action-transcript")
        .auto_shrink([false, false])
        .stick_to_bottom(true)
        .show(&mut area, |ui| {
            ui.add_space(12.0);
            // `ui.horizontal` would size its child to one row height, which
            // starves the frames and nested scroll areas that follow. Build the
            // centred column as a child with the full transcript height instead.
            let content_rect = Rect::from_min_size(
                egui::pos2(ui.max_rect().left() + side + COLUMN_PAD, ui.cursor().top()),
                Vec2::new(inner_width, ui.available_height().max(0.0)),
            );
            let mut content = ui.new_child(
                UiBuilder::new()
                    .max_rect(content_rect)
                    .layout(Layout::top_down(Align::Min)),
            );
            content.set_width(inner_width);
            content.spacing_mut().item_spacing = Vec2::ZERO;
            let mut has_content = false;
            if !payload.text.trim().is_empty() {
                source_card(&mut content, payload, state, ctx, now, intent);
                has_content = true;
            }
            if let Some(error) = state.error.clone() {
                if has_content {
                    content.add_space(10.0);
                }
                error_banner(&mut content, error.as_str(), ctx, intent);
                has_content = true;
            }
            let turns_empty = state.turns.is_empty();
            if has_content && !turns_empty {
                content.add_space(12.0);
            }
            draw_turns(&mut content, payload, state, ctx);
            if turns_empty && !state.busy && state.error.is_none() {
                empty_state(&mut content, payload, state, ctx);
            }
            let used = content.min_rect().height().max(1.0);
            ui.allocate_space(Vec2::new(width.max(1.0), used));
            ui.add_space(14.0);
        });
}

fn source_card(
    ui: &mut Ui,
    payload: &ActionPayload,
    state: &mut ActionState,
    ctx: &mut ActionCtx<'_>,
    now: f64,
    intent: &mut ActionIntent,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let text = payload.text.trim();
    if text.is_empty() {
        return;
    }
    let width = ui.available_width();
    Frame::new()
        .fill(palette.surface)
        .stroke(Stroke::new(1.0_f32, palette.line))
        .corner_radius(CornerRadius::same(palette.radius_lg))
        .inner_margin(Margin::symmetric(14, 10))
        .show(ui, |ui| {
            ui.set_width((width - 28.0).max(80.0));
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 6.0;
                let _ = ctx.icons.show(ui, Icon::TextStyle, palette.faint, 13.0);
                ui.label(
                    RichText::new(pick(lang, "原文", "Selected text"))
                        .size(11.5)
                        .color(palette.muted),
                );
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let expanded = state.source_expanded;
                    if mini_button(
                        ui,
                        palette,
                        if expanded {
                            pick(lang, "收起", "Collapse")
                        } else {
                            pick(lang, "展开", "Expand")
                        },
                        true,
                    ) {
                        state.source_expanded = !state.source_expanded;
                    }
                    if mini_button(ui, palette, pick(lang, "复制原文", "Copy source"), true) {
                        state.mark_copied(now);
                        offer(intent, ActionIntent::CopyAll);
                    }
                });
            });
            ui.add_space(6.0);
            let font = FontId::new(13.0, FontFamily::Proportional);
            let row_height = ui.fonts(|fonts| fonts.row_height(&font));
            let wrap_width = ui.available_width().max(48.0);
            let galley =
                ui.painter()
                    .layout(text.to_owned(), font.clone(), palette.ink_2, wrap_width);
            let collapsed_height = row_height * SOURCE_COLLAPSED_LINES as f32;
            let long = galley.size().y > collapsed_height + 0.5;
            if state.source_expanded && long {
                let visible = galley.size().y.min(SOURCE_EXPANDED_MAX_HEIGHT);
                egui::ScrollArea::vertical()
                    .id_salt("highlighter-action-source-scroll")
                    .max_height(visible)
                    .auto_shrink([false, true])
                    .show(ui, |ui| {
                        ui.add(
                            Label::new(RichText::new(text).font(font.clone()).color(palette.ink_2))
                                .selectable(true)
                                .wrap_mode(TextWrapMode::Wrap),
                        );
                    });
            } else {
                let height = galley.size().y.min(collapsed_height).max(row_height);
                let (rect, _) =
                    ui.allocate_exact_size(Vec2::new(wrap_width, height), Sense::hover());
                let mut child = ui.new_child(
                    UiBuilder::new()
                        .max_rect(rect)
                        .layout(Layout::top_down(Align::Min)),
                );
                child.set_clip_rect(rect.intersect(ui.clip_rect()));
                child.add(
                    Label::new(RichText::new(text).font(font).color(palette.ink_2))
                        .selectable(true)
                        .wrap_mode(TextWrapMode::Wrap),
                );
                if long {
                    // A quiet rule marks that the quote continues below.
                    ui.painter().hline(
                        rect.x_range(),
                        rect.bottom() - 0.5,
                        Stroke::new(1.0_f32, palette.line),
                    );
                }
            }
        });
}

fn error_banner(ui: &mut Ui, error: &str, ctx: &mut ActionCtx<'_>, intent: &mut ActionIntent) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let message = if error.trim().is_empty() {
        pick(lang, "请求失败", "The request failed")
    } else {
        error.trim()
    };
    Frame::new()
        .fill(blend(palette.surface, palette.danger, 0.08))
        .stroke(Stroke::new(1.0_f32, palette.danger))
        .corner_radius(CornerRadius::same(palette.radius))
        .inner_margin(Margin::symmetric(12, 10))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                let _ = ctx.icons.show(ui, Icon::Info, palette.danger, 15.0);
                ui.vertical(|ui| {
                    ui.label(
                        RichText::new(pick(lang, "请求失败", "Request failed"))
                            .size(12.0)
                            .strong()
                            .color(palette.danger),
                    );
                    ui.add(
                        Label::new(RichText::new(message).size(12.0).color(palette.ink_2))
                            .wrap_mode(TextWrapMode::Wrap),
                    );
                });
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if mini_button(ui, palette, pick(lang, "打开设置", "Open settings"), true) {
                        offer(intent, ActionIntent::OpenSettings);
                    }
                });
            });
        });
}

fn draw_turns(
    ui: &mut Ui,
    payload: &ActionPayload,
    state: &mut ActionState,
    ctx: &mut ActionCtx<'_>,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let stream_id = payload.stream_id.as_str();
    let translating = payload.action.id.eq_ignore_ascii_case("translate");
    let last = state.turns.len().saturating_sub(1);
    for (index, turn) in state.turns.iter().enumerate() {
        if index > 0 {
            ui.add_space(10.0);
        }
        match turn.role {
            TurnRole::User => {
                if !turn.text.trim().is_empty() {
                    user_turn(ui, palette, turn);
                }
            }
            TurnRole::Assistant => {
                assistant_turn(
                    ui,
                    palette,
                    lang,
                    turn,
                    stream_id,
                    index,
                    index == last,
                    translating,
                );
            }
        }
    }
}

fn user_turn(ui: &mut Ui, palette: &Palette, turn: &ActionTurn) {
    let max_width = (ui.available_width() * 0.82).max(140.0);
    ui.with_layout(Layout::right_to_left(Align::Min), |ui| {
        Frame::new()
            .fill(palette.surface_2)
            .stroke(Stroke::new(1.0_f32, palette.line))
            .corner_radius(CornerRadius::same(palette.radius_lg))
            .inner_margin(Margin::symmetric(12, 8))
            .show(ui, |ui| {
                ui.set_max_width((max_width - 24.0).max(80.0));
                ui.add(
                    Label::new(
                        RichText::new(turn.text.trim())
                            .size(13.0)
                            .color(palette.ink),
                    )
                    .selectable(true)
                    .wrap_mode(TextWrapMode::Wrap),
                );
            });
    });
}

#[allow(clippy::too_many_arguments)]
fn assistant_turn(
    ui: &mut Ui,
    palette: &Palette,
    lang: Language,
    turn: &ActionTurn,
    stream_id: &str,
    index: usize,
    is_last: bool,
    translating: bool,
) {
    if !turn.reasoning.trim().is_empty() {
        reasoning_block(ui, palette, lang, turn, stream_id, index);
        ui.add_space(6.0);
    }
    let streaming = turn.status == TurnStatus::Streaming && is_last;
    if turn.text.is_empty() {
        if streaming {
            thinking_row(ui, palette, lang, translating);
        } else if turn.status != TurnStatus::Failed {
            ui.label(
                RichText::new(pick(lang, "（无内容）", "(no content)"))
                    .size(12.0)
                    .color(palette.faint),
            );
        }
    } else {
        let mut text = turn.text.clone();
        if streaming {
            text.push('▍');
        }
        ui.add(
            Label::new(RichText::new(text).size(13.5).color(palette.ink))
                .selectable(true)
                .wrap_mode(TextWrapMode::Wrap),
        );
    }
    let note = match turn.status {
        TurnStatus::Stopped => Some((t(lang, "action.turn.stopped"), palette.muted)),
        TurnStatus::Failed => Some((pick(lang, "生成失败", "Generation failed"), palette.danger)),
        _ => None,
    };
    if let Some((note, color)) = note {
        ui.add_space(3.0);
        ui.label(RichText::new(note).size(11.0).color(color));
    }
}

fn reasoning_block(
    ui: &mut Ui,
    palette: &Palette,
    lang: Language,
    turn: &ActionTurn,
    stream_id: &str,
    index: usize,
) {
    egui::CollapsingHeader::new(
        RichText::new(t(lang, "action.reasoning.title"))
            .size(11.5)
            .color(palette.muted),
    )
    .id_salt(("highlighter-action-reasoning", stream_id, index))
    .default_open(false)
    .show_background(false)
    .show(ui, |ui| {
        Frame::new()
            .fill(palette.surface_2)
            .stroke(Stroke::new(1.0_f32, palette.line))
            .corner_radius(CornerRadius::same(palette.radius))
            .inner_margin(Margin::symmetric(10, 8))
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                egui::ScrollArea::vertical()
                    .id_salt(("highlighter-action-reasoning-scroll", stream_id, index))
                    .max_height(REASONING_MAX_HEIGHT)
                    .auto_shrink([false, true])
                    .show(ui, |ui| {
                        ui.add(
                            Label::new(
                                RichText::new(turn.reasoning.trim())
                                    .size(12.0)
                                    .color(palette.ink_2),
                            )
                            .selectable(true)
                            .wrap_mode(TextWrapMode::Wrap),
                        );
                    });
            });
    });
}

fn thinking_row(ui: &mut Ui, palette: &Palette, lang: Language, translating: bool) {
    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 7.0;
        ui.add(egui::Spinner::new().size(13.0).color(palette.primary_text));
        ui.label(
            RichText::new(if translating {
                t(lang, "action.loading.translating")
            } else {
                t(lang, "action.loading.thinking")
            })
            .size(12.0)
            .color(palette.muted),
        );
    });
}

fn empty_state(ui: &mut Ui, payload: &ActionPayload, state: &ActionState, ctx: &mut ActionCtx<'_>) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    ui.add_space(26.0);
    ui.vertical_centered(|ui| {
        let _ = ctx
            .icons
            .show(ui, payload.action_icon(), palette.faint, 28.0);
        ui.add_space(8.0);
        ui.label(
            RichText::new(pick(lang, "还没有回答", "No answer yet"))
                .font(display_or_default(ui.ctx(), 15.0))
                .color(palette.ink),
        );
        ui.add_space(4.0);
        let body = if state.follow_up_enabled {
            if state.follow_up_label.trim().is_empty() {
                t(lang, "action.composer.placeholder").to_owned()
            } else {
                state.follow_up_label.clone()
            }
        } else {
            t(lang, "action.composer.reason.unavailable").to_owned()
        };
        ui.add(
            Label::new(RichText::new(body).size(12.0).color(palette.muted))
                .wrap_mode(TextWrapMode::Wrap),
        );
    });
    ui.add_space(26.0);
}

fn composer(
    ui: &mut Ui,
    payload: &ActionPayload,
    state: &mut ActionState,
    ctx: &mut ActionCtx<'_>,
    now: f64,
    intent: &mut ActionIntent,
) {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let width = ui.available_width();
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, COMPOSER_HEIGHT), Sense::hover());
    if rect.width() <= 2.0 || rect.height() <= 2.0 {
        return;
    }
    ui.painter()
        .rect_filled(rect, CornerRadius::same(0), palette.surface);
    ui.painter().hline(
        rect.x_range(),
        rect.top() + 0.5,
        Stroke::new(1.0_f32, palette.line),
    );

    let available = rect.width();
    let column = available.min(MAX_WINDOW_WIDTH);
    let side = ((available - column) * 0.5).max(0.0);
    let left = rect.left() + side + COLUMN_PAD;
    let right = rect.right() - side - COLUMN_PAD;
    let input_width = (right - left - SEND_BUTTON_WIDTH - 10.0).max(120.0);
    let input_rect = Rect::from_min_size(
        egui::pos2(left, rect.top() + 10.0),
        Vec2::new(input_width, COMPOSER_INPUT_HEIGHT),
    );
    let send_rect = Rect::from_min_size(
        egui::pos2(
            input_rect.right() + 10.0,
            input_rect.top() + (COMPOSER_INPUT_HEIGHT - SEND_BUTTON_HEIGHT) / 2.0,
        ),
        Vec2::new(SEND_BUTTON_WIDTH, SEND_BUTTON_HEIGHT),
    );

    let enabled = state.follow_up_enabled;
    let composer_id = egui::Id::new(COMPOSER_ID);
    let focused = ui.memory(|memory| memory.has_focus(composer_id));
    let border = if focused {
        palette.primary_text
    } else {
        palette.line_2
    };
    ui.painter().rect(
        input_rect,
        CornerRadius::same(palette.radius),
        palette.surface_3,
        Stroke::new(1.0_f32, border),
        StrokeKind::Inside,
    );

    // Consume Ctrl+Enter before the text editor sees the key, so the editor
    // inserts a newline for Enter but never for the send shortcut.
    let send_pressed = take_send_shortcut(ui);

    let inner = input_rect.shrink2(Vec2::new(8.0, 5.0));
    let mut input_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(inner)
            .layout(Layout::top_down(Align::Min)),
    );
    input_ui.spacing_mut().item_spacing = Vec2::ZERO;
    let hint = if enabled {
        if state.follow_up_label.trim().is_empty() {
            t(lang, "action.composer.placeholder")
        } else {
            state.follow_up_label.as_str()
        }
    } else {
        t(lang, "action.composer.reason.unavailable")
    };
    egui::ScrollArea::vertical()
        .id_salt("highlighter-action-composer-scroll")
        .max_height(inner.height())
        .auto_shrink([false, false])
        .show(&mut input_ui, |ui| {
            let edit = egui::TextEdit::multiline(&mut state.composer)
                .id(composer_id)
                .frame(false)
                .margin(Margin::same(0))
                .desired_width(ui.available_width())
                .desired_rows(2)
                .char_limit(MAX_COMPOSER_CHARS)
                .font(FontId::new(13.0, FontFamily::Proportional))
                .text_color(if enabled { palette.ink } else { palette.faint })
                .hint_text(RichText::new(hint).size(13.0).color(palette.faint))
                .interactive(enabled);
            let _ = ui.add(edit);
        });
    state.clamp_composer();

    let busy = state.busy;
    let label = if busy {
        t(lang, "action.composer.stop")
    } else {
        t(lang, "action.composer.send")
    };
    let button_enabled = busy || enabled;
    if paint_send_button(ui, send_rect, palette, label, busy, button_enabled) {
        if busy {
            offer(intent, ActionIntent::Stop);
        } else if enabled {
            if let Some(question) = state.question() {
                offer(intent, ActionIntent::Ask(question));
            }
        }
    }
    if send_pressed && intent == &ActionIntent::None && !busy && enabled {
        if let Some(question) = state.question() {
            offer(intent, ActionIntent::Ask(question));
        }
    }

    let hint_rect = Rect::from_min_max(
        egui::pos2(left, input_rect.bottom() + 6.0),
        egui::pos2(right, rect.bottom() - 8.0),
    );
    if hint_rect.height() <= 8.0 {
        return;
    }
    let mut hint_ui = ui.new_child(
        UiBuilder::new()
            .max_rect(hint_rect)
            .layout(Layout::left_to_right(Align::Center)),
    );
    hint_ui.spacing_mut().item_spacing.x = 8.0;
    if state.busy {
        hint_ui.label(
            RichText::new(pick(lang, "生成中…", "Generating…"))
                .size(11.0)
                .color(palette.primary_text),
        );
    } else {
        let count = state.composer.chars().count();
        let counter_color = if count >= MAX_COMPOSER_CHARS {
            palette.danger
        } else {
            palette.faint
        };
        hint_ui.label(
            RichText::new(format!("{count}/{MAX_COMPOSER_CHARS}"))
                .font(FontId::new(10.5, FontFamily::Monospace))
                .color(counter_color),
        );
        if enabled {
            widgets::keycap(&mut hint_ui, palette, "Ctrl + Enter");
        } else {
            hint_ui.add(
                Label::new(
                    RichText::new(t(lang, "action.composer.reason.unavailable"))
                        .size(10.5)
                        .color(palette.warn),
                )
                .truncate(),
            );
        }
    }
    let can_copy = !payload.text.trim().is_empty()
        || state
            .turns
            .iter()
            .any(|turn| turn.is_assistant() && !turn.text.trim().is_empty());
    let can_retry = !state.busy
        && state.turns.last().is_some_and(|turn| {
            turn.is_assistant() && turn.status == TurnStatus::Done && !turn.text.trim().is_empty()
        });
    hint_ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
        if state.copied_visible(now) {
            widgets::pill(ui, palette, t(lang, "action.composer.copied"), PillTone::Ok);
        }
        if mini_button(ui, palette, t(lang, "action.composer.copy"), can_copy) {
            state.mark_copied(now);
            offer(intent, ActionIntent::CopyAll);
        }
        if mini_button(
            ui,
            palette,
            t(lang, "action.composer.regenerate"),
            can_retry,
        ) {
            offer(intent, ActionIntent::Retry);
        }
    });
}

fn paint_send_button(
    ui: &mut Ui,
    rect: Rect,
    palette: &Palette,
    label: &str,
    busy: bool,
    enabled: bool,
) -> bool {
    let response = ui.interact(
        rect,
        ui.id().with("highlighter-action-send"),
        if enabled {
            Sense::click()
        } else {
            Sense::hover()
        },
    );
    let (fill, stroke, text) = if !enabled {
        (palette.surface_2, palette.line, palette.faint)
    } else if busy {
        (palette.surface, palette.danger, palette.danger)
    } else {
        (palette.primary, palette.primary, palette.on_primary)
    };
    ui.painter().rect(
        rect,
        CornerRadius::same(palette.radius_sm),
        fill,
        Stroke::new(1.0_f32, stroke),
        StrokeKind::Inside,
    );
    if enabled && response.hovered() {
        let ring = if busy {
            blend(palette.danger, palette.surface, 0.35)
        } else {
            palette.on_primary
        };
        ui.painter().rect_stroke(
            rect.shrink(2.0),
            CornerRadius::same(palette.radius_sm),
            Stroke::new(1.0_f32, ring),
            StrokeKind::Inside,
        );
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    if response.has_focus() {
        ui.painter().rect_stroke(
            rect,
            CornerRadius::same(palette.radius_sm),
            Stroke::new(1.0_f32, palette.primary_text),
            StrokeKind::Inside,
        );
    }
    let galley = ui.painter().layout_no_wrap(
        label.to_owned(),
        FontId::new(13.0, FontFamily::Proportional),
        text,
    );
    ui.painter()
        .galley(rect.center() - galley.size() / 2.0, galley, text);
    response.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, enabled, label));
    let keyboard = enabled
        && response.has_focus()
        && ui.input(|input| {
            input.key_pressed(egui::Key::Space)
                || (input.key_pressed(egui::Key::Enter)
                    && !input.modifiers.ctrl
                    && !input.modifiers.command)
        });
    enabled && (response.clicked() || keyboard)
}

// ---------------------------------------------------------------------------
// Small widgets
// ---------------------------------------------------------------------------

fn mini_button(ui: &mut Ui, palette: &Palette, label: &str, enabled: bool) -> bool {
    let color = if enabled {
        palette.muted
    } else {
        palette.faint
    };
    let galley = ui.painter().layout_no_wrap(
        label.to_owned(),
        FontId::new(11.5, FontFamily::Proportional),
        color,
    );
    let size = Vec2::new(galley.size().x + 14.0, 22.0);
    let (rect, response) = ui.allocate_exact_size(
        size,
        if enabled {
            Sense::click()
        } else {
            Sense::hover()
        },
    );
    if enabled && (response.hovered() || response.has_focus()) {
        ui.painter().rect_filled(
            rect,
            CornerRadius::same(palette.radius_sm),
            palette.surface_2,
        );
    }
    if response.has_focus() {
        ui.painter().rect_stroke(
            rect,
            CornerRadius::same(palette.radius_sm),
            Stroke::new(1.0_f32, palette.primary_text),
            StrokeKind::Inside,
        );
    }
    ui.painter()
        .galley(rect.center() - galley.size() / 2.0, galley, color);
    if enabled && response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    response.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, enabled, label));
    let keyboard = enabled
        && response.has_focus()
        && ui.input(|input| {
            input.key_pressed(egui::Key::Space)
                || (input.key_pressed(egui::Key::Enter)
                    && !input.modifiers.ctrl
                    && !input.modifiers.command)
        });
    enabled && (response.clicked() || keyboard)
}

fn close_button(ui: &mut Ui, ctx: &mut ActionCtx<'_>) -> bool {
    let tooltip = t(ctx.lang, "recognition.header.close");
    icon_button(ui, ctx, Icon::Close, tooltip, false)
}

fn pin_button(ui: &mut Ui, ctx: &mut ActionCtx<'_>, pinned: bool) -> bool {
    let tooltip = if pinned {
        t(ctx.lang, "action.pin.unpin")
    } else {
        t(ctx.lang, "action.pin.pin")
    };
    icon_button(ui, ctx, Icon::Pin, tooltip, pinned)
}

fn icon_button(
    ui: &mut Ui,
    ctx: &mut ActionCtx<'_>,
    icon: Icon,
    tooltip: &str,
    active: bool,
) -> bool {
    let palette = ctx.palette;
    let (rect, response) = ui.allocate_exact_size(Vec2::splat(30.0), Sense::click());
    if active {
        ui.painter().rect_filled(
            rect,
            CornerRadius::same(palette.radius_sm),
            palette.primary_soft,
        );
        ui.painter().rect_stroke(
            rect,
            CornerRadius::same(palette.radius_sm),
            Stroke::new(1.0_f32, palette.primary),
            StrokeKind::Inside,
        );
    } else if response.hovered() || response.has_focus() {
        ui.painter().rect_filled(
            rect,
            CornerRadius::same(palette.radius_sm),
            palette.surface_2,
        );
    }
    if response.has_focus() {
        ui.painter().rect_stroke(
            rect,
            CornerRadius::same(palette.radius_sm),
            Stroke::new(1.0_f32, palette.primary_text),
            StrokeKind::Inside,
        );
    }
    let color = if active {
        palette.primary_text
    } else {
        palette.muted
    };
    let mut child = ui.new_child(
        UiBuilder::new()
            .max_rect(Rect::from_center_size(rect.center(), Vec2::splat(14.0)))
            .layout(Layout::centered_and_justified(egui::Direction::LeftToRight)),
    );
    let _ = ctx.icons.show(&mut child, icon, color, 14.0);
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    let enabled = ui.is_enabled();
    let response = response.on_hover_text(tooltip);
    response.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, enabled, tooltip));
    let keyboard = response.has_focus()
        && ui.input(|input| {
            input.key_pressed(egui::Key::Space)
                || (input.key_pressed(egui::Key::Enter)
                    && !input.modifiers.ctrl
                    && !input.modifiers.command)
        });
    response.clicked() || keyboard
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn offer(intent: &mut ActionIntent, next: ActionIntent) {
    if *intent == ActionIntent::None {
        *intent = next;
    }
}

fn copy_shortcut(ui: &Ui) -> bool {
    ui.input(|input| {
        input
            .events
            .iter()
            .any(|event| matches!(event, egui::Event::Copy))
            || ((input.modifiers.command || input.modifiers.ctrl)
                && input.key_pressed(egui::Key::C))
    })
}

/// Consume Ctrl+Enter so the multiline editor never inserts a newline for the
/// send shortcut. Plain Enter keeps editing the draft.
fn take_send_shortcut(ui: &Ui) -> bool {
    let pressed = ui.input(|input| {
        (input.modifiers.ctrl || input.modifiers.command)
            && !input.modifiers.alt
            && !input.modifiers.shift
            && input.key_pressed(egui::Key::Enter)
    });
    if pressed {
        ui.input_mut(|input| {
            input.events.retain(|event| {
                !matches!(
                    event,
                    egui::Event::Key {
                        key: egui::Key::Enter,
                        pressed: true,
                        ..
                    }
                )
            });
        });
    }
    pressed
}

/// Display copy normally uses the semibold face installed by [`crate::fonts`].
/// A host that renders before installing fonts still gets a proportional
/// fallback instead of egui panicking over an unbound font family.
fn display_or_default(ctx: &egui::Context, size: f32) -> FontId {
    let installed = ctx.fonts(|fonts| {
        fonts.families().iter().any(
            |family| matches!(family, egui::FontFamily::Name(name) if name.as_ref() == "display"),
        )
    });
    if installed {
        display_font(size)
    } else {
        FontId::new(size, FontFamily::Proportional)
    }
}

fn append_bounded(target: &mut String, chunk: &str, maximum: usize) {
    let current = target.chars().count();
    if current >= maximum {
        return;
    }
    let room = maximum - current;
    let take = chunk.chars().count().min(room);
    target.extend(chunk.chars().take(take));
}

fn truncate_chars(value: &str, maximum: usize) -> String {
    if value.chars().count() <= maximum {
        value.to_owned()
    } else {
        value.chars().take(maximum).collect()
    }
}
