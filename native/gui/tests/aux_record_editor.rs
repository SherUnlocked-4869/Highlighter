//! Headless tests for the native record-editor renderer seed.

use std::collections::BTreeSet;
use std::path::Path;

use egui::{Color32, Key, Modifiers};
use egui_kittest::kittest::{NodeT, Queryable};
use egui_kittest::Harness;
use highlighter_gui::aux_record_editor::{
    available_export_fps, frame_step_ms, gif_frames, recovery_message_key, render,
    salvage_status_text, DraftStatus, ExportFormat, ExportFps, ExportQuality, ExportResolution,
    ExportStatus, KeepRange, RecordEditorAction, RecordEditorCtx, RecordEditorPayload,
    RecordEditorState, SalvageStatus, TrimEdge, ZoomSegment, HISTORY_LIMIT, MAX_ZOOM_SEGMENTS,
};
use highlighter_gui::i18n::Language;
use highlighter_gui::theme::{Mode, Theme};

const WIDTH: u32 = 1120;
const HEIGHT: u32 = 760;
const ACCENT: Color32 = Color32::from_rgb(0xc2, 0x41, 0x0c);

struct EditorWindow {
    payload: RecordEditorPayload,
    state: RecordEditorState,
    theme: Theme,
    lang: Language,
    actions: Vec<RecordEditorAction>,
    preview: Option<egui::TextureHandle>,
}

impl EditorWindow {
    fn new(
        payload: RecordEditorPayload,
        state: RecordEditorState,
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
            theme,
            lang,
            actions: Vec::new(),
            preview: None,
        }
    }
}

impl eframe::App for EditorWindow {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(self.theme.palette.bg))
            .show(ctx, |ui| {
                let action = {
                    let editor_ctx = RecordEditorCtx {
                        palette: &self.theme.palette,
                        lang: self.lang,
                        preview: self.preview.as_ref(),
                    };
                    render(ui, &self.payload, &mut self.state, &editor_ctx)
                };
                if action != RecordEditorAction::None {
                    self.actions.push(action);
                }
            });
    }
}

fn payload() -> RecordEditorPayload {
    RecordEditorPayload {
        project_id: "project-1".to_owned(),
        name: "Demo recording".to_owned(),
        recovery: "ready".to_owned(),
        duration_ms: 15_000,
        width: 1920,
        height: 1080,
        frame_rate: 30,
        audio_tracks: 1,
        audio_codec: "aac".to_owned(),
        edit_revision: 1,
        keep_ranges: Vec::new(),
        zoom_segments: Vec::new(),
        recovery_error_code: String::new(),
    }
}

fn build_harness(
    payload: RecordEditorPayload,
    state: RecordEditorState,
    mode: Mode,
    lang: Language,
) -> Harness<'static, EditorWindow> {
    Harness::builder()
        .with_size(egui::vec2(WIDTH as f32, HEIGHT as f32))
        .with_pixels_per_point(1.0)
        .with_theme(match mode {
            Mode::Light => egui::Theme::Light,
            Mode::Dark => egui::Theme::Dark,
        })
        .wgpu()
        .build_eframe(move |cc| EditorWindow::new(payload, state, mode, lang, cc))
}

/// Same window, but with a 10 ms frame clock so egui playback timing is deterministic
/// and the 16 ms repaint request stays a delayed (not immediate) repaint.
fn build_playback_harness(
    payload: RecordEditorPayload,
    state: RecordEditorState,
) -> Harness<'static, EditorWindow> {
    Harness::builder()
        .with_size(egui::vec2(WIDTH as f32, HEIGHT as f32))
        .with_pixels_per_point(1.0)
        .with_theme(egui::Theme::Light)
        .with_step_dt(0.01)
        .wgpu()
        .build_eframe(move |cc| EditorWindow::new(payload, state, Mode::Light, Language::ZhCn, cc))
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
fn renders_the_editor_summary_and_trim_range_in_light_and_dark() {
    for (mode, suffix) in [(Mode::Light, "light"), (Mode::Dark, "dark")] {
        let p = payload();
        let state = RecordEditorState::new(&p);
        let mut harness = build_harness(p, state, mode, Language::ZhCn);
        harness.run();
        assert!(harness.get_all_by_label("Highlighter 录屏编辑器").count() >= 1);
        assert!(harness.get_all_by_label("Demo recording").count() >= 1);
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
        save_screenshot(&image, &format!("record-editor-{suffix}"));
    }
}

#[test]
fn export_uses_the_current_trim_selection_and_close_emits_close() {
    let p = payload();
    let mut state = RecordEditorState::new(&p);
    state.set_trim_range(1000, 5000);
    let mut harness = build_harness(p, state, Mode::Light, Language::ZhCn);
    harness.get_by_label("导出").click();
    harness.run();
    assert!(harness
        .state()
        .actions
        .contains(&RecordEditorAction::Export {
            segments: vec![(1000, 5000)],
            format: ExportFormat::Mp4,
            resolution: ExportResolution::Source,
            quality: ExportQuality::Standard,
            video_fps: ExportFps::Source,
            gif_fps: 15,
            gif_edge: 1280,
            zoom_segments: vec![],
        }));

    let p = payload();
    let state = RecordEditorState::new(&p);
    let mut harness = build_harness(p, state, Mode::Light, Language::ZhCn);
    harness.get_by_label("关闭编辑器").click();
    harness.run();
    assert!(harness.state().actions.contains(&RecordEditorAction::Close));
}

#[test]
fn full_range_resets_the_selection_and_defaults_cover_the_duration() {
    let p = payload();
    let mut state = RecordEditorState::new(&p);
    assert_eq!(state.trim_start_ms(), 0);
    assert_eq!(state.trim_end_ms(), 15_000);
    state.set_trim_range(2000, 4000);
    let mut harness = build_harness(p.clone(), state, Mode::Light, Language::ZhCn);
    harness.get_by_label("恢复完整范围").click();
    harness.run();
    assert_eq!(harness.state().state.trim_start_ms(), 0);
    assert_eq!(harness.state().state.trim_end_ms(), 15_000);
}

#[test]
fn payload_parsing_reads_the_editor_init_payload_shape() {
    let parsed = RecordEditorPayload::parse(&serde_json::json!({
        "project": { "id": "p1", "name": "Take 1" },
        "recovery": { "state": "recoverable", "errorCode": "interrupted" },
        "metadata": {
            "durationMs": 42000,
            "video": { "width": 1280, "height": 720, "frameRate": 60 },
            "audio": { "tracks": 2, "codec": "opus" }
        }
    }));
    assert_eq!(parsed.project_id, "p1");
    assert_eq!(parsed.name, "Take 1");
    assert_eq!(parsed.recovery, "recoverable");
    assert_eq!(parsed.recovery_error_code, "interrupted");
    assert_eq!(parsed.duration_ms, 42_000);
    assert_eq!(
        (parsed.width, parsed.height, parsed.frame_rate),
        (1280, 720, 60)
    );
    assert_eq!(parsed.audio_tracks, 2);
    assert_eq!(parsed.audio_codec, "opus");
    assert_eq!(
        RecordEditorPayload::parse(&serde_json::json!({})),
        RecordEditorPayload::default()
    );
    assert!(RecordEditorPayload::from_json_text("[]").is_err());
}

#[test]
fn export_settings_choices_update_state_and_travel_in_the_export_action() {
    let p = payload();
    let state = RecordEditorState::new(&p);
    let mut harness = build_harness(p, state, Mode::Light, Language::ZhCn);
    harness.run();
    harness.get_by_label("720p（长边上限 1280）").click();
    harness.run();
    assert_eq!(harness.state().state.resolution, ExportResolution::P720);
    harness.get_by_label("高清").click();
    harness.run();
    assert_eq!(harness.state().state.quality, ExportQuality::High);
    harness.get_by_label("30 FPS").click();
    harness.run();
    assert_eq!(harness.state().state.video_fps, ExportFps::Fps30);
    harness.get_by_label("GIF 动图").click();
    harness.run();
    assert_eq!(harness.state().state.format, ExportFormat::Gif);
    assert_eq!(
        harness.query_all_by_label("720p（长边上限 1280）").count(),
        0,
        "video-only controls are hidden in GIF mode"
    );
    harness.get_by_label("640").click();
    harness.run();
    harness.get_by_label("20 FPS").click();
    harness.run();
    assert_eq!(harness.state().state.gif_edge, 640);
    assert_eq!(harness.state().state.gif_fps, 20);
    harness.get_by_label("导出").click();
    harness.run();
    assert!(harness
        .state()
        .actions
        .contains(&RecordEditorAction::Export {
            segments: vec![(0, 15_000)],
            format: ExportFormat::Gif,
            resolution: ExportResolution::P720,
            quality: ExportQuality::High,
            video_fps: ExportFps::Fps30,
            gif_fps: 20,
            gif_edge: 640,
            zoom_segments: vec![],
        }));
    assert_eq!(ExportFormat::all().len(), 3);
    assert_eq!(ExportResolution::P480.as_str(), "480p");
    assert_eq!(
        ExportQuality::Ultra.label_key(),
        "recording.editor.quality.ultra"
    );
}

#[test]
fn export_status_line_covers_queued_running_and_terminal_states() {
    let p = payload();
    let state = RecordEditorState::new(&p);
    let idle = build_harness(p.clone(), state, Mode::Light, Language::ZhCn);
    assert_eq!(idle.state().state.export_status, ExportStatus::Idle);
    assert_eq!(idle.query_all_by_label("导出排队中…").count(), 0);

    let mut state = RecordEditorState::new(&p);
    state.export_status = ExportStatus::Running;
    let running = build_harness(p.clone(), state, Mode::Light, Language::ZhCn);
    assert!(running.get_all_by_label("正在导出…").count() >= 1);

    let mut state = RecordEditorState::new(&p);
    state.export_status = ExportStatus::Succeeded;
    state.export_detail = "D:/out/clip.mp4".to_owned();
    let done = build_harness(p.clone(), state, Mode::Light, Language::ZhCn);
    assert!(done.get_all_by_label("导出完成 D:/out/clip.mp4").count() >= 1);

    let mut state = RecordEditorState::new(&p);
    state.export_status = ExportStatus::Failed;
    state.export_detail = "not-ready".to_owned();
    let failed = build_harness(p, state, Mode::Dark, Language::EnUs);
    assert!(failed.get_all_by_label("Export failed not-ready").count() >= 1);

    assert_eq!(ExportStatus::parse("queued"), ExportStatus::Queued);
    assert_eq!(ExportStatus::parse("cancelled"), ExportStatus::Cancelled);
    assert_eq!(ExportStatus::parse("??"), ExportStatus::Idle);
    assert!(ExportStatus::Succeeded.is_terminal());
    assert!(!ExportStatus::Running.is_terminal());
}

#[test]
fn reload_button_emits_the_reload_action() {
    let p = payload();
    let state = RecordEditorState::new(&p);
    let mut harness = build_harness(p, state, Mode::Light, Language::ZhCn);
    harness.get_by_label("重新载入").click();
    harness.run();
    assert!(harness
        .state()
        .actions
        .contains(&RecordEditorAction::Reload));
}

#[test]
fn a_preview_texture_is_drawn_inside_the_stage() {
    let p = payload();
    let state = RecordEditorState::new(&p);
    let mut harness = build_harness(p, state, Mode::Light, Language::ZhCn);
    let pixels = [0u8, 255, 0, 255].repeat(16);
    let image = egui::ColorImage::from_rgba_unmultiplied([4, 4], &pixels);
    let texture = harness.ctx.load_texture(
        "record-editor-preview-test",
        image,
        egui::TextureOptions::LINEAR,
    );
    harness.state_mut().preview = Some(texture);
    harness.run();
    let rendered = harness
        .render()
        .expect("wgpu renderer should produce an image");
    let green = rendered
        .pixels()
        .filter(|pixel| pixel[1] > 180 && pixel[0] < 120 && pixel[2] < 120)
        .count();
    assert!(
        green > 50,
        "preview texture did not reach the stage: {green} green pixels"
    );

    assert_eq!(
        highlighter_gui::aux_record_editor::decode_base64("aGk="),
        Some(b"hi".to_vec())
    );
    assert_eq!(
        highlighter_gui::aux_record_editor::decode_base64("aGk"),
        Some(b"hi".to_vec())
    );
    assert_eq!(
        highlighter_gui::aux_record_editor::decode_base64("!!"),
        None
    );
    assert_eq!(
        highlighter_gui::aux_record_editor::decode_base64(""),
        Some(Vec::new())
    );
}

#[test]
fn trim_state_starts_idle_and_reports_drag_flag() {
    let p = payload();
    let state = RecordEditorState::new(&p);
    assert!(!state.is_dragging());
    assert_eq!(state.trim_start_ms(), 0);
}

#[test]
fn frame_stepping_moves_the_playhead_by_the_payload_frame_rate() {
    let p = payload();
    assert_eq!(frame_step_ms(&p), 33);
    let mut fast = payload();
    fast.frame_rate = 60;
    assert_eq!(frame_step_ms(&fast), 17);
    let mut unknown = payload();
    unknown.frame_rate = 0;
    assert_eq!(frame_step_ms(&unknown), 33, "30 fps fallback");

    let state = RecordEditorState::new(&p);
    let mut harness = build_harness(p.clone(), state, Mode::Light, Language::ZhCn);
    harness.get_by_label("下一帧").click();
    harness.run();
    assert_eq!(harness.state().state.cursor_ms, 33);
    harness.get_by_label("下一帧").click();
    harness.run();
    assert_eq!(harness.state().state.cursor_ms, 66);
    harness.get_by_label("上一帧").click();
    harness.run();
    assert_eq!(harness.state().state.cursor_ms, 33);
    assert_eq!(harness.state().state.trim_start_ms(), 0);
    assert_eq!(harness.state().state.trim_end_ms(), 15_000);

    // The cursor is independent of trim_start: stepping never moves the selection.
    let mut state = RecordEditorState::new(&p);
    state.set_trim_range(5000, 8000);
    state.cursor_ms = 4990;
    state.step_frame(&p, true);
    assert_eq!(state.cursor_ms, 5023);
    assert_eq!((state.trim_start_ms(), state.trim_end_ms()), (5000, 8000));
    state.step_frame(&p, false);
    assert_eq!(state.cursor_ms, 4990);

    state.cursor_ms = 0;
    state.step_frame(&p, false);
    assert_eq!(state.cursor_ms, 0, "stepping back at zero stays at zero");
    state.cursor_ms = 15_000;
    state.step_frame(&p, true);
    assert_eq!(
        state.cursor_ms, 15_000,
        "stepping forward stops at the duration"
    );
}

#[test]
fn preview_time_follows_the_cursor_and_clamps_to_the_last_frame() {
    let p = payload();
    let mut state = RecordEditorState::new(&p);
    assert_eq!(state.preview_time_ms(&p), 0);
    state.cursor_ms = 4321;
    state.set_trim_range(7000, 15_000);
    assert_eq!(
        state.preview_time_ms(&p),
        4321,
        "the preview is driven by the cursor, not by trim_start"
    );
    state.cursor_ms = 15_000;
    assert_eq!(state.preview_time_ms(&p), 14_999);
    state.cursor_ms = 999_999;
    assert_eq!(state.preview_time_ms(&p), 14_999);

    state.seek_to(&p, 1234);
    assert_eq!(state.cursor_ms, 1234);
    state.seek_to(&p, 99_999);
    assert_eq!(state.cursor_ms, 15_000);
}

#[test]
fn playback_advances_the_cursor_inside_the_trim_range_and_stops_at_its_end() {
    let p = payload();
    let mut state = RecordEditorState::new(&p);
    state.set_trim_range(1000, 2000);
    state.cursor_ms = 1500;
    assert_eq!(state.preview_time_ms(&p), 1500);

    state.toggle_playback(&p, 10.0);
    assert!(state.playing);
    assert!(!state.advance_playback(250.0, &p));
    assert_eq!(state.cursor_ms, 1750);
    assert_eq!(
        state.preview_time_ms(&p),
        1750,
        "preview follows the cursor during playback"
    );
    assert!(state.advance_playback(250.0, &p));
    assert_eq!(state.cursor_ms, 2000);
    assert!(!state.playing, "playback stops when it reaches trim_end");

    state.toggle_playback(&p, 20.0);
    assert!(state.playing);
    assert_eq!(
        state.cursor_ms, 1000,
        "play restarts at trim_start from the end"
    );
    state.step_frame(&p, true);
    assert!(!state.playing, "stepping stops playback");
    assert_eq!(state.cursor_ms, 1033);
    state.toggle_playback(&p, 30.0);
    state.toggle_playback(&p, 30.0);
    assert!(!state.playing, "a second toggle pauses");
}

#[test]
fn play_button_advances_with_the_egui_clock_and_pause_stops_it() {
    let p = payload();
    let mut state = RecordEditorState::new(&p);
    state.set_trim_range(1000, 1200);
    state.cursor_ms = 1000;
    let mut harness = build_playback_harness(p.clone(), state);
    harness.get_by_label("播放").click();
    // One `step` consumes the queued pointer events; `run` would keep stepping while
    // the playback repaint request is pending.
    harness.step();
    assert!(harness.state().state.playing);
    assert_eq!(harness.state().state.cursor_ms, 1000);

    harness.step();
    assert_eq!(harness.state().state.cursor_ms, 1010);
    harness.step();
    assert_eq!(harness.state().state.cursor_ms, 1020);
    assert!(harness.state().state.playing);

    harness.get_by_label("暂停").click();
    harness.step();
    assert!(!harness.state().state.playing);
    let paused = harness.state().state.cursor_ms;
    harness.step();
    assert_eq!(harness.state().state.cursor_ms, paused);

    harness.get_by_label("播放").click();
    harness.step();
    assert!(harness.state().state.playing);
    for _ in 0..30 {
        harness.step();
    }
    assert!(!harness.state().state.playing);
    assert_eq!(harness.state().state.cursor_ms, 1200);
}

#[test]
fn the_web_editor_button_emits_the_open_webview_action() {
    for (lang, label) in [
        (Language::ZhCn, "在网页编辑器中打开"),
        (Language::EnUs, "Open in web editor"),
    ] {
        let p = payload();
        let state = RecordEditorState::new(&p);
        let mut harness = build_harness(p, state, Mode::Light, lang);
        harness.get_by_label(label).click();
        harness.run();
        assert!(harness
            .state()
            .actions
            .contains(&RecordEditorAction::OpenWebView));
    }
}

#[test]
fn webview_handoff_error_is_rendered_in_the_editor() {
    let p = payload();
    let mut state = RecordEditorState::new(&p);
    state.webview_error = "not-native".to_owned();
    let harness = build_harness(p, state, Mode::Light, Language::ZhCn);
    assert!(
        harness
            .get_all_by_label("无法打开网页编辑器 not-native")
            .count()
            >= 1
    );
}

#[test]
fn the_web_editor_escape_hatch_hint_points_at_advanced_edits() {
    for (lang, hint) in [
        (
            Language::ZhCn,
            "演示样式、音频增益等高级编辑：请点「在网页编辑器中打开」。",
        ),
        (
            Language::EnUs,
            "Demo style or audio gain: use “Open in web editor”.",
        ),
    ] {
        let p = payload();
        let state = RecordEditorState::new(&p);
        let harness = build_harness(p, state, Mode::Light, lang);
        assert!(
            harness.get_all_by_label(hint).count() >= 1,
            "the escape-hatch hint is rendered"
        );
    }
}

#[test]
fn payload_reads_edit_revision_and_every_keep_range_for_the_trim_initial_state() {
    let parsed = RecordEditorPayload::parse(&serde_json::json!({
        "project": {
            "id": "p1",
            "name": "Take 1",
            "edit": {
                "revision": 7,
                "keepRanges": [
                    { "id": "keep-1", "startMs": 1000, "endMs": 5000 },
                    { "id": "keep-2", "startMs": 6000, "endMs": 8000 }
                ]
            }
        },
        "metadata": { "durationMs": 15000 }
    }));
    assert_eq!(parsed.edit_revision, 7);
    assert_eq!(
        parsed.keep_ranges,
        vec![
            KeepRange::new("keep-1", 1000, 5000),
            KeepRange::new("keep-2", 6000, 8000)
        ]
    );
    let state = RecordEditorState::new(&parsed);
    assert_eq!((state.trim_start_ms(), state.trim_end_ms()), (1000, 5000));
    assert_eq!(
        state.keep_ranges.len(),
        2,
        "every range is loaded, not only the first"
    );
    assert_eq!(state.keep_ranges[1].start_ms, 6000);
    assert_eq!(
        state.duration_ms(),
        6000,
        "the kept duration is the sum of the segments"
    );
    assert_eq!(state.revision, 7);
    assert!(!state.has_unsaved_trim());

    // The schema normaliser's rules: sorted by start, overlapping entries dropped (not
    // clamped), out-of-bounds and reversed entries dropped, ids preserved (defaulted when
    // absent), exactly like normalizeKeepRanges in shared/recording-project-schema.js.
    let mixed = RecordEditorPayload::parse(&serde_json::json!({
        "project": {
            "edit": {
                "revision": 2,
                "keepRanges": [
                    { "id": "b", "startMs": 6000, "endMs": 8000 },
                    { "id": "a", "startMs": 1000, "endMs": 5000 },
                    { "id": "overlap", "startMs": 4000, "endMs": 7000 },
                    { "id": "out-of-bounds", "startMs": 9000, "endMs": 20000 },
                    { "id": "reversed", "startMs": 5000, "endMs": 1000 }
                ]
            }
        },
        "metadata": { "durationMs": 15000 }
    }));
    assert_eq!(
        mixed.keep_ranges,
        vec![
            KeepRange::new("a", 1000, 5000),
            KeepRange::new("b", 6000, 8000)
        ],
        "sorted by start, overlapping/out-of-bounds/reversed entries dropped"
    );

    // An unnamed range gets the schema's positional id.
    let unnamed = RecordEditorPayload::parse(&serde_json::json!({
        "project": { "edit": { "keepRanges": [{ "startMs": 100, "endMs": 200 }, { "startMs": 300, "endMs": 400 }] } },
        "metadata": { "durationMs": 1000 }
    }));
    assert_eq!(unnamed.keep_ranges[0].id, "keep-1");
    assert_eq!(unnamed.keep_ranges[1].id, "keep-2");

    // An untouched project.edit has no revision/keepRanges: schema defaults apply
    // (revision 1, whole recording) so the first CAS save still matches.
    let untouched = RecordEditorPayload::parse(&serde_json::json!({
        "project": { "id": "p2", "edit": {} },
        "metadata": { "durationMs": 15000 }
    }));
    assert_eq!(untouched.edit_revision, 0);
    assert!(untouched.keep_ranges.is_empty());
    let state = RecordEditorState::new(&untouched);
    assert_eq!((state.trim_start_ms(), state.trim_end_ms()), (0, 15000));
    assert_eq!(state.revision, 1);

    // Out-of-bounds / reversed ranges mirror normalizeKeepRanges: fall back to full.
    for range in [
        serde_json::json!({ "startMs": 9000, "endMs": 20000 }),
        serde_json::json!({ "startMs": 5000, "endMs": 1000 }),
    ] {
        let bad = RecordEditorPayload::parse(&serde_json::json!({
            "project": { "edit": { "revision": 2, "keepRanges": [range] } },
            "metadata": { "durationMs": 15000 }
        }));
        let state = RecordEditorState::new(&bad);
        assert_eq!((state.trim_start_ms(), state.trim_end_ms()), (0, 15000));
    }

    // No keepRanges array means the whole recording, exactly like [] in the schema.
    let empty = RecordEditorPayload::parse(&serde_json::json!({
        "project": { "edit": { "revision": 3, "keepRanges": [] } },
        "metadata": { "durationMs": 15000 }
    }));
    assert!(empty.keep_ranges.is_empty());
    assert_eq!(RecordEditorState::new(&empty).trim_end_ms(), 15000);
}

#[test]
fn trim_reset_schedules_a_debounced_save_draft_action_with_the_current_revision() {
    let mut p = payload();
    p.keep_ranges = vec![KeepRange::new("keep-1", 1000, 5000)];
    let state = RecordEditorState::new(&p);
    assert_eq!((state.trim_start_ms(), state.trim_end_ms()), (1000, 5000));
    assert!(!state.has_unsaved_trim());
    let mut harness = build_playback_harness(p.clone(), state);
    harness.run();
    harness.get_by_label("恢复完整范围").click();
    harness.step();
    assert_eq!(harness.state().state.trim_start_ms(), 0);
    assert_eq!(harness.state().state.trim_end_ms(), 15_000);
    assert_eq!(harness.state().state.draft_status, DraftStatus::Dirty);
    assert!(
        !harness
            .state()
            .actions
            .iter()
            .any(|action| matches!(action, RecordEditorAction::SaveDraft { .. })),
        "the debounce has not elapsed yet"
    );

    let mut emitted = None;
    for _ in 0..200 {
        harness.step();
        if let Some(action) = harness
            .state()
            .actions
            .iter()
            .find(|action| matches!(action, RecordEditorAction::SaveDraft { .. }))
        {
            emitted = Some(action.clone());
            break;
        }
    }
    assert_eq!(
        emitted,
        Some(RecordEditorAction::SaveDraft {
            expected_revision: 1,
            ranges: vec![KeepRange::new("keep-1", 0, 15_000)],
            zoom_segments: vec![],
        })
    );
    assert_eq!(harness.state().state.draft_status, DraftStatus::Saving);

    // A successful reply adopts the new revision (the next CAS save uses it).
    harness.state_mut().state.apply_draft_saved(2);
    assert_eq!(harness.state().state.revision, 2);
    assert_eq!(harness.state().state.draft_status, DraftStatus::Saved);
    assert!(!harness.state().state.has_unsaved_trim());
    harness.step();
    assert!(harness.get_all_by_label("已自动保存").count() >= 1);
}

#[test]
fn draft_save_status_line_shows_saved_conflict_and_failure() {
    let p = payload();
    let mut state = RecordEditorState::new(&p);
    state.draft_status = DraftStatus::Saving;
    let saving = build_harness(p.clone(), state, Mode::Light, Language::ZhCn);
    assert!(saving.get_all_by_label("正在保存…").count() >= 1);

    let mut state = RecordEditorState::new(&p);
    state.draft_status = DraftStatus::Saved;
    let saved = build_harness(p.clone(), state, Mode::Light, Language::EnUs);
    assert!(saved.get_all_by_label("Saved").count() >= 1);

    let mut state = RecordEditorState::new(&p);
    state.draft_status = DraftStatus::Conflict;
    state.draft_error = "revision-conflict".to_owned();
    let conflict = build_harness(p.clone(), state, Mode::Light, Language::ZhCn);
    assert!(
        conflict
            .get_all_by_label("草稿版本冲突: revision-conflict")
            .count()
            >= 1
    );

    let mut state = RecordEditorState::new(&p);
    state.draft_status = DraftStatus::Failed;
    state.draft_error = "save-failed".to_owned();
    let failed = build_harness(p, state, Mode::Light, Language::EnUs);
    assert!(
        failed
            .get_all_by_label("Draft save failed: save-failed")
            .count()
            >= 1
    );
}

#[test]
fn conflict_reply_keeps_the_old_revision_and_shows_the_conflict_status() {
    let mut p = payload();
    p.keep_ranges = vec![KeepRange::new("keep-1", 1000, 5000)];
    let state = RecordEditorState::new(&p);
    let mut harness = build_playback_harness(p.clone(), state);
    harness.run();
    harness.get_by_label("恢复完整范围").click();
    harness.step();
    for _ in 0..200 {
        harness.step();
        if harness
            .state()
            .actions
            .iter()
            .any(|action| matches!(action, RecordEditorAction::SaveDraft { .. }))
        {
            break;
        }
    }
    assert_eq!(harness.state().state.draft_status, DraftStatus::Saving);
    harness
        .state_mut()
        .state
        .apply_draft_failed("revision-conflict");
    assert_eq!(harness.state().state.draft_status, DraftStatus::Conflict);
    assert_eq!(harness.state().state.draft_error, "revision-conflict");
    assert_eq!(
        harness.state().state.revision,
        1,
        "a conflict must not adopt the current revision"
    );
    assert!(harness.state().state.has_unsaved_trim());
    harness.state_mut().state.apply_draft_saved(9);
    assert_eq!(
        harness.state().state.revision,
        1,
        "a stale reply is ignored after a conflict"
    );
    harness.step();
    assert!(
        harness
            .get_all_by_label("草稿版本冲突: revision-conflict")
            .count()
            >= 1
    );
}

#[test]
fn closing_with_an_unsaved_trim_queues_a_draft_save_before_closing() {
    let mut p = payload();
    p.keep_ranges = vec![KeepRange::new("keep-1", 1000, 5000)];
    let mut state = RecordEditorState::new(&p);
    state.set_trim_range(0, 15000);
    let mut harness = build_playback_harness(p, state);
    harness.run();
    harness.get_by_label("关闭编辑器").click();
    harness.step();
    assert!(
        harness
            .state()
            .actions
            .contains(&RecordEditorAction::SaveDraft {
                expected_revision: 1,
                ranges: vec![KeepRange::new("keep-1", 0, 15000)],
                zoom_segments: vec![],
            }),
        "the close click flushes the dirty trim instead of closing"
    );
    assert!(!harness.state().actions.contains(&RecordEditorAction::Close));
    assert!(harness.state().state.close_after_save);

    harness.state_mut().state.apply_draft_saved(3);
    assert_eq!(harness.state().state.revision, 3);
    assert!(harness.state_mut().state.take_close_after_save());
}

#[test]
fn ending_a_trim_drag_marks_the_draft_dirty_for_the_autosave() {
    let source = include_str!("../src/aux_record_editor.rs");
    let start = source
        .find("if track_response.drag_stopped()")
        .expect("the trim track handles a finished drag");
    let block = source[start..]
        .lines()
        .take(20)
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        block.contains("state.mark_draft_dirty(now_s)"),
        "the drag end starts the autosave debounce: {block}"
    );
}

#[test]
fn rename_button_opens_an_inline_field_and_emits_the_rename_action() {
    let p = payload();
    let state = RecordEditorState::new(&p);
    let mut harness = build_harness(p, state, Mode::Light, Language::ZhCn);
    harness.run();
    harness.get_by_label("重命名").click();
    harness.run();
    assert!(harness.state().state.rename_active);
    assert_eq!(harness.state().state.rename_draft, "Demo recording");

    // Replace the prefilled name with typed input through the AccessKit text-input channel.
    harness.state_mut().state.rename_draft.clear();
    harness.run();
    harness
        .get_by_role(egui::accesskit::Role::TextInput)
        .click();
    harness.step();
    harness
        .get_by_role(egui::accesskit::Role::TextInput)
        .type_text("  New name  ");
    harness.step();
    harness.get_by_label("保存").click();
    harness.step();
    assert!(harness
        .state()
        .actions
        .contains(&RecordEditorAction::Rename {
            name: "New name".to_owned(),
        }));
    assert!(harness.state().state.rename_pending);
    assert!(harness.state().state.rename_active);

    // The host applies the reply and updates the payload name the header renders.
    harness.state_mut().state.apply_rename_saved("New name");
    harness.state_mut().payload.name = "New name".to_owned();
    harness.run();
    assert!(!harness.state().state.rename_active);
    assert!(!harness.state().state.rename_pending);
    assert!(harness.get_all_by_label("New name").count() >= 1);

    // English labels work too; Cancel closes the field without an action.
    let p = payload();
    let state = RecordEditorState::new(&p);
    let mut harness = build_harness(p, state, Mode::Light, Language::EnUs);
    harness.get_by_label("Rename").click();
    harness.run();
    assert!(harness.state().state.rename_active);
    assert!(harness.get_all_by_label("Save").count() >= 1);
    harness.get_by_label("Cancel").click();
    harness.run();
    assert!(!harness.state().state.rename_active);
    assert!(!harness
        .state()
        .actions
        .iter()
        .any(|action| matches!(action, RecordEditorAction::Rename { .. })));
}

#[test]
fn rename_rejects_an_empty_name_and_shows_the_failure_code() {
    let p = payload();
    let state = RecordEditorState::new(&p);
    let mut harness = build_harness(p, state, Mode::Light, Language::ZhCn);
    harness.get_by_label("重命名").click();
    harness.run();
    harness.state_mut().state.rename_draft = "   ".to_owned();
    harness.run();
    harness.get_by_label("保存").click();
    harness.run();
    assert!(!harness
        .state()
        .actions
        .iter()
        .any(|action| matches!(action, RecordEditorAction::Rename { .. })));
    assert_eq!(harness.state().state.rename_error, "invalid-name");
    assert!(harness.get_all_by_label("重命名失败: invalid-name").count() >= 1);

    harness.state_mut().state.rename_draft = "Taken".to_owned();
    harness.run();
    harness.get_by_label("保存").click();
    harness.step();
    assert!(harness.state().state.rename_pending);
    harness
        .state_mut()
        .state
        .apply_rename_failed("invalid-name");
    harness.run();
    assert!(!harness.state().state.rename_pending);
    assert!(harness.state().state.rename_active);
    assert_eq!(harness.state().state.rename_error, "invalid-name");

    let mut state = RecordEditorState::new(&payload());
    state.begin_rename(&payload());
    state.rename_draft = "Saved name".to_owned();
    assert_eq!(state.submit_rename(), Some("Saved name".to_owned()));
    assert_eq!(
        state.submit_rename(),
        None,
        "a pending rename is not sent twice"
    );
    state.cancel_rename();
    assert!(!state.rename_active);
    assert!(state.rename_error.is_empty());
}

#[test]
fn reveal_button_emits_the_reveal_action_and_shows_its_error() {
    for (lang, label) in [
        (Language::ZhCn, "打开素材文件夹"),
        (Language::EnUs, "Open source folder"),
    ] {
        let p = payload();
        let state = RecordEditorState::new(&p);
        let mut harness = build_harness(p, state, Mode::Light, lang);
        harness.get_by_label(label).click();
        harness.run();
        assert!(harness
            .state()
            .actions
            .contains(&RecordEditorAction::Reveal));
    }

    let p = payload();
    let mut state = RecordEditorState::new(&p);
    state.reveal_error = "unavailable".to_owned();
    let harness = build_harness(p, state, Mode::Light, Language::EnUs);
    assert!(
        harness
            .get_all_by_label("Could not open source folder: unavailable")
            .count()
            >= 1
    );
}

#[test]
fn cancel_export_is_offered_only_while_an_export_is_active() {
    let p = payload();
    for status in [
        ExportStatus::Idle,
        ExportStatus::Succeeded,
        ExportStatus::Cancelled,
    ] {
        let mut state = RecordEditorState::new(&p);
        state.export_status = status;
        let harness = build_harness(p.clone(), state, Mode::Light, Language::ZhCn);
        assert_eq!(
            harness.query_all_by_label("取消导出").count(),
            0,
            "{status:?}"
        );
    }

    let mut state = RecordEditorState::new(&p);
    state.export_status = ExportStatus::Queued;
    let harness = build_harness(p.clone(), state, Mode::Light, Language::ZhCn);
    assert!(harness.query_all_by_label("取消导出").count() >= 1);

    let mut state = RecordEditorState::new(&p);
    state.export_status = ExportStatus::Running;
    let mut harness = build_harness(p.clone(), state, Mode::Light, Language::ZhCn);
    harness.get_by_label("取消导出").click();
    harness.step();
    harness.step();
    assert!(harness
        .state()
        .actions
        .contains(&RecordEditorAction::CancelExport));
    assert!(harness.state().state.export_cancel_pending);
    assert_eq!(
        harness.query_all_by_label("取消导出").count(),
        0,
        "pending cancel replaces the button with a spinner"
    );

    // Host answer: cancelling → polling continues and the cancelling line is shown.
    harness
        .state_mut()
        .state
        .apply_export_cancel_result(true, "cancelling", "");
    harness.run();
    assert_eq!(
        harness.state().state.export_status,
        ExportStatus::Cancelling
    );
    assert!(!harness.state().state.export_cancel_pending);
    assert!(harness.get_all_by_label("正在取消…").count() >= 1);
    assert_eq!(harness.query_all_by_label("取消导出").count(), 0);

    harness
        .state_mut()
        .state
        .apply_export_cancel_result(true, "cancelled", "");
    assert_eq!(harness.state().state.export_status, ExportStatus::Cancelled);
    assert!(harness.state().state.export_status.is_terminal());

    // publish-in-progress: the export is still running, the code is shown next to the line.
    let mut state = RecordEditorState::new(&p);
    state.export_status = ExportStatus::Running;
    state.apply_export_cancel_result(false, "publishing", "publish-in-progress");
    assert_eq!(state.export_status, ExportStatus::Running);
    assert_eq!(state.export_cancel_error, "publish-in-progress");
    let harness = build_harness(p, state, Mode::Light, Language::EnUs);
    assert!(
        harness
            .get_all_by_label("Cancel export failed: publish-in-progress")
            .count()
            >= 1
    );
}

#[test]
fn export_status_polls_feed_progress_and_the_cancelling_state() {
    let p = payload();
    let mut state = RecordEditorState::new(&p);
    state.export_status = ExportStatus::Running;
    state.export_progress = Some(42);
    let harness = build_harness(p.clone(), state, Mode::Light, Language::ZhCn);
    assert!(harness.get_all_by_label("正在导出… 42%").count() >= 1);

    let mut state = RecordEditorState::new(&p);
    state.export_status = ExportStatus::Queued;
    state.export_progress = Some(7);
    let harness = build_harness(p.clone(), state, Mode::Light, Language::EnUs);
    assert!(harness.get_all_by_label("Queued for export… 7%").count() >= 1);

    let mut state = RecordEditorState::new(&p);
    state.apply_export_status(ExportStatus::Running, Some(42));
    assert_eq!(state.export_progress, Some(42));
    state.export_cancel_pending = true;
    state.export_cancel_error = "publish-in-progress".to_owned();
    state.apply_export_status(ExportStatus::Running, Some(180));
    assert_eq!(state.export_progress, Some(100));
    assert!(state.export_cancel_pending);
    assert_eq!(state.export_cancel_error, "publish-in-progress");
    state.apply_export_status(ExportStatus::Succeeded, Some(100));
    assert!(!state.export_cancel_pending);
    assert!(state.export_cancel_error.is_empty());
    assert_eq!(state.export_status, ExportStatus::Succeeded);

    assert_eq!(ExportStatus::parse("cancelling"), ExportStatus::Cancelling);
    assert!(!ExportStatus::Cancelling.is_terminal());

    state.export_detail = "stale".to_owned();
    state.export_progress = Some(50);
    state.export_cancel_error = "publish-in-progress".to_owned();
    state.export_accepted("D:/out.mp4".to_owned());
    assert_eq!(state.export_status, ExportStatus::Queued);
    assert_eq!(state.export_detail, "D:/out.mp4");
    assert_eq!(state.export_progress, None);
    assert!(state.export_cancel_error.is_empty());
}

#[test]
fn host_routes_the_new_record_editor_bridge_actions() {
    let source = include_str!("../src/auxiliary.rs");
    for needle in [
        "record.editor-rename",
        "record.editor-reveal",
        "record.editor-cancel-export",
        "record.editor-salvage",
        "record.editor-cancel-salvage",
        "record.editor-rerecord",
        "record.editor-back",
        "record_editor_rename_pending",
        "record_editor_reveal_pending",
        "record_editor_cancel_pending",
        "record_editor_salvage_pending",
        "record_editor_salvage_cancel_pending",
        "record_editor_rerecord_pending",
        "record_editor_back_pending",
        "\"videoFps\": video_fps.as_str()",
        "\"gifFps\": gif_fps",
        "\"gifEdge\": gif_edge",
        "\"segments\": segments",
        "\"ranges\": ranges",
    ] {
        assert!(source.contains(needle), "auxiliary.rs is missing {needle}");
    }
}

#[test]
fn gif_and_fps_choices_are_gated_by_format_and_source_rate() {
    assert_eq!(available_export_fps(0), vec![ExportFps::Source]);
    assert_eq!(available_export_fps(24), vec![ExportFps::Source]);
    assert_eq!(
        available_export_fps(30),
        vec![ExportFps::Source, ExportFps::Fps30]
    );
    assert_eq!(
        available_export_fps(60),
        vec![ExportFps::Source, ExportFps::Fps30, ExportFps::Fps60]
    );
    assert_eq!(ExportFps::Source.as_str(), "source");
    assert_eq!(ExportFps::Fps30.as_str(), "30");
    assert_eq!(ExportFps::Fps60.as_str(), "60");
    assert_eq!(gif_frames(15_000, 15), 225);
    assert_eq!(gif_frames(15_000, 20), 300);
    assert_eq!(gif_frames(0, 15), 0);

    let mut p = payload();
    p.frame_rate = 60;
    let state = RecordEditorState::new(&p);
    let harness = build_harness(p.clone(), state, Mode::Light, Language::EnUs);
    assert_eq!(harness.query_all_by_label("30 FPS").count(), 1);
    assert_eq!(harness.query_all_by_label("60 FPS").count(), 1);
    assert_eq!(
        harness.query_all_by_label("GIF long edge").count(),
        0,
        "GIF-only controls stay hidden for the default MP4 format"
    );

    // A 30 fps source must not be offered 60 fps (the exporter rejects fps above source).
    let p30 = payload();
    let harness30 = build_harness(
        p30.clone(),
        RecordEditorState::new(&p30),
        Mode::Light,
        Language::EnUs,
    );
    assert_eq!(harness30.query_all_by_label("30 FPS").count(), 1);
    assert_eq!(harness30.query_all_by_label("60 FPS").count(), 0);
}

#[test]
fn gif_controls_and_budget_guard_the_gif_export() {
    let p = payload();
    let mut state = RecordEditorState::new(&p);
    state.format = ExportFormat::Gif;
    state.gif_fps = 20;
    state.gif_edge = 640;
    let mut harness = build_harness(p.clone(), state, Mode::Light, Language::ZhCn);
    assert!(harness.get_all_by_label("GIF 长边").count() >= 1);
    assert_eq!(harness.query_all_by_label("导出帧率").count(), 0);
    assert_eq!(harness.query_all_by_label("约 300 帧").count(), 1);
    harness.get_by_label("480").click();
    harness.run();
    assert_eq!(harness.state().state.gif_edge, 480);
    harness.get_by_label("10 FPS").click();
    harness.run();
    assert_eq!(harness.state().state.gif_fps, 10);
    assert_eq!(harness.query_all_by_label("约 150 帧").count(), 1);

    // Out-of-budget selection: the shared error copy shows and export refuses to submit.
    let mut long = payload();
    long.duration_ms = 120_000;
    let mut over = RecordEditorState::new(&long);
    over.format = ExportFormat::Gif;
    over.set_trim_range(0, 60_001);
    let mut harness = build_harness(long.clone(), over, Mode::Light, Language::ZhCn);
    assert!(
        harness
            .get_all_by_label("GIF 时长不能超过 60 秒，请缩短选区")
            .count()
            >= 1
    );
    harness.get_by_label("导出").click();
    harness.run();
    assert!(
        harness.state().actions.is_empty(),
        "an over-budget GIF must not submit an export"
    );
    assert!(!harness.state().state.gif_export_allowed());

    // 60 s at 20 fps is exactly the 1200-frame budget.
    let mut max = RecordEditorState::new(&long);
    max.format = ExportFormat::Gif;
    max.gif_fps = 20;
    max.set_trim_range(0, 60_000);
    assert!(max.gif_export_allowed());
    assert_eq!(gif_frames(60_000, 20), 1200);
}

#[test]
fn renders_the_recovery_banner_in_light_and_dark() {
    for (mode, suffix) in [(Mode::Light, "light"), (Mode::Dark, "dark")] {
        let mut p = payload();
        p.recovery = "recoverable".to_owned();
        p.recovery_error_code = "interrupted".to_owned();
        let state = RecordEditorState::new(&p);
        let mut harness = build_harness(p, state, mode, Language::ZhCn);
        harness.run();
        assert!(harness.get_all_by_label("这段录屏需要恢复").count() >= 1);
        assert!(
            harness
                .get_all_by_label("录制曾意外中断，文件可能不完整。")
                .count()
                >= 1
        );
        let image = harness
            .render()
            .expect("wgpu renderer should produce an image");
        save_screenshot(&image, &format!("record-editor-recovery-{suffix}"));
    }
}

#[test]
fn recovery_banner_offers_retry_salvage_and_cancel_flows() {
    let mut p = payload();
    p.recovery = "recoverable".to_owned();
    p.recovery_error_code = "interrupted".to_owned();
    let state = RecordEditorState::new(&p);
    let mut harness = build_harness(p.clone(), state, Mode::Light, Language::EnUs);
    assert!(
        harness
            .get_all_by_label("This recording needs recovery")
            .count()
            >= 1
    );
    assert!(
        harness
            .get_all_by_label("Recording stopped unexpectedly; the file may be incomplete.")
            .count()
            >= 1
    );
    assert_eq!(
        harness
            .query_all_by_label("Salvage the playable part")
            .count(),
        1
    );
    assert_eq!(harness.query_all_by_label("Retry reading").count(), 1);

    harness.get_by_label("Retry reading").click();
    harness.run();
    assert!(harness
        .state()
        .actions
        .contains(&RecordEditorAction::Reload));

    // Starting salvage shows the running copy and replaces the button with cancel.
    let mut harness = build_harness(
        p.clone(),
        RecordEditorState::new(&p),
        Mode::Light,
        Language::EnUs,
    );
    harness.get_by_label("Salvage the playable part").click();
    harness.step();
    harness.step();
    assert!(harness
        .state()
        .actions
        .contains(&RecordEditorAction::Salvage));
    assert_eq!(harness.state().state.salvage_status, SalvageStatus::Running);
    assert!(
        harness
            .get_all_by_label("Salvaging the playable part…")
            .count()
            >= 1
    );
    assert_eq!(
        harness
            .query_all_by_label("Salvage the playable part")
            .count(),
        0
    );
    harness.get_by_label("Cancel salvage").click();
    harness.step();
    harness.step();
    assert!(harness
        .state()
        .actions
        .contains(&RecordEditorAction::CancelSalvage));
    assert_eq!(
        harness.state().state.salvage_status,
        SalvageStatus::Cancelling
    );

    let mut state = RecordEditorState::new(&p);
    state.apply_salvage_cancel(true);
    assert_eq!(state.salvage_status, SalvageStatus::Cancelled);
    let text = salvage_status_text(Language::EnUs, state.salvage_status, 0).unwrap();
    assert!(text.contains("Salvage cancelled"));

    state.apply_salvage_success(true, 12_500);
    assert_eq!(state.salvage_status, SalvageStatus::Done);
    assert_eq!(state.salvage_seconds, 13);
    let text =
        salvage_status_text(Language::EnUs, state.salvage_status, state.salvage_seconds).unwrap();
    assert!(text.contains("13"), "{text}");
    assert!(!text.contains("{seconds}"), "{text}");

    for (code, expected) in [
        ("cancelled", SalvageStatus::Cancelled),
        ("salvage-cancelled", SalvageStatus::Cancelled),
        ("disk-full", SalvageStatus::DiskFull),
        ("source-empty", SalvageStatus::NoPlayable),
        ("duration-unavailable", SalvageStatus::NoPlayable),
        ("salvage-unavailable", SalvageStatus::Unavailable),
        ("project-service-unavailable", SalvageStatus::Unavailable),
        ("something-else", SalvageStatus::Failed),
    ] {
        let mut state = RecordEditorState::new(&p);
        state.apply_salvage_failure(code);
        assert_eq!(state.salvage_status, expected, "{code}");
    }

    // A ready project has no banner.
    let ready = build_harness(
        payload(),
        RecordEditorState::new(&payload()),
        Mode::Light,
        Language::EnUs,
    );
    assert_eq!(
        ready
            .query_all_by_label("This recording needs recovery")
            .count(),
        0
    );

    // The recovery copy follows errorCode, then duration, then the generic failure.
    let mut code = payload();
    code.recovery = "recoverable".to_owned();
    code.recovery_error_code = "probe-failed".to_owned();
    assert_eq!(
        recovery_message_key(&code),
        "recording.editor.recovery.probe-failed"
    );
    code.recovery_error_code = "duration-unavailable".to_owned();
    assert_eq!(
        recovery_message_key(&code),
        "recording.editor.recovery.duration-unavailable"
    );
    code.recovery_error_code.clear();
    code.duration_ms = 0;
    assert_eq!(
        recovery_message_key(&code),
        "recording.editor.recovery.duration-unavailable"
    );
    code.duration_ms = 5_000;
    assert_eq!(
        recovery_message_key(&code),
        "recording.editor.recovery.failed"
    );
}

#[test]
fn rerecord_and_back_buttons_emit_actions_and_show_action_errors() {
    let p = payload();
    let mut harness = build_harness(
        p.clone(),
        RecordEditorState::new(&p),
        Mode::Light,
        Language::ZhCn,
    );
    harness.get_by_label("重新录制").click();
    harness.run();
    assert!(harness
        .state()
        .actions
        .contains(&RecordEditorAction::Rerecord));

    let mut harness = build_harness(
        p.clone(),
        RecordEditorState::new(&p),
        Mode::Light,
        Language::ZhCn,
    );
    harness.get_by_label("返回录屏记录").click();
    harness.run();
    assert!(harness.state().actions.contains(&RecordEditorAction::Back));

    let mut state = RecordEditorState::new(&p);
    state.action_error = "create-failed".to_owned();
    let harness = build_harness(p.clone(), state, Mode::Light, Language::EnUs);
    assert!(
        harness
            .get_all_by_label("Action failed: create-failed")
            .count()
            >= 1
    );
}

// ---------------------------------------------------------------- multi-range timeline

fn multi_payload() -> RecordEditorPayload {
    let mut p = payload();
    p.keep_ranges = vec![
        KeepRange::new("keep-1", 1000, 3000),
        KeepRange::new("keep-2", 5000, 8000),
    ];
    p
}

#[test]
fn multi_range_state_loads_every_segment_and_selects_one() {
    let p = multi_payload();
    let mut state = RecordEditorState::new(&p);
    assert_eq!(state.keep_ranges.len(), 2);
    assert_eq!(state.active_range, 0);
    assert_eq!((state.trim_start_ms(), state.trim_end_ms()), (1000, 3000));
    assert_eq!(
        state.duration_ms(),
        5000,
        "kept duration is the sum of both ranges"
    );
    state.select_range(1);
    assert_eq!((state.trim_start_ms(), state.trim_end_ms()), (5000, 8000));
    state.select_range(99);
    assert_eq!(state.active_range, 1, "selection is clamped to the list");
}

#[test]
fn moving_a_segment_boundary_clamps_to_its_neighbours_and_the_minimum() {
    let p = multi_payload();
    let mut state = RecordEditorState::new(&p);
    state.move_boundary(&p, 0, TrimEdge::End, 6000);
    assert_eq!(
        state.keep_ranges[0].end_ms, 5000,
        "clamped to the next start"
    );
    assert_eq!(state.keep_ranges[1].start_ms, 5000);
    state.move_boundary(&p, 1, TrimEdge::Start, 100);
    assert_eq!(
        state.keep_ranges[1].start_ms, 5000,
        "clamped to the previous end"
    );
    state.move_boundary(&p, 0, TrimEdge::Start, 9000);
    assert_eq!(
        state.keep_ranges[0].start_ms, 4900,
        "start stops MIN_TRIM_MS before end"
    );
    assert_eq!(state.keep_ranges[0].end_ms, 5000);
    state.move_boundary(&p, 1, TrimEdge::End, 15000);
    assert_eq!(state.keep_ranges[1].end_ms, 15000);
    assert!(state.has_unsaved_trim());
}

#[test]
fn dragging_a_junction_moves_both_adjacent_segments() {
    let p = multi_payload();
    let mut state = RecordEditorState::new(&p);
    state.move_boundary(&p, 0, TrimEdge::End, 5000);
    assert_eq!(state.junction_at(0, TrimEdge::End), Some(1));
    assert_eq!(state.junction_at(1, TrimEdge::Start), Some(1));
    assert_eq!(state.junction_at(1, TrimEdge::End), None);
    assert!(state.move_junction(&p, 1, 3500));
    assert_eq!(
        (state.keep_ranges[0].start_ms, state.keep_ranges[0].end_ms),
        (1000, 3500)
    );
    assert_eq!(
        (state.keep_ranges[1].start_ms, state.keep_ranges[1].end_ms),
        (3500, 8000)
    );
    assert!(state.move_junction(&p, 1, 0));
    assert_eq!(
        state.keep_ranges[0].end_ms, 1100,
        "clamped to the 100 ms minimum"
    );
    assert!(
        !state.move_junction(&p, 0, 2000),
        "no junction at the first start"
    );
}

#[test]
fn split_at_cursor_cuts_the_segment_under_the_playhead_into_two() {
    let p = multi_payload();
    let mut state = RecordEditorState::new(&p);
    state.cursor_ms = 2000;
    assert!(state.can_split_at_cursor());
    assert!(state.split_at_cursor());
    assert_eq!(state.keep_ranges.len(), 3);
    assert_eq!(
        (state.keep_ranges[0].start_ms, state.keep_ranges[0].end_ms),
        (1000, 2000)
    );
    assert_eq!(
        (state.keep_ranges[1].start_ms, state.keep_ranges[1].end_ms),
        (2000, 3000)
    );
    assert_eq!(
        (state.keep_ranges[2].start_ms, state.keep_ranges[2].end_ms),
        (5000, 8000)
    );
    assert_eq!(state.active_range, 1, "the right half is selected");
    assert_eq!(
        state.duration_ms(),
        5000,
        "a split keeps the same total duration"
    );
    assert_eq!(
        state.keep_ranges[1].id, "keep-3",
        "a fresh id not used by another range"
    );
    state.cursor_ms = 2000;
    assert!(
        !state.can_split_at_cursor(),
        "a boundary is not inside the segment"
    );
    state.cursor_ms = 4000;
    assert!(
        !state.can_split_at_cursor(),
        "a removed gap has nothing to split"
    );
    state.cursor_ms = 2950;
    assert!(
        !state.can_split_at_cursor(),
        "both halves need the 100 ms minimum"
    );
    state.cursor_ms = 2500;
    assert!(state.split_at_cursor());
    assert_eq!(state.keep_ranges.len(), 4);
    assert_eq!(state.active_range, 2);
}

#[test]
fn delete_removes_the_active_segment_and_never_leaves_zero() {
    let p = multi_payload();
    let mut state = RecordEditorState::new(&p);
    state.select_range(1);
    state.cursor_ms = 6000;
    assert!(state.delete_active_range());
    assert_eq!(
        state.keep_ranges,
        vec![KeepRange::new("keep-1", 1000, 3000)]
    );
    assert_eq!(state.active_range, 0);
    assert_eq!(
        state.cursor_ms, 1000,
        "the cursor moves to the remaining segment"
    );
    assert!(
        !state.delete_active_range(),
        "the last segment can not be deleted"
    );
    assert_eq!(state.keep_ranges.len(), 1);
    state.reset_range(&p);
    assert_eq!(state.keep_ranges, vec![KeepRange::new("keep-1", 0, 15000)]);
    assert_eq!(state.cursor_ms, 0);
}

#[test]
fn multi_range_playback_skips_the_removed_gaps_and_stops_at_the_last_end() {
    let p = multi_payload();
    let mut state = RecordEditorState::new(&p);
    state.cursor_ms = 2500;
    state.toggle_playback(&p, 0.0);
    assert!(state.playing);
    assert!(!state.advance_playback(400.0, &p));
    assert_eq!(state.cursor_ms, 2900);
    assert!(!state.advance_playback(100.0, &p));
    assert_eq!(state.cursor_ms, 5000, "the removed gap is skipped");
    assert_eq!(state.active_range, 1);
    assert!(!state.advance_playback(2999.0, &p));
    assert_eq!(state.cursor_ms, 7999);
    assert!(state.advance_playback(1.0, &p));
    assert_eq!(state.cursor_ms, 8000);
    assert!(
        !state.playing,
        "playback stops at the end of the last segment"
    );
    state.toggle_playback(&p, 1.0);
    assert_eq!(
        state.cursor_ms, 1000,
        "play restarts at the first kept segment"
    );
    assert_eq!(state.active_range, 0);

    let mut state = RecordEditorState::new(&p);
    state.cursor_ms = 4000;
    state.toggle_playback(&p, 0.0);
    assert_eq!(
        state.cursor_ms, 5000,
        "play from a gap starts at the next segment"
    );
    assert_eq!(state.active_range, 1);
}

#[test]
fn multi_range_timeline_renders_segment_chips_and_selects_a_segment() {
    let p = multi_payload();
    let state = RecordEditorState::new(&p);
    let mut harness = build_harness(p, state, Mode::Light, Language::ZhCn);
    harness.run();
    assert!(harness.get_all_by_label("段 1").count() >= 1);
    assert!(harness.get_all_by_label("段 2").count() >= 1);
    assert!(harness.get_all_by_label("保留 00:05 / 原片 00:15").count() >= 1);
    assert!(harness.get_all_by_label("在播放头拆分").count() >= 1);
    assert!(harness.get_all_by_label("删除当前段").count() >= 1);
    harness.get_by_label("段 2").click();
    harness.run();
    assert_eq!(harness.state().state.active_range, 1);
    assert_eq!(harness.state().state.trim_start_ms(), 5000);
    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    assert_eq!(image.width(), WIDTH);
    save_screenshot(&image, "record-editor-multirange");
}

#[test]
fn split_from_the_timeline_marks_dirty_and_saves_every_range() {
    let p = multi_payload();
    let mut state = RecordEditorState::new(&p);
    state.cursor_ms = 2000;
    let mut harness = build_playback_harness(p.clone(), state);
    harness.run();
    harness.get_by_label("在播放头拆分").click();
    harness.step();
    assert_eq!(harness.state().state.keep_ranges.len(), 3);
    assert_eq!(harness.state().state.draft_status, DraftStatus::Dirty);
    let mut emitted = None;
    for _ in 0..200 {
        harness.step();
        if let Some(action) = harness
            .state()
            .actions
            .iter()
            .find(|action| matches!(action, RecordEditorAction::SaveDraft { .. }))
        {
            emitted = Some(action.clone());
            break;
        }
    }
    assert_eq!(
        emitted,
        Some(RecordEditorAction::SaveDraft {
            expected_revision: 1,
            ranges: vec![
                KeepRange::new("keep-1", 1000, 2000),
                KeepRange::new("keep-3", 2000, 3000),
                KeepRange::new("keep-2", 5000, 8000),
            ],
            zoom_segments: vec![],
        })
    );
    harness.state_mut().state.apply_draft_saved(2);
    assert_eq!(harness.state().state.revision, 2);
    assert!(!harness.state().state.has_unsaved_trim());

    // Deleting the selected segment then saves the remaining two ranges.
    harness.state_mut().actions.clear();
    harness.get_by_label("删除当前段").click();
    harness.step();
    assert_eq!(harness.state().state.keep_ranges.len(), 2);
    assert_eq!(harness.state().state.draft_status, DraftStatus::Dirty);
    let mut deleted = None;
    for _ in 0..200 {
        harness.step();
        if let Some(action) = harness
            .state()
            .actions
            .iter()
            .rev()
            .find(|action| matches!(action, RecordEditorAction::SaveDraft { .. }))
        {
            deleted = Some(action.clone());
            break;
        }
    }
    assert_eq!(
        deleted,
        Some(RecordEditorAction::SaveDraft {
            expected_revision: 2,
            ranges: vec![
                KeepRange::new("keep-1", 1000, 2000),
                KeepRange::new("keep-2", 5000, 8000),
            ],
            zoom_segments: vec![],
        })
    );
}

#[test]
fn export_uses_every_kept_segment_and_budgets_the_total_kept_duration() {
    let p = multi_payload();
    let state = RecordEditorState::new(&p);
    let mut harness = build_harness(p, state, Mode::Light, Language::ZhCn);
    harness.get_by_label("导出").click();
    harness.run();
    assert!(harness
        .state()
        .actions
        .contains(&RecordEditorAction::Export {
            segments: vec![(1000, 3000), (5000, 8000)],
            format: ExportFormat::Mp4,
            resolution: ExportResolution::Source,
            quality: ExportQuality::Standard,
            video_fps: ExportFps::Source,
            gif_fps: 15,
            gif_edge: 1280,
            zoom_segments: vec![],
        }));

    let mut long = payload();
    long.duration_ms = 120_000;
    long.keep_ranges = vec![
        KeepRange::new("keep-1", 0, 40_000),
        KeepRange::new("keep-2", 70_000, 110_000),
    ];
    let mut state = RecordEditorState::new(&long);
    state.format = ExportFormat::Gif;
    assert_eq!(
        state.duration_ms(),
        80_000,
        "total kept duration exceeds the 60 s GIF budget"
    );
    assert!(!state.gif_export_allowed());
    let mut harness = build_harness(long, state, Mode::Light, Language::ZhCn);
    assert!(
        harness
            .get_all_by_label("GIF 时长不能超过 60 秒，请缩短选区")
            .count()
            >= 1
    );
    harness.get_by_label("导出").click();
    harness.run();
    assert!(
        harness.state().actions.is_empty(),
        "an over-budget multi-range GIF must not submit an export"
    );
}

// ---------------------------------------------------------------- timeline undo / redo

#[test]
fn undo_and_redo_step_through_split_and_delete_snapshots() {
    let p = multi_payload();
    let mut state = RecordEditorState::new(&p);
    let initial = state.keep_ranges.clone();
    assert!(!state.can_undo());
    assert!(!state.can_redo());
    state.cursor_ms = 2500;
    assert!(state.split_at_cursor());
    let after_split = state.keep_ranges.clone();
    assert_eq!(after_split.len(), 3);
    assert!(state.delete_active_range());
    assert_eq!(state.keep_ranges.len(), 2);
    assert!(state.undo());
    assert_eq!(
        state.keep_ranges, after_split,
        "undo restores the deleted segment"
    );
    assert!(state.can_redo());
    assert!(state.undo());
    assert_eq!(
        state.keep_ranges, initial,
        "undo again restores the pre-split ranges"
    );
    assert!(!state.can_undo());
    assert!(state.redo());
    assert_eq!(state.keep_ranges, after_split);
    assert!(state.redo());
    assert_eq!(state.keep_ranges.len(), 2);
    assert!(!state.can_redo());

    // A fresh edit drops the redo branch, like the WebView trim controller.
    assert!(state.undo());
    assert!(state.can_redo());
    state.cursor_ms = 2250;
    assert!(state.split_at_cursor());
    assert!(!state.can_redo());
    assert_eq!(state.keep_ranges.len(), 4);
}

#[test]
fn a_boundary_drag_is_one_undo_step_and_records_nothing_when_unchanged() {
    let p = multi_payload();
    let mut state = RecordEditorState::new(&p);
    let initial = state.keep_ranges.clone();
    state.begin_edit();
    state.move_boundary(&p, 0, TrimEdge::End, 2500);
    state.move_boundary(&p, 0, TrimEdge::End, 2800);
    state.move_boundary(&p, 0, TrimEdge::End, 2900);
    assert!(
        !state.can_undo(),
        "moves inside the drag gesture are transient"
    );
    assert!(state.commit_edit());
    assert!(state.can_undo());
    assert!(state.undo());
    assert_eq!(
        state.keep_ranges, initial,
        "the whole drag undoes in one step"
    );
    assert!(!state.can_undo());
    assert!(!state.commit_edit(), "no pending gesture is left over");

    // An unchanged drag adds no undo step.
    state.begin_edit();
    state.move_boundary(&p, 0, TrimEdge::End, 3000);
    state.move_boundary(&p, 0, TrimEdge::End, 3000);
    assert!(!state.commit_edit(), "no-op drags must not push a snapshot");
    assert!(!state.can_undo());

    // A direct boundary move (no gesture) is its own undo step.
    state.move_boundary(&p, 0, TrimEdge::End, 2800);
    state.move_boundary(&p, 0, TrimEdge::End, 2600);
    assert!(state.can_undo());
    assert!(state.undo());
    assert_eq!(state.keep_ranges[0].end_ms, 2800);
    assert!(state.undo());
    assert_eq!(state.keep_ranges, initial);

    // A junction drag wraps both adjacent segments into the same one-step undo.
    state.move_boundary(&p, 0, TrimEdge::End, 5000);
    let joined = state.keep_ranges.clone();
    state.begin_edit();
    assert!(state.move_junction(&p, 1, 4000));
    assert!(state.move_junction(&p, 1, 3500));
    assert!(state.commit_edit());
    assert_eq!(state.keep_ranges[0].end_ms, 3500);
    assert_eq!(state.keep_ranges[1].start_ms, 3500);
    assert!(state.undo());
    assert_eq!(state.keep_ranges, joined);
}

#[test]
fn reset_range_is_undoable_and_a_full_range_reset_adds_no_history() {
    let mut p = payload();
    p.keep_ranges = vec![KeepRange::new("keep-1", 1000, 5000)];
    let mut state = RecordEditorState::new(&p);
    let trimmed = state.keep_ranges.clone();
    state.reset_range(&p);
    assert_eq!(state.keep_ranges, vec![KeepRange::new("keep-1", 0, 15000)]);
    assert!(state.can_undo());
    assert!(state.undo());
    assert_eq!(state.keep_ranges, trimmed);
    assert!(state.can_redo());
    state.reset_range(&p);
    assert_eq!(state.keep_ranges, vec![KeepRange::new("keep-1", 0, 15000)]);

    let full = payload();
    let mut state = RecordEditorState::new(&full);
    state.reset_range(&full);
    assert!(
        !state.can_undo(),
        "resetting an already full range is not an edit"
    );
}

#[test]
fn the_timeline_history_is_bounded_to_the_webview_limit() {
    let p = payload();
    let mut state = RecordEditorState::new(&p);
    for index in 0..(HISTORY_LIMIT as u64 + 7) {
        let target = if index % 2 == 0 { 9000 } else { 8000 };
        state.move_boundary(&p, 0, TrimEdge::End, target);
    }
    let mut count = 0;
    while state.undo() {
        count += 1;
    }
    assert_eq!(count, HISTORY_LIMIT);
    assert!(!state.can_undo());
    assert!(state.can_redo());
}

#[test]
fn undo_buttons_and_shortcuts_restore_ranges_and_resave_the_draft() {
    let p = multi_payload();
    let mut state = RecordEditorState::new(&p);
    state.cursor_ms = 2500;
    let initial = state.keep_ranges.clone();

    let mut harness = build_playback_harness(p.clone(), state);
    harness.run();
    assert!(
        harness.get_by_label("撤销").accesskit_node().is_disabled(),
        "nothing to undo before the first edit"
    );
    assert!(
        harness.get_by_label("重做").accesskit_node().is_disabled(),
        "nothing to redo yet"
    );

    // Split through the timeline, then let the debounced save land.
    harness.get_by_label("在播放头拆分").click();
    harness.step();
    let split = harness.state().state.keep_ranges.clone();
    assert_eq!(split.len(), 3);
    assert_eq!(harness.state().state.draft_status, DraftStatus::Dirty);
    let mut saved = None;
    for _ in 0..200 {
        harness.step();
        if let Some(action) = harness
            .state()
            .actions
            .iter()
            .rev()
            .find(|action| matches!(action, RecordEditorAction::SaveDraft { .. }))
        {
            saved = Some(action.clone());
            break;
        }
    }
    assert_eq!(
        saved,
        Some(RecordEditorAction::SaveDraft {
            expected_revision: 1,
            ranges: split.clone(),
            zoom_segments: vec![],
        })
    );
    harness.state_mut().state.apply_draft_saved(2);
    harness.state_mut().actions.clear();

    // Undo button: back to the saved initial ranges; the autosave persists the undo.
    assert!(!harness.get_by_label("撤销").accesskit_node().is_disabled());
    harness.get_by_label("撤销").click();
    harness.step();
    assert_eq!(harness.state().state.keep_ranges, initial);
    assert_eq!(harness.state().state.draft_status, DraftStatus::Dirty);
    assert!(harness.state().state.can_redo());
    let mut undone = None;
    for _ in 0..200 {
        harness.step();
        if let Some(action) = harness
            .state()
            .actions
            .iter()
            .rev()
            .find(|action| matches!(action, RecordEditorAction::SaveDraft { .. }))
        {
            undone = Some(action.clone());
            break;
        }
    }
    assert_eq!(
        undone,
        Some(RecordEditorAction::SaveDraft {
            expected_revision: 2,
            ranges: initial.clone(),
            zoom_segments: vec![],
        }),
        "undo goes through the same draft autosave"
    );
    harness.state_mut().state.apply_draft_saved(3);
    harness.state_mut().actions.clear();

    // Ctrl+Y redoes the split and schedules another save.
    harness.key_press_modifiers(Modifiers::CTRL, Key::Y);
    harness.step();
    assert_eq!(harness.state().state.keep_ranges, split);
    let mut redone = None;
    for _ in 0..200 {
        harness.step();
        if let Some(action) = harness
            .state()
            .actions
            .iter()
            .rev()
            .find(|action| matches!(action, RecordEditorAction::SaveDraft { .. }))
        {
            redone = Some(action.clone());
            break;
        }
    }
    assert_eq!(
        redone,
        Some(RecordEditorAction::SaveDraft {
            expected_revision: 3,
            ranges: split.clone(),
            zoom_segments: vec![],
        })
    );
    harness.state_mut().state.apply_draft_saved(4);

    // Ctrl+Z undoes again; Ctrl+Shift+Z redoes.
    harness.key_press_modifiers(Modifiers::CTRL, Key::Z);
    harness.step();
    assert_eq!(harness.state().state.keep_ranges, initial);
    harness.key_press_modifiers(Modifiers::CTRL | Modifiers::SHIFT, Key::Z);
    harness.step();
    assert_eq!(harness.state().state.keep_ranges, split);

    // The redo branch was consumed: the redo button is disabled again.
    assert!(harness.get_by_label("重做").accesskit_node().is_disabled());
}

#[test]
fn an_os_close_request_marks_close_after_save_and_saves_immediately() {
    let mut p = payload();
    p.keep_ranges = vec![KeepRange::new("keep-1", 1000, 5000)];
    let mut state = RecordEditorState::new(&p);
    state.set_trim_range(0, 15000);
    let mut harness = build_playback_harness(p, state);
    harness.run();
    let now_s = harness.input().time.unwrap_or(0.0);
    assert!(
        !harness.state_mut().state.request_close(now_s),
        "the host cancels the OS close request while the draft is still dirty"
    );
    harness.step();
    assert!(
        harness
            .state()
            .actions
            .contains(&RecordEditorAction::SaveDraft {
                expected_revision: 1,
                ranges: vec![KeepRange::new("keep-1", 0, 15000)],
                zoom_segments: vec![],
            }),
        "the cancelled close request flushes the draft immediately, not after the debounce"
    );
    assert!(harness.state().state.close_after_save);
    harness.state_mut().state.apply_draft_saved(2);
    assert!(harness.state_mut().state.take_close_after_save());
    assert!(
        harness.state_mut().state.request_close(now_s),
        "the second close request is allowed once the saved ranges match"
    );
}

#[test]
fn back_rerecord_and_open_webview_flush_a_dirty_draft_before_the_action() {
    for (label, expected) in [
        ("返回录屏记录", RecordEditorAction::Back),
        ("重新录制", RecordEditorAction::Rerecord),
        ("在网页编辑器中打开", RecordEditorAction::OpenWebView),
    ] {
        let mut p = payload();
        p.keep_ranges = vec![KeepRange::new("keep-1", 1000, 5000)];
        let mut state = RecordEditorState::new(&p);
        state.set_trim_range(0, 15000);
        let mut harness = build_playback_harness(p.clone(), state);
        harness.run();
        harness.get_by_label(label).click();
        harness.step();
        assert!(
            !harness.state().actions.contains(&expected),
            "{label} must not be emitted before the dirty draft is saved"
        );
        assert_eq!(
            harness.state().state.pending_after_save,
            Some(expected.clone())
        );
        assert!(
            harness
                .state()
                .actions
                .contains(&RecordEditorAction::SaveDraft {
                    expected_revision: 1,
                    ranges: vec![KeepRange::new("keep-1", 0, 15000)],
                    zoom_segments: vec![],
                }),
            "{label} queues an immediate draft flush"
        );
        assert_eq!(harness.state().state.draft_status, DraftStatus::Saving);
        harness.state_mut().state.apply_draft_saved(2);
        assert!(
            harness.state_mut().state.take_close_after_save(),
            "the queued close is ready after the save reply"
        );
        assert_eq!(
            harness.state().state.pending_after_save,
            Some(expected.clone()),
            "the host stays open for the deferred action instead of closing"
        );
        harness.step();
        assert!(
            harness.state().actions.contains(&expected),
            "{label} is emitted after the save reply"
        );
        assert!(harness.state().state.pending_after_save.is_none());
        assert!(harness.state().state.draft_status == DraftStatus::Saved);
    }
}

#[test]
fn undo_is_ignored_while_the_inline_rename_field_is_open() {
    let p = multi_payload();
    let mut state = RecordEditorState::new(&p);
    state.cursor_ms = 2500;
    assert!(state.split_at_cursor());
    let split = state.keep_ranges.clone();
    let mut harness = build_harness(p.clone(), state, Mode::Light, Language::ZhCn);
    harness.run();
    harness.get_by_label("重命名").click();
    harness.run();
    assert!(harness.state().state.rename_active);
    harness.key_press_modifiers(Modifiers::CTRL, Key::Z);
    harness.step();
    assert_eq!(
        harness.state().state.keep_ranges,
        split,
        "the rename text field keeps Ctrl+Z for its own text undo"
    );
}

// ---------------------------------------------------------------- zoom segments

fn zoom_payload() -> RecordEditorPayload {
    let mut p = payload();
    p.zoom_segments = vec![
        ZoomSegment::new("zoom-1", 1000, 2400, 2.0),
        ZoomSegment {
            id: "zoom-2".to_owned(),
            start_ms: 5000,
            end_ms: 6200,
            scale: 1.5,
            focus_x: 0.4,
            focus_y: 0.6,
            easing: "linear".to_owned(),
        },
    ];
    p
}

#[test]
fn payload_parses_and_normalises_zoom_segments_like_the_webview() {
    let parsed = RecordEditorPayload::parse(&serde_json::json!({
        "project": {
            "id": "p1",
            "edit": {
                "zoomSegments": [
                    { "id": "z-late", "startMs": 5000, "endMs": 6200, "scale": 9, "focusX": 2, "focusY": -1, "easing": "bogus" },
                    { "id": "z1", "startMs": 1000, "endMs": 2400, "scale": 2, "focusX": 0.4, "focusY": 0.6, "easing": "linear" },
                    { "id": "too-short", "startMs": 3000, "endMs": 3500, "scale": 2 },
                    { "id": "overlap", "startMs": 2000, "endMs": 3000, "scale": 2 },
                    "not-an-object"
                ]
            }
        },
        "metadata": { "durationMs": 15000 }
    }));
    assert_eq!(
        parsed.zoom_segments,
        vec![
            ZoomSegment {
                id: "z1".to_owned(),
                start_ms: 1000,
                end_ms: 2400,
                scale: 2.0,
                focus_x: 0.4,
                focus_y: 0.6,
                easing: "linear".to_owned(),
            },
            ZoomSegment {
                id: "z-late".to_owned(),
                start_ms: 5000,
                end_ms: 6200,
                scale: 3.0,
                focus_x: 1.0,
                focus_y: 0.0,
                easing: "ease-in-out".to_owned(),
            },
        ]
    );

    let defaults = RecordEditorPayload::parse(&serde_json::json!({
        "project": { "edit": { "zoomSegments": [
            { "startMs": 0, "endMs": 600 },
            { "startMs": 600, "endMs": 1200, "easing": "linear", "focusX": 0.12345 }
        ] } }
    }));
    assert_eq!(
        defaults
            .zoom_segments
            .iter()
            .map(|zoom| zoom.id.as_str())
            .collect::<Vec<_>>(),
        vec!["zoom-1", "zoom-2"]
    );
    assert_eq!(defaults.zoom_segments[0].scale, 2.0);
    assert_eq!(defaults.zoom_segments[0].easing, "ease-in-out");
    assert_eq!(defaults.zoom_segments[1].focus_x, 0.123);
    assert_eq!(defaults.zoom_segments[1].easing, "linear");

    let many = serde_json::json!({
        "project": { "edit": { "zoomSegments": (0..10)
            .map(|index| serde_json::json!({ "startMs": index * 1000, "endMs": index * 1000 + 600 }))
            .collect::<Vec<_>>() } }
    });
    assert_eq!(
        RecordEditorPayload::parse(&many).zoom_segments.len(),
        MAX_ZOOM_SEGMENTS
    );

    assert!(RecordEditorPayload::parse(&serde_json::json!({
        "project": { "edit": { "zoomSegments": "nope" } }
    }))
    .zoom_segments
    .is_empty());
}

#[test]
fn add_zoom_at_cursor_uses_webview_defaults_and_clamps_around_existing_zooms() {
    let p = payload();
    let mut state = RecordEditorState::new(&p);
    state.cursor_ms = 2000;
    assert!(state.add_zoom_at_cursor(&p));
    assert_eq!(
        state.zoom_segments,
        vec![ZoomSegment::new("zoom-1", 2000, 3200, 2.0)]
    );
    assert!(state.has_unsaved_trim());
    assert!(
        !state.can_undo(),
        "zoom edits stay out of the kept-range undo stack (WebView parity)"
    );
    assert!(
        state.add_zoom_at_cursor(&p),
        "the next add skips past the previous zoom"
    );
    assert_eq!(
        (
            state.zoom_segments[1].start_ms,
            state.zoom_segments[1].end_ms
        ),
        (3200, 4400)
    );
    assert_eq!(state.zoom_segments[1].id, "zoom-2");

    state.cursor_ms = 14_900;
    assert!(state.add_zoom_at_cursor(&p));
    assert_eq!(
        (
            state.zoom_segments[2].start_ms,
            state.zoom_segments[2].end_ms
        ),
        (13_800, 15_000),
        "clamped to the source end"
    );
    state.cursor_ms = 0;
    assert!(state.add_zoom_at_cursor(&p));
    assert_eq!(state.zoom_segments.len(), 4);
    assert_eq!(
        (
            state.zoom_segments[0].start_ms,
            state.zoom_segments[0].end_ms
        ),
        (0, 1200),
        "sorted back to the start of the timeline"
    );

    let mut full = RecordEditorState::new(&p);
    full.zoom_segments = (0..MAX_ZOOM_SEGMENTS)
        .map(|index| {
            ZoomSegment::new(
                format!("zoom-{}", index + 1),
                index as u64 * 1000,
                index as u64 * 1000 + 600,
                2.0,
            )
        })
        .collect();
    assert!(!full.can_add_zoom(&p));
    assert!(!full.add_zoom_at_cursor(&p));
    assert!(full.remove_zoom(3));
    assert_eq!(full.zoom_segments.len(), MAX_ZOOM_SEGMENTS - 1);
    assert!(full.can_add_zoom(&p));
    assert!(!full.remove_zoom(99));

    let mut tiny = payload();
    tiny.duration_ms = 599;
    let tiny_state = RecordEditorState::new(&tiny);
    assert!(!tiny_state.can_add_zoom(&tiny));
    let mut short = payload();
    short.duration_ms = 800;
    let mut short_state = RecordEditorState::new(&short);
    assert!(short_state.add_zoom_at_cursor(&short));
    assert_eq!(
        (
            short_state.zoom_segments[0].start_ms,
            short_state.zoom_segments[0].end_ms
        ),
        (0, 800),
        "a sub-1.2s source still gets one 600ms-minimum zoom"
    );
}

#[test]
fn zoom_row_adds_at_the_playhead_removes_and_saves_zoom_segments() {
    let p = zoom_payload();
    let mut state = RecordEditorState::new(&p);
    state.cursor_ms = 8000;
    let mut harness = build_playback_harness(p.clone(), state);
    harness.run();
    assert!(harness.get_all_by_label("缩放段").count() >= 1);
    assert!(harness.get_all_by_label("2/8").count() >= 1);
    assert!(
        harness
            .get_all_by_label("缩放 1: 2.00× · 00:01–00:02")
            .count()
            >= 1
    );
    assert!(
        harness
            .get_all_by_label("缩放 2: 1.50× · 00:05–00:06")
            .count()
            >= 1
    );
    assert!(harness.get_all_by_label("移除缩放 1").count() >= 1);

    harness.get_by_label("在播放头添加缩放").click();
    harness.step();
    assert_eq!(harness.state().state.zoom_segments.len(), 3);
    let added = &harness.state().state.zoom_segments[2];
    assert_eq!((added.start_ms, added.end_ms), (8000, 9200));
    assert_eq!(added.id, "zoom-3");
    assert_eq!(harness.state().state.draft_status, DraftStatus::Dirty);
    harness.step();
    assert!(harness.get_all_by_label("3/8").count() >= 1);

    let mut emitted = None;
    for _ in 0..200 {
        harness.step();
        if let Some(action) = harness
            .state()
            .actions
            .iter()
            .rev()
            .find(|action| matches!(action, RecordEditorAction::SaveDraft { .. }))
        {
            emitted = Some(action.clone());
            break;
        }
    }
    match emitted {
        Some(RecordEditorAction::SaveDraft {
            expected_revision,
            ranges,
            zoom_segments,
        }) => {
            assert_eq!(expected_revision, 1);
            assert_eq!(ranges, vec![KeepRange::new("keep-1", 0, 15_000)]);
            assert_eq!(zoom_segments, harness.state().state.zoom_segments);
            assert_eq!(zoom_segments.len(), 3);
        }
        other => panic!("expected a SaveDraft with the zoom list, got {other:?}"),
    }
    harness.state_mut().state.apply_draft_saved(2);
    assert_eq!(harness.state().state.revision, 2);
    assert!(!harness.state().state.has_unsaved_trim());

    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    save_screenshot(&image, "record-editor-zoom");
    harness.state_mut().actions.clear();

    harness.get_by_label("移除缩放 1").click();
    harness.step();
    assert_eq!(harness.state().state.zoom_segments.len(), 2);
    assert_eq!(harness.state().state.zoom_segments[0].id, "zoom-2");
    assert_eq!(harness.state().state.draft_status, DraftStatus::Dirty);

    let mut removed = None;
    for _ in 0..200 {
        harness.step();
        if let Some(action) = harness
            .state()
            .actions
            .iter()
            .rev()
            .find(|action| matches!(action, RecordEditorAction::SaveDraft { .. }))
        {
            removed = Some(action.clone());
            break;
        }
    }
    match removed {
        Some(RecordEditorAction::SaveDraft { zoom_segments, .. }) => {
            assert_eq!(zoom_segments.len(), 2);
            assert_eq!(zoom_segments[0].id, "zoom-2");
        }
        other => panic!("expected a SaveDraft after remove, got {other:?}"),
    }
}

#[test]
fn export_action_carries_the_zoom_segments_and_host_serialises_them() {
    let p = zoom_payload();
    let state = RecordEditorState::new(&p);
    let mut harness = build_harness(p.clone(), state, Mode::Light, Language::ZhCn);
    harness.get_by_label("导出").click();
    harness.run();
    assert!(harness
        .state()
        .actions
        .contains(&RecordEditorAction::Export {
            segments: vec![(0, 15_000)],
            format: ExportFormat::Mp4,
            resolution: ExportResolution::Source,
            quality: ExportQuality::Standard,
            video_fps: ExportFps::Source,
            gif_fps: 15,
            gif_edge: 1280,
            zoom_segments: p.zoom_segments.clone(),
        }));

    let source = include_str!("../src/auxiliary.rs");
    assert!(source.contains("\"zoomSegments\": zoom_segments"));
    assert!(source.contains("aux_record_editor::zoom_segments_json(&zoom_segments)"));
    let editor = include_str!("../src/aux_record_editor.rs");
    assert!(editor.contains("\"startMs\": zoom.start_ms"));
    assert!(editor.contains("\"focusX\": zoom.focus_x"));
}

#[test]
fn zoom_and_multi_range_share_the_760px_layout_with_the_export_controls() {
    let mut p = zoom_payload();
    p.keep_ranges = vec![
        KeepRange::new("keep-1", 1000, 3000),
        KeepRange::new("keep-2", 5000, 8000),
    ];
    let state = RecordEditorState::new(&p);
    let mut harness = build_harness(p, state, Mode::Light, Language::ZhCn);
    harness.run();
    assert!(harness.get_all_by_label("导出").count() >= 1);
    assert!(harness.get_all_by_label("移除缩放 1").count() >= 1);
    assert!(harness.get_all_by_label("段 1").count() >= 1);
    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    save_screenshot(&image, "record-editor-zoom-multirange");
}

#[test]
fn a_zoom_only_change_marks_dirty_and_flushes_before_close() {
    let p = payload();
    let mut state = RecordEditorState::new(&p);
    state.cursor_ms = 3000;
    assert!(state.add_zoom_at_cursor(&p));
    let mut harness = build_playback_harness(p.clone(), state);
    harness.run();
    let now = harness.input().time.unwrap_or(0.0);
    assert!(
        !harness.state_mut().state.request_close(now),
        "a zoom-only edit is still an unsaved draft"
    );
    harness.step();
    assert!(matches!(
        harness.state().actions.last(),
        Some(RecordEditorAction::SaveDraft { zoom_segments, .. }) if zoom_segments.len() == 1
    ));
    harness.state_mut().state.apply_draft_saved(2);
    assert!(harness.state_mut().state.take_close_after_save());
    assert!(!harness.state().state.has_unsaved_trim());
}
