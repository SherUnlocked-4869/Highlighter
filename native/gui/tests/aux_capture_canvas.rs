//! Headless tests for the native capture canvas seed renderer.

use std::collections::BTreeSet;
use std::path::Path;

use egui::{pos2, vec2, Color32, Pos2, Rect};
use egui_kittest::kittest::Queryable;
use egui_kittest::Harness;
use highlighter_gui::aux_capture_canvas::{
    clamp_selection, decode_image, move_selection, new_selection, render, resize_selection,
    text_font_size, texture_from_image, window_bounds, AnnotationKind, CanvasAnnotation,
    CanvasGeometry, CanvasHandle, CanvasTool, CaptureCanvasAction, CaptureCanvasCtx,
    CaptureCanvasPayload, CaptureCanvasState, DEFAULT_ANNOTATION_COLOR, DEFAULT_ANNOTATION_WIDTH,
    MIN_ANNOTATION_SIZE, MIN_SELECTION_SIZE, MOSAIC_CELL,
};
use highlighter_gui::aux_long_capture::ScreenRect;
use highlighter_gui::i18n::{t, Language};
use highlighter_gui::theme::{Mode, Theme};

const WIDTH: u32 = 1280;
const HEIGHT: u32 = 800;
const ACCENT: Color32 = Color32::from_rgb(0xc2, 0x41, 0x0c);
const SELECTION: ScreenRect = ScreenRect {
    x: 240.0,
    y: 160.0,
    width: 520.0,
    height: 360.0,
};

struct CanvasWindow {
    payload: CaptureCanvasPayload,
    state: CaptureCanvasState,
    theme: Theme,
    lang: Language,
    image: Option<egui::TextureHandle>,
    pixels: Option<image::RgbaImage>,
    actions: Vec<CaptureCanvasAction>,
}

impl CanvasWindow {
    fn new(
        payload: CaptureCanvasPayload,
        state: CaptureCanvasState,
        mode: Mode,
        lang: Language,
        cc: &eframe::CreationContext<'_>,
    ) -> Self {
        highlighter_gui::fonts::install(&cc.egui_ctx);
        let theme = Theme::new(mode, ACCENT, 13.0);
        theme.apply(&cc.egui_ctx);
        let pixels = decode_image(&payload);
        let image = pixels
            .as_ref()
            .map(|pixels| texture_from_image(&cc.egui_ctx, pixels));
        Self {
            payload,
            state,
            theme,
            lang,
            image,
            pixels,
            actions: Vec::new(),
        }
    }
}

impl eframe::App for CanvasWindow {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(self.theme.palette.bg))
            .show(ctx, |ui| {
                let action = {
                    let canvas_ctx = CaptureCanvasCtx {
                        palette: &self.theme.palette,
                        lang: self.lang,
                        image: self.image.as_ref(),
                        pixels: self.pixels.as_ref(),
                    };
                    render(ui, &self.payload, &mut self.state, &canvas_ctx)
                };
                if action != CaptureCanvasAction::None {
                    self.actions.push(action);
                }
            });
    }
}

fn build_harness_sized(
    payload: CaptureCanvasPayload,
    state: CaptureCanvasState,
    mode: Mode,
    lang: Language,
    width: f32,
    height: f32,
) -> Harness<'static, CanvasWindow> {
    Harness::builder()
        .with_size(egui::vec2(width, height))
        .with_pixels_per_point(1.0)
        .with_theme(match mode {
            Mode::Light => egui::Theme::Light,
            Mode::Dark => egui::Theme::Dark,
        })
        .wgpu()
        .build_eframe(move |cc| CanvasWindow::new(payload, state, mode, lang, cc))
}

fn build_harness(
    payload: CaptureCanvasPayload,
    state: CaptureCanvasState,
    mode: Mode,
    lang: Language,
) -> Harness<'static, CanvasWindow> {
    build_harness_sized(payload, state, mode, lang, WIDTH as f32, HEIGHT as f32)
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

fn move_pointer(harness: &mut Harness<'_, CanvasWindow>, position: Pos2) {
    harness
        .input_mut()
        .events
        .push(egui::Event::PointerMoved(position));
    harness.step();
}

fn press(harness: &mut Harness<'_, CanvasWindow>, position: Pos2, pressed: bool) {
    harness.input_mut().events.push(egui::Event::PointerButton {
        pos: position,
        button: egui::PointerButton::Primary,
        pressed,
        modifiers: egui::Modifiers::default(),
    });
    harness.step();
}

/// Press at `start`, drag to `end` (one move frame for drag-start, one for the delta), release.
fn drag(harness: &mut Harness<'_, CanvasWindow>, start: Pos2, end: Pos2) {
    move_pointer(harness, start);
    press(harness, start, true);
    move_pointer(harness, start + (end - start) * 0.5);
    move_pointer(harness, end);
    press(harness, end, false);
}

fn fill_rect(image: &mut image::RgbaImage, x0: u32, y0: u32, x1: u32, y1: u32, color: [u8; 4]) {
    for y in y0..y1.min(image.height()) {
        for x in x0..x1.min(image.width()) {
            image.put_pixel(x, y, image::Rgba(color));
        }
    }
}

/// A deterministic fake desktop screenshot: gradient wallpaper + a window panel with cards.
fn sample_screenshot(width: u32, height: u32) -> image::RgbaImage {
    let mut image = image::RgbaImage::new(width, height);
    for (x, y, pixel) in image.enumerate_pixels_mut() {
        let fx = x as f32 / width.max(1) as f32;
        let fy = y as f32 / height.max(1) as f32;
        *pixel = image::Rgba([
            (26.0 + 30.0 * fx + 24.0 * fy) as u8,
            (42.0 + 42.0 * fx + 20.0 * fy) as u8,
            (64.0 + 55.0 * fx + 26.0 * fy) as u8,
            255,
        ]);
    }
    fill_rect(&mut image, 140, 96, 1140, 704, [244, 241, 232, 255]);
    fill_rect(&mut image, 140, 96, 1140, 164, [28, 38, 54, 255]);
    fill_rect(&mut image, 168, 112, 312, 148, [229, 164, 76, 255]);
    fill_rect(&mut image, 140, 164, 310, 704, [232, 228, 219, 255]);
    for row in 0..6 {
        let y = 210 + row * 48;
        fill_rect(
            &mut image,
            168,
            y,
            168 + 100 + (row % 3) * 12,
            y + 12,
            [163, 158, 148, 255],
        );
    }
    fill_rect(&mut image, 340, 196, 560, 280, [226, 203, 164, 255]);
    fill_rect(&mut image, 600, 196, 800, 280, [163, 192, 206, 255]);
    fill_rect(&mut image, 840, 196, 1100, 420, [52, 120, 113, 255]);
    fill_rect(&mut image, 340, 420, 780, 600, [250, 248, 243, 255]);
    fill_rect(&mut image, 840, 440, 1100, 600, [196, 87, 70, 255]);
    fill_rect(&mut image, 340, 630, 1100, 668, [214, 211, 204, 255]);
    fill_rect(&mut image, 340, 306, 470, 318, [169, 164, 154, 255]);
    fill_rect(&mut image, 340, 330, 440, 342, [169, 164, 154, 255]);
    fill_rect(&mut image, 340, 354, 430, 366, [169, 164, 154, 255]);
    image
}

fn png_bytes(image: &image::RgbaImage) -> Vec<u8> {
    let mut bytes = std::io::Cursor::new(Vec::new());
    image
        .write_to(&mut bytes, image::ImageFormat::Png)
        .expect("encode screenshot as PNG");
    bytes.into_inner()
}

fn base64_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(ALPHABET[((triple >> 18) & 63) as usize] as char);
        out.push(ALPHABET[((triple >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            ALPHABET[((triple >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            ALPHABET[(triple & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn tiny_payload(selection: Option<ScreenRect>) -> CaptureCanvasPayload {
    let screenshot = sample_screenshot(8, 8);
    CaptureCanvasPayload {
        display_bounds: ScreenRect::new(0.0, 0.0, WIDTH as f32, HEIGHT as f32),
        capture_bounds: ScreenRect::new(0.0, 0.0, WIDTH as f32, HEIGHT as f32),
        selection_bounds: selection,
        scale_factor: 1.0,
        image_base64: base64_encode(&png_bytes(&screenshot)),
        image_path: String::new(),
        annotations: Vec::new(),
    }
}

fn payload() -> CaptureCanvasPayload {
    let screenshot = sample_screenshot(WIDTH, HEIGHT);
    CaptureCanvasPayload {
        display_bounds: ScreenRect::new(0.0, 0.0, WIDTH as f32, HEIGHT as f32),
        capture_bounds: ScreenRect::new(0.0, 0.0, WIDTH as f32, HEIGHT as f32),
        selection_bounds: Some(SELECTION),
        scale_factor: 1.0,
        image_base64: base64_encode(&png_bytes(&screenshot)),
        image_path: String::new(),
        annotations: Vec::new(),
    }
}

fn blank_payload(bounds: ScreenRect) -> CaptureCanvasPayload {
    CaptureCanvasPayload {
        display_bounds: bounds,
        capture_bounds: bounds,
        ..CaptureCanvasPayload::default()
    }
}

#[test]
fn renders_the_screenshot_selection_frame_in_light_and_dark() {
    for (mode, suffix) in [(Mode::Light, "light"), (Mode::Dark, "dark")] {
        let payload = payload();
        let state = CaptureCanvasState::new(&payload);
        let mut harness = build_harness(payload, state, mode, Language::ZhCn);
        harness.run();
        assert!(
            harness
                .get_all_by_label(t(Language::ZhCn, "capture.tip.drag"))
                .count()
                >= 1
        );
        assert!(harness.get_all_by_label("520 × 360").count() >= 1);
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

        // Inside the selection the screenshot is untouched; outside it is dimmed by the mask.
        let original = sample_screenshot(WIDTH, HEIGHT);
        let inside = image.get_pixel(500, 340).0;
        let source = original.get_pixel(500, 340).0;
        assert!(
            (i32::from(inside[0]) - i32::from(source[0])).abs() <= 12,
            "inside selection should show the screenshot: {inside:?} vs {source:?}"
        );
        let outside = image.get_pixel(1200, 750).0;
        let outside_source = original.get_pixel(1200, 750).0;
        assert!(
            u32::from(outside[0]) * 4 < u32::from(outside_source[0]) * 3,
            "outside selection should be dimmed: {outside:?} vs {outside_source:?}"
        );
        assert!(
            u32::from(outside[2]) * 4 < u32::from(outside_source[2]) * 3,
            "outside selection should be dimmed: {outside:?} vs {outside_source:?}"
        );

        // The accent selection border + handle rings must be visible (orange accent).
        let accent = image
            .pixels()
            .filter(|pixel| pixel[0] > 120 && pixel[1] < 110 && pixel[2] < 70)
            .count();
        assert!(accent > 100, "selection accent only {accent} pixels");
        save_screenshot(&image, &format!("capture-canvas-{suffix}"));
    }
}

#[test]
fn geometry_fits_and_centres_the_capture_in_the_window() {
    let payload = blank_payload(ScreenRect::new(0.0, 0.0, 800.0, 400.0));
    let viewport = Rect::from_min_size(Pos2::ZERO, vec2(800.0, 800.0));
    let geometry = CanvasGeometry::new(&payload, viewport);
    assert_eq!(geometry.scale, 1.0);
    assert_eq!(
        geometry.view,
        Rect::from_min_max(pos2(0.0, 200.0), pos2(800.0, 600.0))
    );
    // Screen DIP -> view points -> screen DIP round-trips.
    let screen = geometry.point_to_screen(pos2(400.0, 300.0));
    assert_eq!(screen, pos2(400.0, 100.0));
    assert_eq!(geometry.point_to_view(screen), pos2(400.0, 300.0));
    assert_eq!(
        geometry.to_view(ScreenRect::new(0.0, 0.0, 800.0, 400.0)),
        geometry.view
    );

    // Exact capture size: the view is the whole window at 1:1.
    let exact = blank_payload(ScreenRect::new(0.0, 0.0, WIDTH as f32, HEIGHT as f32));
    let window = Rect::from_min_size(Pos2::ZERO, vec2(WIDTH as f32, HEIGHT as f32));
    let geometry = CanvasGeometry::new(&exact, window);
    assert_eq!(geometry.scale, 1.0);
    assert_eq!(geometry.view, window);
}

#[test]
fn expected_image_size_follows_the_scale_factor() {
    let payload = CaptureCanvasPayload {
        capture_bounds: ScreenRect::new(0.0, 0.0, 800.0, 600.0),
        scale_factor: 1.25,
        ..CaptureCanvasPayload::default()
    };
    assert_eq!(payload.expected_image_size(), [1000, 750]);

    // A missing/broken scaleFactor degrades to 1.0, and displayBounds stand in for captureBounds.
    let payload = CaptureCanvasPayload::parse(&serde_json::json!({
        "displayBounds": { "x": 0, "y": 0, "width": 800, "height": 600 },
        "scaleFactor": 0
    }));
    assert_eq!(payload.scale_factor, 1.0);
    assert_eq!(
        payload.image_bounds(),
        ScreenRect::new(0.0, 0.0, 800.0, 600.0)
    );
    assert_eq!(payload.expected_image_size(), [800, 600]);
}

#[test]
fn payload_parsing_reads_bounds_selection_scale_and_image_source() {
    let parsed = CaptureCanvasPayload::parse(&serde_json::json!({
        "displayBounds": { "x": 0, "y": 0, "width": 1920, "height": 1080 },
        "captureBounds": { "x": -1280, "y": 0, "width": 1280, "height": 720 },
        "selectionBounds": { "x": -1200, "y": 100, "width": 600, "height": 400 },
        "scaleFactor": 1.25,
        "imageBase64": "aGVsbG8=",
        "imagePath": "C:\\tmp\\shot.png"
    }));
    assert_eq!(
        parsed.display_bounds,
        ScreenRect::new(0.0, 0.0, 1920.0, 1080.0)
    );
    assert_eq!(
        parsed.capture_bounds,
        ScreenRect::new(-1280.0, 0.0, 1280.0, 720.0)
    );
    assert_eq!(
        parsed.selection_bounds,
        Some(ScreenRect::new(-1200.0, 100.0, 600.0, 400.0))
    );
    assert_eq!(parsed.scale_factor, 1.25);
    assert_eq!(parsed.image_base64, "aGVsbG8=");
    assert_eq!(parsed.image_path, "C:\\tmp\\shot.png");

    // capture.js keeps a capture-local `selection` {x,y,w,h}; it is converted to screen DIP.
    let local = CaptureCanvasPayload::parse(&serde_json::json!({
        "captureBounds": { "x": 100, "y": 50, "width": 800, "height": 600 },
        "selection": { "x": 10, "y": 20, "w": 300, "h": 200 }
    }));
    assert_eq!(
        local.selection_bounds,
        Some(ScreenRect::new(110.0, 70.0, 300.0, 200.0))
    );

    let empty = CaptureCanvasPayload::parse(&serde_json::json!({}));
    assert_eq!(empty.selection_bounds, None);
    assert_eq!(empty.scale_factor, 1.0);
    assert_eq!(empty.image_bounds(), ScreenRect::default());
    assert_eq!(empty.expected_image_size(), [0, 0]);

    assert!(CaptureCanvasPayload::from_json_text("not json").is_err());
    assert!(CaptureCanvasPayload::from_json_text("[]").is_err());
    assert!(CaptureCanvasPayload::from_json_text("{}").is_ok());
}

#[test]
fn window_bounds_follow_the_capture_then_the_display_bounds() {
    assert_eq!(
        window_bounds(&serde_json::json!({
            "captureBounds": { "x": 100, "y": 50, "width": 800, "height": 600 }
        })),
        Some([100.0, 50.0, 800.0, 600.0])
    );
    assert_eq!(
        window_bounds(&serde_json::json!({
            "displayBounds": { "x": -1920, "y": 0, "width": 1920, "height": 1080 }
        })),
        Some([-1920.0, 0.0, 1920.0, 1080.0])
    );
    assert_eq!(window_bounds(&serde_json::json!({})), None);
    assert_eq!(
        window_bounds(&serde_json::json!({
            "captureBounds": { "x": 0, "y": 0, "width": 4, "height": 4 }
        })),
        None
    );
}

#[test]
fn image_sources_decode_from_base64_and_from_a_file_path() {
    let screenshot = sample_screenshot(64, 48);
    let png = png_bytes(&screenshot);

    let mut payload = CaptureCanvasPayload {
        image_base64: base64_encode(&png),
        ..CaptureCanvasPayload::default()
    };
    let decoded = decode_image(&payload).expect("base64 PNG should decode");
    assert_eq!((decoded.width(), decoded.height()), (64, 48));

    // A data URL is accepted too (the Electron host may inline the data URL form).
    payload.image_base64 = format!("data:image/png;base64,{}", base64_encode(&png));
    assert!(decode_image(&payload).is_some());

    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join("capture-canvas-test-image.png");
    std::fs::create_dir_all(path.parent().expect("target dir")).expect("create target dir");
    screenshot.save(&path).expect("save temp PNG");
    let from_path = CaptureCanvasPayload {
        image_path: path.to_string_lossy().into_owned(),
        ..CaptureCanvasPayload::default()
    };
    assert_eq!(
        decode_image(&from_path).expect("path PNG").dimensions(),
        (64, 48)
    );

    assert!(decode_image(&CaptureCanvasPayload::default()).is_none());
    let bad = CaptureCanvasPayload {
        image_base64: "not base64!!".to_owned(),
        ..CaptureCanvasPayload::default()
    };
    assert!(decode_image(&bad).is_none());
    let missing = CaptureCanvasPayload {
        image_path: path
            .with_extension("does-not-exist.png")
            .to_string_lossy()
            .into_owned(),
        ..CaptureCanvasPayload::default()
    };
    assert!(decode_image(&missing).is_none());
}

#[test]
fn dragging_outside_creates_a_new_selection_and_emits_selection_changed() {
    let payload = tiny_payload(None);
    let state = CaptureCanvasState::new(&payload);
    assert_eq!(state.selection, None);
    let mut harness = build_harness(payload, state, Mode::Light, Language::ZhCn);
    harness.run();
    drag(&mut harness, pos2(100.0, 100.0), pos2(300.0, 250.0));
    harness.run();
    let selection = harness.state().state.selection.expect("new selection");
    assert_eq!(selection, ScreenRect::new(100.0, 100.0, 200.0, 150.0));
    assert_eq!(
        harness.state().actions.last(),
        Some(&CaptureCanvasAction::SelectionChanged(selection))
    );
}

#[test]
fn dragging_the_selection_moves_it_and_emits_on_release() {
    let payload = tiny_payload(Some(SELECTION));
    let state = CaptureCanvasState::new(&payload);
    let mut harness = build_harness(payload, state, Mode::Light, Language::ZhCn);
    harness.run();
    drag(&mut harness, pos2(500.0, 300.0), pos2(530.0, 320.0));
    harness.run();
    let selection = harness.state().state.selection.expect("selection");
    assert_eq!(selection, ScreenRect::new(270.0, 180.0, 520.0, 360.0));
    assert_eq!(
        harness.state().actions.last(),
        Some(&CaptureCanvasAction::SelectionChanged(selection))
    );
}

#[test]
fn dragging_a_corner_handle_resizes_the_selection() {
    // South-east handle: the bottom-right corner of the selection.
    let payload = tiny_payload(Some(SELECTION));
    let state = CaptureCanvasState::new(&payload);
    let mut harness = build_harness(payload, state, Mode::Light, Language::ZhCn);
    harness.run();
    drag(&mut harness, pos2(760.0, 520.0), pos2(800.0, 560.0));
    harness.run();
    let selection = harness.state().state.selection.expect("selection");
    assert_eq!(selection, ScreenRect::new(240.0, 160.0, 560.0, 400.0));
    assert_eq!(
        harness.state().actions.last(),
        Some(&CaptureCanvasAction::SelectionChanged(selection))
    );

    // North-west handle grows only the top-left corner.
    let payload = tiny_payload(Some(SELECTION));
    let state = CaptureCanvasState::new(&payload);
    let mut harness = build_harness(payload, state, Mode::Light, Language::ZhCn);
    harness.run();
    drag(&mut harness, pos2(240.0, 160.0), pos2(200.0, 120.0));
    harness.run();
    let selection = harness.state().state.selection.expect("selection");
    assert_eq!(selection, ScreenRect::new(200.0, 120.0, 560.0, 400.0));
}

#[test]
fn drags_stay_inside_the_capture_and_keep_the_minimum_size() {
    let bounds = ScreenRect::new(0.0, 0.0, 1280.0, 800.0);
    let selection = ScreenRect::new(240.0, 160.0, 520.0, 360.0);

    // A new rectangle past the edge is clipped to the capture.
    let clipped = new_selection(pos2(1200.0, 700.0), pos2(1400.0, 900.0), bounds);
    assert_eq!(clipped, ScreenRect::new(1200.0, 700.0, 80.0, 100.0));
    // Dragging backwards is normalised.
    let reversed = new_selection(pos2(300.0, 250.0), pos2(100.0, 100.0), bounds);
    assert_eq!(reversed, ScreenRect::new(100.0, 100.0, 200.0, 150.0));

    // Moving stops at the bottom-right corner.
    let moved = move_selection(selection, bounds, 1000.0, 1000.0);
    assert_eq!(moved, ScreenRect::new(760.0, 440.0, 520.0, 360.0));
    let moved = move_selection(selection, bounds, -1000.0, -1000.0);
    assert_eq!(moved, ScreenRect::new(0.0, 0.0, 520.0, 360.0));

    // Resizing a corner never shrinks below the minimum size.
    let shrunk = resize_selection(selection, bounds, CanvasHandle::SouthEast, -1000.0, -1000.0);
    assert_eq!(shrunk.width, MIN_SELECTION_SIZE);
    assert_eq!(shrunk.height, MIN_SELECTION_SIZE);
    assert_eq!((shrunk.x, shrunk.y), (240.0, 160.0));

    // Dragging the north-west handle past the origin clamps only the dragged edges.
    let grown = resize_selection(selection, bounds, CanvasHandle::NorthWest, -500.0, -500.0);
    assert_eq!(grown, ScreenRect::new(0.0, 0.0, 760.0, 520.0));

    // Oversized selections are clamped into the bounds.
    let clamped = clamp_selection(ScreenRect::new(-50.0, -60.0, 5000.0, 5000.0), bounds);
    assert_eq!(clamped, ScreenRect::new(0.0, 0.0, 1280.0, 800.0));

    // A selection from the payload is clamped at construction too.
    let payload = tiny_payload(Some(ScreenRect::new(1200.0, 700.0, 400.0, 400.0)));
    let state = CaptureCanvasState::new(&payload);
    assert_eq!(
        state.selection,
        Some(ScreenRect::new(880.0, 400.0, 400.0, 400.0))
    );
}

#[test]
fn pulling_a_new_selection_back_to_the_anchor_discards_it() {
    let payload = tiny_payload(None);
    let state = CaptureCanvasState::new(&payload);
    let mut harness = build_harness(payload, state, Mode::Light, Language::ZhCn);
    harness.run();
    move_pointer(&mut harness, pos2(100.0, 100.0));
    press(&mut harness, pos2(100.0, 100.0), true);
    // Cross the drag threshold so the gesture starts, then come back to the anchor.
    move_pointer(&mut harness, pos2(130.0, 130.0));
    move_pointer(&mut harness, pos2(100.0, 100.0));
    press(&mut harness, pos2(100.0, 100.0), false);
    harness.run();
    assert_eq!(harness.state().state.selection, None);
    assert_eq!(
        harness.state().actions.last(),
        Some(&CaptureCanvasAction::SelectionCleared)
    );
}

#[test]
fn a_tiny_new_drag_over_an_existing_selection_clears_it_and_emits_selection_cleared() {
    let payload = tiny_payload(Some(SELECTION));
    let state = CaptureCanvasState::new(&payload);
    let mut harness = build_harness(payload, state, Mode::Light, Language::ZhCn);
    harness.run();
    drag(&mut harness, pos2(100.0, 100.0), pos2(110.0, 101.0));
    harness.run();
    assert_eq!(harness.state().state.selection, None);
    assert_eq!(
        harness.state().actions.last(),
        Some(&CaptureCanvasAction::SelectionCleared)
    );
}

#[test]
fn a_scaled_canvas_keeps_the_selection_size_in_dip() {
    let payload = payload();
    let state = CaptureCanvasState::new(&payload);
    let mut harness =
        build_harness_sized(payload, state, Mode::Light, Language::ZhCn, 640.0, 400.0);
    harness.run();
    // The screenshot is fitted at 0.5 scale; the badge still reports screen DIP size.
    assert!(harness.get_all_by_label("520 × 360").count() >= 1);
    assert_eq!(harness.state().state.selection, Some(SELECTION));
    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    assert_eq!((image.width(), image.height()), (640, 400));
}

#[test]
fn escape_emits_close_and_a_missing_image_shows_the_empty_hint() {
    let bounds = ScreenRect::new(0.0, 0.0, WIDTH as f32, HEIGHT as f32);
    let payload = blank_payload(bounds);
    let state = CaptureCanvasState::new(&payload);
    let mut harness = build_harness(payload, state, Mode::Light, Language::EnUs);
    harness.run();
    assert!(harness.get_all_by_label("Waiting for screenshot…").count() >= 1);
    let image = harness
        .render()
        .expect("missing image must still render the placeholder");
    assert_eq!(image.width(), WIDTH);

    harness.key_press(egui::Key::Escape);
    harness.run();
    assert!(harness
        .state()
        .actions
        .contains(&CaptureCanvasAction::Close));
}

#[test]
fn all_eight_handles_cover_their_edges_and_declare_a_resize_cursor() {
    let handles = CanvasHandle::all();
    assert_eq!(handles.len(), 8);
    assert_eq!(handles.iter().filter(|handle| handle.is_west()).count(), 3);
    assert_eq!(handles.iter().filter(|handle| handle.is_east()).count(), 3);
    assert_eq!(handles.iter().filter(|handle| handle.is_north()).count(), 3);
    assert_eq!(handles.iter().filter(|handle| handle.is_south()).count(), 3);
    assert_eq!(
        CanvasHandle::NorthWest.cursor(),
        egui::CursorIcon::ResizeNwSe
    );
    assert_eq!(
        CanvasHandle::East.cursor(),
        egui::CursorIcon::ResizeHorizontal
    );
}

#[test]
fn payload_annotations_parse_every_kind_and_round_trip_through_json() {
    let payload = CaptureCanvasPayload::parse(&serde_json::json!({
        "captureBounds": { "x": 0, "y": 0, "width": 800, "height": 600 },
        "annotations": [
            { "kind": "rect", "points": [{ "x": 10, "y": 20 }, { "x": 110, "y": 80 }],
              "color": "#ff3b30", "width": 4 },
            { "type": "ellipse", "x": 20, "y": 30, "x2": 120, "y2": 90,
              "color": "#1687ff", "width": 8 },
            { "kind": "arrow", "points": [[5, 6], [40, 60]] },
            { "kind": "line", "points": [[0, 0], [30, 30]], "width": 2 },
            { "kind": "pen", "points": [[5, 5], [7, 9], [12, 14]], "color": "#34c759" },
            { "kind": "highlight", "points": [[15, 20], [95, 60]], "color": "#ffcc00" },
            { "kind": "text", "points": [[30, 40]], "text": "Note", "width": 18 },
            { "kind": "mosaic", "points": [[60, 70], [180, 130]], "color": "#1687ff", "width": 4 },
            { "type": "blur", "x": 10, "y": 20, "x2": 110, "y2": 80 },
            { "kind": "bogus", "points": [[0, 0], [4, 4]] },
            { "kind": "rect", "points": [[1, 1]] },
            "not an annotation"
        ]
    }));
    assert_eq!(payload.annotations.len(), 9);
    assert_eq!(payload.annotations[0].kind, AnnotationKind::Rect);
    assert_eq!(
        payload.annotations[0].points,
        vec![pos2(10.0, 20.0), pos2(110.0, 80.0)]
    );
    assert_eq!(
        payload.annotations[0].color,
        Color32::from_rgb(0xff, 0x3b, 0x30)
    );
    assert_eq!(payload.annotations[1].kind, AnnotationKind::Ellipse);
    assert_eq!(
        payload.annotations[1].points,
        vec![pos2(20.0, 30.0), pos2(120.0, 90.0)]
    );
    assert_eq!(payload.annotations[1].width, 8.0);
    assert_eq!(payload.annotations[2].kind, AnnotationKind::Arrow);
    assert_eq!(payload.annotations[2].color, DEFAULT_ANNOTATION_COLOR);
    assert_eq!(payload.annotations[2].width, DEFAULT_ANNOTATION_WIDTH);
    assert_eq!(payload.annotations[3].kind, AnnotationKind::Line);
    assert_eq!(payload.annotations[4].kind, AnnotationKind::Pen);
    assert_eq!(payload.annotations[4].points.len(), 3);
    assert_eq!(payload.annotations[5].kind, AnnotationKind::Highlight);
    assert_eq!(payload.annotations[6].kind, AnnotationKind::Text);
    assert_eq!(payload.annotations[6].text.as_deref(), Some("Note"));
    assert_eq!(payload.annotations[6].width, 18.0);
    assert_eq!(payload.annotations[7].kind, AnnotationKind::Mosaic);
    assert_eq!(
        payload.annotations[7].points,
        vec![pos2(60.0, 70.0), pos2(180.0, 130.0)]
    );
    assert_eq!(
        payload.annotations[7].color,
        Color32::from_rgb(0x16, 0x87, 0xff)
    );
    assert_eq!(payload.annotations[8].kind, AnnotationKind::Mosaic);
    assert_eq!(
        payload.annotations[8].points,
        vec![pos2(10.0, 20.0), pos2(110.0, 80.0)]
    );

    for annotation in &payload.annotations {
        assert_eq!(
            CanvasAnnotation::parse(&annotation.to_json()).as_ref(),
            Some(annotation)
        );
    }
    let state = CaptureCanvasState::new(&payload);
    assert_eq!(state.annotations, payload.annotations);
    assert_eq!(state.tool, CanvasTool::Select);
    assert!(!state.can_undo());
    assert!(!state.can_redo());
}

#[test]
fn source_pixels_map_through_the_scale_factor_and_letterboxing() {
    let payload = CaptureCanvasPayload {
        capture_bounds: ScreenRect::new(0.0, 0.0, 800.0, 600.0),
        scale_factor: 1.25,
        ..CaptureCanvasPayload::default()
    };
    let viewport = Rect::from_min_size(Pos2::ZERO, vec2(800.0, 800.0));
    let geometry = CanvasGeometry::new(&payload, viewport);
    assert_eq!(geometry.scale, 1.0);
    assert_eq!(geometry.source_scale, 1.25);
    // 800x600 DIP at 1.25 is 1000x750 source pixels, letterboxed to y 100..700.
    assert_eq!(geometry.source_size(), vec2(1000.0, 750.0));
    assert_eq!(geometry.source_to_view(pos2(0.0, 0.0)), pos2(0.0, 100.0));
    assert_eq!(
        geometry.source_to_view(pos2(250.0, 375.0)),
        pos2(200.0, 400.0)
    );
    assert_eq!(
        geometry.view_to_source(pos2(200.0, 400.0)),
        pos2(250.0, 375.0)
    );
    assert_eq!(geometry.source_len_to_view(4.0), 3.2);
    // A fitted half-size view scales source pixels by 0.5 / 1.25 = 0.4.
    let small = CanvasGeometry::new(
        &payload,
        Rect::from_min_size(Pos2::ZERO, vec2(400.0, 300.0)),
    );
    assert_eq!(small.scale, 0.5);
    assert_eq!(small.source_to_view(pos2(100.0, 100.0)), pos2(40.0, 40.0));
}

#[test]
fn a_shape_tool_drag_creates_an_annotation_in_source_pixels() {
    let mut payload = payload();
    payload.scale_factor = 1.25;
    let mut state = CaptureCanvasState::new(&payload);
    state.tool = CanvasTool::Rect;
    let mut harness = build_harness(payload, state, Mode::Light, Language::ZhCn);
    harness.run();
    drag(&mut harness, pos2(300.0, 200.0), pos2(400.0, 300.0));
    harness.run();

    let state = &harness.state().state;
    assert_eq!(state.annotations.len(), 1);
    let annotation = &state.annotations[0];
    assert_eq!(annotation.kind, AnnotationKind::Rect);
    assert_eq!(
        annotation.points,
        vec![pos2(375.0, 250.0), pos2(500.0, 375.0)]
    );
    assert_eq!(annotation.color, DEFAULT_ANNOTATION_COLOR);
    assert_eq!(annotation.width, DEFAULT_ANNOTATION_WIDTH);
    // Drawing does not disturb the selection when a shape tool is active.
    assert_eq!(state.selection, Some(SELECTION));
    assert_eq!(state.undo_stack.len(), 1);
    assert!(state.redo_stack.is_empty());
    assert_eq!(
        harness.state().actions.last(),
        Some(&CaptureCanvasAction::AnnotationAdded(annotation.clone()))
    );
    assert!(!harness
        .state()
        .actions
        .iter()
        .any(|action| matches!(action, CaptureCanvasAction::SelectionChanged(_))));
}

#[test]
fn the_pen_tool_accumulates_a_source_pixel_polyline() {
    let payload = tiny_payload(Some(SELECTION));
    let mut state = CaptureCanvasState::new(&payload);
    state.tool = CanvasTool::Pen;
    let mut harness = build_harness(payload, state, Mode::Light, Language::ZhCn);
    harness.run();
    move_pointer(&mut harness, pos2(300.0, 200.0));
    press(&mut harness, pos2(300.0, 200.0), true);
    for point in [pos2(330.0, 230.0), pos2(360.0, 250.0), pos2(400.0, 300.0)] {
        move_pointer(&mut harness, point);
    }
    press(&mut harness, pos2(400.0, 300.0), false);
    harness.run();

    let state = &harness.state().state;
    assert_eq!(state.annotations.len(), 1);
    let annotation = &state.annotations[0];
    assert_eq!(annotation.kind, AnnotationKind::Pen);
    assert!(annotation.points.len() >= 3);
    assert_eq!(annotation.points[0], pos2(300.0, 200.0));
    assert_eq!(annotation.points.last(), Some(&pos2(400.0, 300.0)));
    assert!(annotation.is_meaningful());
    assert_eq!(state.selection, Some(SELECTION));
}

#[test]
fn keyboard_undo_and_redo_step_the_annotation_history() {
    let payload = tiny_payload(Some(SELECTION));
    let mut state = CaptureCanvasState::new(&payload);
    state.tool = CanvasTool::Rect;
    let mut harness = build_harness(payload, state, Mode::Light, Language::ZhCn);
    harness.run();
    drag(&mut harness, pos2(300.0, 200.0), pos2(400.0, 300.0));
    harness.run();
    let added = harness.state().state.annotations[0].clone();
    assert_eq!(harness.state().state.undo_stack.len(), 1);

    harness.key_press_modifiers(egui::Modifiers::CTRL, egui::Key::Z);
    harness.run();
    assert!(harness.state().state.annotations.is_empty());
    assert_eq!(
        harness.state().actions.last(),
        Some(&CaptureCanvasAction::AnnotationUndone)
    );
    assert!(harness.state().state.can_redo());

    harness.key_press_modifiers(egui::Modifiers::CTRL, egui::Key::Y);
    harness.run();
    assert_eq!(harness.state().state.annotations, vec![added.clone()]);
    assert_eq!(
        harness.state().actions.last(),
        Some(&CaptureCanvasAction::AnnotationRedone)
    );

    harness.key_press_modifiers(egui::Modifiers::CTRL, egui::Key::Z);
    harness.run();
    assert!(harness.state().state.annotations.is_empty());
    harness.key_press_modifiers(egui::Modifiers::CTRL | egui::Modifiers::SHIFT, egui::Key::Z);
    harness.run();
    assert_eq!(harness.state().state.annotations, vec![added]);
}

#[test]
fn annotation_history_is_a_snapshot_stack_and_clear_is_undoable() {
    let payload = tiny_payload(None);
    let mut state = CaptureCanvasState::new(&payload);
    assert!(!state.can_undo());
    assert!(!state.can_redo());
    assert!(!state.undo());
    assert!(!state.redo());

    let first = CanvasAnnotation::shape(
        AnnotationKind::Rect,
        pos2(10.0, 10.0),
        pos2(60.0, 40.0),
        DEFAULT_ANNOTATION_COLOR,
        4.0,
    );
    let second = CanvasAnnotation::shape(
        AnnotationKind::Line,
        pos2(20.0, 20.0),
        pos2(200.0, 120.0),
        DEFAULT_ANNOTATION_COLOR,
        4.0,
    );
    state.add_annotation(first.clone());
    state.add_annotation(second.clone());
    assert_eq!(state.undo_stack.len(), 2);
    assert_eq!(state.annotations, vec![first.clone(), second.clone()]);

    assert!(state.undo());
    assert_eq!(state.annotations, vec![first.clone()]);
    assert_eq!(state.redo_stack.len(), 1);
    assert!(state.redo());
    assert_eq!(state.annotations, vec![first.clone(), second.clone()]);
    assert!(!state.can_redo());

    assert!(state.undo());
    state.add_annotation(first.clone());
    assert!(!state.can_redo(), "a new edit clears the redo branch");
    assert_eq!(state.annotations.len(), 2);

    assert!(state.clear_annotations());
    assert!(state.annotations.is_empty());
    assert!(state.undo());
    assert_eq!(state.annotations.len(), 2);
    assert!(state.clear_annotations());
    assert!(!state.clear_annotations());

    assert!(!CanvasAnnotation::shape(
        AnnotationKind::Rect,
        pos2(0.0, 0.0),
        pos2(2.0, 20.0),
        DEFAULT_ANNOTATION_COLOR,
        4.0,
    )
    .is_meaningful());
    assert!(CanvasAnnotation::shape(
        AnnotationKind::Rect,
        pos2(0.0, 0.0),
        pos2(MIN_ANNOTATION_SIZE, 20.0),
        DEFAULT_ANNOTATION_COLOR,
        4.0,
    )
    .is_meaningful());
    assert!(CanvasAnnotation::shape(
        AnnotationKind::Arrow,
        pos2(0.0, 0.0),
        pos2(0.0, MIN_ANNOTATION_SIZE),
        DEFAULT_ANNOTATION_COLOR,
        4.0,
    )
    .is_meaningful());
    assert!(
        !CanvasAnnotation::freehand(vec![pos2(1.0, 1.0)], DEFAULT_ANNOTATION_COLOR, 4.0)
            .is_meaningful()
    );
}

#[test]
fn the_canvas_tool_strip_switches_tools_and_drives_undo_redo() {
    let payload = tiny_payload(Some(SELECTION));
    let state = CaptureCanvasState::new(&payload);
    let mut harness = build_harness(payload, state, Mode::Light, Language::ZhCn);
    harness.run();
    harness
        .get_by_label(t(Language::ZhCn, "capture.toolbar.ellipse"))
        .click();
    harness.run();
    assert_eq!(harness.state().state.tool, CanvasTool::Ellipse);
    assert_eq!(harness.state().state.selection, Some(SELECTION));

    drag(&mut harness, pos2(300.0, 200.0), pos2(450.0, 300.0));
    harness.run();
    {
        let state = &harness.state().state;
        assert_eq!(state.annotations.len(), 1);
        assert_eq!(state.annotations[0].kind, AnnotationKind::Ellipse);
        assert!(state.can_undo());
        assert!(!state.can_redo());
    }

    harness
        .get_by_label(t(Language::ZhCn, "capture.toolbar.undo"))
        .click();
    harness.run();
    assert!(harness.state().state.annotations.is_empty());
    assert_eq!(
        harness.state().actions.last(),
        Some(&CaptureCanvasAction::AnnotationUndone)
    );
    assert!(harness.state().state.can_redo());

    harness
        .get_by_label(t(Language::ZhCn, "capture.toolbar.redo"))
        .click();
    harness.run();
    assert_eq!(harness.state().state.annotations.len(), 1);
    assert_eq!(
        harness.state().actions.last(),
        Some(&CaptureCanvasAction::AnnotationRedone)
    );

    harness.get_by_label("清除标注").click();
    harness.run();
    assert!(harness.state().state.annotations.is_empty());
    assert_eq!(
        harness.state().actions.last(),
        Some(&CaptureCanvasAction::AnnotationsCleared)
    );

    harness
        .get_by_label(t(Language::ZhCn, "capture.toolbar.select-tip"))
        .click();
    harness.run();
    assert_eq!(harness.state().state.tool, CanvasTool::Select);
}

#[test]
fn renders_annotations_above_the_screenshot_and_saves_an_annotation_frame() {
    let payload = payload();
    let mut state = CaptureCanvasState::new(&payload);
    state.tool = CanvasTool::Highlight;
    let red = Color32::from_rgb(0xff, 0x3b, 0x30);
    let blue = Color32::from_rgb(0x16, 0x87, 0xff);
    let green = Color32::from_rgb(0x34, 0xc7, 0x59);
    let orange = Color32::from_rgb(0xff, 0x95, 0x00);
    let yellow = Color32::from_rgb(0xff, 0xcc, 0x00);
    state.add_annotation(CanvasAnnotation::shape(
        AnnotationKind::Rect,
        pos2(330.0, 190.0),
        pos2(570.0, 290.0),
        red,
        4.0,
    ));
    state.add_annotation(CanvasAnnotation::shape(
        AnnotationKind::Ellipse,
        pos2(590.0, 190.0),
        pos2(750.0, 290.0),
        blue,
        4.0,
    ));
    state.add_annotation(CanvasAnnotation::shape(
        AnnotationKind::Arrow,
        pos2(420.0, 500.0),
        pos2(620.0, 430.0),
        blue,
        4.0,
    ));
    state.add_annotation(CanvasAnnotation::shape(
        AnnotationKind::Line,
        pos2(300.0, 450.0),
        pos2(500.0, 490.0),
        orange,
        4.0,
    ));
    state.add_annotation(CanvasAnnotation::freehand(
        vec![
            pos2(560.0, 320.0),
            pos2(590.0, 350.0),
            pos2(620.0, 330.0),
            pos2(650.0, 380.0),
            pos2(690.0, 360.0),
        ],
        green,
        4.0,
    ));
    state.add_annotation(CanvasAnnotation::shape(
        AnnotationKind::Highlight,
        pos2(340.0, 300.0),
        pos2(520.0, 370.0),
        yellow,
        4.0,
    ));
    state.add_annotation(CanvasAnnotation::label(
        pos2(350.0, 400.0),
        "Annotated",
        Color32::from_rgb(0x11, 0x11, 0x11),
        20.0,
    ));

    let mut harness = build_harness(payload, state, Mode::Light, Language::ZhCn);
    harness.run();
    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    assert_eq!((image.width(), image.height()), (WIDTH, HEIGHT));

    let count = |predicate: &dyn Fn(&[u8; 4]) -> bool| {
        image.pixels().filter(|pixel| predicate(&pixel.0)).count()
    };
    assert!(
        count(&|p| p[0] > 200 && p[1] < 110 && p[2] < 110) > 300,
        "the red rectangle outline should be visible"
    );
    assert!(
        count(&|p| p[2] > 200 && p[0] < 100) > 300,
        "the blue ellipse and arrow should be visible"
    );
    assert!(
        count(&|p| p[1] > 150 && p[0] < 110 && p[2] < 140) > 100,
        "the green pen polyline should be visible"
    );
    assert!(
        count(&|p| p[0] > 210 && p[1] > 110 && p[1] < 190 && p[2] < 80) > 100,
        "the orange line should be visible"
    );

    // The highlight lightens/tints the screenshot underneath: its blue channel drops.
    let original = sample_screenshot(WIDTH, HEIGHT);
    let before = original.get_pixel(500, 350).0;
    let after = image.get_pixel(500, 350).0;
    assert!(
        after[2] + 20 < before[2],
        "highlight should tint the screenshot: {after:?} vs {before:?}"
    );

    save_screenshot(&image, "capture-canvas-annotations");
}

#[test]
fn annotation_actions_carry_the_capture_canvas_bridge_payload() {
    let annotation = CanvasAnnotation::shape(
        AnnotationKind::Rect,
        pos2(10.0, 20.0),
        pos2(110.0, 80.0),
        Color32::from_rgb(0xff, 0x3b, 0x30),
        4.0,
    );
    let added = CaptureCanvasAction::AnnotationAdded(annotation.clone())
        .bridge_payload()
        .expect("annotation action payload");
    assert_eq!(added["action"], "annotation-added");
    assert_eq!(added["annotation"]["kind"], "rect");
    assert_eq!(added["annotation"]["color"], "#ff3b30");
    assert_eq!(added["annotation"]["width"], 4.0);
    assert_eq!(added["annotation"]["points"][0][0], 10.0);

    assert_eq!(
        CaptureCanvasAction::AnnotationUndone
            .bridge_payload()
            .unwrap()["action"],
        "annotation-undone"
    );
    assert_eq!(
        CaptureCanvasAction::AnnotationRedone
            .bridge_payload()
            .unwrap()["action"],
        "annotation-redone"
    );
    assert_eq!(
        CaptureCanvasAction::AnnotationsCleared
            .bridge_payload()
            .unwrap()["action"],
        "annotations-cleared"
    );

    let selection = CaptureCanvasAction::SelectionChanged(SELECTION)
        .bridge_payload()
        .unwrap();
    assert_eq!(selection["action"], "selection-changed");
    assert_eq!(selection["selectionBounds"]["width"], 520.0);
    assert_eq!(selection["selectionBounds"]["height"], 360.0);
    assert_eq!(
        CaptureCanvasAction::SelectionCleared
            .bridge_payload()
            .unwrap()["action"],
        "selection-cleared"
    );
    assert!(CaptureCanvasAction::None.bridge_payload().is_none());
    assert!(CaptureCanvasAction::Close.bridge_payload().is_none());
}

#[test]
fn text_tool_click_opens_an_inline_editor_and_enter_commits_text_pixels() {
    let payload = payload();
    let mut state = CaptureCanvasState::new(&payload);
    state.tool = CanvasTool::Text;
    let mut harness = build_harness(payload, state, Mode::Light, Language::ZhCn);
    harness.run();

    move_pointer(&mut harness, pos2(300.0, 200.0));
    press(&mut harness, pos2(300.0, 200.0), true);
    press(&mut harness, pos2(300.0, 200.0), false);
    harness.run();

    let editor = harness
        .state()
        .state
        .text_editor
        .as_ref()
        .expect("a Text-tool click opens the inline editor");
    assert_eq!(editor.anchor, pos2(300.0, 200.0));
    assert_eq!(editor.font_size, text_font_size(DEFAULT_ANNOTATION_WIDTH));
    assert_eq!(editor.font_size, 20.0);
    assert!(
        harness
            .get_all_by_role(egui::accesskit::Role::TextInput)
            .count()
            >= 1
    );
    assert!(harness.state().state.annotations.is_empty());

    harness
        .get_by_role(egui::accesskit::Role::TextInput)
        .type_text("Hello");
    harness.run();
    assert_eq!(
        harness
            .state()
            .state
            .text_editor
            .as_ref()
            .map(|editor| editor.text.as_str()),
        Some("Hello")
    );

    let inline = harness
        .render()
        .expect("wgpu renderer should produce an image while editing");
    save_screenshot(&inline, "capture-canvas-text-inline");

    harness.key_press(egui::Key::Enter);
    harness.run();

    let state = &harness.state().state;
    assert!(state.text_editor.is_none(), "Enter closes the editor");
    assert_eq!(state.annotations.len(), 1);
    let annotation = &state.annotations[0];
    assert_eq!(annotation.kind, AnnotationKind::Text);
    assert_eq!(annotation.text.as_deref(), Some("Hello"));
    assert_eq!(annotation.points, vec![pos2(300.0, 200.0)]);
    assert_eq!(annotation.width, 20.0);
    assert_eq!(annotation.color, DEFAULT_ANNOTATION_COLOR);
    assert_eq!(state.undo_stack.len(), 1);
    assert!(state.can_undo());
    assert_eq!(
        harness.state().actions.last(),
        Some(&CaptureCanvasAction::AnnotationAdded(annotation.clone()))
    );

    // The committed text paints through the existing annotation text renderer.
    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    let mut red = 0;
    for y in 198..235 {
        for x in 298..420 {
            let pixel = image.get_pixel(x, y).0;
            if pixel[0] > 170 && pixel[1] < 110 && pixel[2] < 110 {
                red += 1;
            }
        }
    }
    assert!(
        red > 40,
        "committed text should paint red pixels (got {red})"
    );
    save_screenshot(&image, "capture-canvas-text-committed");

    // The committed text is one undoable annotation step, like every other tool.
    harness.key_press_modifiers(egui::Modifiers::CTRL, egui::Key::Z);
    harness.run();
    assert!(harness.state().state.annotations.is_empty());
    assert_eq!(
        harness.state().actions.last(),
        Some(&CaptureCanvasAction::AnnotationUndone)
    );
    harness.key_press_modifiers(egui::Modifiers::CTRL, egui::Key::Y);
    harness.run();
    assert_eq!(harness.state().state.annotations.len(), 1);
    assert_eq!(
        harness.state().actions.last(),
        Some(&CaptureCanvasAction::AnnotationRedone)
    );
}

#[test]
fn the_tool_strip_text_button_switches_to_text_without_opening_an_editor() {
    let payload = payload();
    let state = CaptureCanvasState::new(&payload);
    let mut harness = build_harness(payload, state, Mode::Light, Language::ZhCn);
    harness.run();
    harness
        .get_by_label(t(Language::ZhCn, "capture.toolbar.text"))
        .click();
    harness.run();
    assert_eq!(harness.state().state.tool, CanvasTool::Text);
    assert!(
        harness.state().state.text_editor.is_none(),
        "switching tools must not open an editor at the strip button"
    );

    move_pointer(&mut harness, pos2(300.0, 200.0));
    press(&mut harness, pos2(300.0, 200.0), true);
    press(&mut harness, pos2(300.0, 200.0), false);
    harness.run();
    assert_eq!(
        harness
            .state()
            .state
            .text_editor
            .as_ref()
            .map(|editor| editor.anchor),
        Some(pos2(300.0, 200.0))
    );

    // Clicking the Text strip button again (it overlaps the stage) must only blur
    // and close the empty editor, not place a new one under the strip.
    harness
        .get_by_label(t(Language::ZhCn, "capture.toolbar.text"))
        .click();
    harness.run();
    assert!(harness.state().state.text_editor.is_none());
    assert!(harness.state().state.annotations.is_empty());

    harness
        .get_by_label(t(Language::ZhCn, "capture.toolbar.blur"))
        .click();
    harness.run();
    assert_eq!(harness.state().state.tool, CanvasTool::Mosaic);
}

fn block_average(
    image: &image::RgbaImage,
    left: u32,
    top: u32,
    right: u32,
    bottom: u32,
) -> [u8; 3] {
    let mut sums = [0u64; 3];
    let mut count = 0u64;
    for y in top..bottom {
        for x in left..right {
            let pixel = image.get_pixel(x, y).0;
            sums[0] += u64::from(pixel[0]);
            sums[1] += u64::from(pixel[1]);
            sums[2] += u64::from(pixel[2]);
            count += 1;
        }
    }
    [
        ((sums[0] + count / 2) / count) as u8,
        ((sums[1] + count / 2) / count) as u8,
        ((sums[2] + count / 2) / count) as u8,
    ]
}

fn assert_pixel_near(actual: [u8; 4], expected: [u8; 3], tolerance: i32, what: &str) {
    for channel in 0..3 {
        let diff = i32::from(actual[channel]) - i32::from(expected[channel]);
        assert!(
            diff.abs() <= tolerance,
            "{what}: channel {channel} {actual:?} vs {expected:?}"
        );
    }
}

#[test]
fn text_tool_drag_places_the_editor_and_escape_cancels_without_closing() {
    let payload = payload();
    let mut state = CaptureCanvasState::new(&payload);
    state.tool = CanvasTool::Text;
    let mut harness = build_harness(payload, state, Mode::Light, Language::ZhCn);
    harness.run();

    drag(&mut harness, pos2(300.0, 200.0), pos2(420.0, 280.0));
    harness.run();
    assert_eq!(
        harness
            .state()
            .state
            .text_editor
            .as_ref()
            .map(|editor| editor.anchor),
        Some(pos2(300.0, 200.0)),
        "a Text-tool drag opens the editor at its press anchor"
    );

    harness
        .get_by_role(egui::accesskit::Role::TextInput)
        .type_text("discard");
    harness.run();
    harness.key_press(egui::Key::Escape);
    harness.run();

    let state = &harness.state().state;
    assert!(state.text_editor.is_none());
    assert!(state.annotations.is_empty());
    assert!(!state.can_undo());
    assert!(
        !harness.state().actions.iter().any(|action| matches!(
            action,
            CaptureCanvasAction::Close | CaptureCanvasAction::AnnotationAdded(_)
        )),
        "Escape cancels the editor, it must not close the canvas"
    );
}

#[test]
fn text_editor_commits_on_blur_and_a_click_continues_with_the_next_text() {
    let payload = payload();
    let mut state = CaptureCanvasState::new(&payload);
    state.tool = CanvasTool::Text;
    let mut harness = build_harness(payload, state, Mode::Light, Language::ZhCn);
    harness.run();

    move_pointer(&mut harness, pos2(300.0, 200.0));
    press(&mut harness, pos2(300.0, 200.0), true);
    press(&mut harness, pos2(300.0, 200.0), false);
    harness.run();
    harness
        .get_by_role(egui::accesskit::Role::TextInput)
        .type_text("Blurred");
    harness.run();

    // Clicking a different stage point blurs the field (commit) and starts the next editor.
    move_pointer(&mut harness, pos2(500.0, 300.0));
    press(&mut harness, pos2(500.0, 300.0), true);
    press(&mut harness, pos2(500.0, 300.0), false);
    harness.run();

    let state = &harness.state().state;
    assert_eq!(state.annotations.len(), 1);
    assert_eq!(state.annotations[0].kind, AnnotationKind::Text);
    assert_eq!(state.annotations[0].text.as_deref(), Some("Blurred"));
    assert_eq!(state.annotations[0].points, vec![pos2(300.0, 200.0)]);
    assert!(harness.state().actions.iter().any(|action| matches!(
        action,
        CaptureCanvasAction::AnnotationAdded(annotation) if annotation.text.as_deref() == Some("Blurred")
    )));
    assert_eq!(
        harness
            .state()
            .state
            .text_editor
            .as_ref()
            .map(|editor| editor.anchor),
        Some(pos2(500.0, 300.0))
    );

    harness.key_press(egui::Key::Escape);
    harness.run();
    assert!(harness.state().state.text_editor.is_none());
    assert_eq!(harness.state().state.annotations.len(), 1);
}

#[test]
fn clicking_inside_the_inline_text_field_keeps_the_same_editor() {
    let payload = payload();
    let mut state = CaptureCanvasState::new(&payload);
    state.tool = CanvasTool::Text;
    let mut harness = build_harness(payload, state, Mode::Light, Language::ZhCn);
    harness.run();
    move_pointer(&mut harness, pos2(300.0, 200.0));
    press(&mut harness, pos2(300.0, 200.0), true);
    press(&mut harness, pos2(300.0, 200.0), false);
    harness.run();
    let anchor = harness
        .state()
        .state
        .text_editor
        .as_ref()
        .map(|editor| editor.anchor);
    assert_eq!(anchor, Some(pos2(300.0, 200.0)));

    harness
        .get_by_role(egui::accesskit::Role::TextInput)
        .click();
    harness.run();
    assert_eq!(
        harness
            .state()
            .state
            .text_editor
            .as_ref()
            .map(|editor| editor.anchor),
        anchor,
        "clicking inside the text field must not be a stage click"
    );
    harness
        .get_by_role(egui::accesskit::Role::TextInput)
        .type_text("abc");
    harness.run();
    assert_eq!(
        harness
            .state()
            .state
            .text_editor
            .as_ref()
            .map(|editor| editor.text.as_str()),
        Some("abc")
    );
}

#[test]
fn mosaic_tool_drag_pixelates_source_blocks_and_undo_restores_them() {
    let payload = payload();
    let source = sample_screenshot(WIDTH, HEIGHT);
    let mut state = CaptureCanvasState::new(&payload);
    state.tool = CanvasTool::Mosaic;
    let mut harness = build_harness(payload, state, Mode::Light, Language::ZhCn);
    harness.run();
    drag(&mut harness, pos2(350.0, 190.0), pos2(560.0, 380.0));
    harness.run();

    let state = &harness.state().state;
    assert_eq!(state.annotations.len(), 1);
    let annotation = &state.annotations[0];
    assert_eq!(annotation.kind, AnnotationKind::Mosaic);
    assert_eq!(
        annotation.points,
        vec![pos2(350.0, 190.0), pos2(560.0, 380.0)]
    );
    assert_eq!(state.undo_stack.len(), 1);
    assert_eq!(
        harness.state().actions.last(),
        Some(&CaptureCanvasAction::AnnotationAdded(annotation.clone()))
    );

    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    let cell = MOSAIC_CELL as u32;
    assert_eq!(cell, 12);
    // Block (0, 0): spans the cream panel and the tan card boundary, so its
    // average colour differs from the source pixel in the middle of the block.
    let (x0, y0) = (350, 190);
    let (x1, y1) = (x0 + cell, y0 + cell);
    let expected = block_average(&source, x0, y0, x1, y1);
    let actual = image.get_pixel((x0 + x1) / 2, (y0 + y1) / 2).0;
    assert_pixel_near(actual, expected, 2, "mosaic block average");
    let source_pixel = source.get_pixel((x0 + x1) / 2, (y0 + y1) / 2).0;
    assert!(
        expected
            .iter()
            .zip(source_pixel.iter())
            .any(|(avg, original)| (i32::from(*avg) - i32::from(*original)).abs() > 8),
        "the averaged block must differ from the original pixel: {expected:?} vs {source_pixel:?}"
    );
    // The whole block is one flat colour, not the original gradient.
    assert_pixel_near(
        image.get_pixel(x0, (y0 + y1) / 2).0,
        expected,
        2,
        "block left",
    );
    assert_pixel_near(
        image.get_pixel(x1 - 1, (y0 + y1) / 2).0,
        expected,
        2,
        "block right",
    );
    assert_eq!(
        image.get_pixel(x0, (y0 + y1) / 2).0[..3],
        image.get_pixel(x1 - 1, (y0 + y1) / 2).0[..3],
        "a block is one flat colour"
    );
    // Outside the mosaic rectangle the screenshot is untouched.
    assert_pixel_near(
        image.get_pixel(340, 270).0,
        source.get_pixel(340, 270).0[..3].try_into().unwrap(),
        2,
        "outside the mosaic",
    );
    save_screenshot(&image, "capture-canvas-mosaic");

    harness.key_press_modifiers(egui::Modifiers::CTRL, egui::Key::Z);
    harness.run();
    assert!(harness.state().state.annotations.is_empty());
    assert!(harness.state().state.can_redo());
    let restored = harness
        .render()
        .expect("wgpu renderer should produce an image after undo");
    assert_pixel_near(
        restored.get_pixel((x0 + x1) / 2, (y0 + y1) / 2).0,
        source.get_pixel((x0 + x1) / 2, (y0 + y1) / 2).0[..3]
            .try_into()
            .unwrap(),
        2,
        "undo restores the source pixels",
    );
}

#[test]
fn text_and_mosaic_tools_parse_size_and_round_trip_their_payloads() {
    assert_eq!(CanvasTool::parse("text"), CanvasTool::Text);
    assert_eq!(CanvasTool::parse("mosaic"), CanvasTool::Mosaic);
    assert_eq!(CanvasTool::parse("blur"), CanvasTool::Mosaic);
    assert_eq!(CanvasTool::Text.id(), "text");
    assert_eq!(CanvasTool::Mosaic.id(), "mosaic");
    assert_eq!(CanvasTool::Text.label_key(), "capture.toolbar.text");
    assert_eq!(CanvasTool::Mosaic.label_key(), "capture.toolbar.blur");
    assert_eq!(
        CanvasTool::Text.annotation_kind(),
        Some(AnnotationKind::Text)
    );
    assert_eq!(
        CanvasTool::Mosaic.annotation_kind(),
        Some(AnnotationKind::Mosaic)
    );
    assert_eq!(CanvasTool::all().len(), 9);
    assert!(CanvasTool::all().contains(&CanvasTool::Text));
    assert!(CanvasTool::all().contains(&CanvasTool::Mosaic));
    assert_eq!(text_font_size(4.0), 20.0);
    assert_eq!(text_font_size(2.0), 14.0);
    assert_eq!(text_font_size(10.0), 50.0);
    assert_eq!(text_font_size(1000.0), 200.0);
    assert_eq!(
        AnnotationKind::parse("mosaic"),
        Some(AnnotationKind::Mosaic)
    );
    assert_eq!(AnnotationKind::parse("blur"), Some(AnnotationKind::Mosaic));
    assert_eq!(AnnotationKind::Mosaic.id(), "mosaic");

    let mosaic = CanvasAnnotation::shape(
        AnnotationKind::Mosaic,
        pos2(5.0, 6.0),
        pos2(50.0, 60.0),
        DEFAULT_ANNOTATION_COLOR,
        4.0,
    );
    let json = mosaic.to_json();
    assert_eq!(json["kind"], "mosaic");
    assert_eq!(CanvasAnnotation::parse(&json), Some(mosaic.clone()));
    let payload = CaptureCanvasAction::AnnotationAdded(mosaic)
        .bridge_payload()
        .expect("mosaic annotation action payload");
    assert_eq!(payload["annotation"]["kind"], "mosaic");
    assert_eq!(payload["annotation"]["points"][1][1], 60.0);
}

#[test]
fn renders_committed_text_and_mosaic_annotations_and_saves_a_frame() {
    let payload = payload();
    let mut state = CaptureCanvasState::new(&payload);
    state.add_annotation(CanvasAnnotation::label(
        pos2(300.0, 220.0),
        "Text sample",
        Color32::from_rgb(0x11, 0x11, 0x11),
        text_font_size(DEFAULT_ANNOTATION_WIDTH),
    ));
    state.add_annotation(CanvasAnnotation::shape(
        AnnotationKind::Mosaic,
        pos2(520.0, 240.0),
        pos2(640.0, 360.0),
        DEFAULT_ANNOTATION_COLOR,
        4.0,
    ));
    let mut harness = build_harness(payload, state, Mode::Light, Language::ZhCn);
    harness.run();
    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    let mut dark = 0;
    for y in 218..250 {
        for x in 300..480 {
            let pixel = image.get_pixel(x, y).0;
            if pixel[0] < 90 && pixel[1] < 90 && pixel[2] < 90 {
                dark += 1;
            }
        }
    }
    assert!(
        dark > 40,
        "the text label should paint ink pixels (got {dark})"
    );
    let source = sample_screenshot(WIDTH, HEIGHT);
    let expected = block_average(&source, 592, 264, 604, 276);
    assert_pixel_near(
        image.get_pixel(598, 270).0,
        expected,
        2,
        "mosaic preview block",
    );
    save_screenshot(&image, "capture-canvas-text-mosaic");
}
