//! Headless visual and interaction tests for the function-settings page.
//!
//! The PNGs under `target/screenshots` are evidence, not golden images: they
//! only prove each tab drew real content (many distinct colours) and that the
//! page title is present in the accessibility tree. The interaction tests drive
//! the real widgets: switching tabs keeps the draft, the history switch writes
//! back (the demo harness has an offline bridge, so the failed save surfaces as
//! a toast), and the directory picker never panics without a main process.

use std::collections::BTreeSet;
use std::path::Path;

use egui::accesskit::{Role, Toggled};
use egui_kittest::kittest::{NodeT, Queryable};
use egui_kittest::Harness;
use highlighter_gui::app::AppState;
use highlighter_gui::cli::Options;
use highlighter_gui::data::Workspace;
use highlighter_gui::i18n::Language;
use highlighter_gui::theme::ThemeMode;
use highlighter_gui::ui::pages::function_settings::{FunctionTab, OcrStatus};

const CAPTURE_SIZE: (f32, f32) = (1120.0, 1400.0);
const OCR_SIZE: (f32, f32) = (1120.0, 780.0);
const RECORD_SIZE: (f32, f32) = (1120.0, 1240.0);
const OCR_MODULE_OFF_SIZE: (f32, f32) = (1120.0, 840.0);

/// The longest hint on the capture tab; it must reach the accessibility tree in
/// full (no truncation) and the row has to grow to fit it.
const HIDE_MAIN_WINDOW_HINT: &str = "开始截图时自动隐藏主窗口，截图结束或取消后恢复；长截图或区域录制会等到对应会话结束。从主界面、托盘或快捷键发起都生效";

fn options(theme: ThemeMode) -> Options {
    Options {
        demo: true,
        theme: Some(theme),
        route: Some("settings-function".to_owned()),
        lang: Some(Language::ZhCn),
        width: Some(1120.0),
        height: Some(760.0),
        ..Default::default()
    }
}

fn harness(theme: ThemeMode, size: (f32, f32)) -> Harness<'static, AppState> {
    Harness::builder()
        .with_size(egui::vec2(size.0, size.1))
        .with_pixels_per_point(1.0)
        .wgpu()
        .build_eframe(move |cc| AppState::new(Workspace::demo(), options(theme), cc))
}

/// Run three frames: the first applies the queued interaction, the next ones
/// consume the (offline) bridge reply and draw its toast.
fn settle(harness: &mut Harness<'_, AppState>) {
    for _ in 0..3 {
        harness.step();
    }
}

fn click(harness: &mut Harness<'_, AppState>, label: &str) {
    {
        let node = harness.get_by_label(label);
        node.click_accesskit();
    }
    settle(harness);
}

fn click_first(harness: &mut Harness<'_, AppState>, label: &str) {
    {
        let mut nodes = harness.get_all_by_label(label);
        let node = nodes
            .next()
            .unwrap_or_else(|| panic!("no accessible {label}"));
        node.click_accesskit();
    }
    settle(harness);
}

fn open_tab(harness: &mut Harness<'_, AppState>, tab: FunctionTab) {
    let label = match tab {
        FunctionTab::Capture => "截图与输出",
        FunctionTab::Ocr => "文本识别",
        FunctionTab::Record => "录制与贴图",
    };
    click(harness, label);
    assert_eq!(
        harness.state().function_settings.tab,
        tab,
        "the {label} tab should become active"
    );
}

fn assert_title(harness: &Harness<'_, AppState>) {
    assert!(
        harness.get_all_by_label("截图与录制").count() >= 2,
        "the page title should appear in the titlebar and the page header"
    );
}

fn assert_labels(harness: &Harness<'_, AppState>, labels: &[&str]) {
    for label in labels {
        assert!(
            harness.get_all_by_label(label).count() >= 1,
            "{label} is missing from the page"
        );
    }
}

fn history_switch(harness: &Harness<'_, AppState>) -> Toggled {
    let node = harness.get_by_role_and_label(Role::CheckBox, "记录截图历史");
    node.accesskit_node()
        .toggled()
        .expect("the history switch should expose its checked state")
}

fn toast_text(harness: &Harness<'_, AppState>) -> String {
    harness
        .state()
        .toast
        .as_ref()
        .map(|toast| toast.text.clone())
        .unwrap_or_default()
}

fn screenshot(harness: &mut Harness<'_, AppState>, name: &str, size: (u32, u32)) {
    let image = harness
        .render()
        .expect("wgpu renderer should produce an image");
    assert_eq!(image.width(), size.0, "{name} width");
    assert_eq!(image.height(), size.1, "{name} height");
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

#[test]
fn function_settings_capture_light_renders() {
    let mut harness = harness(ThemeMode::Light, CAPTURE_SIZE);
    harness.run();
    assert_title(&harness);
    assert_labels(
        &harness,
        &[
            "截图与输出",
            "文本识别",
            "录制与贴图",
            "复制后自动保存",
            "一键快速保存",
            "截图快门音",
            "截图带光标",
            "截图时隐藏主界面",
            "长截图默认方向",
            "保存目录",
            "文件命名模板",
            "序号跨截图保留",
            "记录截图历史",
            "历史数量上限",
            "截图历史存储目录",
            "截图选区遮罩",
            "水印文字",
            "水印不透明度",
            "水印附加日期",
            "双击复制截图",
            "显示取色器入口",
        ],
    );
    assert_labels(&harness, &[HIDE_MAIN_WINDOW_HINT]);
    screenshot(
        &mut harness,
        "function-settings-light-capture",
        (1120, 1400),
    );
}

#[test]
fn function_settings_capture_dark_renders() {
    let mut harness = harness(ThemeMode::Dark, CAPTURE_SIZE);
    harness.run();
    assert_title(&harness);
    assert_labels(&harness, &["截图与输出", "保存目录", "水印文字"]);
    screenshot(&mut harness, "function-settings-dark-capture", (1120, 1400));
}

#[test]
fn function_settings_ocr_light_renders() {
    let mut harness = harness(ThemeMode::Light, OCR_SIZE);
    harness.run();
    open_tab(&mut harness, FunctionTab::Ocr);
    assert_title(&harness);
    assert_labels(
        &harness,
        &[
            "识别模型",
            "运行状态",
            "文字方向检测",
            "启动时预热 OCR",
            "最低置信度",
            "识别后操作",
        ],
    );
    assert_eq!(
        harness.state().function_settings.ocr_status,
        OcrStatus::Failed,
        "the offline bridge must surface as 检查失败 instead of an endless spinner"
    );
    assert_labels(&harness, &["检查失败"]);
    screenshot(&mut harness, "function-settings-light-ocr", (1120, 780));
}

#[test]
fn function_settings_ocr_dark_renders() {
    let mut harness = harness(ThemeMode::Dark, OCR_SIZE);
    harness.run();
    open_tab(&mut harness, FunctionTab::Ocr);
    assert_title(&harness);
    assert_labels(&harness, &["识别模型", "检查失败"]);
    screenshot(&mut harness, "function-settings-dark-ocr", (1120, 780));
}

#[test]
fn function_settings_record_light_renders() {
    let mut harness = harness(ThemeMode::Light, RECORD_SIZE);
    harness.run();
    open_tab(&mut harness, FunctionTab::Record);
    assert_title(&harness);
    assert_labels(
        &harness,
        &[
            "帧率",
            "默认画质",
            "默认倒计时",
            "系统声音",
            "麦克风",
            "默认麦克风",
            "视频保存目录",
            "保存与数据",
            "打开数据目录",
            "新贴图默认进入点击穿透",
            "贴图滚轮缩放步进",
            "滚轮调透明度",
        ],
    );
    let combos = harness.get_all_by_role(Role::ComboBox).count();
    assert!(
        combos >= 4,
        "the record tab should offer frame rate, quality, countdown and zoom selects, found {combos}"
    );
    screenshot(&mut harness, "function-settings-light-record", (1120, 1240));
}

#[test]
fn function_settings_record_dark_renders() {
    let mut harness = harness(ThemeMode::Dark, RECORD_SIZE);
    harness.run();
    open_tab(&mut harness, FunctionTab::Record);
    assert_title(&harness);
    assert_labels(&harness, &["帧率", "视频保存目录", "打开数据目录"]);
    screenshot(&mut harness, "function-settings-dark-record", (1120, 1240));
}

#[test]
fn switching_tabs_keeps_the_draft() {
    let mut harness = harness(ThemeMode::Light, CAPTURE_SIZE);
    harness.run();
    assert_eq!(
        history_switch(&harness),
        Toggled::True,
        "the demo data records capture history"
    );

    {
        let node = harness.get_by_role_and_label(Role::CheckBox, "记录截图历史");
        node.click_accesskit();
    }
    settle(&mut harness);
    assert_eq!(
        history_switch(&harness),
        Toggled::False,
        "clicking the switch must flip the in-page draft"
    );
    let toast = toast_text(&harness);
    assert!(
        toast.contains("未连接"),
        "the write-back failure should surface as a toast, got: {toast:?}"
    );

    open_tab(&mut harness, FunctionTab::Ocr);
    open_tab(&mut harness, FunctionTab::Record);
    open_tab(&mut harness, FunctionTab::Capture);
    assert_eq!(
        history_switch(&harness),
        Toggled::False,
        "switching tabs must not reset the draft"
    );
}

#[test]
fn choosing_a_directory_offline_does_not_panic() {
    let mut harness = harness(ThemeMode::Light, CAPTURE_SIZE);
    harness.run();
    let choices = harness.get_all_by_label("选择").count();
    assert!(
        choices >= 2,
        "the capture tab offers a picker for both save and history directories, found {choices}"
    );

    click_first(&mut harness, "选择");
    let toast = toast_text(&harness);
    assert!(
        toast.contains("未连接"),
        "the offline directory picker should report a toast, got: {toast:?}"
    );
}

#[test]
fn disabled_ocr_module_offers_the_enable_card() {
    let mut workspace = Workspace::demo();
    workspace.settings.plugins.ocr = false;
    let mut harness = Harness::builder()
        .with_size(egui::vec2(OCR_MODULE_OFF_SIZE.0, OCR_MODULE_OFF_SIZE.1))
        .with_pixels_per_point(1.0)
        .wgpu()
        .build_eframe(move |cc| AppState::new(workspace, options(ThemeMode::Light), cc));
    harness.run();
    open_tab(&mut harness, FunctionTab::Ocr);
    assert_labels(
        &harness,
        &[
            "OCR 模块已在「通用 · 功能模块」中关闭。",
            "前往开启",
            "识别模型",
        ],
    );

    click(&mut harness, "前往开启");
    let toast = toast_text(&harness);
    assert!(
        toast.contains("未连接"),
        "enabling the module should try a real write, got: {toast:?}"
    );
    assert_eq!(
        harness.state().function_settings.plugin_ocr,
        None,
        "an offline reply must not pretend the module was enabled"
    );
    screenshot(
        &mut harness,
        "function-settings-ocr-module-off-light",
        (1120, 840),
    );
}
