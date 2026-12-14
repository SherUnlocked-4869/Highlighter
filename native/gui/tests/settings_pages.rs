//! Headless visual and interaction tests for the two settings pages.
//!
//! The PNGs under `target/screenshots` are evidence, not golden images: they
//! only prove that each page drew real content (many distinct colours) and that
//! the page title is present in the accessibility tree. The interaction test
//! clicks the real combo boxes so the `AppAction` path is exercised end to end.

use std::collections::BTreeSet;
use std::path::Path;

use egui_kittest::kittest::Queryable;
use egui_kittest::Harness;
use highlighter_gui::app::AppState;
use highlighter_gui::cli::Options;
use highlighter_gui::data::clipboard::ClipboardStats;
use highlighter_gui::data::Workspace;
use highlighter_gui::i18n::Language;
use highlighter_gui::theme::ThemeMode;

fn options(route: &str) -> Options {
    Options {
        demo: true,
        theme: Some(ThemeMode::Light),
        route: Some(route.to_owned()),
        lang: Some(Language::ZhCn),
        width: Some(1120.0),
        height: Some(760.0),
        ..Default::default()
    }
}

fn save_image(harness: &mut Harness<'_, AppState>, name: &str, width: u32, height: u32) {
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

fn save_screenshot(harness: &mut Harness<'_, AppState>, name: &str) {
    save_image(harness, name, 1120, 760);
}

/// The ComboBox button exposes an empty label in the accessibility tree, so the
/// interaction test clicks by role and index instead: 0 = theme, 1 = language.
/// The click goes through AccessKit rather than a pointer tap: a synthetic
/// press+release in one frame opens and immediately closes the popup.
fn click_combo(harness: &mut Harness<'_, AppState>, index: usize) {
    {
        let combos: Vec<_> = harness
            .get_all_by_role(egui::accesskit::Role::ComboBox)
            .collect();
        assert!(
            index < combos.len(),
            "combo box #{index} missing; found {}",
            combos.len()
        );
        combos[index].click_accesskit();
    }
    harness.run();
}

/// Combo-box options are plain labels in some frames and plain values in
/// others (AccessKit only maps `Role::Label` text to `value`), so accept both.
fn click_option(harness: &mut Harness<'_, AppState>, text: &str) {
    {
        let mut clicked = false;
        {
            let mut nodes = harness.get_all_by_label(text);
            if let Some(node) = nodes.next() {
                node.click();
                clicked = true;
            }
        }
        if !clicked {
            let mut nodes = harness.get_all_by_value(text);
            if let Some(node) = nodes.next() {
                node.click();
                clicked = true;
            }
        }
        assert!(clicked, "no accessible option named {text}");
    }
    harness.run();
}

#[test]
fn settings_general_light_renders() {
    let mut harness = Harness::builder()
        .with_size(egui::vec2(1120.0, 760.0))
        .with_pixels_per_point(1.0)
        .wgpu()
        .build_eframe(|cc| AppState::new(Workspace::demo(), options("settings-general"), cc));
    harness.run();
    assert!(
        harness.get_all_by_label("通用").count() >= 2,
        "the settings page title should appear in the titlebar and page header"
    );
    assert!(
        harness.get_all_by_label("外观").count() >= 1,
        "the appearance section should render"
    );
    assert!(
        harness.get_all_by_label("主题").count() >= 1,
        "the theme row should render"
    );
    save_screenshot(&mut harness, "settings-general-light");
}

#[test]
fn clipboard_light_renders() {
    let mut harness = Harness::builder()
        .with_size(egui::vec2(1120.0, 760.0))
        .with_pixels_per_point(1.0)
        .wgpu()
        .build_eframe(|cc| AppState::new(Workspace::demo(), options("clipboard-history"), cc));
    harness.run();
    assert!(
        harness.get_all_by_label("剪贴板历史").count() >= 2,
        "the clipboard page title should appear in the titlebar and page header"
    );
    assert!(
        harness.get_all_by_label("启用剪贴板历史").count() >= 1,
        "the enable switch row should render"
    );
    assert!(
        harness
            .get_all_by_label("启用剪贴板历史后显示容量明细。")
            .count()
            >= 1,
        "the capacity card should explain that it is disabled"
    );
    save_screenshot(&mut harness, "clipboard-light");
}

#[test]
fn theme_and_language_switches_apply_immediately() {
    let mut harness = Harness::builder()
        .with_size(egui::vec2(1120.0, 760.0))
        .with_pixels_per_point(1.0)
        .wgpu()
        .build_eframe(|cc| AppState::new(Workspace::demo(), options("settings-general"), cc));
    harness.run();

    click_combo(&mut harness, 0);
    click_option(&mut harness, "深色");
    assert_eq!(
        harness.state().theme_mode,
        ThemeMode::Dark,
        "selecting the dark theme must rebuild the theme immediately"
    );
    save_screenshot(&mut harness, "settings-general-dark");

    click_combo(&mut harness, 1);
    click_option(&mut harness, "English");
    assert_eq!(
        harness.state().lang,
        Language::EnUs,
        "selecting English must switch the interface language immediately"
    );
    assert!(
        harness.get_all_by_label("Appearance").count() >= 1,
        "English copy should render after the language action"
    );
}

#[test]
fn clipboard_capacity_card_renders_with_stats() {
    let mut workspace = Workspace::demo();
    workspace.settings.clipboard.enabled = true;
    workspace.clipboard_stats = ClipboardStats {
        available: true,
        ordinary: 228,
        pinned: 3,
        payload_bytes: 7_400_000,
        thumbnail_bytes: 350_000,
        disk_bytes: 9_400_000,
    };
    let mut harness = Harness::builder()
        .with_size(egui::vec2(1120.0, 1500.0))
        .with_pixels_per_point(1.0)
        .wgpu()
        .build_eframe(|cc| AppState::new(workspace, options("clipboard-history"), cc));
    harness.run();
    assert!(
        harness.get_all_by_label("容量与保留").count() >= 1,
        "the capacity card should render"
    );
    assert!(
        harness.get_all_by_label("普通记录").count() >= 1,
        "the ordinary record tile should render"
    );
    assert!(
        harness.get_all_by_label("磁盘占用（估算）").count() >= 1,
        "the disk row should render"
    );
    save_image(&mut harness, "clipboard-capacity-light", 1120, 1500);
}
