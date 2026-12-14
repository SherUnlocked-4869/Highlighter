//! Headless visual, accessibility and offline tests for the device battery page.
//!
//! The PNGs under `target/screenshots` are evidence, not golden images: they
//! prove that the page draws real content (many distinct colours), that both
//! themes resolve, and that the page title and device readings reach the
//! accessibility tree. The pure parser tests exercise the loose JSON contract
//! without a renderer.
//!
//! `Workspace::demo()` gives the page a deterministic data root while the
//! Electron bridge stays offline, so the offline test also covers the
//! "未连接" (read-only) branch without a real main process.

use std::collections::BTreeSet;
use std::path::Path;

use egui_kittest::kittest::Queryable;
use egui_kittest::Harness;
use highlighter_gui::app::AppState;
use highlighter_gui::cli::Options;
use highlighter_gui::data::Workspace;
use highlighter_gui::i18n::Language;
use highlighter_gui::theme::{Mode, ThemeMode};
use highlighter_gui::ui::pages::device_battery::{
    parse_snapshot, DeviceBatteryState, DeviceKind, DeviceSource, PartKind, SnapshotStatus,
};
use serde_json::json;

fn options(theme: ThemeMode) -> Options {
    Options {
        demo: true,
        theme: Some(theme),
        route: Some("device-battery".to_owned()),
        lang: Some(Language::ZhCn),
        width: Some(1120.0),
        height: Some(760.0),
        ..Default::default()
    }
}

fn build(theme: ThemeMode) -> Harness<'static, AppState> {
    Harness::builder()
        .with_size(egui::vec2(1120.0, 760.0))
        .with_pixels_per_point(1.0)
        .wgpu()
        .build_eframe(|cc| AppState::new(Workspace::demo(), options(theme), cc))
}

fn sample_snapshot() -> serde_json::Value {
    json!({
        "schemaVersion": 1,
        "status": "ready",
        "revision": 7,
        "updatedAt": 1_763_000_000_000i64,
        "cached": false,
        "system": {
            "state": "ready",
            "percent": 63,
            "acOnline": true,
            "charging": false
        },
        "devices": [
            {
                "id": "mouse-1",
                "name": "MX Master 3S",
                "kind": "mouse",
                "source": "logitech",
                "percent": 85,
                "charging": true,
                "estimated": false,
                "stale": false,
                "parts": []
            },
            {
                "id": "buds-1",
                "name": "NeoBuds Pro",
                "kind": "earbuds",
                "source": "bluetooth",
                "percent": 12,
                "charging": false,
                "estimated": true,
                "stale": false,
                "parts": [
                    {"part": "left", "percent": 11, "charging": false},
                    {"part": "right", "percent": 13, "charging": true},
                    {"part": "case", "percent": 64}
                ]
            },
            {
                "id": "keyboard-1",
                "name": "Keychron K8",
                "kind": "keyboard",
                "source": "bluetooth",
                "percent": 46,
                "charging": false
            }
        ]
    })
}

/// Inject a fake snapshot after the initial offline read has settled. This is
/// the same public `apply_snapshot` entry point the page uses for bridge
/// replies, so the rendering path is identical.
fn seed_snapshot(harness: &mut Harness<'static, AppState>) {
    harness.run();
    harness
        .state_mut()
        .device_battery
        .apply_snapshot(&sample_snapshot());
    harness.run();
}

fn save_image(harness: &mut Harness<'static, AppState>, name: &str, width: u32, height: u32) {
    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    assert_eq!(image.width(), width, "{name} width");
    assert_eq!(image.height(), height, "{name} height");
    let distinct = image
        .pixels()
        .map(|pixel| (pixel[0] as u32) << 16 | (pixel[1] as u32) << 8 | pixel[2] as u32)
        .collect::<BTreeSet<_>>();
    assert!(
        distinct.len() > 40,
        "{name} rendered too few colours ({}); the page is probably blank",
        distinct.len()
    );
    let directory = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join("screenshots");
    std::fs::create_dir_all(&directory).unwrap();
    image.save(directory.join(format!("{name}.png"))).unwrap();
}

fn save_screenshot(harness: &mut Harness<'static, AppState>, name: &str) {
    save_image(harness, name, 1120, 760);
}

#[test]
fn device_battery_light_renders_snapshot() {
    let mut harness = build(ThemeMode::Light);
    seed_snapshot(&mut harness);
    assert!(
        harness.get_all_by_label("设备电量").count() >= 2,
        "the device battery title should appear in the titlebar and page header"
    );
    assert!(
        harness.get_all_by_label("MX Master 3S").count() >= 1,
        "the first device card should render"
    );
    assert!(
        harness.get_all_by_label("设备数").count() >= 1,
        "the summary tile should render"
    );
    assert!(
        harness.get_all_by_label("充电中").count() >= 1,
        "a charging device should keep its status pill text readable"
    );
    assert!(
        harness.get_all_by_label("12%").count() >= 1,
        "the low battery percentage should be readable"
    );
    save_screenshot(&mut harness, "device-battery-light");
}

#[test]
fn device_battery_dark_renders_snapshot() {
    let mut harness = build(ThemeMode::Dark);
    seed_snapshot(&mut harness);
    assert_eq!(
        harness.state().theme.mode,
        Mode::Dark,
        "the dark preference must resolve to the dark palette"
    );
    assert!(
        harness.get_all_by_label("设备电量").count() >= 2,
        "the page title should render in the dark theme too"
    );
    assert!(
        harness.get_all_by_label("NeoBuds Pro").count() >= 1,
        "the device list should render in the dark theme"
    );
    save_screenshot(&mut harness, "device-battery-dark");
}

#[test]
fn device_battery_offline_shows_unconnected_notice() {
    let mut harness = build(ThemeMode::Light);
    harness.run();
    assert!(
        harness
            .get_all_by_label("未连接 Highlighter 主进程（只读模式）")
            .count()
            >= 1,
        "the offline page must explain that the main process is not connected"
    );
}

#[test]
fn empty_snapshot_shows_the_check_assistant() {
    let mut harness = build(ThemeMode::Light);
    harness.run();
    let empty = json!({
        "status": "ready",
        "revision": 1,
        "devices": [],
        "system": {"state": "no-battery"}
    });
    harness.state_mut().device_battery.apply_snapshot(&empty);
    harness.run();
    assert!(
        harness.get_all_by_label("未发现设备").count() >= 1,
        "a ready snapshot without devices should render the empty state"
    );
    assert!(
        harness.get_all_by_label("本机无电池").count() >= 1,
        "the system card should explain that the PC has no battery"
    );
}

#[test]
fn refresh_button_is_keyboard_focusable() {
    let mut harness = build(ThemeMode::Light);
    {
        let button = harness
            .get_all_by_label("刷新")
            .next()
            .expect("the refresh button should be in the accessibility tree");
        button.focus();
    }
    harness.run();
    harness.run();
    {
        let button = harness
            .get_all_by_label("刷新")
            .next()
            .expect("the refresh button should still be in the accessibility tree");
        assert!(
            button.is_focused(),
            "the refresh button should accept keyboard focus"
        );
    }
    harness.key_press(egui::Key::Enter);
    harness.run_steps(3);
    assert_eq!(
        harness.state().device_battery.feedback_key,
        Some("config.device-battery.feedback-refresh-failed"),
        "Enter on the focused refresh button should issue device-battery.refresh; the offline bridge reports a failure"
    );
}

#[test]
fn parse_snapshot_reads_protocol_fields() {
    let parsed = parse_snapshot(&sample_snapshot());
    assert_eq!(parsed.status, SnapshotStatus::Ready);
    assert_eq!(parsed.revision, Some(7));
    assert!(parsed.updated_at_ms.is_some());
    assert!(!parsed.cached);
    assert_eq!(
        parsed.system.and_then(|system| system.percent),
        Some(63),
        "the system battery reading should survive the parser"
    );
    assert_eq!(parsed.devices.len(), 3);

    let mouse = parsed
        .devices
        .iter()
        .find(|device| device.id == "mouse-1")
        .expect("mouse should be parsed");
    assert_eq!(mouse.kind, DeviceKind::Mouse);
    assert_eq!(mouse.source, DeviceSource::Logitech);
    assert_eq!(mouse.percent, Some(85));
    assert!(mouse.charging);
    assert!(!mouse.is_low());

    let buds = parsed
        .devices
        .iter()
        .find(|device| device.id == "buds-1")
        .expect("earbuds should be parsed");
    assert_eq!(buds.kind, DeviceKind::Earbuds);
    assert_eq!(buds.percent, Some(12));
    assert!(buds.is_low());
    assert!(buds.estimated);
    assert_eq!(buds.parts.len(), 3);
    assert_eq!(buds.parts[0].part, PartKind::Left);
    assert_eq!(buds.parts[1].part, PartKind::Right);
    assert!(buds.parts[1].charging);
    assert_eq!(buds.parts[2].part, PartKind::Case);
}

#[test]
fn parse_snapshot_tolerates_malformed_fields() {
    let value = json!({
        "status": "something-new",
        "system": {"state": "ready", "percent": "60", "charging": false, "acOnline": true},
        "devices": [
            {"id": "a", "name": null, "kind": "toaster", "source": "nope", "percent": 250, "charging": "yes"},
            "not an object",
            {"id": "a", "name": "duplicate"},
            {
                "id": "b",
                "name": "\u{0007}Pad",
                "kind": "pen",
                "source": "hid",
                "percent": 15,
                "parts": [
                    {"part": "left", "percent": -1},
                    {"part": "earbud", "percent": 50}
                ]
            }
        ]
    });
    let parsed = parse_snapshot(&value);
    assert_eq!(parsed.status, SnapshotStatus::Unknown);
    assert_eq!(
        parsed.devices.len(),
        2,
        "duplicate ids and non-objects must be dropped"
    );
    let pad = parsed
        .devices
        .iter()
        .find(|device| device.id == "b")
        .expect("the surviving device should be parsed");
    assert_eq!(pad.name, "Pad");
    assert_eq!(pad.kind, DeviceKind::Pen);
    assert_eq!(pad.source, DeviceSource::Hid);
    assert_eq!(pad.percent, Some(15));
    assert!(pad.is_low());
    assert_eq!(pad.parts.len(), 1);
    assert_eq!(pad.parts[0].part, PartKind::Left);
    assert_eq!(pad.parts[0].percent, None);
    assert_eq!(parsed.system.and_then(|system| system.percent), Some(60));
}

#[test]
fn refresh_result_updates_snapshot_and_feedback() {
    let mut state = DeviceBatteryState::default();
    assert!(state.apply_snapshot(&sample_snapshot()));
    let mut updated = sample_snapshot();
    updated["revision"] = json!(8);
    updated["devices"] = json!([]);
    let result = json!({"status": "partial", "snapshot": updated});
    assert!(state.apply_refresh_result(&result));
    assert_eq!(
        state.feedback_key,
        Some("config.device-battery.feedback-refresh-partial")
    );
    assert!(state.cards.is_empty());
    assert_eq!(state.revision, Some(8));
    assert!(!state.refreshing);
}

#[test]
fn older_snapshot_revision_is_ignored() {
    let mut state = DeviceBatteryState::default();
    assert!(state.apply_snapshot(&sample_snapshot()));
    let mut older = sample_snapshot();
    older["revision"] = json!(3);
    older["devices"] = json!([]);
    assert!(
        !state.apply_snapshot(&older),
        "a stale snapshot must not replace a newer reading"
    );
    assert_eq!(state.cards.len(), 3);
}
