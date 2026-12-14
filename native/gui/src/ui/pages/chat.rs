//! AI 对话 (AI chat): the message stream ported from `config/routes/chat.js`.
//!
//! The conversation lives in [`ChatState`] for the lifetime of the window. A
//! send records the user turn immediately and calls `ai.complete`; the reply is
//! polled on later frames so an AI request never blocks the egui loop. Failures
//! become an assistant error bubble instead of losing the turn.

use std::time::Duration;

use egui::{
    CornerRadius, FontFamily, FontId, Frame, Id, Key, Label, Margin, Modifiers, Rect, RichText,
    Sense, Stroke, TextEdit, TextWrapMode, Ui, Vec2,
};
use serde_json::{json, Value};

use crate::bridge::Reply;
use crate::data::Workspace;
use crate::i18n::{pick, t, Language};
use crate::icons::Icon;
use crate::theme::{blend, Palette};
use crate::ui::widgets::{self, ButtonKind};
use crate::ui::{PageCtx, Route};

/// The WebView card is `calc(100dvh - 100px)` tall; the native page removes the
/// titlebar, page padding and header from the viewport instead of hardcoding it.
const CHAT_VIEWPORT_INSET: f32 = 210.0;
const MIN_CHAT_HEIGHT: f32 = 300.0;
/// Status row + input row + their padding. The message stream takes the rest.
const INPUT_AREA_HEIGHT: f32 = 102.0;
const INPUT_MAX_HEIGHT: f32 = 52.0;
const POLL_INTERVAL: Duration = Duration::from_millis(50);
/// The bubble never spans the whole card width, like `.message{max-width:78%}`.
const BUBBLE_MAX_RATIO: f32 = 0.78;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChatRole {
    User,
    Assistant,
}

impl ChatRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Assistant => "assistant",
        }
    }
}

#[derive(Clone, Debug)]
pub struct ChatMessage {
    pub role: ChatRole,
    pub content: String,
    /// Failed turns are still assistant messages, but are painted in the danger
    /// tone so a request error is not mistaken for a model answer.
    pub error: bool,
}

impl ChatMessage {
    fn user(content: String) -> Self {
        Self {
            role: ChatRole::User,
            content,
            error: false,
        }
    }

    fn assistant(content: String) -> Self {
        Self {
            role: ChatRole::Assistant,
            content,
            error: false,
        }
    }

    fn assistant_error(content: String) -> Self {
        Self {
            role: ChatRole::Assistant,
            content,
            error: true,
        }
    }
}

#[derive(Default)]
pub struct ChatState {
    pub input: String,
    pub messages: Vec<ChatMessage>,
    /// Request id of the in-flight `ai.complete` call.
    pending: Option<u64>,
}

impl ChatState {
    pub fn is_pending(&self) -> bool {
        self.pending.is_some()
    }
}

pub fn render(ui: &mut Ui, _data: &Workspace, state: &mut ChatState, ctx: &mut PageCtx) {
    poll_pending(ui, state, ctx);
    // Consume Ctrl/Cmd+Enter before the TextEdit sees it, otherwise the editor
    // inserts a newline and the shortcut never reaches the page.
    let shortcut_send = ui.input_mut(|input| {
        input.consume_key(Modifiers::CTRL, Key::Enter)
            || input.consume_key(Modifiers::COMMAND, Key::Enter)
    });

    let lang = ctx.lang;
    let palette = ctx.palette;
    widgets::page_header(
        ui,
        palette,
        Route::Chat.title(lang),
        Route::Chat.description(lang),
        |_ui| {},
    );

    let card_height = (ui.ctx().screen_rect().height() - CHAT_VIEWPORT_INSET).max(MIN_CHAT_HEIGHT);
    let messages_height = (card_height - INPUT_AREA_HEIGHT - 1.0).max(160.0);
    let mut send_clicked = false;

    widgets::card(ui, palette, |ui| {
        // The shared page shell wraps pages in a one-row horizontal layout, so
        // the page's own remaining height is zero. Give the card an explicit
        // height instead, otherwise the message stream collapses to its
        // minimum scrolled height.
        ui.spacing_mut().item_spacing.y = 0.0;
        ui.set_height(card_height);
        egui::ScrollArea::vertical()
            .id_salt("chat-messages")
            .auto_shrink([false, false])
            .stick_to_bottom(true)
            .max_height(messages_height)
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                message_list(ui, palette, state, ctx.icons, lang);
            });

        let width = ui.available_width();
        let (rect, _) = ui.allocate_exact_size(Vec2::new(width, 1.0), Sense::hover());
        ui.painter().hline(
            rect.x_range(),
            rect.center().y,
            Stroke::new(1.0_f32, palette.line),
        );

        send_clicked = input_area(ui, palette, state, lang);
    });

    if shortcut_send || send_clicked {
        send(state, ctx);
        ui.ctx()
            .memory_mut(|memory| memory.request_focus(input_id()));
        ui.ctx().request_repaint();
    }
    if state.is_pending() {
        ui.ctx().request_repaint_after(POLL_INTERVAL);
    }
}

fn message_list(
    ui: &mut Ui,
    palette: &Palette,
    state: &ChatState,
    icons: &mut crate::icons::IconCache,
    lang: Language,
) {
    ui.add_space(18.0);
    if state.messages.is_empty() {
        widgets::empty_state(
            ui,
            palette,
            icons,
            Icon::Message,
            pick(lang, "还没有消息", "No messages yet"),
            t(lang, "config.chat.empty"),
        );
        return;
    }
    for message in &state.messages {
        bubble(ui, palette, message);
        ui.add_space(10.0);
    }
    ui.add_space(8.0);
}

fn bubble(ui: &mut Ui, palette: &Palette, message: &ChatMessage) {
    let user = message.role == ChatRole::User;
    let (fill, stroke, text_color) = if user {
        (palette.primary, palette.primary, palette.on_primary)
    } else if message.error {
        (
            blend(palette.danger, palette.surface, 0.10),
            palette.danger,
            palette.danger,
        )
    } else {
        (palette.surface_2, palette.line, palette.ink)
    };

    // Measure first, then allocate: measuring makes the bubble hug its text
    // instead of stretching to the 78% cap, and keeps right-aligned user turns
    // right-aligned without relying on a right-to-left child layout.
    let font = FontId::new(13.5, FontFamily::Proportional);
    let max_text_width = (ui.available_width() * BUBBLE_MAX_RATIO - 28.0).max(80.0);
    let galley = ui
        .painter()
        .layout(message.content.clone(), font, text_color, max_text_width);
    let bubble_size = galley.size() + Vec2::new(28.0, 22.0);
    let (row_rect, _) = ui.allocate_exact_size(
        Vec2::new(ui.available_width(), bubble_size.y),
        Sense::hover(),
    );
    let bubble_rect = if user {
        Rect::from_min_size(
            egui::pos2(row_rect.right() - bubble_size.x, row_rect.top()),
            bubble_size,
        )
    } else {
        Rect::from_min_size(row_rect.left_top(), bubble_size)
    };
    ui.painter().rect(
        bubble_rect,
        CornerRadius::same(palette.radius),
        fill,
        Stroke::new(1.0_f32, stroke),
        egui::StrokeKind::Inside,
    );
    let inner = bubble_rect.shrink2(Vec2::new(14.0, 11.0));
    ui.put(
        inner,
        Label::new(RichText::new(&message.content).size(13.5).color(text_color))
            .wrap_mode(TextWrapMode::Wrap)
            .selectable(true),
    );
}

fn input_area(ui: &mut Ui, palette: &Palette, state: &mut ChatState, lang: Language) -> bool {
    let mut send_clicked = false;
    Frame::new()
        .inner_margin(Margin::symmetric(12, 10))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            let width = ui.available_width();
            ui.horizontal(|ui| {
                if state.is_pending() {
                    ui.label(
                        RichText::new(t(lang, "config.chat.waiting"))
                            .size(12.0)
                            .color(palette.muted),
                    );
                } else {
                    ui.label(
                        RichText::new(pick(lang, "Ctrl+Enter 发送", "Ctrl+Enter to send"))
                            .size(11.5)
                            .color(palette.faint),
                    );
                }
            });
            ui.add_space(6.0);
            ui.horizontal(|ui| {
                let button_width = 72.0;
                let edit_width = (width - button_width - 8.0).max(120.0);
                Frame::new()
                    .fill(palette.surface_3)
                    .stroke(Stroke::new(1.0_f32, palette.line_2))
                    .corner_radius(CornerRadius::same(palette.radius_sm))
                    .inner_margin(Margin::symmetric(8, 4))
                    .show(ui, |ui| {
                        ui.set_width(edit_width);
                        egui::ScrollArea::vertical()
                            .id_salt("chat-input-scroll")
                            .auto_shrink([false, false])
                            .max_height(INPUT_MAX_HEIGHT)
                            .show(ui, |ui| {
                                ui.set_width(ui.available_width());
                                ui.add(
                                    TextEdit::multiline(&mut state.input)
                                        .id(input_id())
                                        .frame(false)
                                        .hint_text(
                                            RichText::new(t(lang, "config.chat.input-placeholder"))
                                                .size(12.5)
                                                .color(palette.faint),
                                        )
                                        .text_color(palette.ink)
                                        .font(FontId::new(13.5, FontFamily::Proportional))
                                        .desired_width(ui.available_width())
                                        .desired_rows(2)
                                        .margin(Margin::ZERO),
                                );
                            });
                    });
                ui.add_space(8.0);
                let enabled = !state.is_pending() && !state.input.trim().is_empty();
                send_clicked = ui
                    .add_enabled_ui(enabled, |ui| {
                        widgets::button(
                            ui,
                            palette,
                            t(lang, "config.chat.send"),
                            ButtonKind::Primary,
                        )
                    })
                    .inner
                    .clicked();
            });
        });
    send_clicked
}

fn input_id() -> Id {
    Id::new("chat-input")
}

fn send(state: &mut ChatState, ctx: &mut PageCtx) {
    let content = state.input.trim().to_owned();
    if content.is_empty() || state.pending.is_some() {
        return;
    }
    state.messages.push(ChatMessage::user(content));
    state.input.clear();
    let messages: Vec<Value> = state
        .messages
        .iter()
        .map(|message| {
            json!({
                "role": message.role.as_str(),
                "content": message.content,
            })
        })
        .collect();
    let request = ctx.bridge.call(
        "ai.complete",
        json!({ "messages": messages, "options": {} }),
    );
    state.pending = Some(request);
}

fn poll_pending(ui: &mut Ui, state: &mut ChatState, ctx: &mut PageCtx) {
    let Some(request) = state.pending else {
        return;
    };
    match ctx.bridge.take(request) {
        Some(Reply::Ok(value)) => {
            state.pending = None;
            let content = reply_text(&value);
            if content.trim().is_empty() {
                state.messages.push(ChatMessage::assistant_error(
                    pick(
                        ctx.lang,
                        "模型返回了空回复。",
                        "The model returned an empty reply.",
                    )
                    .to_owned(),
                ));
            } else {
                state.messages.push(ChatMessage::assistant(content));
            }
        }
        Some(Reply::Err(message)) => {
            state.pending = None;
            state.messages.push(ChatMessage::assistant_error(
                t(ctx.lang, "config.chat.request-failed").replace("{message}", &message),
            ));
        }
        None => ui.ctx().request_repaint_after(POLL_INTERVAL),
    }
}

/// `ai.complete` returns the assistant text; tolerate a `content`/`text` object
/// if the main process ever wraps the reply.
fn reply_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => String::new(),
        Value::Object(map) => map
            .get("content")
            .or_else(|| map.get("text"))
            .or_else(|| map.get("message"))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| value.to_string()),
        other => other.to_string(),
    }
}
