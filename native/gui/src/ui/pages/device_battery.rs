//! 设备电量 (Device battery) page.
//!
//! Ports `config/routes/device-battery.js`: a header with a manual refresh
//! action, the snapshot timestamp and feedback line, summary tiles, one card
//! per external device, the PC battery reading and the support note.
//!
//! The Electron main process owns the battery helper. This page only talks to
//! it through the loopback bridge (`device-battery.snapshot` and
//! `device-battery.refresh`), polls the snapshot every three seconds while it
//! is visible and renders the JSON loosely: a missing or malformed field must
//! never panic or blank the whole page.

use std::time::{Duration, Instant};

use chrono::{Local, TimeZone};
use egui::{
    Align, Color32, CornerRadius, Label, Layout, Rect, RichText, Sense, Stroke, StrokeKind,
    TextWrapMode, Ui, UiBuilder, Vec2, WidgetInfo, WidgetType,
};
use serde_json::{json, Value};

use crate::bridge::{Bridge, Reply};
use crate::data::Workspace;
use crate::i18n::{pick, t, Language};
use crate::icons::{Icon, IconCache};
use crate::theme::{display_font, Palette};
use crate::ui::widgets::{self, ButtonKind, PillTone};
use crate::ui::{PageCtx, Route};

/// How often the page requests a fresh snapshot while it is on screen.
pub const POLL_INTERVAL: Duration = Duration::from_secs(3);
/// The protocol caps a snapshot at 128 devices; the page enforces the same cap
/// so a hostile or buggy payload cannot build a huge UI.
pub const MAX_DEVICES: usize = 128;

const CARD_PAD_X: f32 = 16.0;
const GRID_GAP: f32 = 12.0;
const STATS_TILE_HEIGHT: f32 = 76.0;
const POLL_REPAINT: Duration = Duration::from_millis(50);

// ---------------------------------------------------------------------------
// Parsed snapshot model
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SnapshotStatus {
    #[default]
    Loading,
    Ready,
    Partial,
    Unavailable,
    Paused,
    Unknown,
}

impl SnapshotStatus {
    fn from_json(value: &Value) -> Self {
        match value.get("status").and_then(Value::as_str) {
            Some("loading") => Self::Loading,
            Some("ready") => Self::Ready,
            Some("partial") => Self::Partial,
            Some("unavailable") => Self::Unavailable,
            Some("paused") => Self::Paused,
            Some(_) => Self::Unknown,
            // A snapshot without an explicit status is still a successful read
            // when it carries the device array.
            None if value.get("devices").is_some() => Self::Ready,
            None => Self::Unknown,
        }
    }

    fn is_loading(self) -> bool {
        matches!(self, Self::Loading | Self::Unknown)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum DeviceKind {
    Mouse,
    Keyboard,
    Headphones,
    Earbuds,
    Controller,
    Pen,
    Speaker,
    #[default]
    Other,
    Phone,
}

impl DeviceKind {
    fn parse(value: Option<&str>) -> Self {
        match value.unwrap_or_default().to_ascii_lowercase().as_str() {
            "mouse" => Self::Mouse,
            "keyboard" => Self::Keyboard,
            "headphones" => Self::Headphones,
            "earbuds" => Self::Earbuds,
            "controller" => Self::Controller,
            "pen" => Self::Pen,
            "speaker" => Self::Speaker,
            "phone" => Self::Phone,
            _ => Self::Other,
        }
    }

    fn label_key(self) -> &'static str {
        match self {
            Self::Mouse => "config.device-battery.kind.mouse",
            Self::Keyboard => "config.device-battery.kind.keyboard",
            Self::Headphones => "config.device-battery.kind.headphones",
            Self::Earbuds => "config.device-battery.kind.earbuds",
            Self::Controller => "config.device-battery.kind.controller",
            Self::Pen => "config.device-battery.kind.pen",
            Self::Speaker => "config.device-battery.kind.speaker",
            Self::Other => "config.device-battery.kind.other",
            Self::Phone => "config.device-battery.kind.phone",
        }
    }

    fn icon(self) -> Icon {
        match self {
            Self::Mouse => Icon::Mouse,
            Self::Keyboard => Icon::Keyboard,
            Self::Headphones => Icon::Headphones,
            Self::Earbuds => Icon::Earbuds,
            Self::Controller => Icon::Controller,
            Self::Pen => Icon::Draw,
            Self::Speaker => Icon::Components,
            Self::Phone => Icon::Phone,
            Self::Other => Icon::Battery,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum DeviceSource {
    #[default]
    Unknown,
    Bluetooth,
    Gatt,
    Logitech,
    Razer,
    Steelseries,
    Hyperx,
    Sony,
    Apple,
    Gaming,
    Hid,
    PhoneLink,
}

impl DeviceSource {
    fn parse(value: Option<&str>) -> Self {
        match value.unwrap_or_default().to_ascii_lowercase().as_str() {
            "bluetooth" => Self::Bluetooth,
            "gatt" => Self::Gatt,
            "logitech" => Self::Logitech,
            "razer" => Self::Razer,
            "steelseries" => Self::Steelseries,
            "hyperx" => Self::Hyperx,
            "sony" => Self::Sony,
            "apple" => Self::Apple,
            "gaming" => Self::Gaming,
            "hid" => Self::Hid,
            "phone-link" => Self::PhoneLink,
            _ => Self::Unknown,
        }
    }

    fn label_key(self) -> &'static str {
        match self {
            Self::Bluetooth => "config.device-battery.source.bluetooth",
            Self::Gatt => "config.device-battery.source.gatt",
            Self::Logitech => "config.device-battery.source.logitech",
            Self::Razer => "config.device-battery.source.razer",
            Self::Steelseries => "config.device-battery.source.steelseries",
            Self::Hyperx => "config.device-battery.source.hyperx",
            Self::Sony => "config.device-battery.source.sony",
            Self::Apple => "config.device-battery.source.apple",
            Self::Gaming => "config.device-battery.source.gaming",
            Self::Hid => "config.device-battery.source.hid",
            Self::PhoneLink => "config.device-battery.source.phone-link",
            Self::Unknown => "config.device-battery.kind.other",
        }
    }

    fn icon(self) -> Icon {
        match self {
            Self::Bluetooth | Self::Gatt | Self::Apple | Self::Sony => Icon::Bluetooth,
            Self::Logitech | Self::Razer | Self::Steelseries | Self::Hyperx | Self::Gaming => {
                Icon::Wireless
            }
            Self::Hid => Icon::Usb,
            Self::PhoneLink => Icon::Phone,
            Self::Unknown => Icon::Usb,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PartKind {
    Left,
    Right,
    Case,
}

impl PartKind {
    fn parse(value: Option<&str>) -> Option<Self> {
        match value? {
            "left" => Some(Self::Left),
            "right" => Some(Self::Right),
            "case" => Some(Self::Case),
            _ => None,
        }
    }

    fn order(self) -> u8 {
        match self {
            Self::Left => 0,
            Self::Right => 1,
            Self::Case => 2,
        }
    }

    fn label_key(self) -> &'static str {
        match self {
            Self::Left => "config.device-battery.part.left",
            Self::Right => "config.device-battery.part.right",
            Self::Case => "config.device-battery.part.case",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BatteryPart {
    pub part: PartKind,
    pub percent: Option<u8>,
    pub charging: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SystemState {
    Ready,
    NoBattery,
    #[default]
    Unavailable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SystemBattery {
    pub state: SystemState,
    pub percent: Option<u8>,
    pub ac_online: Option<bool>,
    pub charging: Option<bool>,
}

/// One external device card. Field names mirror the protocol decoder in
/// `main/services/device-battery-protocol.js`; optional `connected` / `lastSeen`
/// aliases are accepted because they show up in some cached snapshots.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeviceCard {
    pub id: String,
    pub name: String,
    pub kind: DeviceKind,
    pub source: DeviceSource,
    pub percent: Option<u8>,
    pub charging: bool,
    pub estimated: bool,
    pub stale: bool,
    pub connected: Option<bool>,
    pub last_seen: Option<String>,
    pub parts: Vec<BatteryPart>,
}

impl DeviceCard {
    pub fn is_low(&self) -> bool {
        matches!(self.percent, Some(percent) if percent <= 15)
    }

    pub fn is_warning(&self) -> bool {
        matches!(self.percent, Some(percent) if percent > 15 && percent <= 25)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ParsedSnapshot {
    pub status: SnapshotStatus,
    pub system: Option<SystemBattery>,
    pub devices: Vec<DeviceCard>,
    pub updated_at_ms: Option<i64>,
    pub cached: bool,
    pub revision: Option<i64>,
}

/// Parse a snapshot value loosely. The bridge returns the protocol snapshot
/// directly, but a refresh result wraps it in `{ "status": ..., "snapshot": ... }`;
/// both shapes are accepted so a caller can pass either.
pub fn parse_snapshot(value: &Value) -> ParsedSnapshot {
    let value = match value.get("snapshot") {
        Some(inner) if inner.is_object() => inner,
        _ => value,
    };
    let status = SnapshotStatus::from_json(value);
    let system = value
        .get("system")
        .filter(|system| system.is_object())
        .map(parse_system);
    let mut devices: Vec<DeviceCard> = Vec::new();
    if let Some(rows) = value.get("devices").and_then(Value::as_array) {
        for (index, row) in rows.iter().take(MAX_DEVICES).enumerate() {
            if !row.is_object() {
                continue;
            }
            let card = parse_device(row, index);
            if devices.iter().any(|existing| existing.id == card.id) {
                continue;
            }
            devices.push(card);
        }
    }
    devices.sort_by(|left, right| {
        left.name
            .to_lowercase()
            .cmp(&right.name.to_lowercase())
            .then_with(|| left.id.cmp(&right.id))
    });
    ParsedSnapshot {
        status,
        system,
        devices,
        updated_at_ms: value
            .get("updatedAt")
            .or_else(|| value.get("updated_at"))
            .and_then(parse_timestamp),
        cached: bool_field(value, "cached").unwrap_or(false),
        revision: value.get("revision").and_then(parse_integer),
    }
}

fn parse_system(value: &Value) -> SystemBattery {
    let state = match value.get("state").and_then(Value::as_str) {
        Some("ready") => SystemState::Ready,
        Some("no-battery") => SystemState::NoBattery,
        _ => SystemState::Unavailable,
    };
    let ready = state == SystemState::Ready;
    SystemBattery {
        state,
        percent: if ready {
            parse_percent(value.get("percent"))
        } else {
            None
        },
        ac_online: if state == SystemState::Unavailable {
            None
        } else {
            bool_field(value, "acOnline").or_else(|| bool_field(value, "ac_online"))
        },
        charging: if ready {
            bool_field(value, "charging")
        } else {
            None
        },
    }
}

fn parse_device(row: &Value, index: usize) -> DeviceCard {
    let id = row
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(|id| id.chars().take(256).collect::<String>())
        .unwrap_or_else(|| format!("device-{index}"));
    let name = row
        .get("name")
        .and_then(Value::as_str)
        .map(sanitize_name)
        .unwrap_or_default();
    let kind = DeviceKind::parse(row.get("kind").and_then(Value::as_str));
    let source = DeviceSource::parse(row.get("source").and_then(Value::as_str));
    let percent = parse_percent(row.get("percent")).or_else(|| parse_percent(row.get("level")));
    let last_seen = row
        .get("lastSeen")
        .or_else(|| row.get("last_seen"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(|text| text.chars().take(64).collect());
    DeviceCard {
        id,
        name,
        kind,
        source,
        percent,
        charging: bool_field(row, "charging").unwrap_or(false),
        estimated: bool_field(row, "estimated").unwrap_or(false),
        stale: bool_field(row, "stale").unwrap_or(false),
        connected: bool_field(row, "connected"),
        last_seen,
        parts: row.get("parts").map(parse_parts).unwrap_or_default(),
    }
}

fn parse_parts(value: &Value) -> Vec<BatteryPart> {
    let Some(rows) = value.as_array() else {
        return Vec::new();
    };
    let mut parts: Vec<BatteryPart> = Vec::new();
    for row in rows.iter().take(6) {
        let Some(part) = PartKind::parse(row.get("part").and_then(Value::as_str)) else {
            continue;
        };
        if parts.iter().any(|existing| existing.part == part) {
            continue;
        }
        parts.push(BatteryPart {
            part,
            percent: parse_percent(row.get("percent")),
            charging: bool_field(row, "charging").unwrap_or(false),
        });
    }
    parts.sort_by_key(|part| part.part.order());
    parts
}

fn parse_percent(value: Option<&Value>) -> Option<u8> {
    let value = value?;
    if let Some(number) = value.as_i64() {
        return percent_from_i64(number);
    }
    if let Some(number) = value.as_u64() {
        return u8::try_from(number).ok().filter(|percent| *percent <= 100);
    }
    if let Some(number) = value.as_f64() {
        return if number.is_finite() && (0.0..=100.0).contains(&number) {
            Some(number.round() as u8)
        } else {
            None
        };
    }
    if let Some(text) = value.as_str() {
        if let Ok(number) = text.trim().parse::<i64>() {
            return percent_from_i64(number);
        }
    }
    None
}

fn percent_from_i64(number: i64) -> Option<u8> {
    u8::try_from(number).ok().filter(|percent| *percent <= 100)
}

fn parse_integer(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_u64().and_then(|number| i64::try_from(number).ok()))
}

fn bool_field(value: &Value, key: &str) -> Option<bool> {
    value.get(key).and_then(Value::as_bool)
}

fn sanitize_name(input: &str) -> String {
    input
        .chars()
        .filter(|character| !character.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(128)
        .collect()
}

fn parse_timestamp(value: &Value) -> Option<i64> {
    if let Some(milliseconds) = value.as_i64() {
        return Some(milliseconds);
    }
    if let Some(seconds) = value.as_f64() {
        if seconds.is_finite() {
            return Some(seconds as i64);
        }
    }
    let text = value.as_str()?;
    chrono::DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|stamp| stamp.timestamp_millis())
}

fn format_timestamp(milliseconds: i64) -> String {
    match Local.timestamp_millis_opt(milliseconds).single() {
        Some(stamp) => stamp.format("%Y-%m-%d %H:%M:%S").to_string(),
        None => milliseconds.to_string(),
    }
}

fn format_clock(milliseconds: i64) -> String {
    match Local.timestamp_millis_opt(milliseconds).single() {
        Some(stamp) => stamp.format("%m-%d %H:%M").to_string(),
        None => format_timestamp(milliseconds),
    }
}

// ---------------------------------------------------------------------------
// Page state
// ---------------------------------------------------------------------------

pub struct DeviceBatteryState {
    /// Latest accepted JSON snapshot, kept for diagnostics and tests.
    pub snapshot: Option<Value>,
    pub status: SnapshotStatus,
    pub cards: Vec<DeviceCard>,
    pub system: Option<SystemBattery>,
    pub updated_at_ms: Option<i64>,
    pub cached: bool,
    pub revision: Option<i64>,
    /// True while the first read has not settled yet.
    pub loading: bool,
    pub refreshing: bool,
    pub error: Option<String>,
    /// Locale key for the one-line feedback message.
    pub feedback_key: Option<&'static str>,
    started: bool,
    snapshot_request: Option<u64>,
    refresh_request: Option<u64>,
    last_poll: Option<Instant>,
}

impl Default for DeviceBatteryState {
    fn default() -> Self {
        Self {
            snapshot: None,
            status: SnapshotStatus::Loading,
            cards: Vec::new(),
            system: None,
            updated_at_ms: None,
            cached: false,
            revision: None,
            loading: false,
            refreshing: false,
            error: None,
            feedback_key: None,
            started: false,
            snapshot_request: None,
            refresh_request: None,
            last_poll: None,
        }
    }
}

impl DeviceBatteryState {
    /// Accept a snapshot value. Older revisions are ignored so a slow snapshot
    /// reply cannot overwrite a newer refresh result.
    pub fn apply_snapshot(&mut self, value: &Value) -> bool {
        let parsed = parse_snapshot(value);
        if let (Some(incoming), Some(current)) = (parsed.revision, self.revision) {
            if incoming <= current {
                return false;
            }
        }
        if parsed.revision.is_some() {
            self.revision = parsed.revision;
        }
        self.status = parsed.status;
        self.cards = parsed.devices;
        self.system = parsed.system;
        self.updated_at_ms = parsed.updated_at_ms;
        self.cached = parsed.cached;
        self.snapshot = Some(value.clone());
        self.loading = false;
        self.error = None;
        true
    }

    /// Accept the `device-battery.refresh` result: either
    /// `{ status, snapshot }` or a bare snapshot. Returns true for a completed
    /// or partial read.
    pub fn apply_refresh_result(&mut self, value: &Value) -> bool {
        if let Some(snapshot) = value.get("snapshot").filter(|inner| inner.is_object()) {
            let _ = self.apply_snapshot(snapshot);
        } else if value.get("devices").is_some() {
            let _ = self.apply_snapshot(value);
        }
        let status = value
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("complete");
        self.feedback_key = Some(match status {
            "complete" => "config.device-battery.feedback-refreshed",
            "partial" => "config.device-battery.feedback-refresh-partial",
            "timeout" => "config.device-battery.feedback-refresh-timeout",
            "paused" => "config.device-battery.feedback-paused",
            "unavailable" => "config.device-battery.feedback-unavailable",
            _ => "config.device-battery.feedback-refresh-failed",
        });
        self.refreshing = false;
        matches!(status, "complete" | "partial")
    }

    fn start_snapshot(&mut self, bridge: &Bridge) {
        if self.snapshot_request.is_some() {
            return;
        }
        self.started = true;
        self.loading = self.snapshot.is_none();
        self.error = None;
        self.last_poll = Some(Instant::now());
        let id = bridge.call("device-battery.snapshot", json!({}));
        self.snapshot_request = Some(id);
    }

    fn start_refresh(&mut self, bridge: &Bridge) {
        if self.refresh_request.is_some() {
            return;
        }
        self.refreshing = true;
        self.feedback_key = None;
        let id = bridge.call("device-battery.refresh", json!({}));
        self.refresh_request = Some(id);
    }

    /// Poll the bridge for finished requests. Returns a message to toast.
    fn poll(&mut self, bridge: &Bridge) -> Option<String> {
        let mut toast = None;
        if let Some(id) = self.snapshot_request {
            match bridge.take(id) {
                Some(Reply::Ok(value)) => {
                    self.snapshot_request = None;
                    self.loading = false;
                    let had_error = self.error.take().is_some();
                    if self.apply_snapshot(&value) && had_error {
                        self.feedback_key = Some("config.device-battery.feedback-recovered");
                    }
                }
                Some(Reply::Err(message)) => {
                    self.snapshot_request = None;
                    self.loading = false;
                    self.error = Some(message);
                }
                None => {}
            }
        }
        if let Some(id) = self.refresh_request {
            match bridge.take(id) {
                Some(Reply::Ok(value)) => {
                    self.refresh_request = None;
                    self.refreshing = false;
                    let _ = self.apply_refresh_result(&value);
                }
                Some(Reply::Err(message)) => {
                    self.refresh_request = None;
                    self.refreshing = false;
                    self.feedback_key = Some("config.device-battery.feedback-refresh-failed");
                    toast = Some(message);
                }
                None => {}
            }
        }
        toast
    }
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

pub fn render(ui: &mut Ui, _data: &Workspace, state: &mut DeviceBatteryState, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    let bridge = ctx.bridge;

    if let Some(message) = state.poll(bridge) {
        ctx.toast(message);
    }

    let now = Instant::now();
    let poll_due = state
        .last_poll
        .is_none_or(|last| now.saturating_duration_since(last) >= POLL_INTERVAL);
    if !state.started
        || (state.snapshot_request.is_none() && state.refresh_request.is_none() && poll_due)
    {
        state.start_snapshot(bridge);
    }

    let cards = state.cards.clone();
    let system = state.system;
    let has_snapshot = state.snapshot.is_some();
    let loading =
        state.loading || (state.status.is_loading() && !has_snapshot && state.error.is_none());
    let bridge_offline = !bridge.online();
    let offline = bridge_offline && (!has_snapshot || state.error.is_some());
    widgets::page_header(
        ui,
        palette,
        Route::DeviceBattery.title(lang),
        Route::DeviceBattery.description(lang),
        |ui| {
            let label = if state.refreshing {
                t(lang, "config.device-battery.refreshing")
            } else {
                t(lang, "config.device-battery.refresh")
            };
            let response = widgets::button(ui, palette, label, ButtonKind::Default);
            if response.has_focus() {
                ui.painter().rect_stroke(
                    response.rect.expand(2.0),
                    CornerRadius::same(palette.radius_sm.saturating_add(2)),
                    Stroke::new(1.5_f32, palette.primary_text),
                    StrokeKind::Outside,
                );
            }
            if response.clicked() && !state.refreshing {
                state.start_refresh(bridge);
            }
        },
    );

    updated_line(ui, palette, lang, state);
    if offline {
        offline_notice(ui, palette, ctx.icons, lang);
    }
    feedback_line(ui, palette, lang, state);
    stats_card(ui, palette, lang, &cards, has_snapshot, state.updated_at_ms);

    ui.add_space(widgets::SECTION_GAP);
    widgets::section_title(ui, palette, t(lang, "config.device-battery.devices"));
    if cards.is_empty() {
        if device_area_empty(
            ui,
            palette,
            ctx.icons,
            lang,
            state.status,
            state.error.as_deref(),
            loading,
        ) {
            state.start_snapshot(bridge);
        }
    } else {
        device_grid(ui, palette, ctx.icons, lang, &cards);
    }

    ui.add_space(widgets::SECTION_GAP);
    widgets::section_title(ui, palette, t(lang, "config.device-battery.system"));
    system_card(ui, palette, ctx.icons, lang, system, loading);

    ui.add_space(widgets::SECTION_GAP);
    widgets::section_title(ui, palette, t(lang, "config.device-battery.support-title"));
    widgets::section_note(ui, palette, t(lang, "config.device-battery.support"));

    let pending = state.snapshot_request.is_some() || state.refresh_request.is_some();
    ui.ctx()
        .request_repaint_after(if pending { POLL_REPAINT } else { POLL_INTERVAL });
}

fn updated_line(ui: &mut Ui, palette: &Palette, lang: Language, state: &DeviceBatteryState) {
    let text = match state.updated_at_ms {
        Some(milliseconds) => t(lang, "config.device-battery.updated-at")
            .replace("{time}", &format_timestamp(milliseconds)),
        None => t(lang, "config.device-battery.not-checked").to_owned(),
    };
    ui.horizontal(|ui| {
        if state.status == SnapshotStatus::Paused {
            ui.label(
                RichText::new(format!(
                    "{text} · {}",
                    t(lang, "config.device-battery.paused")
                ))
                .size(12.0)
                .color(palette.muted),
            );
        } else {
            ui.label(RichText::new(text).size(12.0).color(palette.muted));
        }
        if state.cached {
            let response = widgets::pill(
                ui,
                palette,
                t(lang, "config.device-battery.last-reading"),
                PillTone::Muted,
            );
            let label = t(lang, "config.device-battery.last-reading").to_owned();
            response.widget_info(|| WidgetInfo::labeled(WidgetType::Label, true, label.clone()));
        } else if state.status == SnapshotStatus::Loading && state.snapshot.is_some() {
            let response = widgets::pill(
                ui,
                palette,
                t(lang, "config.device-battery.updating"),
                PillTone::Accent,
            );
            let label = t(lang, "config.device-battery.updating").to_owned();
            response.widget_info(|| WidgetInfo::labeled(WidgetType::Label, true, label.clone()));
        }
    });
    ui.add_space(8.0);
}

fn feedback_line(ui: &mut Ui, palette: &Palette, lang: Language, state: &DeviceBatteryState) {
    let Some(key) = state.feedback_key else {
        return;
    };
    let color = match key {
        "config.device-battery.feedback-refreshed" | "config.device-battery.feedback-recovered" => {
            palette.ok
        }
        "config.device-battery.feedback-refresh-partial"
        | "config.device-battery.feedback-refresh-timeout"
        | "config.device-battery.feedback-partial" => palette.warn,
        "config.device-battery.feedback-paused" => palette.muted,
        _ => palette.danger,
    };
    ui.add(
        Label::new(RichText::new(t(lang, key)).size(12.0).color(color))
            .wrap_mode(TextWrapMode::Wrap),
    );
    ui.add_space(6.0);
}

fn offline_notice(ui: &mut Ui, palette: &Palette, icons: &mut IconCache, lang: Language) {
    widgets::card(ui, palette, |ui| {
        ui.add_space(12.0);
        ui.horizontal(|ui| {
            ui.add_space(CARD_PAD_X);
            let _ = icons.show(ui, Icon::Info, palette.warn, 16.0);
            ui.add_space(8.0);
            ui.label(
                RichText::new(pick(
                    lang,
                    "未连接 Highlighter 主进程（只读模式）",
                    "Main process offline (read-only mode)",
                ))
                .size(12.5)
                .strong()
                .color(palette.warn),
            );
        });
        ui.add_space(4.0);
        ui.horizontal(|ui| {
            ui.add_space(CARD_PAD_X + 24.0);
            ui.add(
                Label::new(
                    RichText::new(pick(
                        lang,
                        "页面会继续尝试连接；已经取得的数据仍会显示，刷新按钮需要主进程在线。",
                        "The page keeps retrying. Data already loaded stays visible; refresh needs the main process.",
                    ))
                    .size(11.5)
                    .color(palette.muted),
                )
                .wrap_mode(TextWrapMode::Wrap),
            );
        });
        ui.add_space(12.0);
    });
    ui.add_space(10.0);
}

fn stats_card(
    ui: &mut Ui,
    palette: &Palette,
    lang: Language,
    cards: &[DeviceCard],
    has_snapshot: bool,
    updated_at_ms: Option<i64>,
) {
    let device_value = if has_snapshot {
        cards.len().to_string()
    } else {
        "—".to_owned()
    };
    let low_count = cards.iter().filter(|card| card.is_low()).count();
    let low_value = if has_snapshot {
        low_count.to_string()
    } else {
        "—".to_owned()
    };
    let checked_value = updated_at_ms
        .map(format_clock)
        .unwrap_or_else(|| "—".to_owned());
    let low_color = if low_count > 0 {
        palette.danger
    } else {
        palette.ink
    };

    widgets::card(ui, palette, |ui| {
        ui.add_space(14.0);
        let width = ui.available_width();
        let tile_width = ((width - CARD_PAD_X * 2.0 - GRID_GAP * 2.0) / 3.0).max(120.0);
        ui.horizontal(|ui| {
            ui.spacing_mut().item_spacing.x = 0.0;
            ui.add_space(CARD_PAD_X);
            stat_tile(
                ui,
                palette,
                tile_width,
                &device_value,
                pick(lang, "设备数", "Devices"),
                palette.ink,
            );
            ui.add_space(GRID_GAP);
            stat_tile(
                ui,
                palette,
                tile_width,
                &low_value,
                pick(lang, "低电量", "Low battery"),
                low_color,
            );
            ui.add_space(GRID_GAP);
            stat_tile(
                ui,
                palette,
                tile_width,
                &checked_value,
                pick(lang, "上次检查", "Last checked"),
                palette.ink,
            );
        });
        ui.add_space(14.0);
    });
}

fn stat_tile(
    ui: &mut Ui,
    palette: &Palette,
    width: f32,
    value: &str,
    label: &str,
    value_color: Color32,
) {
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, STATS_TILE_HEIGHT), Sense::hover());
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
    child.add_space(16.0);
    child.label(
        RichText::new(value)
            .font(display_font(22.0))
            .color(value_color),
    );
    child.add_space(2.0);
    child.label(RichText::new(label).size(11.5).color(palette.muted));
}

fn device_grid(
    ui: &mut Ui,
    palette: &Palette,
    icons: &mut IconCache,
    lang: Language,
    cards: &[DeviceCard],
) {
    let width = ui.available_width();
    let card_width = ((width - GRID_GAP * 2.0) / 3.0).max(200.0);
    for (row, cards) in cards.chunks(3).enumerate() {
        if row > 0 {
            ui.add_space(GRID_GAP);
        }
        ui.horizontal_top(|ui| {
            ui.spacing_mut().item_spacing.x = 0.0;
            for (index, card) in cards.iter().enumerate() {
                if index > 0 {
                    ui.add_space(GRID_GAP);
                }
                ui.allocate_ui_with_layout(
                    Vec2::new(card_width, 0.0),
                    Layout::top_down(Align::Min),
                    |ui| {
                        ui.set_width(card_width);
                        device_card(ui, palette, icons, lang, card);
                    },
                );
            }
        });
    }
}

fn device_card(
    ui: &mut Ui,
    palette: &Palette,
    icons: &mut IconCache,
    lang: Language,
    card: &DeviceCard,
) {
    let name = if card.name.is_empty() {
        t(lang, "config.device-battery.unnamed")
    } else {
        card.name.as_str()
    };
    let (status_text, status_tone) = device_status(lang, card);
    let accent = battery_color(palette, card);

    widgets::card(ui, palette, |ui| {
        ui.add_space(14.0);
        ui.horizontal(|ui| {
            ui.add_space(CARD_PAD_X);
            let (icon_rect, _) = ui.allocate_exact_size(Vec2::splat(34.0), Sense::hover());
            ui.painter().rect_filled(
                icon_rect,
                CornerRadius::same(palette.radius_sm),
                palette.primary_soft,
            );
            let mut icon_ui = ui.new_child(
                UiBuilder::new()
                    .max_rect(icon_rect)
                    .layout(Layout::centered_and_justified(egui::Direction::LeftToRight)),
            );
            let _ = icons.show(&mut icon_ui, card.kind.icon(), palette.primary_text, 18.0);
            ui.add_space(9.0);
            let name_width = (ui.available_width() - 112.0).max(60.0);
            ui.vertical(|ui| {
                ui.set_max_width(name_width);
                ui.add(
                    Label::new(RichText::new(name).size(14.0).strong().color(palette.ink))
                        .truncate(),
                );
                ui.label(
                    RichText::new(t(lang, card.kind.label_key()))
                        .size(11.0)
                        .color(palette.muted),
                );
            });
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.add_space(CARD_PAD_X);
                let response = widgets::pill(ui, palette, status_text, status_tone);
                let label = status_text.to_owned();
                response
                    .widget_info(|| WidgetInfo::labeled(WidgetType::Label, true, label.clone()));
            });
        });

        ui.add_space(10.0);
        ui.horizontal(|ui| {
            ui.add_space(CARD_PAD_X);
            let percent_text = match card.percent {
                Some(percent) => format!("{percent}%"),
                None => t(lang, "config.device-battery.not-reported").to_owned(),
            };
            ui.label(
                RichText::new(percent_text)
                    .font(display_font(26.0))
                    .color(accent),
            );
        });
        ui.add_space(4.0);
        ui.horizontal(|ui| {
            ui.add_space(CARD_PAD_X);
            let width = (ui.available_width() - CARD_PAD_X).max(0.0);
            battery_bar(
                ui,
                palette,
                card.percent,
                accent,
                width,
                &format!("{name} {}", percent_label(lang, card.percent)),
            );
        });

        ui.add_space(8.0);
        // Reserve the same one-line block on every card so a device without
        // earbud parts keeps the row aligned with its neighbours.
        ui.horizontal(|ui| {
            ui.add_space(CARD_PAD_X);
            if card.parts.is_empty() {
                ui.allocate_space(Vec2::new(0.0, 14.0));
            } else {
                for (index, part) in card.parts.iter().enumerate() {
                    if index > 0 {
                        ui.label(RichText::new("·").size(11.0).color(palette.faint));
                    }
                    let text = match part.percent {
                        Some(percent) => format!("{} {percent}%", t(lang, part.part.label_key())),
                        None => format!(
                            "{} {}",
                            t(lang, part.part.label_key()),
                            t(lang, "config.device-battery.not-reported")
                        ),
                    };
                    let color = if part.charging {
                        palette.ok
                    } else if matches!(part.percent, Some(percent) if percent <= 15) {
                        palette.danger
                    } else if matches!(part.percent, Some(percent) if percent <= 25) {
                        palette.warn
                    } else {
                        palette.muted
                    };
                    ui.label(RichText::new(text).size(11.0).color(color));
                }
            }
        });

        ui.add_space(8.0);
        ui.horizontal(|ui| {
            ui.add_space(CARD_PAD_X);
            let _ = icons.show(ui, card.source.icon(), palette.faint, 13.0);
            ui.add_space(4.0);
            let source_label = if card.source == DeviceSource::Unknown {
                t(lang, card.kind.label_key())
            } else {
                t(lang, card.source.label_key())
            };
            let mut source_text = source_label.to_owned();
            if card.estimated || card.stale || card.connected == Some(false) {
                let note = if card.stale {
                    t(lang, "config.device-battery.last-reading")
                } else if card.connected == Some(false) {
                    pick(lang, "未连接", "Not connected")
                } else {
                    t(lang, "config.device-battery.estimated")
                };
                source_text.push_str(" · ");
                source_text.push_str(note);
            }
            if let Some(last_seen) = &card.last_seen {
                source_text.push_str(" · ");
                source_text.push_str(last_seen);
            }
            ui.label(RichText::new(source_text).size(11.0).color(palette.muted));
        });
        ui.add_space(14.0);
    });
}

fn battery_color(palette: &Palette, card: &DeviceCard) -> Color32 {
    if card.stale {
        return palette.faint;
    }
    match card.percent {
        None => palette.faint,
        Some(_) if card.charging => palette.ok,
        Some(_) if card.is_low() => palette.danger,
        Some(_) if card.is_warning() => palette.warn,
        Some(_) => palette.primary,
    }
}

fn device_status(lang: Language, card: &DeviceCard) -> (&'static str, PillTone) {
    if card.stale {
        return (pick(lang, "上次读数", "Last reading"), PillTone::Muted);
    }
    match card.percent {
        None => (
            t(lang, "config.device-battery.not-reported"),
            PillTone::Muted,
        ),
        Some(_) if card.charging => (t(lang, "config.device-battery.charging"), PillTone::Ok),
        Some(percent) if percent <= 15 => (t(lang, "config.device-battery.low"), PillTone::Danger),
        Some(percent) if percent <= 25 => {
            (t(lang, "config.device-battery.warning"), PillTone::Warn)
        }
        Some(_) if card.connected == Some(false) => {
            (pick(lang, "未连接", "Not connected"), PillTone::Muted)
        }
        Some(_) => (pick(lang, "电量正常", "Battery OK"), PillTone::Neutral),
    }
}

fn percent_label(lang: Language, percent: Option<u8>) -> String {
    match percent {
        Some(percent) => format!("{percent}%"),
        None => t(lang, "config.device-battery.not-reported").to_owned(),
    }
}

fn battery_bar(
    ui: &mut Ui,
    palette: &Palette,
    percent: Option<u8>,
    color: Color32,
    width: f32,
    label: &str,
) {
    let (rect, response) = ui.allocate_exact_size(Vec2::new(width, 7.0), Sense::hover());
    let radius = CornerRadius::same(3);
    ui.painter().rect_filled(rect, radius, palette.surface_2);
    if let Some(percent) = percent {
        if percent > 0 {
            let filled = (rect.width() * f32::from(percent) / 100.0).max(3.0);
            let fill =
                Rect::from_min_size(rect.min, Vec2::new(filled.min(rect.width()), rect.height()));
            ui.painter().rect_filled(fill, radius, color);
        }
    }
    let enabled = ui.is_enabled();
    response.widget_info(|| WidgetInfo::labeled(WidgetType::ProgressIndicator, enabled, label));
}

fn device_area_empty(
    ui: &mut Ui,
    palette: &Palette,
    icons: &mut IconCache,
    lang: Language,
    status: SnapshotStatus,
    error: Option<&str>,
    loading: bool,
) -> bool {
    if loading {
        return empty_panel(
            ui,
            palette,
            icons,
            Icon::Battery,
            t(lang, "config.device-battery.loading"),
            pick(
                lang,
                "正在等待主进程返回设备电量快照。",
                "Waiting for the main process to return a battery snapshot.",
            ),
            None,
        );
    }
    if let Some(error) = error {
        return empty_panel(
            ui,
            palette,
            icons,
            Icon::Info,
            pick(lang, "无法读取设备电量", "Battery data unavailable"),
            error,
            Some(pick(lang, "重试", "Retry")),
        );
    }
    match status {
        SnapshotStatus::Unavailable => empty_panel(
            ui,
            palette,
            icons,
            Icon::Info,
            pick(lang, "无法读取设备电量", "Battery data unavailable"),
            t(lang, "config.device-battery.unavailable"),
            Some(pick(lang, "重试", "Retry")),
        ),
        SnapshotStatus::Paused => empty_panel(
            ui,
            palette,
            icons,
            Icon::Info,
            t(lang, "config.device-battery.paused"),
            pick(
                lang,
                "恢复读取后点击重试。",
                "Try again once readings resume.",
            ),
            Some(pick(lang, "重试", "Retry")),
        ),
        SnapshotStatus::Partial => empty_panel(
            ui,
            palette,
            icons,
            Icon::Battery,
            pick(lang, "未发现设备", "No devices found"),
            t(lang, "config.device-battery.partial"),
            Some(pick(lang, "重试", "Retry")),
        ),
        _ => {
            empty_panel(
                ui,
                palette,
                icons,
                Icon::Battery,
                pick(lang, "未发现设备", "No devices found"),
                t(lang, "config.device-battery.empty"),
                None,
            );
            ui.add_space(6.0);
            ui.vertical_centered(|ui| {
                ui.add(
                    Label::new(
                        RichText::new(pick(
                            lang,
                            "请检查设备是否已连接并开启蓝牙，或点击右上角刷新重新检测。",
                            "Check that the device is connected and Bluetooth is on, or refresh to detect it again.",
                        ))
                        .size(11.5)
                        .color(palette.muted),
                    )
                    .wrap_mode(TextWrapMode::Wrap),
                );
            });
            ui.add_space(18.0);
            false
        }
    }
}

fn empty_panel(
    ui: &mut Ui,
    palette: &Palette,
    icons: &mut IconCache,
    icon: Icon,
    title: &str,
    body: &str,
    action: Option<&str>,
) -> bool {
    let mut clicked = false;
    widgets::card(ui, palette, |ui| {
        widgets::empty_state(ui, palette, icons, icon, title, body);
        if let Some(label) = action {
            ui.vertical_centered(|ui| {
                if widgets::button(ui, palette, label, ButtonKind::Default).clicked() {
                    clicked = true;
                }
            });
            ui.add_space(20.0);
        }
    });
    clicked
}

fn system_card(
    ui: &mut Ui,
    palette: &Palette,
    icons: &mut IconCache,
    lang: Language,
    system: Option<SystemBattery>,
    loading: bool,
) {
    widgets::card(ui, palette, |ui| {
        ui.add_space(14.0);
        ui.horizontal(|ui| {
            ui.add_space(CARD_PAD_X);
            let (icon_rect, _) = ui.allocate_exact_size(Vec2::splat(30.0), Sense::hover());
            ui.painter().rect_filled(
                icon_rect,
                CornerRadius::same(palette.radius_sm),
                palette.surface_2,
            );
            let mut icon_ui = ui.new_child(
                UiBuilder::new()
                    .max_rect(icon_rect)
                    .layout(Layout::centered_and_justified(egui::Direction::LeftToRight)),
            );
            let _ = icons.show(&mut icon_ui, Icon::Laptop, palette.muted, 16.0);
            ui.add_space(9.0);
            ui.vertical(|ui| {
                let note = match system {
                    Some(system) if system.state == SystemState::Ready => {
                        system_meta(lang, &system)
                    }
                    Some(system) if system.state == SystemState::NoBattery => {
                        system_no_battery(lang, &system)
                    }
                    Some(_) => t(lang, "config.device-battery.system-unavailable").to_owned(),
                    None if loading => t(lang, "config.device-battery.loading").to_owned(),
                    None => t(lang, "config.device-battery.system-unavailable").to_owned(),
                };
                ui.label(RichText::new(note).size(12.0).color(palette.muted));
            });
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.add_space(CARD_PAD_X);
                let ready = system.filter(|system| system.state == SystemState::Ready);
                if let Some(percent) = ready.and_then(|system| system.percent) {
                    let color =
                        ready.map_or(palette.faint, |system| system_color(palette, &system));
                    ui.label(
                        RichText::new(format!("{percent}%"))
                            .font(display_font(24.0))
                            .color(color),
                    );
                }
            });
        });
        if let Some(system) = system.filter(|system| system.state == SystemState::Ready) {
            ui.add_space(10.0);
            ui.horizontal(|ui| {
                ui.add_space(CARD_PAD_X);
                let width = (ui.available_width() - CARD_PAD_X).max(0.0);
                battery_bar(
                    ui,
                    palette,
                    system.percent,
                    system_color(palette, &system),
                    width,
                    &format!(
                        "{} {}",
                        t(lang, "config.device-battery.system"),
                        percent_label(lang, system.percent)
                    ),
                );
            });
        }
        ui.add_space(14.0);
    });
}

fn system_color(palette: &Palette, system: &SystemBattery) -> Color32 {
    if system.charging == Some(true) {
        return palette.ok;
    }
    match system.percent {
        Some(percent) if percent <= 15 => palette.danger,
        Some(percent) if percent <= 25 => palette.warn,
        Some(_) => palette.primary,
        None => palette.faint,
    }
}

fn system_meta(lang: Language, system: &SystemBattery) -> String {
    let mut states: Vec<&'static str> = Vec::new();
    match system.charging {
        Some(true) => states.push(t(lang, "config.device-battery.charging")),
        Some(false) => states.push(t(lang, "config.device-battery.not-charging")),
        None => {}
    }
    if let Some(online) = system.ac_online {
        states.push(t(
            lang,
            if online {
                "config.device-battery.ac-online"
            } else {
                "config.device-battery.ac-offline"
            },
        ));
    }
    if states.is_empty() {
        t(lang, "config.device-battery.not-reported").to_owned()
    } else {
        states.join(" · ")
    }
}

fn system_no_battery(lang: Language, system: &SystemBattery) -> String {
    let mut text = t(lang, "config.device-battery.no-battery").to_owned();
    if let Some(online) = system.ac_online {
        text.push_str(" · ");
        text.push_str(t(
            lang,
            if online {
                "config.device-battery.ac-online"
            } else {
                "config.device-battery.ac-offline"
            },
        ));
    }
    text
}
