//! Headless tests for the native record-editor renderer seed.

use std::collections::BTreeSet;
use std::path::Path;

use egui::Color32;
use egui_kittest::kittest::Queryable;
use egui_kittest::Harness;
use highlighter_gui::aux_record_editor::{
    render, ExportFormat, ExportQuality, ExportResolution, ExportStatus, RecordEditorAction,
    RecordEditorCtx, RecordEditorPayload, RecordEditorState,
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
    state.trim_start_ms = 1000;
    state.trim_end_ms = 5000;
    let mut harness = build_harness(p, state, Mode::Light, Language::ZhCn);
    harness.get_by_label("导出").click();
    harness.run();
    assert!(harness
        .state()
        .actions
        .contains(&RecordEditorAction::Export {
            start_ms: 1000,
            end_ms: 5000,
            format: ExportFormat::Mp4,
            resolution: ExportResolution::Source,
            quality: ExportQuality::Standard,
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
    assert_eq!(state.trim_start_ms, 0);
    assert_eq!(state.trim_end_ms, 15_000);
    state.trim_start_ms = 2000;
    state.trim_end_ms = 4000;
    let mut harness = build_harness(p.clone(), state, Mode::Light, Language::ZhCn);
    harness.get_by_label("恢复完整范围").click();
    harness.run();
    assert_eq!(harness.state().state.trim_start_ms, 0);
    assert_eq!(harness.state().state.trim_end_ms, 15_000);
}

#[test]
fn payload_parsing_reads_the_editor_init_payload_shape() {
    let parsed = RecordEditorPayload::parse(&serde_json::json!({
        "project": { "id": "p1", "name": "Take 1" },
        "recovery": { "state": "recoverable" },
        "metadata": {
            "durationMs": 42000,
            "video": { "width": 1280, "height": 720, "frameRate": 60 },
            "audio": { "tracks": 2, "codec": "opus" }
        }
    }));
    assert_eq!(parsed.project_id, "p1");
    assert_eq!(parsed.name, "Take 1");
    assert_eq!(parsed.recovery, "recoverable");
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
    harness.get_by_label("GIF 动图").click();
    harness.run();
    assert_eq!(harness.state().state.format, ExportFormat::Gif);
    harness.get_by_label("720p（长边上限 1280）").click();
    harness.run();
    assert_eq!(harness.state().state.resolution, ExportResolution::P720);
    harness.get_by_label("高清").click();
    harness.run();
    assert_eq!(harness.state().state.quality, ExportQuality::High);
    harness.get_by_label("导出").click();
    harness.run();
    assert!(harness
        .state()
        .actions
        .contains(&RecordEditorAction::Export {
            start_ms: 0,
            end_ms: 15_000,
            format: ExportFormat::Gif,
            resolution: ExportResolution::P720,
            quality: ExportQuality::High,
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
    assert_eq!(state.trim_start_ms, 0);
}
