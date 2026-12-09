//! Developer probe: prints the UIA tree around the focused element and the
//! TextPattern availability of each node. Used to validate the native toolbar's
//! acquisition path against a real application.
//!
//! cargo run --example uia_probe

use windows::core::Interface;
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationTextPattern,
    UIA_TextPatternId,
};
use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

fn describe(element: &IUIAutomationElement, label: &str) {
    unsafe {
        let name = element.CurrentName().map(|value| value.to_string()).unwrap_or_default();
        let class = element.CurrentClassName().map(|value| value.to_string()).unwrap_or_default();
        let control_type = element.CurrentControlType().map(|value| value.0).unwrap_or(-1);
        let mut pattern = std::ptr::null_mut();
        let raw = element.GetCurrentPattern(UIA_TextPatternId);
        let pattern_ok = raw.is_ok();
        let available = element
            .GetCurrentPropertyValue(windows::Win32::UI::Accessibility::UIA_IsTextPatternAvailablePropertyId)
            .map(|value| format!("vt={}", value.Anonymous.Anonymous.vt.0))
            .unwrap_or_else(|error| format!("err:{error}"));
        let as_ok = element
            .GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
            .is_ok();
        if let Ok(unknown) = raw {
            pattern = unknown.as_raw();
        }
        let ranges = element
            .GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
            .ok()
            .and_then(|pattern| pattern.GetSelection().ok())
            .and_then(|ranges| ranges.Length().ok())
            .unwrap_or(0);
        println!(
            "{label}: controlType={control_type} class={class:?} name={:?} textPatternAvailable={available} GetCurrentPattern={pattern_ok} GetCurrentPatternAs={as_ok} patternPtr={pattern:?} ranges={ranges}",
            name.chars().take(40).collect::<String>()
        );
    }
}

fn main() {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let automation: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).unwrap();
        let arg = std::env::args().nth(1);
        let foreground = match arg {
            Some(value) => {
                let trimmed = value.trim_start_matches("0x");
                HWND(u64::from_str_radix(trimmed, 16).unwrap_or(0) as *mut _)
            }
            None => GetForegroundWindow(),
        };
        println!("foreground={foreground:?}");
        if let Ok(element) = automation.ElementFromHandle(foreground) {
            describe(&element, "window");
        } else {
            println!("ElementFromHandle failed");
        }
        let focused = automation.GetFocusedElement().unwrap();
        describe(&focused, "focused");
        let walker = automation.ControlViewWalker().unwrap();
        let mut current = focused;
        for level in 1..=12 {
            match walker.GetParentElement(&current) {
                Ok(parent) => {
                    describe(&parent, &format!("parent{level}"));
                    current = parent;
                }
                Err(error) => {
                    println!("parent{level}: {error}");
                    break;
                }
            }
        }
        let _ = HWND::default();
    }
}


