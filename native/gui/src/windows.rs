//! Windows 11 window chrome that winit/eframe does not set for frameless
//! windows: rounded DWM corners and the dark-mode frame.

/// Remember the native window and apply the static chrome settings.
#[cfg(windows)]
pub fn attach(cc: &eframe::CreationContext<'_>) -> Option<isize> {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    let handle = cc.window_handle().ok()?;
    let RawWindowHandle::Win32(win32) = handle.as_raw() else {
        return None;
    };
    let hwnd = win32.hwnd.get();
    unsafe {
        use windows::Win32::Graphics::Dwm::{
            DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
            DWM_WINDOW_CORNER_PREFERENCE,
        };
        let preference = DWMWCP_ROUND;
        let _ = DwmSetWindowAttribute(
            windows::Win32::Foundation::HWND(hwnd as *mut core::ffi::c_void),
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &preference as *const _ as *const core::ffi::c_void,
            std::mem::size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
        );
    }
    Some(hwnd)
}

#[cfg(not(windows))]
pub fn attach(_cc: &eframe::CreationContext<'_>) -> Option<isize> {
    None
}

/// Match the DWM frame to the resolved light/dark theme.
#[cfg(windows)]
pub fn set_dark_mode(hwnd: Option<isize>, dark: bool) {
    let Some(hwnd) = hwnd else {
        return;
    };
    unsafe {
        use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE};
        let value: i32 = i32::from(dark);
        let _ = DwmSetWindowAttribute(
            windows::Win32::Foundation::HWND(hwnd as *mut core::ffi::c_void),
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            &value as *const _ as *const core::ffi::c_void,
            std::mem::size_of::<i32>() as u32,
        );
    }
}

#[cfg(not(windows))]
pub fn set_dark_mode(_hwnd: Option<isize>, _dark: bool) {}
