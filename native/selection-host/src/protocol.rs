//! JSON protocol between the Electron main process and this sidecar.
//!
//! The wire format is one JSON object per line over the child's stdin/stdout.
//! stdout carries protocol frames only; every diagnostic goes to stderr.
//!
//! The message vocabulary deliberately mirrors the legacy utility-process host
//! (`main/services/selection-hook-host.js`) so `SelectionHookService` can drive
//! either host unchanged: `start`, `stop`, `update-options`, `ping`, `dispose`
//! go down, and `ready`, `status`, `event`, `pong`, `error` go up. Two frames are
//! new, because the native host owns presentation and local dispatch:
//! `toolbar-action` (a button was clicked) and the extra `presentedByNative`
//! marker on the forwarded `text-selection` event.

use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Point {
    pub x: i32,
    pub y: i32,
}

impl Point {
    pub const INVALID: Point = Point { x: -99999, y: -99999 };
    pub fn is_valid(self) -> bool {
        self.x > -90000 && self.x < 90000 && self.y > -90000 && self.y < 90000
    }
}

/// Payload of the forwarded `text-selection` event. Field names and coordinate
/// space (physical screen pixels) match the legacy addon so the main-process
/// domain code and its tests keep the same shape.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectionEventData {
    pub text: String,
    pub program_name: String,
    /// 1 = UIA, 3 = IAccessible/MSAA, 99 = synthesized clipboard copy fallback.
    pub method: u32,
    /// 0 none, 1 mouse single, 2 mouse dual, 3 full (UIA rectangles).
    pub pos_level: u32,
    pub start_top: Point,
    pub start_bottom: Point,
    pub end_top: Point,
    pub end_bottom: Point,
    pub mouse_pos_start: Point,
    pub mouse_pos_end: Point,
    /// Extra fields consumed by the main-process bridge, not by the domain.
    pub presented_by_native: bool,
    /// Toolbar rectangle in DIP, so the result window can be anchored to it.
    pub toolbar: ToolbarPlacement,
    /// Trigger kind: drag | doubleClick | shiftClick.
    pub trigger: String,
    /// Time from the hook callback to the toolbar frame being committed.
    pub show_micros: u64,
}

#[derive(Debug, Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolbarPlacement {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// A toolbar button as resolved by the main process (already localised).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolbarAction {
    pub id: String,
    pub label: String,
    pub icon: String,
    /// "local" (copy/search/open) or "ai" (translate/explain/custom).
    #[serde(default)]
    pub kind: String,
}

/// Appearance resolved by the main process from settings.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Appearance {
    /// "system" | "light" | "dark"
    pub theme: String,
    /// #rrggbb
    pub main_color: String,
    /// DIP; the toolbar's outer corner radius is radius + 5 (tokens.css).
    #[serde(default = "default_radius")]
    pub radius: f64,
}

fn default_radius() -> f64 {
    13.0
}

/// The complete presentation policy. Pushed on start and again whenever a
/// setting that can change the strip changes, so the hot path never asks the
/// main process a question.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolbarConfig {
    pub enabled: bool,
    #[serde(default)]
    pub game_mode: bool,
    pub actions: Vec<ToolbarAction>,
    /// Total width in DIP from `toolbar/toolbar-utils.js#getToolbarWidth`.
    pub width: f64,
    #[serde(default = "default_height")]
    pub height: f64,
    pub appearance: Appearance,
    /// Lowercase program-name fragments that must never show the toolbar
    /// (Highlighter's own process names).
    #[serde(default)]
    pub filters: Vec<String>,
    #[serde(default)]
    pub debug: bool,
}

fn default_height() -> f64 {
    40.0
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartOptions {
    #[serde(default)]
    pub debug: bool,
    #[serde(default)]
    pub enable_clipboard: bool,
    #[serde(default)]
    pub clipboard_coordination_required: bool,
    #[serde(default)]
    pub clipboard_excluded_apps: Vec<String>,
    #[serde(default)]
    pub toolbar: Option<ToolbarConfig>,
}

/// Frames sent by the main process.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum PeerMessage {
    Start { options: StartOptions },
    Stop { #[serde(default)] reason: String },
    UpdateOptions { options: StartOptions },
    Ping,
    ToolbarVisibility { #[serde(default)] visible: bool },
    SetClipboardCoordinator {
        #[serde(default, rename = "requestId")]
        request_id: u64,
        #[serde(default)]
        endpoint: serde_json::Value,
    },
    /// Run one lease round trip against the configured coordinator (diagnostic
    /// health check, same semantics as the legacy addon's
    /// `checkClipboardCoordinator`).
    CheckClipboardCoordinator {
        #[serde(default, rename = "requestId")]
        request_id: u64,
    },
    /// Proxy one AI HTTP request through this host's WinHTTP session.
    AiRequest {
        #[serde(default, rename = "requestId")]
        request_id: u64,
        #[serde(default)]
        url: String,
        #[serde(default)]
        method: String,
        #[serde(default)]
        headers: Vec<(String, String)>,
        #[serde(default)]
        body: String,
    },
    AiCancel {
        #[serde(default, rename = "requestId")]
        request_id: u64,
    },
    Dispose,
}

/// Frames sent to the main process.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum HostMessage {
    Ready {
        pid: u32,
        protocol_version: u32,
        /// True when the host can proxy AI requests over WinHTTP.
        #[serde(default)]
        ai_transport: bool,
    },
    Status { status: String, hook_running: bool, #[serde(skip_serializing_if = "Option::is_none")] reason: Option<String> },
    Event { event: String, data: SelectionEventData },
    ToolbarAction { action: String, text: String, program_name: String },
    Pong {
        hook_running: bool,
        last_input_at: u64,
        pid: u32,
        clipboard_coordinator: Option<serde_json::Value>,
    },
    ClipboardCoordinatorAck {
        request_id: u64,
        ok: bool,
        code: String,
    },
    /// Response status/headers (first frame of every AI request).
    AiHeaders {
        request_id: u64,
        status: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        content_type: Option<String>,
    },
    /// Hex-encoded response body bytes. Hex keeps a split multi-byte UTF-8
    /// character reassemblable in the main process.
    AiChunk { request_id: u64, data: String },
    AiDone { request_id: u64 },
    AiError { request_id: u64, message: String },
    Error { message: String },
}

impl HostMessage {
    pub fn status(status: &str, hook_running: bool, reason: Option<String>) -> Self {
        HostMessage::Status { status: status.to_string(), hook_running, reason }
    }
}

pub fn now_millis() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peer_messages_parse_the_legacy_host_vocabulary() {
        let start: PeerMessage = serde_json::from_str(r#"{"type":"start","options":{"debug":true}}"#).unwrap();
        assert!(matches!(start, PeerMessage::Start { options } if options.debug));
        let update: PeerMessage = serde_json::from_str(r##"{"type":"update-options","options":{"toolbar":{"enabled":true,"actions":[],"width":444,"appearance":{"theme":"system","mainColor":"#e5a44c"}}}}"##).unwrap();
        assert!(matches!(update, PeerMessage::UpdateOptions { options } if options.toolbar.is_some()));
        assert!(matches!(serde_json::from_str::<PeerMessage>(r#"{"type":"ping"}"#).unwrap(), PeerMessage::Ping));
        assert!(matches!(serde_json::from_str::<PeerMessage>(r#"{"type":"dispose"}"#).unwrap(), PeerMessage::Dispose));
        // The coordinator frame carries the bridge's camelCase request id and
        // the private endpoint object; a missing id would acknowledge a stale
        // request, so it must deserialize exactly.
        let coordinator: PeerMessage = serde_json::from_str(
            r#"{"type":"set-clipboard-coordinator","requestId":41,"endpoint":{"pipeName":"x"}}"#,
        )
        .unwrap();
        match coordinator {
            PeerMessage::SetClipboardCoordinator { request_id, endpoint } => {
                assert_eq!(request_id, 41);
                assert_eq!(endpoint["pipeName"], "x");
            }
            other => panic!("unexpected frame: {other:?}"),
        }
        let health: PeerMessage =
            serde_json::from_str(r#"{"type":"check-clipboard-coordinator","requestId":42}"#).unwrap();
        assert!(matches!(health, PeerMessage::CheckClipboardCoordinator { request_id } if request_id == 42));
    }

    #[test]
    fn toolbar_config_uses_camel_case_wire_fields() {
        let json = r##"{
            "enabled": true,
            "actions": [{"id":"copy","label":"复制","icon":"copy","kind":"local"}],
            "width": 444,
            "appearance": {"theme":"dark","mainColor":"#e5a44c","radius":13},
            "filters": ["highlighter"],
            "gameMode": false
        }"##;
        let config: ToolbarConfig = serde_json::from_str(json).unwrap();
        assert_eq!(config.height, 40.0);
        assert_eq!(config.actions[0].label, "复制");
        assert_eq!(config.appearance.main_color, "#e5a44c");
    }

    #[test]
    fn selection_event_serialises_the_domain_contract() {
        let data = SelectionEventData {
            text: "hello".into(),
            program_name: "notepad.exe".into(),
            method: 1,
            pos_level: 3,
            start_top: Point { x: 10, y: 20 },
            start_bottom: Point { x: 10, y: 40 },
            end_top: Point { x: 90, y: 30 },
            end_bottom: Point { x: 90, y: 50 },
            mouse_pos_start: Point { x: 12, y: 22 },
            mouse_pos_end: Point { x: 88, y: 48 },
            presented_by_native: true,
            toolbar: ToolbarPlacement { x: 1.0, y: 2.0, width: 444.0, height: 40.0 },
            trigger: "drag".into(),
            show_micros: 900,
        };
        let value = serde_json::to_value(&data).unwrap();
        assert_eq!(value["presentedByNative"], true);
        assert_eq!(value["posLevel"], 3);
        assert_eq!(value["mousePosEnd"]["x"], 88);
        assert_eq!(value["toolbar"]["width"], 444.0);
    }
}

