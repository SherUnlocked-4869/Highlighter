//! Headless tests for the native pinned-image window.
//!
//! The tests drive `aux_pin::render` through `egui_kittest` without an
//! `AppState`: the harness owns the payload, the caches and the action log,
//! exactly like the auxiliary-window host will. The PNGs under
//! `target/screenshots` are evidence that the picture, the floating toolbar and
//! both theme materials draw real content, not golden images.

use std::collections::BTreeSet;
use std::io::Cursor;
use std::path::Path;

use egui::Color32;
use egui_kittest::kittest::Queryable;
use egui_kittest::Harness;
use highlighter_gui::aux_pin::{
    apply_image_command, apply_ocr_command, normalize_rotation, parse_ocr_blocks, render,
    OcrStatus, PinAction, PinCtx, PinPayload, PinState, LONG_CAPTURE_TEXTURE_MAX_SIDE, MAX_ZOOM,
    MIN_OPACITY, MIN_ZOOM, TEXTURE_MAX_SIDE, ZOOM_STEP,
};
use highlighter_gui::i18n::Language;
use highlighter_gui::icons::IconCache;
use highlighter_gui::theme::{Mode, Theme};
use highlighter_gui::ui::images::ImageCache;

const WIDTH: u32 = 720;
const HEIGHT: u32 = 560;
const ACCENT: Color32 = Color32::from_rgb(0xc2, 0x41, 0x0c);
const PREVIEW_WIDTH: u32 = 480;
const PREVIEW_HEIGHT: u32 = 300;

/// A minimal host for one pin window. It mirrors what the auxiliary window does
/// in production: install the system fonts and the theme before the first
/// frame, then hand every frame to `aux_pin::render`.
struct PinWindow {
    payload: PinPayload,
    pin: PinState,
    icons: IconCache,
    images: ImageCache,
    theme: Theme,
    lang: Language,
    actions: Vec<PinAction>,
}

impl PinWindow {
    fn new(
        payload: PinPayload,
        mode: Mode,
        lang: Language,
        cc: &eframe::CreationContext<'_>,
    ) -> Self {
        highlighter_gui::fonts::install(&cc.egui_ctx);
        let theme = Theme::new(mode, ACCENT, 13.0);
        theme.apply(&cc.egui_ctx);
        let pin = PinState::new(&payload);
        Self {
            payload,
            pin,
            icons: IconCache::default(),
            images: ImageCache::default(),
            theme,
            lang,
            actions: Vec::new(),
        }
    }
}

impl eframe::App for PinWindow {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(self.theme.palette.bg))
            .show(ctx, |ui| {
                let action = {
                    let mut pin_ctx = PinCtx {
                        palette: &self.theme.palette,
                        lang: self.lang,
                        icons: &mut self.icons,
                        images: &mut self.images,
                    };
                    render(ui, &self.payload, &mut self.pin, &mut pin_ctx)
                };
                if action != PinAction::None {
                    self.actions.push(action);
                }
            });
    }
}

fn build_harness(payload: PinPayload, mode: Mode, lang: Language) -> Harness<'static, PinWindow> {
    build_harness_sized(payload, mode, lang, WIDTH, HEIGHT)
}

fn build_harness_sized(
    payload: PinPayload,
    mode: Mode,
    lang: Language,
    width: u32,
    height: u32,
) -> Harness<'static, PinWindow> {
    build_harness_with_ppp(payload, mode, lang, width, height, 1.0)
}

fn build_harness_with_ppp(
    payload: PinPayload,
    mode: Mode,
    lang: Language,
    width: u32,
    height: u32,
    pixels_per_point: f32,
) -> Harness<'static, PinWindow> {
    Harness::builder()
        .with_size(egui::vec2(width as f32, height as f32))
        .with_pixels_per_point(pixels_per_point)
        .with_theme(match mode {
            Mode::Light => egui::Theme::Light,
            Mode::Dark => egui::Theme::Dark,
        })
        .wgpu()
        .build_eframe(move |cc| PinWindow::new(payload, mode, lang, cc))
}

fn render_image(harness: &mut Harness<'_, PinWindow>) -> image::RgbaImage {
    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    assert_eq!(image.width(), WIDTH, "screenshot width");
    assert_eq!(image.height(), HEIGHT, "screenshot height");
    let distinct = image
        .pixels()
        .map(|pixel| (u32::from(pixel[0]) << 16) | (u32::from(pixel[1]) << 8) | u32::from(pixel[2]))
        .collect::<BTreeSet<_>>();
    assert!(
        distinct.len() > 30,
        "rendered only {} colours; the view is probably blank",
        distinct.len()
    );
    image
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

fn rgb_at(image: &image::RgbaImage, x: u32, y: u32) -> [u8; 3] {
    let pixel = image.get_pixel(x, y);
    [pixel[0], pixel[1], pixel[2]]
}

fn click_label(harness: &mut Harness<'_, PinWindow>, label: &'static str) {
    harness.get_by_label(label).click();
    harness.run();
}

fn approx(left: f32, right: f32) -> bool {
    (left - right).abs() < 0.01
}

fn has_zoom_to(harness: &Harness<'_, PinWindow>, expected: f32) -> bool {
    harness.state().actions.iter().any(
        |action| matches!(action, PinAction::ZoomTo(value) if (*value - expected).abs() < 0.01),
    )
}

fn tiny_png() -> Vec<u8> {
    let mut png = image::RgbaImage::new(8, 6);
    let colours = [
        [0xff, 0x5a, 0x36, 0xff],
        [0x2e, 0xa0, 0xe0, 0xff],
        [0x3f, 0xb9, 0x50, 0xff],
        [0xf2, 0xc2, 0x4c, 0xff],
    ];
    for (x, y, pixel) in png.enumerate_pixels_mut() {
        *pixel = image::Rgba(colours[((x + y) % 4) as usize]);
    }
    let mut bytes = Vec::new();
    image::DynamicImage::ImageRgba8(png)
        .write_to(&mut Cursor::new(&mut bytes), image::ImageFormat::Png)
        .expect("encode the test PNG");
    bytes
}

fn preview_png() -> Vec<u8> {
    let mut png = image::RgbaImage::new(PREVIEW_WIDTH, PREVIEW_HEIGHT);
    for (x, y, pixel) in png.enumerate_pixels_mut() {
        let red = (x * 255 / (PREVIEW_WIDTH - 1)) as u8;
        let green = (y * 255 / (PREVIEW_HEIGHT - 1)) as u8;
        let blue = if (x / 32 + y / 32) % 2 == 0 {
            0x2c
        } else {
            0xd8
        };
        *pixel = image::Rgba([red, green, blue, 0xff]);
    }
    let mut bytes = Vec::new();
    image::DynamicImage::ImageRgba8(png)
        .write_to(&mut Cursor::new(&mut bytes), image::ImageFormat::Png)
        .expect("encode the preview PNG");
    bytes
}

fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::new();
    for chunk in bytes.chunks(3) {
        let first = u32::from(chunk[0]);
        let second = u32::from(chunk.get(1).copied().unwrap_or(0));
        let third = u32::from(chunk.get(2).copied().unwrap_or(0));
        let triple = (first << 16) | (second << 8) | third;
        output.push(char::from(ALPHABET[((triple >> 18) & 63) as usize]));
        output.push(char::from(ALPHABET[((triple >> 12) & 63) as usize]));
        if chunk.len() > 1 {
            output.push(char::from(ALPHABET[((triple >> 6) & 63) as usize]));
        } else {
            output.push('=');
        }
        if chunk.len() > 2 {
            output.push(char::from(ALPHABET[(triple & 63) as usize]));
        } else {
            output.push('=');
        }
    }
    output
}

fn base_payload() -> PinPayload {
    PinPayload {
        image: Some(preview_png()),
        width: PREVIEW_WIDTH,
        height: PREVIEW_HEIGHT,
        opacity: 1.0,
        always_on_top: true,
        click_through: false,
        rotation: 0,
        scale: 1.0,
        source: "capture".to_owned(),
        annotate: true,
        long_capture: false,
        ocr_blocks: Vec::new(),
        ocr: false,
    }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

#[test]
fn renders_in_light_and_dark_with_the_full_chrome() {
    let mut light = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    assert!(light.get_all_by_label("贴图").count() >= 1);
    assert!(light.get_all_by_label("贴图画面").count() >= 1);
    assert!(light.get_all_by_label("缩小").count() >= 1);
    assert!(light.get_all_by_label("放大").count() >= 1);
    assert!(light.get_all_by_label("适应").count() >= 1);
    assert!(light.get_all_by_label("100%").count() >= 1);
    assert!(light.get_all_by_label("旋转").count() >= 1);
    assert!(light.get_all_by_label("不透明度").count() >= 1);
    assert!(light.get_all_by_label("点击穿透").count() >= 1);
    assert!(light.get_all_by_label("复制").count() >= 1);
    assert!(light.get_all_by_label("保存").count() >= 1);
    assert!(light.get_all_by_label("标注").count() >= 1);
    assert!(light.get_all_by_label("关闭").count() >= 1);
    assert!(light.get_all_by_label("480 × 300").count() >= 1);
    assert!(light.get_all_by_label("缩放 100%").count() >= 1);
    assert!(light.get_all_by_label("不透明度 100%").count() >= 1);
    assert!(light.state().pin.toolbar_visible());

    let canvas = light.state().pin.canvas_size();
    assert!(
        canvas.x > 600.0 && canvas.y > 400.0,
        "the picture should fill the window, got {canvas:?}"
    );
    let image_rect = light.state().pin.image_rect();
    assert!(approx(image_rect.width(), PREVIEW_WIDTH as f32));
    assert!(approx(image_rect.height(), PREVIEW_HEIGHT as f32));
    assert!(approx(image_rect.center().x, WIDTH as f32 / 2.0));
    assert!(approx(image_rect.center().y, HEIGHT as f32 / 2.0));

    let light_image = render_image(&mut light);
    let light_palette = light.state().theme.palette.clone();
    // Outside the floating toolbar the canvas is the palette background.
    assert_eq!(
        rgb_at(&light_image, 2, 2),
        [
            light_palette.bg.r(),
            light_palette.bg.g(),
            light_palette.bg.b()
        ]
    );
    // The toolbar material comes from the palette, so the two themes differ.
    let light_toolbar = rgb_at(&light_image, WIDTH / 2, 12);
    assert_eq!(
        light_toolbar,
        [
            light_palette.titlebar.r(),
            light_palette.titlebar.g(),
            light_palette.titlebar.b()
        ]
    );
    save_screenshot(&light_image, "pin-light");

    let mut dark = build_harness(base_payload(), Mode::Dark, Language::ZhCn);
    assert!(dark.get_all_by_label("贴图").count() >= 1);
    assert!(dark.get_all_by_label("关闭").count() >= 1);
    assert!(dark.get_all_by_label("缩放 100%").count() >= 1);
    let dark_image = render_image(&mut dark);
    let dark_palette = dark.state().theme.palette.clone();
    let dark_toolbar = rgb_at(&dark_image, WIDTH / 2, 12);
    assert_eq!(
        dark_toolbar,
        [
            dark_palette.titlebar.r(),
            dark_palette.titlebar.g(),
            dark_palette.titlebar.b()
        ]
    );
    assert_ne!(
        light_toolbar, dark_toolbar,
        "light and dark must use different toolbar materials"
    );
    save_screenshot(&dark_image, "pin-dark");
}

#[test]
fn english_locale_uses_the_pin_strings() {
    let harness = build_harness(base_payload(), Mode::Light, Language::EnUs);
    assert!(harness.get_all_by_label("Pin").count() >= 1);
    assert!(harness.get_all_by_label("Pinned picture").count() >= 1);
    assert!(harness.get_all_by_label("Zoom out").count() >= 1);
    assert!(harness.get_all_by_label("Zoom in").count() >= 1);
    assert!(harness.get_all_by_label("Fit").count() >= 1);
    assert!(harness.get_all_by_label("Rotate").count() >= 1);
    assert!(harness.get_all_by_label("Opacity").count() >= 1);
    assert!(harness.get_all_by_label("Click-through").count() >= 1);
    assert!(harness.get_all_by_label("Copy").count() >= 1);
    assert!(harness.get_all_by_label("Save").count() >= 1);
    assert!(harness.get_all_by_label("Annotate").count() >= 1);
    assert!(harness.get_all_by_label("Close").count() >= 1);
    assert!(harness.get_all_by_label("Zoom 100%").count() >= 1);
    assert!(harness.get_all_by_label("Opacity 100%").count() >= 1);
}

#[test]
fn narrow_window_renders_without_panicking() {
    let mut harness = build_harness_sized(base_payload(), Mode::Dark, Language::ZhCn, 260, 170);
    harness.run();
    assert!(harness.state().pin.canvas_size().x > 0.0);
    assert!(harness.get_all_by_label("关闭").count() >= 1);
}

#[test]
fn an_eight_by_six_png_keeps_its_size_and_aspect_ratio() {
    let mut payload = base_payload();
    payload.image = Some(tiny_png());
    payload.width = 8;
    payload.height = 6;
    payload.scale = 4.0;
    let harness = build_harness_sized(payload, Mode::Light, Language::ZhCn, 320, 240);
    assert!(harness.get_all_by_label("8 × 6").count() >= 1);
    assert!(harness.get_all_by_label("缩放 400%").count() >= 1);
    let rect = harness.state().pin.image_rect();
    assert!(approx(rect.width(), 8.0 * 4.0));
    assert!(approx(rect.height(), 6.0 * 4.0));
    assert!(approx(rect.center().x, 160.0));
    assert!(approx(rect.center().y, 120.0));
}

// ---------------------------------------------------------------------------
// Interaction
// ---------------------------------------------------------------------------

#[test]
fn zoom_buttons_and_keys_change_the_zoom() {
    let mut harness = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    assert!(approx(harness.state().pin.zoom(), 1.0));

    click_label(&mut harness, "放大");
    assert!(approx(harness.state().pin.zoom(), ZOOM_STEP));
    assert!(has_zoom_to(&harness, ZOOM_STEP));

    click_label(&mut harness, "缩小");
    assert!(approx(harness.state().pin.zoom(), 1.0));

    click_label(&mut harness, "适应");
    let fit = (WIDTH as f32 / PREVIEW_WIDTH as f32)
        .min(HEIGHT as f32 / PREVIEW_HEIGHT as f32)
        .clamp(MIN_ZOOM, MAX_ZOOM);
    assert!(
        approx(harness.state().pin.zoom(), fit),
        "fit zoom should be {fit}, got {}",
        harness.state().pin.zoom()
    );
    assert!(has_zoom_to(&harness, fit));

    click_label(&mut harness, "100%");
    assert!(approx(harness.state().pin.zoom(), 1.0));

    harness.key_press(egui::Key::Num0);
    harness.run();
    assert!(approx(harness.state().pin.zoom(), fit));

    harness.key_press(egui::Key::Num1);
    harness.run();
    assert!(approx(harness.state().pin.zoom(), 1.0));

    harness.key_press(egui::Key::Plus);
    harness.run();
    assert!(harness.state().pin.zoom() > 1.0);
    assert!(has_zoom_to(&harness, harness.state().pin.zoom()));

    harness.key_press(egui::Key::Minus);
    harness.run();
    assert!(approx(harness.state().pin.zoom(), 1.0));
}

#[test]
fn wheel_scroll_zooms_around_the_pointer() {
    let mut harness = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    let pointer = egui::pos2(WIDTH as f32 / 2.0, HEIGHT as f32 / 2.0);
    harness
        .input_mut()
        .events
        .push(egui::Event::PointerMoved(pointer));
    harness.input_mut().events.push(egui::Event::MouseWheel {
        unit: egui::MouseWheelUnit::Point,
        delta: egui::vec2(0.0, 40.0),
        modifiers: egui::Modifiers::default(),
    });
    harness.run();
    assert!(
        harness.state().pin.zoom() > 1.0,
        "wheel up should zoom in, got {}",
        harness.state().pin.zoom()
    );
    assert!(harness
        .state()
        .actions
        .iter()
        .any(|action| matches!(action, PinAction::ZoomTo(_))));

    let zoomed = harness.state().pin.zoom();
    harness.input_mut().events.push(egui::Event::MouseWheel {
        unit: egui::MouseWheelUnit::Point,
        delta: egui::vec2(0.0, -40.0),
        modifiers: egui::Modifiers::default(),
    });
    harness.run();
    assert!(harness.state().pin.zoom() < zoomed);
}

#[test]
fn toolbar_actions_emit_the_host_commands() {
    let mut copied = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    click_label(&mut copied, "复制");
    assert!(copied.state().actions.contains(&PinAction::Copy));

    let mut saved = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    click_label(&mut saved, "保存");
    assert!(saved.state().actions.contains(&PinAction::Save));

    let mut rotated = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    click_label(&mut rotated, "旋转");
    assert!(rotated.state().actions.contains(&PinAction::Rotate(90)));
    assert_eq!(rotated.state().pin.rotation(), 90);
    let rect = rotated.state().pin.image_rect();
    assert!(approx(rect.width(), PREVIEW_HEIGHT as f32));
    assert!(approx(rect.height(), PREVIEW_WIDTH as f32));

    let mut annotated = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    click_label(&mut annotated, "标注");
    assert!(annotated
        .state()
        .actions
        .contains(&PinAction::StartAnnotation));

    let mut closed = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    click_label(&mut closed, "关闭");
    assert!(closed.state().actions.contains(&PinAction::Close));
}

#[test]
fn click_through_toggle_emits_the_passthrough_command() {
    let mut harness = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    click_label(&mut harness, "点击穿透");
    assert!(harness
        .state()
        .actions
        .contains(&PinAction::ToggleClickThrough(true)));
    assert!(harness.state().pin.click_through());
    assert!(!harness.state().pin.toolbar_visible());
    assert!(harness.get_all_by_label("点击穿透中").count() >= 1);
    assert!(
        harness.query_all_by_label("关闭").count() == 0,
        "the toolbar must not stay interactive while click-through is on"
    );
}

#[test]
fn opacity_slider_emits_set_opacity() {
    let mut harness = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    harness.get_by_role(egui::accesskit::Role::Slider).click();
    harness.run();
    assert!(
        harness.state().actions.iter().any(
            |action| matches!(action, PinAction::SetOpacity(value) if (*value - 0.55).abs() < 0.1)
        ),
        "actions: {:?}",
        harness.state().actions
    );
    assert!(harness.state().pin.opacity() < 1.0);
    assert!(harness.state().pin.opacity() >= MIN_OPACITY);
    assert!(harness.get_all_by_label_contains("不透明度 55%").count() >= 1);
}

#[test]
fn escape_and_keyboard_shortcuts_emit_actions() {
    let mut escaped = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    escaped.key_press(egui::Key::Escape);
    escaped.run();
    assert!(escaped.state().actions.contains(&PinAction::Close));

    let mut copied = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    copied.key_press_modifiers(egui::Modifiers::CTRL, egui::Key::C);
    copied.run();
    assert!(copied.state().actions.contains(&PinAction::Copy));

    let mut saved = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    saved.key_press_modifiers(egui::Modifiers::CTRL, egui::Key::S);
    saved.run();
    assert!(saved.state().actions.contains(&PinAction::Save));

    let mut rotated = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    rotated.key_press(egui::Key::R);
    rotated.run();
    assert!(rotated.state().actions.contains(&PinAction::Rotate(90)));
    assert_eq!(rotated.state().pin.rotation(), 90);
}

#[test]
fn double_click_resets_the_view() {
    let mut harness = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    click_label(&mut harness, "放大");
    assert!(harness.state().pin.zoom() > 1.0);
    // Queue both primary clicks in one frame: the harness steps one frame per
    // queued AccessKit event, which would otherwise split the double click.
    let pointer = egui::pos2(WIDTH as f32 / 2.0, HEIGHT as f32 / 2.0);
    for _ in 0..2 {
        harness
            .input_mut()
            .events
            .push(egui::Event::PointerMoved(pointer));
        for pressed in [true, false] {
            harness.input_mut().events.push(egui::Event::PointerButton {
                pos: pointer,
                button: egui::PointerButton::Primary,
                pressed,
                modifiers: egui::Modifiers::default(),
            });
        }
    }
    harness.run();
    let fit = (WIDTH as f32 / PREVIEW_WIDTH as f32)
        .min(HEIGHT as f32 / PREVIEW_HEIGHT as f32)
        .clamp(MIN_ZOOM, MAX_ZOOM);
    assert!(
        approx(harness.state().pin.zoom(), fit),
        "double click should fit the view, got {}",
        harness.state().pin.zoom()
    );
    assert_eq!(harness.state().pin.pan(), egui::Vec2::ZERO);
}

#[test]
fn tab_focuses_the_toolbar_buttons() {
    let mut harness = build_harness(base_payload(), Mode::Dark, Language::ZhCn);
    harness.key_press(egui::Key::Tab);
    harness.run();
    assert!(
        harness.ctx.memory(|memory| memory.focused().is_some()),
        "Tab should focus an interactive widget"
    );
    assert!(
        harness.get_by_label("缩小").is_focused(),
        "the first zoom control is the first Tab stop"
    );
}

#[test]
fn the_toolbar_auto_hides_when_the_pointer_leaves() {
    let mut harness = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    assert!(harness.state().pin.toolbar_visible());
    harness
        .input_mut()
        .events
        .push(egui::Event::PointerMoved(egui::pos2(120.0, 120.0)));
    harness.run();
    assert!(harness.state().pin.toolbar_visible());
    harness.input_mut().events.push(egui::Event::PointerGone);
    harness.run();
    assert!(!harness.state().pin.toolbar_visible());
}

#[test]
fn missing_and_broken_images_render_placeholders() {
    let mut missing = base_payload();
    missing.image = None;
    missing.width = 0;
    missing.height = 0;
    let mut missing_harness = build_harness(missing, Mode::Light, Language::ZhCn);
    assert!(missing_harness.get_all_by_label("没有可显示的图片").count() >= 1);
    missing_harness.key_press_modifiers(egui::Modifiers::CTRL, egui::Key::C);
    missing_harness.run();
    assert!(
        !missing_harness.state().actions.contains(&PinAction::Copy),
        "an empty pin must not copy"
    );
    click_label(&mut missing_harness, "关闭");
    assert!(missing_harness.state().actions.contains(&PinAction::Close));

    let mut broken = base_payload();
    broken.image = Some(vec![0x00, 0x01, 0x02, 0x03]);
    let mut broken_harness = build_harness(broken, Mode::Dark, Language::ZhCn);
    assert!(broken_harness.get_all_by_label("图片无法显示").count() >= 1);
    broken_harness.run();
    assert!(broken_harness.state().pin.decode_failed());
}

// ---------------------------------------------------------------------------
// Payload
// ---------------------------------------------------------------------------

#[test]
fn parses_a_complete_payload() {
    let png = tiny_png();
    let json = serde_json::json!({
        "imageBase64": base64(&png),
        "width": 640,
        "height": 480,
        "opacity": 0.55,
        "alwaysOnTop": false,
        "clickThrough": true,
        "rotation": 270,
        "scale": 2.0,
        "source": "file"
    });
    let payload = PinPayload::parse(&json);
    assert_eq!(payload.image.as_deref(), Some(png.as_slice()));
    assert!(payload.has_image());
    assert_eq!((payload.width, payload.height), (640, 480));
    assert!((payload.opacity - 0.55).abs() < 0.001);
    assert!(!payload.always_on_top);
    assert!(payload.click_through);
    assert_eq!(payload.rotation, 270);
    assert!(approx(payload.scale, 2.0));
    assert_eq!(payload.source, "file");

    let round_trip = PinPayload::from_json_text(&json.to_string()).expect("valid JSON text");
    assert_eq!(round_trip, payload);

    let state = PinState::new(&payload);
    assert_eq!((state.width(), state.height()), (640, 480));
    assert!(approx(state.zoom(), 2.0));
    assert_eq!(state.rotation(), 270);
    assert!((state.opacity() - 0.55).abs() < 0.001);
    assert!(state.click_through());
    assert!(!state.always_on_top());
    assert_eq!(state.source(), "file");
}

#[test]
fn payload_defaults_and_invalid_fields_are_safe() {
    let empty = PinPayload::parse(&serde_json::json!({}));
    assert_eq!(empty, PinPayload::default());
    assert!(empty.image.is_none());
    assert_eq!((empty.width, empty.height), (0, 0));
    assert_eq!(empty.opacity, 1.0);
    assert!(empty.always_on_top);
    assert!(!empty.click_through);
    assert_eq!(empty.rotation, 0);
    assert_eq!(empty.scale, 1.0);
    assert!(empty.source.is_empty());

    let wrong = PinPayload::parse(&serde_json::json!({
        "imageBase64": 42,
        "width": "wide",
        "height": -1,
        "opacity": "high",
        "alwaysOnTop": "yes",
        "clickThrough": 1,
        "rotation": null,
        "scale": "2",
        "source": 7
    }));
    assert_eq!(wrong, PinPayload::default());

    let missing_dimensions = PinPayload::parse(&serde_json::json!({
        "imageBase64": base64(&tiny_png())
    }));
    assert_eq!(
        (missing_dimensions.width, missing_dimensions.height),
        (8, 6),
        "the source size should be derived from the encoded picture"
    );
}

#[test]
fn opacities_and_scales_are_clamped() {
    let low = PinPayload::parse(&serde_json::json!({
        "opacity": 0.0,
        "scale": 100.0
    }));
    assert_eq!(low.opacity, MIN_OPACITY);
    assert_eq!(low.scale, MAX_ZOOM);

    let high = PinPayload::parse(&serde_json::json!({
        "opacity": 5.0,
        "scale": 0.001
    }));
    assert_eq!(high.opacity, 1.0);
    assert_eq!(high.scale, MIN_ZOOM);

    let negative = PinPayload::parse(&serde_json::json!({
        "opacity": -2.0,
        "scale": -1.0
    }));
    assert_eq!(negative.opacity, MIN_OPACITY);
    assert_eq!(negative.scale, 1.0, "a negative scale falls back to 100%");
}

#[test]
fn rotations_are_normalised_to_quarter_turns() {
    for (input, expected) in [
        (47.0, 90),
        (-90.0, 270),
        (450.0, 90),
        (180.0, 180),
        (359.0, 0),
        (45.0, 90),
        (315.0, 0),
    ] {
        let payload = PinPayload::parse(&serde_json::json!({ "rotation": input }));
        assert_eq!(payload.rotation, expected, "rotation {input} should snap");
    }
    assert_eq!(normalize_rotation(47), 90);
    assert_eq!(normalize_rotation(-90), 270);
    assert_eq!(normalize_rotation(450), 90);
    assert_eq!(normalize_rotation(0), 0);
    assert_eq!(normalize_rotation(360), 0);
}

#[test]
fn invalid_base64_leaves_the_image_empty() {
    for encoded in [
        "!!!not base64!!!",
        "%%%%",
        "data:image/png;base64,***",
        "data:image/png",
        "",
        "A",
    ] {
        let payload = PinPayload::parse(&serde_json::json!({
            "imageBase64": encoded
        }));
        assert!(payload.image.is_none(), "{encoded} should be rejected");
    }
    let data_uri = PinPayload::parse(&serde_json::json!({
        "imageBase64": format!("data:image/png;base64,{}", base64(&tiny_png()))
    }));
    assert!(data_uri.image.is_some());

    assert!(PinPayload::from_json_text("[]").is_err());
    assert!(PinPayload::from_json_text("").is_err());
    assert!(PinPayload::from_json_text("not json").is_err());
    assert_eq!(
        PinPayload::from_json_text("{}").expect("empty object"),
        PinPayload::default()
    );
}

#[test]
fn a_host_without_annotation_hides_the_annotate_entry() {
    let mut payload = base_payload();
    payload.annotate = false;
    let harness = build_harness(payload, Mode::Light, Language::ZhCn);
    assert_eq!(harness.query_all_by_label("标注").count(), 0);
    assert!(harness.get_all_by_label("复制").count() >= 1);
    assert!(harness.get_all_by_label("关闭").count() >= 1);

    let parsed = PinPayload::parse(&serde_json::json!({ "annotate": false }));
    assert!(!parsed.annotate);
    assert!(PinPayload::parse(&serde_json::json!({})).annotate);
}

#[test]
fn the_window_opacity_dims_the_picture() {
    let mut full = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    let opaque_image = render_image(&mut full);

    let mut faded_payload = base_payload();
    faded_payload.opacity = 0.4;
    let mut faded = build_harness(faded_payload, Mode::Light, Language::ZhCn);
    let faded_image = render_image(&mut faded);

    let changed = opaque_image
        .pixels()
        .zip(faded_image.pixels())
        .filter(|(left, right)| left != right)
        .count();
    assert!(
        changed > 1000,
        "opacity 0.4 should change the rendered picture, changed {changed}"
    );
    let (cx, cy) = (WIDTH / 2, HEIGHT / 2);
    assert_ne!(
        rgb_at(&opaque_image, cx, cy),
        rgb_at(&faded_image, cx, cy),
        "the centre of the picture should blend towards the backdrop"
    );
}

#[test]
fn dragging_at_fit_asks_the_host_to_move_the_window_instead_of_panning() {
    let mut harness = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    let centre = egui::pos2(WIDTH as f32 / 2.0, HEIGHT as f32 / 2.0);
    harness
        .input_mut()
        .events
        .push(egui::Event::PointerMoved(centre));
    harness.step();
    harness.input_mut().events.push(egui::Event::PointerButton {
        pos: centre,
        button: egui::PointerButton::Primary,
        pressed: true,
        modifiers: egui::Modifiers::default(),
    });
    harness.step();
    harness
        .input_mut()
        .events
        .push(egui::Event::PointerMoved(centre + egui::vec2(24.0, 0.0)));
    harness.step();
    let start_drag = harness
        .output()
        .viewport_output
        .values()
        .flat_map(|output| output.commands.iter())
        .any(|command| matches!(command, egui::ViewportCommand::StartDrag));
    assert!(
        start_drag,
        "a drag at fit scale should ask the host to move the window"
    );
    assert_eq!(
        harness.state().pin.pan(),
        egui::Vec2::ZERO,
        "the picture must not pan at fit scale"
    );
}

#[test]
fn dragging_while_zoomed_in_pans_the_picture() {
    let mut harness = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    for _ in 0..6 {
        click_label(&mut harness, "放大");
    }
    assert!(
        harness.state().pin.zoom()
            > harness
                .state()
                .pin
                .fit_zoom(egui::vec2(WIDTH as f32, HEIGHT as f32))
    );
    let centre = egui::pos2(WIDTH as f32 / 2.0, HEIGHT as f32 / 2.0);
    harness
        .input_mut()
        .events
        .push(egui::Event::PointerMoved(centre));
    harness.step();
    harness.input_mut().events.push(egui::Event::PointerButton {
        pos: centre,
        button: egui::PointerButton::Primary,
        pressed: true,
        modifiers: egui::Modifiers::default(),
    });
    harness.step();
    harness
        .input_mut()
        .events
        .push(egui::Event::PointerMoved(centre + egui::vec2(16.0, 0.0)));
    harness.step();
    assert_ne!(
        harness.state().pin.pan(),
        egui::Vec2::ZERO,
        "a zoomed-in drag should pan the picture"
    );
}

#[test]
fn context_menu_offers_the_pin_actions_and_toggles_always_on_top() {
    let mut harness = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    harness.get_by_label("贴图画面").click_secondary();
    harness.run();
    assert!(harness.get_all_by_label("复制原图").count() >= 1);
    assert!(harness.get_all_by_label("保存原图").count() >= 1);
    assert!(harness.get_all_by_label("旋转 90°").count() >= 1);
    assert!(harness.get_all_by_label("取消置顶").count() >= 1);
    assert!(harness.get_all_by_label("点击穿透").count() >= 1);
    harness.get_by_label("复制原图").click();
    harness.run();
    assert!(harness.state().actions.contains(&PinAction::Copy));

    let mut top = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    top.get_by_label("贴图画面").click_secondary();
    top.run();
    top.get_by_label("取消置顶").click();
    top.run();
    assert!(top
        .state()
        .actions
        .contains(&PinAction::SetAlwaysOnTop(false)));
    assert!(!top.state().pin.always_on_top());

    let mut fade = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    fade.get_by_label("贴图画面").click_secondary();
    fade.run();
    fade.get_by_label("更透明 (-10%)").click();
    fade.run();
    assert!(matches!(
        fade.state().actions.last(),
        Some(PinAction::SetOpacity(value)) if (*value - 0.9).abs() < 0.001
    ));

    let mut closer = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    closer.get_by_label("贴图画面").click_secondary();
    closer.run();
    closer.get_by_label("关闭贴图").click();
    closer.run();
    assert!(closer.state().actions.contains(&PinAction::Close));
}

// ---------------------------------------------------------------------------
// Live-window frames
// ---------------------------------------------------------------------------

fn image_command(bytes: &[u8], width: u32, height: u32, sequence: u64) -> serde_json::Value {
    serde_json::json!({
        "type": "image",
        "imageBase64": base64(bytes),
        "width": width,
        "height": height,
        "generation": 7,
        "sequence": sequence
    })
}

#[test]
fn an_image_command_swaps_the_picture_but_keeps_the_view_state() {
    let mut harness = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    let next = tiny_png();
    let ack = {
        let window = harness.state_mut();
        window.pin.set_zoom(1.5);
        window.pin.set_rotation(90);
        window.pin.set_opacity(0.5);
        let ack = apply_image_command(
            &mut window.payload,
            &mut window.pin,
            &image_command(&next, 8, 6, 3),
        )
        .expect("a valid image command is accepted");
        (ack.generation, ack.sequence)
    };
    assert_eq!(
        ack,
        (Some(7), Some(3)),
        "the frame echoes the live session ids"
    );
    harness.run();
    let after = harness.state();
    assert_eq!((after.pin.width(), after.pin.height()), (8, 6));
    assert_eq!(after.payload.image.as_deref(), Some(next.as_slice()));
    assert!(
        approx(after.pin.zoom(), 1.5),
        "a frame must not reset the zoom"
    );
    assert_eq!(
        after.pin.rotation(),
        90,
        "a frame must not reset the rotation"
    );
    assert!(
        approx(after.pin.opacity(), 0.5),
        "a frame must not reset the opacity"
    );
    let rect = after.pin.image_rect();
    assert!(approx(rect.width(), 6.0 * 1.5));
    assert!(approx(rect.height(), 8.0 * 1.5));
    let _ = render_image(&mut harness);
}

#[test]
fn successive_frames_keep_the_pin_texture_cache_bounded() {
    let mut harness = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    harness.run();
    assert_eq!(harness.state().images.len(), 1);
    for (seq, width) in [(1_u64, 8_u32), (2, 9), (3, 10)] {
        let old_key = harness.state().pin.texture_key().to_owned();
        let frame = image::RgbaImage::from_pixel(width, 6, image::Rgba([255, 90, 54, 255]));
        let mut bytes = Vec::new();
        image::DynamicImage::ImageRgba8(frame)
            .write_to(&mut Cursor::new(&mut bytes), image::ImageFormat::Png)
            .expect("encode the frame");
        {
            let window = harness.state_mut();
            let ack = apply_image_command(
                &mut window.payload,
                &mut window.pin,
                &image_command(&bytes, width, 6, seq),
            )
            .expect("a valid frame is accepted");
            assert_eq!(ack.sequence, Some(seq));
            // The auxiliary window does this on every accepted `image` command.
            window.images.forget_bytes(&old_key);
        }
        harness.run();
        assert_eq!(
            harness.state().images.len(),
            1,
            "the replaced frame's texture must be released"
        );
        assert_ne!(harness.state().pin.texture_key(), old_key);
    }
}

#[test]
fn a_frame_without_dimensions_uses_the_png_itself() {
    let mut payload = base_payload();
    let mut state = PinState::new(&payload);
    state.set_zoom(2.0);
    let next = tiny_png();
    let command = serde_json::json!({ "imageBase64": base64(&next), "sequence": 4 });
    let ack = apply_image_command(&mut payload, &mut state, &command).expect("decoded frame");
    assert_eq!(ack.generation, None);
    assert_eq!(ack.sequence, Some(4));
    assert_eq!((state.width(), state.height()), (8, 6));
    assert_eq!((payload.width, payload.height), (8, 6));
    assert!(approx(state.zoom(), 2.0));
}

#[test]
fn a_static_image_command_is_applied_without_a_live_acknowledgement() {
    let mut payload = base_payload();
    let mut state = PinState::new(&payload);
    state.set_zoom(1.5);
    state.set_rotation(90);
    let next = tiny_png();
    let command = serde_json::json!({
        "type": "image",
        "imageBase64": base64(&next),
        "width": 8,
        "height": 6
    });
    let ack = apply_image_command(&mut payload, &mut state, &command).expect("decoded image");
    assert_eq!(
        (ack.generation, ack.sequence),
        (None, None),
        "a re-annotation image is not a live frame and must not be acknowledged as one"
    );
    assert_eq!((state.width(), state.height()), (8, 6));
    assert!(
        approx(state.zoom(), 1.5),
        "the view state survives the image swap"
    );
    assert_eq!(state.rotation(), 90);
    assert_eq!(state.source(), "capture");
}

#[test]
fn a_duplicate_frame_is_still_acknowledged() {
    let mut payload = base_payload();
    let mut state = PinState::new(&payload);
    let next = tiny_png();
    let command = image_command(&next, 8, 6, 1);
    assert!(apply_image_command(&mut payload, &mut state, &command).is_some());
    assert!(apply_image_command(&mut payload, &mut state, &command).is_some());
    assert_eq!((state.width(), state.height()), (8, 6));
}

#[test]
fn an_invalid_image_command_changes_nothing() {
    let mut payload = base_payload();
    let mut state = PinState::new(&payload);
    let before = payload.clone();
    for command in [
        serde_json::json!({ "type": "image" }),
        serde_json::json!({ "imageBase64": "!!not-base64!!" }),
        serde_json::json!({ "imageBase64": "" }),
    ] {
        assert!(
            apply_image_command(&mut payload, &mut state, &command).is_none(),
            "invalid command: {command}"
        );
    }
    assert_eq!(payload, before);
    assert_eq!(
        (state.width(), state.height()),
        (PREVIEW_WIDTH, PREVIEW_HEIGHT)
    );
}

// ---------------------------------------------------------------------------
// Current-view export: the host mirrors the pan and offers the export entries
// ---------------------------------------------------------------------------

#[test]
fn dragging_while_zoomed_in_reports_the_pan_to_the_host_after_release() {
    let mut harness = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    for _ in 0..6 {
        click_label(&mut harness, "放大");
    }
    let centre = egui::pos2(WIDTH as f32 / 2.0, HEIGHT as f32 / 2.0);
    harness
        .input_mut()
        .events
        .push(egui::Event::PointerMoved(centre));
    harness.step();
    harness.input_mut().events.push(egui::Event::PointerButton {
        pos: centre,
        button: egui::PointerButton::Primary,
        pressed: true,
        modifiers: egui::Modifiers::default(),
    });
    harness.step();
    harness
        .input_mut()
        .events
        .push(egui::Event::PointerMoved(centre + egui::vec2(16.0, 0.0)));
    harness.step();
    let pan = harness.state().pin.pan();
    assert_ne!(pan, egui::Vec2::ZERO);
    assert!(
        !harness
            .state()
            .actions
            .iter()
            .any(|action| matches!(action, PinAction::PanTo(_))),
        "the pan is reported only after the drag ends"
    );
    harness.input_mut().events.push(egui::Event::PointerButton {
        pos: centre + egui::vec2(16.0, 0.0),
        button: egui::PointerButton::Primary,
        pressed: false,
        modifiers: egui::Modifiers::default(),
    });
    harness.step();
    assert!(
        harness.state().actions.iter().any(
            |action| matches!(action, PinAction::PanTo(value) if (*value - pan).length() < 0.01)
        ),
        "releasing a panning drag reports the pan to the host"
    );
}

#[test]
fn context_menu_offers_the_view_export_commands() {
    let mut view = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    view.get_by_label("贴图画面").click_secondary();
    view.run();
    assert!(view.get_all_by_label("导出当前视图").count() >= 1);
    assert!(view.get_all_by_label("导出 PDF").count() >= 1);
    view.get_by_label("导出当前视图").click();
    view.run();
    assert!(view.state().actions.contains(&PinAction::ExportView));

    let mut pdf = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    pdf.get_by_label("贴图画面").click_secondary();
    pdf.run();
    pdf.get_by_label("导出 PDF").click();
    pdf.run();
    assert!(pdf.state().actions.contains(&PinAction::ExportPdf));
}

// ---------------------------------------------------------------------------
// Long-capture strips and the display scale factor
// ---------------------------------------------------------------------------

fn striped_png(width: u32, height: u32) -> Vec<u8> {
    let mut png = image::RgbaImage::new(width, height);
    for (x, y, pixel) in png.enumerate_pixels_mut() {
        *pixel = image::Rgba([(x % 251) as u8, (y % 251) as u8, 0x40, 0xff]);
    }
    let mut bytes = Vec::new();
    image::DynamicImage::ImageRgba8(png)
        .write_to(&mut Cursor::new(&mut bytes), image::ImageFormat::Png)
        .expect("encode the long strip PNG");
    bytes
}

/// A 120x600 long capture at zoom 6: 720 points wide = width fit for the
/// 720x560 test window, and 3600 points tall (far taller than the viewport).
fn long_capture_payload() -> PinPayload {
    PinPayload {
        image: Some(striped_png(120, 600)),
        width: 120,
        height: 600,
        opacity: 1.0,
        always_on_top: true,
        click_through: false,
        rotation: 0,
        scale: 6.0,
        source: "long-capture".to_owned(),
        annotate: false,
        long_capture: true,
        ocr_blocks: Vec::new(),
        ocr: false,
    }
}

#[test]
fn long_capture_payload_parses_and_defaults_to_false() {
    assert!(PinPayload::parse(&serde_json::json!({ "longCapture": true })).long_capture);
    assert!(!PinPayload::default().long_capture);
    assert!(!PinPayload::parse(&serde_json::json!({})).long_capture);
    assert!(!PinPayload::parse(&serde_json::json!({ "longCapture": "yes" })).long_capture);
}

#[test]
fn a_long_capture_opens_on_its_top_edge_and_scrolls_on_the_wheel() {
    let mut harness = build_harness(long_capture_payload(), Mode::Light, Language::ZhCn);
    harness.run();
    assert!(harness.state().pin.long_capture());
    assert_eq!(
        harness.state().pin.texture_max_side(),
        LONG_CAPTURE_TEXTURE_MAX_SIDE
    );
    assert_ne!(TEXTURE_MAX_SIDE, LONG_CAPTURE_TEXTURE_MAX_SIDE);
    let rect = harness.state().pin.image_rect();
    assert!(
        approx(rect.top(), 0.0),
        "the strip opens at its top edge, got {rect:?}"
    );
    assert!(approx(rect.width(), 720.0));
    assert!(approx(rect.height(), 3600.0));
    assert!(approx(harness.state().pin.pan().y, 1520.0));
    assert!(
        harness
            .state()
            .actions
            .iter()
            .any(|action| matches!(action, PinAction::PanTo(pan) if approx(pan.y, 1520.0))),
        "the initial top offset is mirrored to the host for the view export"
    );

    let before = harness.state().pin.pan();
    let pointer = egui::pos2(WIDTH as f32 / 2.0, HEIGHT as f32 / 2.0);
    harness
        .input_mut()
        .events
        .push(egui::Event::PointerMoved(pointer));
    harness.input_mut().events.push(egui::Event::MouseWheel {
        unit: egui::MouseWheelUnit::Point,
        delta: egui::vec2(0.0, -40.0),
        modifiers: egui::Modifiers::default(),
    });
    harness.run();
    assert!(
        harness.state().pin.pan().y < before.y,
        "wheel down scrolls the strip down (instead of zooming)"
    );
    assert!(harness.state().pin.image_rect().top() < 0.0);
    assert!(
        harness
            .state()
            .actions
            .iter()
            .any(|action| matches!(action, PinAction::PanTo(pan) if pan.y < before.y - 1.0)),
        "a wheel scroll mirrors the pan to the host"
    );

    for _ in 0..64 {
        harness.input_mut().events.push(egui::Event::MouseWheel {
            unit: egui::MouseWheelUnit::Point,
            delta: egui::vec2(0.0, -400.0),
            modifiers: egui::Modifiers::default(),
        });
    }
    // `step` (not `run`): the pointer is still over the canvas and the tooltip
    // repaint request would otherwise trip the harness max-steps guard.
    harness.step();
    assert!(
        approx(harness.state().pin.pan().y, -1520.0),
        "scroll stops at the bottom edge"
    );
    assert!(approx(
        harness.state().pin.image_rect().bottom(),
        HEIGHT as f32
    ));
}

#[test]
fn a_long_capture_hides_rotation_and_ignores_its_shortcuts() {
    let mut harness = build_harness(long_capture_payload(), Mode::Light, Language::ZhCn);
    harness.run();
    assert_eq!(harness.query_all_by_label("旋转").count(), 0);
    harness.key_press(egui::Key::R);
    harness.run();
    assert_eq!(harness.state().pin.rotation(), 0);
    assert!(!harness
        .state()
        .actions
        .iter()
        .any(|action| matches!(action, PinAction::Rotate(_))));
    harness.get_by_label("贴图画面").click_secondary();
    harness.run();
    assert_eq!(harness.query_all_by_label("旋转 90°").count(), 0);
    assert!(harness.get_all_by_label("复制原图").count() >= 1);
}

#[test]
fn a_long_capture_drags_the_window_at_width_fit_and_pans_once_zoomed_in() {
    let mut harness = build_harness(long_capture_payload(), Mode::Light, Language::ZhCn);
    harness.run();
    let centre = egui::pos2(WIDTH as f32 / 2.0, HEIGHT as f32 / 2.0);
    harness
        .input_mut()
        .events
        .push(egui::Event::PointerMoved(centre));
    harness.step();
    harness.input_mut().events.push(egui::Event::PointerButton {
        pos: centre,
        button: egui::PointerButton::Primary,
        pressed: true,
        modifiers: egui::Modifiers::default(),
    });
    harness.step();
    harness
        .input_mut()
        .events
        .push(egui::Event::PointerMoved(centre + egui::vec2(24.0, 30.0)));
    harness.step();
    let start_drag = harness
        .output()
        .viewport_output
        .values()
        .flat_map(|output| output.commands.iter())
        .any(|command| matches!(command, egui::ViewportCommand::StartDrag));
    assert!(
        start_drag,
        "at width fit a drag moves the window, like the WebView long-capture body"
    );
    assert!(approx(harness.state().pin.pan().y, 1520.0));
    harness.input_mut().events.push(egui::Event::PointerButton {
        pos: centre + egui::vec2(24.0, 30.0),
        button: egui::PointerButton::Primary,
        pressed: false,
        modifiers: egui::Modifiers::default(),
    });
    harness.step();

    click_label(&mut harness, "放大");
    let zoomed = harness.state().pin.zoom();
    assert!(
        zoomed
            > harness
                .state()
                .pin
                .width_fit_zoom(egui::vec2(WIDTH as f32, HEIGHT as f32)),
        "zoom {zoomed} should exceed width fit"
    );
    let before = harness.state().pin.pan();
    harness
        .input_mut()
        .events
        .push(egui::Event::PointerMoved(centre));
    harness.step();
    harness.input_mut().events.push(egui::Event::PointerButton {
        pos: centre,
        button: egui::PointerButton::Primary,
        pressed: true,
        modifiers: egui::Modifiers::default(),
    });
    harness.step();
    harness
        .input_mut()
        .events
        .push(egui::Event::PointerMoved(centre + egui::vec2(0.0, -24.0)));
    harness.step();
    assert_ne!(
        harness.state().pin.pan(),
        before,
        "zoomed in, a drag pans the strip"
    );
}

#[test]
fn display_scale_factor_sizes_the_picture_in_points_not_source_pixels() {
    let mut harness =
        build_harness_with_ppp(base_payload(), Mode::Light, Language::ZhCn, 480, 300, 1.25);
    harness.run();
    assert!(approx(harness.state().pin.display_scale_factor(), 1.25));
    let rect = harness.state().pin.image_rect();
    assert!(
        approx(rect.width(), 384.0),
        "480 source pixels at 100% are 384 points on a 125% display, got {}",
        rect.width()
    );
    assert!(approx(rect.height(), 240.0));
    assert!(approx(
        harness.state().pin.fit_zoom(egui::vec2(480.0, 300.0)),
        1.25
    ));
    assert!(approx(
        harness.state().pin.width_fit_zoom(egui::vec2(480.0, 300.0)),
        1.25
    ));
}

#[test]
fn the_context_menu_offers_split_image_on_a_long_capture_too() {
    let mut harness = build_harness(long_capture_payload(), Mode::Light, Language::ZhCn);
    harness.run();
    harness.get_by_label("贴图画面").click_secondary();
    harness.run();
    assert!(harness.get_all_by_label("拆分图片").count() >= 1);
    harness.get_by_label("拆分图片").click();
    harness.run();
    assert!(harness.state().actions.contains(&PinAction::Split));
}

// ---------------------------------------------------------------------------
// OCR text layer
// ---------------------------------------------------------------------------

fn ocr_box_json(text: &str, x: f32, y: f32, width: f32, height: f32) -> serde_json::Value {
    serde_json::json!({
        "text": text,
        "text_score": 0.9,
        "box_points": [
            {"x": x, "y": y},
            {"x": x + width, "y": y},
            {"x": x + width, "y": y + height},
            {"x": x, "y": y + height}
        ]
    })
}

fn ocr_payload() -> PinPayload {
    let mut payload = base_payload();
    payload.ocr = true;
    payload.ocr_blocks = parse_ocr_blocks(
        Some(&serde_json::json!([
            ocr_box_json("Hello world", 60.0, 100.0, 220.0, 30.0),
            ocr_box_json("second line", 60.0, 150.0, 180.0, 24.0)
        ])),
        payload.width,
        payload.height,
    );
    payload
}

#[test]
fn ocr_blocks_parse_from_the_payload_and_drop_invalid_entries() {
    let json = serde_json::json!({
        "width": 480,
        "height": 300,
        "ocr": true,
        "ocrBlocks": [
            ocr_box_json("  hello  ", 10.0, 20.0, 100.0, 24.0),
            {"text": "outside", "box_points": [
                {"x": 400, "y": 20}, {"x": 700, "y": 20},
                {"x": 700, "y": 44}, {"x": 400, "y": 44}]},
            {"text": "   ", "box_points": [
                {"x": 10, "y": 20}, {"x": 110, "y": 20},
                {"x": 110, "y": 44}, {"x": 10, "y": 44}]},
            {"text": "short", "box_points": [{"x": 10, "y": 20}, {"x": 110, "y": 20}]},
            {"text": "flat", "box_points": [
                {"x": 10, "y": 20}, {"x": 10, "y": 20},
                {"x": 10, "y": 20}, {"x": 10, "y": 20}]}
        ]
    });
    let payload = PinPayload::parse(&json);
    assert!(payload.ocr);
    assert_eq!(payload.ocr_blocks.len(), 1);
    assert_eq!(payload.ocr_blocks[0].text, "hello");
    assert!(approx(payload.ocr_blocks[0].text_score, 0.9));
    let rect = payload.ocr_blocks[0].source_rect();
    assert!(approx(rect.left(), 10.0));
    assert!(approx(rect.right(), 110.0));
    assert!(approx(rect.top(), 20.0));
    assert!(approx(rect.bottom(), 44.0));

    let empty = PinPayload::parse(&serde_json::json!({}));
    assert!(!empty.ocr);
    assert!(empty.ocr_blocks.is_empty());
}

#[test]
fn ocr_blocks_are_bounded_and_long_text_is_truncated() {
    let blocks: Vec<serde_json::Value> = (0..250)
        .map(|index| ocr_box_json(&format!("line {index}"), 10.0, 10.0, 50.0, 10.0))
        .collect();
    let parsed = parse_ocr_blocks(Some(&serde_json::json!(blocks)), 480, 300);
    assert_eq!(parsed.len(), 200, "the block list is bounded");

    let long = ocr_box_json(&"x".repeat(600), 10.0, 10.0, 50.0, 10.0);
    let parsed = parse_ocr_blocks(Some(&serde_json::json!([long])), 480, 300);
    assert_eq!(parsed.len(), 1);
    assert_eq!(parsed[0].text.chars().count(), 400);

    assert!(parse_ocr_blocks(
        Some(&serde_json::json!([ocr_box_json(
            "no size", 1.0, 1.0, 5.0, 5.0
        )])),
        0,
        0
    )
    .is_empty());
    assert!(parse_ocr_blocks(None, 480, 300).is_empty());
}

#[test]
fn ocr_block_geometry_follows_zoom_and_rotation() {
    let payload = ocr_payload();
    let viewport = egui::Rect::from_min_size(egui::Pos2::ZERO, egui::vec2(720.0, 560.0));
    let source = egui::Rect::from_min_max(egui::pos2(60.0, 100.0), egui::pos2(280.0, 130.0));
    let state = PinState::new(&payload);
    let view = state.source_rect_to_view(source, viewport);
    assert!(approx(view.left(), 180.0));
    assert!(approx(view.top(), 230.0));
    assert!(approx(view.width(), 220.0));
    assert!(approx(view.height(), 30.0));

    let mut zoomed = PinState::new(&payload);
    zoomed.set_zoom(2.0);
    let view = zoomed.source_rect_to_view(source, viewport);
    assert!(approx(view.width(), 440.0));
    assert!(approx(view.height(), 60.0));
    assert!(approx(view.left(), 360.0 + (60.0 - 240.0) * 2.0));

    let mut rotated = PinState::new(&payload);
    rotated.set_rotation(90);
    let view = rotated.source_rect_to_view(source, viewport);
    assert!(approx(view.width(), 30.0));
    assert!(approx(view.height(), 220.0));
    let corner = rotated.source_to_view(egui::pos2(60.0, 100.0), viewport);
    assert!(approx(corner.x, 410.0));
    assert!(approx(corner.y, 100.0));
}

#[test]
fn ocr_blocks_paint_a_read_only_layer_that_can_be_hidden() {
    let mut plain = build_harness(base_payload(), Mode::Light, Language::ZhCn);
    plain.run();
    let plain_image = render_image(&mut plain);

    let mut harness = build_harness(ocr_payload(), Mode::Light, Language::ZhCn);
    harness.run();
    assert_eq!(harness.state().pin.ocr_blocks().len(), 2);
    assert!(harness.state().pin.ocr_visible());
    let image = render_image(&mut harness);
    let region: Vec<(u32, u32)> = (180..400)
        .flat_map(|x| (230..260).map(move |y| (x, y)))
        .collect();
    let changed = region
        .iter()
        .filter(|(x, y)| rgb_at(&image, *x, *y) != rgb_at(&plain_image, *x, *y))
        .count();
    assert!(
        changed > 500,
        "the OCR block paints over the picture ({changed} changed pixels)"
    );
    let brightest = region
        .iter()
        .map(|(x, y)| {
            let pixel = rgb_at(&image, *x, *y);
            u32::from(pixel[0]) + u32::from(pixel[1]) + u32::from(pixel[2])
        })
        .max()
        .unwrap_or(0);
    assert!(
        brightest > 600,
        "the block uses the light OCR-box fill (sum {brightest})"
    );
    save_screenshot(&image, "pin-ocr-layer-light");

    harness.state_mut().pin.set_ocr_visible(false);
    harness.run();
    let hidden = render_image(&mut harness);
    let hidden_changed = region
        .iter()
        .filter(|(x, y)| rgb_at(&hidden, *x, *y) != rgb_at(&plain_image, *x, *y))
        .count();
    assert_eq!(hidden_changed, 0, "hidden layer paints nothing");

    let mut dark = build_harness(ocr_payload(), Mode::Dark, Language::ZhCn);
    dark.run();
    let dark_image = render_image(&mut dark);
    save_screenshot(&dark_image, "pin-ocr-layer-dark");
}

#[test]
fn ocr_commands_set_blocks_and_the_status_badge() {
    let mut harness = build_harness(ocr_payload(), Mode::Light, Language::ZhCn);
    harness.run();
    assert_eq!(harness.state().pin.ocr_status(), OcrStatus::Idle);
    assert_eq!(harness.query_all_by_label("正在识别文字…").count(), 0);

    {
        let window = harness.state_mut();
        assert!(apply_ocr_command(
            &mut window.pin,
            &serde_json::json!({"type": "ocr-status", "phase": "recognizing"})
        ));
    }
    assert_eq!(harness.state().pin.ocr_status(), OcrStatus::Recognizing);
    harness.run();
    assert!(harness.get_all_by_label("正在识别文字…").count() >= 1);

    {
        let window = harness.state_mut();
        assert!(apply_ocr_command(
            &mut window.pin,
            &serde_json::json!({"type": "ocr-status", "phase": "empty"})
        ));
    }
    harness.run();
    assert_eq!(harness.state().pin.ocr_status(), OcrStatus::Empty);
    assert!(harness.get_all_by_label("未识别到文字").count() >= 1);

    {
        let window = harness.state_mut();
        assert!(apply_ocr_command(
            &mut window.pin,
            &serde_json::json!({
                "type": "ocr-blocks",
                "blocks": [ocr_box_json("fresh", 10.0, 10.0, 80.0, 20.0)]
            })
        ));
    }
    harness.run();
    assert_eq!(harness.state().pin.ocr_blocks().len(), 1);
    assert_eq!(harness.state().pin.ocr_blocks()[0].text, "fresh");
    assert_eq!(harness.state().pin.ocr_status(), OcrStatus::Idle);
    assert!(harness.query_all_by_label("未识别到文字").count() == 0);

    assert!(!apply_ocr_command(
        &mut harness.state_mut().pin,
        &serde_json::json!({"type": "nope"})
    ));
}

#[test]
fn translating_and_translation_failed_statuses_use_their_own_copy() {
    let mut harness = build_harness(ocr_payload(), Mode::Light, Language::ZhCn);
    harness.run();
    {
        let window = harness.state_mut();
        assert!(apply_ocr_command(
            &mut window.pin,
            &serde_json::json!({"type": "ocr-status", "phase": "translating"})
        ));
    }
    assert_eq!(harness.state().pin.ocr_status(), OcrStatus::Translating);
    harness.run();
    assert!(harness.get_all_by_label("正在翻译…").count() >= 1);
    assert_eq!(harness.query_all_by_label("正在识别文字…").count(), 0);

    {
        let window = harness.state_mut();
        assert!(apply_ocr_command(
            &mut window.pin,
            &serde_json::json!({"type": "ocr-status", "phase": "translation-failed"})
        ));
    }
    assert_eq!(
        harness.state().pin.ocr_status(),
        OcrStatus::TranslationFailed
    );
    harness.run();
    assert!(harness.get_all_by_label("翻译失败").count() >= 1);

    let mut english = build_harness(ocr_payload(), Mode::Light, Language::EnUs);
    english.run();
    {
        let window = english.state_mut();
        assert!(apply_ocr_command(
            &mut window.pin,
            &serde_json::json!({"type": "ocr-status", "phase": "translating"})
        ));
    }
    english.run();
    assert!(english.get_all_by_label("Translating…").count() >= 1);
}

#[test]
fn the_context_menu_offers_native_translation() {
    let mut harness = build_harness(ocr_payload(), Mode::Light, Language::ZhCn);
    harness.run();
    harness.get_by_label("贴图画面").click_secondary();
    harness.run();
    assert!(harness.get_all_by_label("翻译文字").count() >= 1);
    harness.get_by_label("翻译文字").click();
    harness.run();
    assert!(harness.state().actions.contains(&PinAction::TranslateText));

    let mut payload = base_payload();
    payload.ocr = false;
    let mut off = build_harness(payload, Mode::Light, Language::ZhCn);
    off.run();
    off.get_by_label("贴图画面").click_secondary();
    off.run();
    assert_eq!(off.query_all_by_label("翻译文字").count(), 0);
}

#[test]
fn the_toolbar_and_context_menu_expose_native_ocr_and_the_text_layer() {
    let mut harness = build_harness(ocr_payload(), Mode::Light, Language::ZhCn);
    harness.run();
    assert!(harness.get_all_by_label("识别文字").count() >= 1);
    harness.get_by_label("识别文字").click();
    harness.run();
    assert!(harness.state().actions.contains(&PinAction::RecognizeText));

    harness.get_by_label("贴图画面").click_secondary();
    harness.run();
    assert!(harness.get_all_by_label("隐藏文字层").count() >= 1);
    assert!(harness.get_all_by_label("复制识别文字").count() >= 1);
    assert!(harness.get_all_by_label("识别文字（OCR）").count() >= 1);
    harness.get_by_label("复制识别文字").click();
    harness.run();
    assert!(harness.state().actions.contains(&PinAction::CopyOcrText));

    harness.get_by_label("贴图画面").click_secondary();
    harness.run();
    harness.get_by_label("隐藏文字层").click();
    harness.run();
    assert!(!harness.state().pin.ocr_visible());
    assert!(
        harness
            .state()
            .actions
            .contains(&PinAction::OcrVisibility(false)),
        "hiding the text layer is reported to the host for the view export"
    );
    harness.get_by_label("贴图画面").click_secondary();
    harness.run();
    assert!(harness.get_all_by_label("显示文字层").count() >= 1);
    harness.get_by_label("显示文字层").click();
    harness.run();
    assert!(harness.state().pin.ocr_visible());
    assert!(
        harness
            .state()
            .actions
            .contains(&PinAction::OcrVisibility(true)),
        "showing the text layer is reported again"
    );
}

#[test]
fn a_payload_without_the_ocr_flag_hides_the_trigger() {
    let mut payload = base_payload();
    payload.ocr_blocks = ocr_payload().ocr_blocks;
    payload.ocr = false;
    let mut harness = build_harness(payload, Mode::Light, Language::ZhCn);
    harness.run();
    assert_eq!(harness.query_all_by_label("识别文字").count(), 0);
    harness.get_by_label("贴图画面").click_secondary();
    harness.run();
    assert_eq!(harness.query_all_by_label("识别文字（OCR）").count(), 0);
    assert!(harness.get_all_by_label("隐藏文字层").count() >= 1);
}
