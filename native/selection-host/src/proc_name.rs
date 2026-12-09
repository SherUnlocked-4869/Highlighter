//! Executable-basename lookup for a window handle.
//!
//! Ported from `vendor/selection-hook/src/windows/lib/utils.cc:58-90`
//! (`GetProgramNameFromHwnd`): query the process that owns the window, read its
//! full image path with `QueryFullProcessImageNameW` and keep only the
//! lowercase executable basename (`chrome.exe`, not the path, title or display
//! name). The legacy service matches configured program filters against that
//! basename with case-insensitive substring semantics, so the lowercase form is
//! the contract here.
//!
//! Every helper degrades to `None`/empty instead of failing loudly: the legacy
//! addon continues with an empty program name when the lookup fails (for
//! example for protected or elevated processes), and only the
//! `INCLUDE_LIST` global-filter mode turns that into a hard rejection.

use windows::core::PWSTR;
use windows::Win32::Foundation::{CloseHandle, HWND};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;

/// Longest full image path we accept. `MAX_PATH` is 260, but paths may be
/// longer on modern Windows; 1024 wide characters is the same generous fixed
/// buffer the legacy addon used (`MAX_PATH`, kept simple there).
const IMAGE_PATH_CHARS: usize = 1024;

/// Extract the lowercase executable basename from a full image path.
///
/// Splits on both `\` and `/` so the helper is also usable for diagnostics that
/// print forward-slash paths, and returns an empty string for paths with a
/// trailing separator or an empty input.
///
/// ```text
/// "C:\\Windows\\System32\\NOTEPAD.EXE" -> "notepad.exe"
/// "notepad.exe"                       -> "notepad.exe"
/// "C:\\dir\\"                         -> ""
/// ```
pub fn basename_lowercase(path: &str) -> String {
    let basename = path.rsplit(['\\', '/']).next().unwrap_or(path);
    basename.to_lowercase()
}

/// Resolve the lowercase executable basename (for example `notepad.exe`) of
/// the process that owns `hwnd`.
///
/// Returns `None` when the window handle is null, the owning process cannot be
/// opened (protected/elevated target, or the process exited mid-call) or the
/// image path cannot be queried. This mirrors
/// `GetProgramNameFromHwnd` returning `false` in the legacy addon.
pub fn program_name_from_hwnd(hwnd: HWND) -> Option<String> {
    if hwnd.0.is_null() {
        return None;
    }

    let mut process_id = 0u32;
    unsafe {
        let _ = GetWindowThreadProcessId(hwnd, Some(&mut process_id));
    }
    if process_id == 0 {
        return None;
    }

    let process = match unsafe {
        OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process_id)
    } {
        Ok(handle) => handle,
        Err(_) => return None,
    };

    let mut buffer = [0u16; IMAGE_PATH_CHARS];
    let mut size = buffer.len() as u32;
    let query = unsafe {
        QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_WIN32,
            PWSTR::from_raw(buffer.as_mut_ptr()),
            &mut size,
        )
    };
    let _ = unsafe { CloseHandle(process) };

    if query.is_err() || size == 0 {
        return None;
    }

    let length = (size as usize).min(buffer.len());
    let path = String::from_utf16_lossy(&buffer[..length]);
    Some(basename_lowercase(&path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn basename_of_a_windows_path_is_lowercased() {
        assert_eq!(basename_lowercase(r"C:\Windows\System32\NOTEPAD.EXE"), "notepad.exe");
        assert_eq!(basename_lowercase(r"d:\apps\Cursor\Cursor.EXE"), "cursor.exe");
    }

    #[test]
    fn basename_without_separator_is_the_whole_string() {
        assert_eq!(basename_lowercase("WindowsTerminal.exe"), "windowsterminal.exe");
    }

    #[test]
    fn basename_handles_forward_slashes_and_trailing_separators() {
        assert_eq!(basename_lowercase("C:/Program Files/WezTerm/wezterm-gui.exe"), "wezterm-gui.exe");
        assert_eq!(basename_lowercase(r"C:\Windows\System32\"), "");
        assert_eq!(basename_lowercase(""), "");
    }

    #[test]
    fn basename_keeps_non_ascii_names() {
        assert_eq!(basename_lowercase(r"C:\工具\划词助手.EXE"), "划词助手.exe");
    }

    #[test]
    fn null_window_has_no_program_name() {
        assert_eq!(program_name_from_hwnd(HWND::default()), None);
    }
}
