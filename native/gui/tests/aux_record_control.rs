//! Headless tests for the native recording control bar renderer.

use std::collections::BTreeSet;
use std::path::Path;

use egui::Color32;
use egui_kittest::kittest::Queryable;
use egui_kittest::Harness;
use highlighter_gui::aux_record_control::{
    format_elapsed, render, RecordControlAction, RecordControlCtx, RecordControlPayload,
    RecordControlState, RecordStatus,
};
use highlighter_gui::i18n::Language;
use highlighter_gui::icons::IconCache;
use highlighter_gui::theme::{Mode, Theme};

const WIDTH: u32 = 420;
const HEIGHT: u32 = 120;
const ACCENT: Color32 = Color32::from_rgb(0xc2, 0x41, 0x0c);

struct RecordWindow {
    payload: RecordControlPayload,
    state: RecordControlState,
    icons: IconCache,
    theme: Theme,
    lang: Language,
    actions: Vec<RecordControlAction>,
}

impl RecordWindow {
    fn new(
        payload: RecordControlPayload,
        state: RecordControlState,
        mode: Mode,
        lang: Language,
        cc: &eframe::CreationContext<'_>,
    ) -> Self {
        highlighter_gui::fonts::install(&cc.egui_ctx);
        let theme = Theme::new(mode, ACCENT, 13.0);
        theme.apply(&cc.egui_ctx);
        Self {
            payload,
            state,
            icons: IconCache::default(),
            theme,
            lang,
            actions: Vec::new(),
        }
    }
}

impl eframe::App for RecordWindow {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(self.theme.palette.bg))
            .show(ctx, |ui| {
                let action = {
                    let mut record_ctx = RecordControlCtx {
                        palette: &self.theme.palette,
                        lang: self.lang,
                        icons: &mut self.icons,
                    };
                    render(ui, &self.payload, &self.state, &mut record_ctx)
                };
                if action != RecordControlAction::None {
                    self.actions.push(action);
                }
            });
    }
}

fn build_harness(
    payload: RecordControlPayload,
    state: RecordControlState,
    mode: Mode,
    lang: Language,
) -> Harness<'static, RecordWindow> {
    Harness::builder()
        .with_size(egui::vec2(WIDTH as f32, HEIGHT as f32))
        .with_pixels_per_point(1.0)
        .with_theme(match mode {
            Mode::Light => egui::Theme::Light,
            Mode::Dark => egui::Theme::Dark,
        })
        .wgpu()
        .build_eframe(move |cc| RecordWindow::new(payload, state, mode, lang, cc))
}

fn payload() -> RecordControlPayload {
    RecordControlPayload {
        session_id: "session-1".to_owned(),
        mode: "display".to_owned(),
        title: String::new(),
        microphone: true,
        system_audio: true,
    }
}

fn recording() -> RecordControlState {
    RecordControlState {
        status: RecordStatus::Recording,
        elapsed_ms: 65_000,
        microphone_muted: false,
        state_version: 4,
        ..RecordControlState::default()
    }
}

fn save_screenshot(image: &image::RgbaImage, name: &str) {
    let directory = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join("screenshots");
    std::fs::create_dir_all(&directory).expect("create the screenshot directory");
    image
        .save(directory.join(format!("{name}.png")))
        .expect("save the rendered screenshot");
}

#[test]
fn renders_recording_bar_in_light_and_dark_with_real_content() {
    for (mode, suffix) in [(Mode::Light, "light"), (Mode::Dark, "dark")] {
        let mut harness = build_harness(payload(), recording(), mode, Language::ZhCn);
        harness.run();
        assert!(harness.get_all_by_label("正在录制").count() >= 1);
        assert!(harness.get_all_by_label("01:05").count() >= 1);
        assert!(harness.get_all_by_label("暂停").count() >= 1);
        assert!(harness.get_all_by_label("完成").count() >= 1);
        assert!(harness.get_all_by_label("静音麦克风").count() >= 1);
        let image = harness
            .render()
            .expect("wgpu renderer should produce an image");
        assert_eq!(image.width(), WIDTH);
        assert_eq!(image.height(), HEIGHT);
        let distinct = image
            .pixels()
            .map(|pixel| {
                (u32::from(pixel[0]) << 16) | (u32::from(pixel[1]) << 8) | u32::from(pixel[2])
            })
            .collect::<BTreeSet<_>>();
        assert!(
            distinct.len() > 30,
            "rendered only {} colours",
            distinct.len()
        );
        save_screenshot(&image, &format!("record-control-{suffix}"));
    }
}

#[test]
fn pause_resume_and_finish_emit_the_matching_actions() {
    let mut recording_bar = build_harness(payload(), recording(), Mode::Light, Language::ZhCn);
    recording_bar.get_by_label("暂停").click();
    recording_bar.run();
    assert!(recording_bar
        .state()
        .actions
        .contains(&RecordControlAction::Pause));

    let mut paused_state = recording();
    paused_state.status = RecordStatus::Paused;
    let mut paused = build_harness(payload(), paused_state, Mode::Light, Language::ZhCn);
    assert!(paused.get_all_by_label("录制已暂停").count() >= 1);
    paused.get_by_label("继续").click();
    paused.run();
    assert!(paused
        .state()
        .actions
        .contains(&RecordControlAction::Resume));
    paused.get_by_label("完成").click();
    paused.run();
    assert!(paused.state().actions.contains(&RecordControlAction::Stop));

    let mut still_recording = build_harness(payload(), recording(), Mode::Light, Language::ZhCn);
    still_recording.get_by_label("完成").click();
    still_recording.run();
    assert!(still_recording
        .state()
        .actions
        .contains(&RecordControlAction::Stop));
}

#[test]
fn microphone_toggle_is_only_offered_when_a_microphone_is_captured() {
    let mut live = build_harness(payload(), recording(), Mode::Light, Language::ZhCn);
    live.get_by_label("静音麦克风").click();
    live.run();
    assert!(live
        .state()
        .actions
        .contains(&RecordControlAction::SetMicrophoneMuted(true)));

    let mut muted_state = recording();
    muted_state.microphone_muted = true;
    let mut muted = build_harness(payload(), muted_state, Mode::Light, Language::ZhCn);
    assert!(muted.get_all_by_label("恢复麦克风").count() >= 1);
    muted.get_by_label("恢复麦克风").click();
    muted.run();
    assert!(muted
        .state()
        .actions
        .contains(&RecordControlAction::SetMicrophoneMuted(false)));

    let mut silent = payload();
    silent.microphone = false;
    let no_mic = build_harness(silent, recording(), Mode::Light, Language::ZhCn);
    assert_eq!(no_mic.query_all_by_label("静音麦克风").count(), 0);
    assert_eq!(no_mic.query_all_by_label("恢复麦克风").count(), 0);
}

#[test]
fn preparing_and_finalizing_states_do_not_issue_finish() {
    for status in [RecordStatus::Preparing, RecordStatus::Finalizing] {
        let state = RecordControlState {
            status,
            elapsed_ms: 0,
            microphone_muted: false,
            state_version: 1,
            ..RecordControlState::default()
        };
        let mut harness = build_harness(payload(), state, Mode::Light, Language::ZhCn);
        harness.get_by_label("完成").click();
        harness.run();
        assert!(
            harness.state().actions.is_empty(),
            "{status:?} must not emit an action: {:?}",
            harness.state().actions
        );
    }
}

#[test]
fn elapsed_time_is_formatted_as_minutes_then_hours() {
    assert_eq!(format_elapsed(0), "00:00");
    assert_eq!(format_elapsed(999), "00:00");
    assert_eq!(format_elapsed(65_000), "01:05");
    assert_eq!(format_elapsed(3_599_000), "59:59");
    assert_eq!(format_elapsed(3_600_000), "1:00:00");
    assert_eq!(format_elapsed(3_661_000), "1:01:01");
}

#[test]
fn payload_and_state_parse_tolerantly_and_guard_state_version() {
    let parsed = RecordControlPayload::parse(&serde_json::json!({
        "sessionId": "s1",
        "mode": "REGION",
        "windowTitle": "My Window",
        "microphone": true
    }));
    assert_eq!(parsed.session_id, "s1");
    assert_eq!(parsed.mode, "region");
    assert_eq!(parsed.title, "My Window");
    assert!(parsed.microphone);
    let empty = RecordControlPayload::parse(&serde_json::json!({}));
    assert_eq!(empty, RecordControlPayload::default());
    assert!(RecordControlPayload::from_json_text("[]").is_err());

    let state = RecordControlState::parse(&serde_json::json!({
        "status": "paused",
        "elapsedMs": 4200,
        "microphoneMuted": true,
        "stateVersion": 7
    }));
    assert_eq!(state.status, RecordStatus::Paused);
    assert_eq!(state.elapsed_ms, 4200);
    assert!(state.microphone_muted);
    assert_eq!(state.state_version, 7);
    assert_eq!(
        RecordControlState::parse(&serde_json::json!({})).status,
        RecordStatus::Idle
    );
    assert_eq!(RecordStatus::parse("recording").as_str(), "recording");
    assert!(RecordStatus::Recording.active());
    assert!(!RecordStatus::Finalizing.active());

    let mut current = state.clone();
    let older = RecordControlState {
        state_version: 6,
        status: RecordStatus::Recording,
        ..state.clone()
    };
    assert!(!current.adopt(older));
    assert_eq!(current.status, RecordStatus::Paused);
    let newer = RecordControlState {
        state_version: 8,
        status: RecordStatus::Recording,
        ..state.clone()
    };
    assert!(current.adopt(newer));
    assert_eq!(current.status, RecordStatus::Recording);
}

#[test]
fn more_emits_show_more_for_the_webview_fallback() {
    for state in [
        recording(),
        RecordControlState {
            status: RecordStatus::Paused,
            ..recording()
        },
    ] {
        let mut harness = build_harness(payload(), state, Mode::Light, Language::ZhCn);
        harness.get_by_label("更多").click();
        harness.run();
        assert!(harness
            .state()
            .actions
            .contains(&RecordControlAction::ShowMore));
    }
}

#[test]
fn the_bar_shows_the_capture_mode_and_the_system_audio_badge() {
    let mut harness = build_harness(payload(), recording(), Mode::Light, Language::ZhCn);
    harness.run();
    assert!(harness.get_all_by_label("全屏").count() >= 1);
    assert!(harness.get_all_by_label("系统音").count() >= 1);
    assert!(harness.state().payload.mode == "display");

    let mut region = payload();
    region.mode = "region".to_owned();
    region.system_audio = false;
    let mut harness = build_harness(region, recording(), Mode::Light, Language::ZhCn);
    harness.run();
    assert!(harness.get_all_by_label("区域").count() >= 1);
    assert_eq!(harness.query_all_by_label("系统音").count(), 0);

    let parsed =
        RecordControlPayload::parse(&serde_json::json!({ "systemAudio": true, "mode": "window" }));
    assert!(parsed.system_audio);
    assert_eq!(parsed.mode, "window");
}

#[test]
fn error_text_and_save_progress_show_in_the_bar() {
    let state = RecordControlState {
        error: "保存失败".to_owned(),
        ..recording()
    };
    let mut harness = build_harness(payload(), state, Mode::Light, Language::ZhCn);
    harness.run();
    assert!(harness.get_all_by_label("保存失败").count() >= 1);

    let state = RecordControlState {
        save_progress: "正在生成 MP4".to_owned(),
        ..recording()
    };
    let mut harness = build_harness(payload(), state, Mode::Light, Language::ZhCn);
    harness.run();
    assert!(harness.get_all_by_label("正在生成 MP4").count() >= 1);

    let parsed = RecordControlState::parse(&serde_json::json!({
        "error": "boom",
        "saveProgress": "50%"
    }));
    assert_eq!(parsed.error, "boom");
    assert_eq!(parsed.save_progress, "50%");
}
