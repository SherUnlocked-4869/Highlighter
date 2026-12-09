//! Real-device hover probe for the native selection toolbar (not part of the product).
//!
//! Creates the toolbar window directly, shows a four-button strip, then moves
//! the **real** cursor onto a non-primary button and the primary (copy) button,
//! and checks both the hover state and the layered-surface pixels. This is the
//! check that the CSS hover contract (`toolbar.html`) survived the native port:
//!
//!   * `.btn:hover`     -> `--btn-face-hover` fill + `--glass-line` border;
//!   * `.btn.pri:hover` -> `filter: brightness(1.06)` on the accent pill;
//!   * leaving the strip resets the hover state.
//!
//! Run from the repository root (the strip is visible for a few seconds and the
//! cursor is moved briefly):
//!
//!   cargo run --manifest-path native/selection-host/Cargo.toml --example hover_probe

use std::time::{Duration, Instant};

use highlighter_selection_host::geometry;
use highlighter_selection_host::protocol::{Appearance, ToolbarAction, ToolbarConfig};
use highlighter_selection_host::theme;
use highlighter_selection_host::window::{ShowPayload, ToolbarWindow};

use windows::Win32::Foundation::POINT;
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::UI::HiDpi::{
    GetDpiForMonitor, SetProcessDpiAwarenessContext, MDT_EFFECTIVE_DPI,
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, GetCursorInfo, LoadCursorW, PeekMessageW, SetCursorPos, TranslateMessage,
    CURSORINFO, IDC_HAND, MSG, PM_REMOVE,
};

fn pump(milliseconds: u64) {
    let deadline = Instant::now() + Duration::from_millis(milliseconds);
    while Instant::now() < deadline {
        let mut message = MSG::default();
        while unsafe { PeekMessageW(&mut message, None, 0, 0, PM_REMOVE) }.as_bool() {
            unsafe {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
        std::thread::sleep(Duration::from_millis(4));
    }
}

fn monitor_scale() -> f64 {
    let monitor = unsafe { MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTONEAREST) };
    let mut dpi_x = 96u32;
    let mut dpi_y = 96u32;
    let _ = unsafe { GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y) };
    f64::from(dpi_x.max(48)) / 96.0
}

fn work_area() -> (i32, i32, i32, i32) {
    let monitor = unsafe { MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTONEAREST) };
    let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
    if unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool() {
        (info.rcWork.left, info.rcWork.top, info.rcWork.right, info.rcWork.bottom)
    } else {
        (0, 0, 1920, 1080)
    }
}

fn current_cursor() -> isize {
    let mut info = CURSORINFO { cbSize: std::mem::size_of::<CURSORINFO>() as u32, ..Default::default() };
    if unsafe { GetCursorInfo(&mut info) }.is_ok() {
        info.hCursor.0 as isize
    } else {
        0
    }
}

fn standard_cursor(name: windows::core::PCWSTR) -> isize {
    unsafe { LoadCursorW(None, name) }.map(|cursor| cursor.0 as isize).unwrap_or(0)
}

fn pixel_delta(a: [u8; 4], b: [u8; 4]) -> u32 {
    u32::from(a[0].abs_diff(b[0]))
        + u32::from(a[1].abs_diff(b[1]))
        + u32::from(a[2].abs_diff(b[2]))
        + u32::from(a[3].abs_diff(b[3]))
}

fn main() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    let actions: Vec<ToolbarAction> = [
        ("copy", "复制", "copy", "local"),
        ("search", "搜索", "search", "local"),
        ("translate", "翻译", "translate", "ai"),
        ("explain", "解释", "lightbulb", "ai"),
    ]
    .into_iter()
    .map(|(id, label, icon, kind)| ToolbarAction {
        id: id.to_string(),
        label: label.to_string(),
        icon: icon.to_string(),
        kind: kind.to_string(),
    })
    .collect();
    let width = geometry::toolbar_width_dip(&actions);
    let config = ToolbarConfig {
        enabled: true,
        game_mode: false,
        actions: actions.clone(),
        width,
        height: 40.0,
        appearance: Appearance { theme: "light".into(), main_color: "#e5a44c".into(), radius: 13.0 },
        filters: Vec::new(),
        debug: false,
    };
    let layout = geometry::compute_layout(&actions, width, 40.0);
    let appearance = theme::resolve("light", "#e5a44c");
    let scale = monitor_scale();
    let (left, top, right, _bottom) = work_area();
    let position = POINT { x: right - (width * scale).round() as i32 - 24, y: top + 40 };
    let mut window = match ToolbarWindow::create() {
        Ok(window) => window,
        Err(message) => {
            eprintln!("hover-probe: cannot create toolbar window: {message}");
            std::process::exit(2);
        }
    };
    let payload = ShowPayload {
        text: "hover probe".to_string(),
        config,
        theme: appearance,
        layout: layout.clone(),
        position,
        scale,
    };
    if let Err(message) = window.show(&payload) {
        eprintln!("hover-probe: show failed: {message}");
        std::process::exit(2);
    }
    pump(150);

    let physical = |x: f64, y: f64| ((x * scale).round() as u32, (y * scale).round() as u32);
    let secondary = layout.button(1).expect("second button");
    let primary = layout.button(0).expect("primary button");
    let (secondary_x, secondary_y) = physical(secondary.x + 5.0, secondary.y + secondary.height / 2.0);
    // The hover border is drawn on the 1px perimeter; sample the top edge.
    let (border_x, border_y) = physical(secondary.x + 5.0, secondary.y + 0.5);
    let (primary_x, primary_y) = physical(primary.x + 5.0, primary.y + primary.height / 2.0);

    let secondary_before = window.probe_pixel(secondary_x, secondary_y).expect("secondary pixel");
    let border_before = window.probe_pixel(border_x, border_y).expect("border pixel");
    let primary_before = window.probe_pixel(primary_x, primary_y).expect("primary pixel");

    // Hover the non-primary button with the real cursor.
    let _ = unsafe { SetCursorPos(position.x + secondary_x as i32, position.y + secondary_y as i32) };
    pump(500);
    let secondary_hover = window.probe_hover();
    let secondary_after = window.probe_pixel(secondary_x, secondary_y).expect("secondary pixel");
    let border_after = window.probe_pixel(border_x, border_y).expect("border pixel");
    let secondary_delta = pixel_delta(secondary_before, secondary_after);
    let border_delta = pixel_delta(border_before, border_after);
    let hand_cursor = standard_cursor(IDC_HAND);
    let secondary_cursor_is_hand = current_cursor() == hand_cursor;

    // Hover the primary (copy) button: CSS brightness(1.06).
    let _ = unsafe { SetCursorPos(position.x + primary_x as i32, position.y + primary_y as i32) };
    pump(500);
    let primary_hover = window.probe_hover();
    let primary_after = window.probe_pixel(primary_x, primary_y).expect("primary pixel");
    let primary_delta = pixel_delta(primary_before, primary_after);

    // Leaving the strip resets the hover state.
    let _ = unsafe { SetCursorPos(left + 10, top + 10) };
    pump(400);
    let left_hover = window.probe_hover();
    let left_cursor_is_arrow = current_cursor() != hand_cursor;

    let ok = secondary_hover == Some(1)
        && border_delta > 40
        && secondary_delta > 10
        && secondary_cursor_is_hand
        && primary_hover == Some(0)
        && primary_delta > 10
        && left_hover.is_none()
        && left_cursor_is_arrow;
    let report = serde_json::json!({
        "kind": "selection-toolbar-hover-probe",
        "scale": scale,
        "position": { "x": position.x, "y": position.y },
        "secondary": {
            "hover": secondary_hover,
            "pixelBefore": secondary_before,
            "pixelAfter": secondary_after,
            "pixelDelta": secondary_delta,
            "borderBefore": border_before,
            "borderAfter": border_after,
            "borderDelta": border_delta,
            "cursorIsHand": secondary_cursor_is_hand,
        },
        "primary": {
            "hover": primary_hover,
            "pixelBefore": primary_before,
            "pixelAfter": primary_after,
            "pixelDelta": primary_delta,
        },
        "leftHover": left_hover,
        "leftCursorIsHand": left_cursor_is_arrow,
        "ok": ok,
    });
    println!("{}", serde_json::to_string_pretty(&report).unwrap());
    let _ = window.hide();
    std::process::exit(if ok { 0 } else { 1 });
}
