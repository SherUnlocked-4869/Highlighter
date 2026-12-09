//! Clipboard snapshot / restore primitives for the copy fallback.
//!
//! Ported from `vendor/selection-hook/src/windows/lib/clipboard.{h,cc}`. The
//! fallback must be transparent to users who copied files, images or rich
//! content, so the backup preserves every losslessly copyable clipboard format,
//! and refuses to clear the clipboard at all when a format cannot be preserved
//! (private/GDI handles, owner-display, display-only formats).
//!
//! All functions that open the clipboard leave it closed on every path; callers
//! that already hold an `OpenClipboard` interval pass `opened = true`.

use windows::Win32::Foundation::{
    GetLastError, GlobalFree, HANDLE, HGLOBAL, HWND, WIN32_ERROR,
};
use windows::Win32::Graphics::Gdi::{
    DeleteEnhMetaFile, GetEnhMetaFileBits, SetEnhMetaFileBits, HENHMETAFILE,
};
use windows::Win32::System::DataExchange::{
    CountClipboardFormats, EmptyClipboard, EnumClipboardFormats, GetClipboardData,
    GetClipboardOwner, GetClipboardSequenceNumber, OpenClipboard, SetClipboardData,
};
use windows::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE,
};
use windows::Win32::System::Ole::{
    CF_BITMAP, CF_DSPBITMAP, CF_DSPENHMETAFILE, CF_DSPMETAFILEPICT, CF_DSPTEXT, CF_ENHMETAFILE,
    CF_GDIOBJFIRST, CF_GDIOBJLAST, CF_LOCALE, CF_METAFILEPICT, CF_OEMTEXT, CF_OWNERDISPLAY,
    CF_PALETTE, CF_PRIVATEFIRST, CF_PRIVATELAST, CF_TEXT, CF_UNICODETEXT,
};
use windows::Win32::System::Threading::GetCurrentProcessId;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DestroyWindow, GetClassNameW, GetWindowThreadProcessId, HWND_MESSAGE,
    WINDOW_EX_STYLE, WINDOW_STYLE,
};

/// Maximum bytes preserved across all formats, matching the legacy addon.
const MAX_BACKUP_BYTES: usize = 64 * 1024 * 1024;
/// Maximum stored formats; 256 keeps room for application format families.
const MAX_BACKUP_FORMATS: usize = 256;
/// Source allocation cap for reading the selection text (not the history cap).
const MAX_TEXT_BYTES: usize = 2 * 1024 * 1024;

/// One preserved clipboard format.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipboardFormatEntry {
    pub format: u32,
    pub data: Vec<u8>,
    /// `CF_ENHMETAFILE` uses `HENHMETAFILE`, not `HGLOBAL`.
    pub metafile: bool,
}

/// Complete clipboard snapshot.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClipboardBackup {
    pub formats: Vec<ClipboardFormatEntry>,
    pub is_empty: bool,
}

impl ClipboardBackup {
    pub fn empty() -> Self {
        ClipboardBackup { formats: Vec::new(), is_empty: true }
    }

    pub fn has_data(&self) -> bool {
        !self.is_empty && !self.formats.is_empty()
    }
}

struct CloseGuard {
    close: bool,
}

impl Drop for CloseGuard {
    fn drop(&mut self) {
        if self.close {
            close_clipboard();
        }
    }
}

pub fn open_clipboard(owner: Option<HWND>) -> bool {
    unsafe { OpenClipboard(owner).is_ok() }
}

/// Open the clipboard with a short bounded retry. Clipboard viewers and
/// delayed-rendering applications can hold it for a few milliseconds; aborting
/// the whole fallback on one busy sample would lose a selection for no safety
/// benefit, so the acquisition thread waits a bounded 20 ms before giving up.
pub fn open_clipboard_retry(owner: Option<HWND>, attempts: u32) -> bool {
    for attempt in 0..attempts.max(1) {
        if open_clipboard(owner) {
            return true;
        }
        if attempt + 1 < attempts {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }
    false
}

pub fn close_clipboard() {
    unsafe {
        let _ = windows::Win32::System::DataExchange::CloseClipboard();
    }
}

/// Process id of the current clipboard owner, 0 when the clipboard has none.
pub fn owner_process_id() -> u32 {
    let owner = unsafe { GetClipboardOwner() }.unwrap_or_default();
    if owner.0.is_null() {
        return 0;
    }
    let mut pid = 0u32;
    unsafe {
        GetWindowThreadProcessId(owner, Some(&mut pid));
    }
    pid
}

pub fn clipboard_sequence() -> u32 {
    unsafe { GetClipboardSequenceNumber() }
}

pub fn current_process_id() -> u32 {
    unsafe { GetCurrentProcessId() }
}

/// True when `hwnd` is owned by the calling thread. The clipboard fallback must
/// refuse such a target: the calling thread would have to dispatch the
/// synthesized copy key while blocked in its own poll loops.
pub fn window_is_on_calling_thread(hwnd: HWND) -> bool {
    if hwnd.0.is_null() {
        return false;
    }
    let thread = unsafe { GetWindowThreadProcessId(hwnd, None) };
    thread == unsafe { windows::Win32::System::Threading::GetCurrentThreadId() }
}

pub fn window_process_id(hwnd: HWND) -> u32 {
    if hwnd.0.is_null() {
        return 0;
    }
    let mut pid = 0u32;
    unsafe {
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
    }
    pid
}

/// Win32 class name of a window, empty when unavailable.
pub fn window_class_name(hwnd: HWND) -> String {
    if hwnd.0.is_null() {
        return String::new();
    }
    let mut buffer = [0u16; 256];
    let length = unsafe { GetClassNameW(hwnd, &mut buffer) };
    if length <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buffer[..length as usize])
}

/// Create the message-only owner window the transaction uses for
/// `OpenClipboard`. `OpenClipboard(NULL)` followed by `EmptyClipboard` is
/// documented to make `SetClipboardData` fail; a real owner avoids that.
pub fn create_owner_window() -> Option<HWND> {
    unsafe {
        CreateWindowExW(
            WINDOW_EX_STYLE(0),
            windows::core::w!("STATIC"),
            windows::core::w!(""),
            WINDOW_STYLE(0),
            0,
            0,
            0,
            0,
            Some(HWND_MESSAGE),
            None,
            None,
            None,
        )
        .ok()
    }
}

pub fn destroy_owner_window(hwnd: HWND) {
    if !hwnd.0.is_null() {
        unsafe {
            let _ = DestroyWindow(hwnd);
        }
    }
}

/// Read `CF_UNICODETEXT` (falling back to `CF_TEXT`) from an already-open
/// clipboard. Bounded by [`MAX_TEXT_BYTES`] and truncated at the first NUL.
pub fn read_text(opened: bool) -> Option<String> {
    if !opened && !open_clipboard(None) {
        return None;
    }
    let _guard = CloseGuard { close: !opened };

    if let Ok(handle) = unsafe { GetClipboardData(CF_UNICODETEXT.0 as u32) } {
        if !handle.is_invalid() {
            let size = unsafe { GlobalSize(HGLOBAL(handle.0)) };
            if (2..=MAX_TEXT_BYTES).contains(&size) && size % 2 == 0 {
                let pointer = unsafe { GlobalLock(HGLOBAL(handle.0)) }.cast::<u16>();
                if !pointer.is_null() {
                    let units = unsafe { std::slice::from_raw_parts(pointer, size / 2) };
                    let text = units
                        .iter()
                        .position(|unit| *unit == 0)
                        .map(|end| String::from_utf16_lossy(&units[..end]));
                    unsafe {
                        let _ = GlobalUnlock(HGLOBAL(handle.0));
                    }
                    if text.is_some() {
                        return text;
                    }
                }
            }
        }
    }

    // Legacy fallback: CF_TEXT converted with the ANSI code page.
    let Ok(handle) = (unsafe { GetClipboardData(CF_TEXT.0 as u32) }) else { return None };
    if handle.is_invalid() {
        return None;
    }
    let size = unsafe { GlobalSize(HGLOBAL(handle.0)) };
    if size == 0 || size > MAX_TEXT_BYTES {
        return None;
    }
    let pointer = unsafe { GlobalLock(HGLOBAL(handle.0)) }.cast::<u8>();
    if pointer.is_null() {
        return None;
    }
    let bytes = unsafe { std::slice::from_raw_parts(pointer, size) };
    let length = bytes.iter().position(|byte| *byte == 0).unwrap_or(bytes.len());
    let wide_length = unsafe {
        windows::Win32::Globalization::MultiByteToWideChar(
            0, // CP_ACP
            windows::Win32::Globalization::MULTI_BYTE_TO_WIDE_CHAR_FLAGS(0),
            &bytes[..length],
            None,
        )
    };
    let mut text = None;
    if wide_length > 0 {
        let mut wide = vec![0u16; wide_length as usize];
        let converted = unsafe {
            windows::Win32::Globalization::MultiByteToWideChar(
                0,
                windows::Win32::Globalization::MULTI_BYTE_TO_WIDE_CHAR_FLAGS(0),
                &bytes[..length],
                Some(&mut wide),
            )
        };
        if converted > 0 {
            text = Some(String::from_utf16_lossy(&wide[..converted as usize]));
        }
    }
    unsafe {
        let _ = GlobalUnlock(HGLOBAL(handle.0));
    }
    text
}

/// Formats Windows synthesizes from another format or cannot hand back as an
/// `HGLOBAL`; skipping them is lossless because their source format is kept.
fn is_skipped_format(format: u32) -> bool {
    matches!(
        format,
        value if value == CF_TEXT.0 as u32
            || value == CF_OEMTEXT.0 as u32
            || value == CF_LOCALE.0 as u32
            || value == CF_BITMAP.0 as u32
            || value == CF_PALETTE.0 as u32
            || value == CF_METAFILEPICT.0 as u32
            || value == CF_OWNERDISPLAY.0 as u32
    )
}

/// Formats whose handle cannot be copied as `HGLOBAL`; encountering one aborts
/// the backup *before* the clipboard is cleared.
fn is_unbackupable_format(format: u32) -> bool {
    let value = format;
    (value >= CF_PRIVATEFIRST.0 as u32 && value <= CF_PRIVATELAST.0 as u32)
        || (value >= CF_GDIOBJFIRST.0 as u32 && value <= CF_GDIOBJLAST.0 as u32)
        || value == CF_OWNERDISPLAY.0 as u32
        || value == CF_DSPTEXT.0 as u32
        || value == CF_DSPBITMAP.0 as u32
        || value == CF_DSPMETAFILEPICT.0 as u32
        || value == CF_DSPENHMETAFILE.0 as u32
}

/// Snapshot every losslessly copyable clipboard format. When `opened` is false
/// the function opens and closes the clipboard itself.
pub fn backup(opened: bool) -> Result<ClipboardBackup, &'static str> {
    let mut result = ClipboardBackup::empty();
    if !opened && !open_clipboard(None) {
        return Err("CLIPBOARD_UNAVAILABLE");
    }
    let _guard = CloseGuard { close: !opened };

    if unsafe { CountClipboardFormats() } == 0 {
        return Ok(result);
    }
    result.is_empty = false;

    let mut remaining = MAX_BACKUP_BYTES;
    let mut stored = 0usize;
    let mut format = 0u32;
    loop {
        unsafe {
            windows::Win32::Foundation::SetLastError(WIN32_ERROR(0));
        }
        format = unsafe { EnumClipboardFormats(format) };
        if format == 0 {
            break;
        }
        if is_unbackupable_format(format) {
            return Err("BACKUP_UNSUPPORTED");
        }
        if is_skipped_format(format) {
            continue;
        }
        stored += 1;
        if stored > MAX_BACKUP_FORMATS {
            return Err("BACKUP_TOO_MANY_FORMATS");
        }

        if format == CF_ENHMETAFILE.0 as u32 {
            let handle = unsafe { GetClipboardData(CF_ENHMETAFILE.0 as u32) }.map_err(|_| "BACKUP_FAILED")?;
            if handle.is_invalid() {
                return Err("BACKUP_FAILED");
            }
            let metafile = HENHMETAFILE(handle.0);
            let size = unsafe { GetEnhMetaFileBits(metafile, None) } as usize;
            if size == 0 || size > remaining {
                return Err("BACKUP_TOO_LARGE");
            }
            let mut data = vec![0u8; size];
            if unsafe { GetEnhMetaFileBits(metafile, Some(&mut data)) } as usize != size {
                return Err("BACKUP_FAILED");
            }
            remaining -= size;
            result.formats.push(ClipboardFormatEntry { format, data, metafile: true });
            continue;
        }

        let handle = unsafe { GetClipboardData(format) }.map_err(|_| "BACKUP_FAILED")?;
        if handle.is_invalid() {
            return Err("BACKUP_FAILED");
        }
        let global = HGLOBAL(handle.0);
        let size = unsafe { GlobalSize(global) };
        if size == 0 || size > remaining {
            return Err("BACKUP_TOO_LARGE");
        }
        let pointer = unsafe { GlobalLock(global) };
        if pointer.is_null() {
            return Err("BACKUP_LOCK_FAILED");
        }
        let mut data = vec![0u8; size];
        unsafe {
            std::ptr::copy_nonoverlapping(pointer.cast::<u8>(), data.as_mut_ptr(), size);
            let _ = GlobalUnlock(global);
        }
        remaining -= size;
        result.formats.push(ClipboardFormatEntry { format, data, metafile: false });
    }

    if unsafe { GetLastError() } != WIN32_ERROR(0) {
        return Err("BACKUP_ENUM_FAILED");
    }
    if !result.is_empty && !result.has_data() {
        return Err("BACKUP_EMPTY");
    }
    Ok(result)
}

/// Restore a snapshot: empty the clipboard, then publish every preserved
/// format. `may_write` is checked between formats and the observed sequence must
/// stay the one this restore owns; a false result means another writer
/// intervened and the current clipboard contents were left alone.
pub fn restore(backup: &ClipboardBackup, opened: bool, may_write: &mut dyn FnMut() -> bool) -> bool {
    if !backup.is_empty && !backup.has_data() {
        return false;
    }
    if !opened && !open_clipboard(None) {
        return false;
    }
    let _guard = CloseGuard { close: !opened };

    if !may_write() || unsafe { EmptyClipboard() }.is_err() {
        return false;
    }
    let mut owned_sequence = clipboard_sequence();
    let mut success = true;

    for entry in &backup.formats {
        if !may_write() || clipboard_sequence() != owned_sequence {
            return false;
        }
        if entry.metafile {
            let metafile = unsafe { SetEnhMetaFileBits(&entry.data) };
            if metafile.is_invalid() {
                success = false;
            } else {
                if !may_write() {
                    unsafe {
                        let _ = DeleteEnhMetaFile(Some(metafile));
                    }
                    return false;
                }
                if unsafe { SetClipboardData(entry.format, Some(HANDLE(metafile.0))) }.is_err() {
                    unsafe {
                        let _ = DeleteEnhMetaFile(Some(metafile));
                    }
                    success = false;
                }
            }
            owned_sequence = clipboard_sequence();
            continue;
        }

        let global = match unsafe { GlobalAlloc(GMEM_MOVEABLE, entry.data.len()) } {
            Ok(global) => global,
            Err(_) => {
                success = false;
                continue;
            }
        };
        let pointer = unsafe { GlobalLock(global) };
        if pointer.is_null() {
            let _ = unsafe { GlobalFree(Some(global)) };
            success = false;
            continue;
        }
        unsafe {
            std::ptr::copy_nonoverlapping(entry.data.as_ptr(), pointer.cast::<u8>(), entry.data.len());
            let _ = GlobalUnlock(global);
        }
        if !may_write() || clipboard_sequence() != owned_sequence {
            let _ = unsafe { GlobalFree(Some(global)) };
            return false;
        }
        if unsafe { SetClipboardData(entry.format, Some(HANDLE(global.0))) }.is_err() {
            // On failure the system did not take ownership; free it ourselves.
            let _ = unsafe { GlobalFree(Some(global)) };
            success = false;
        }
        owned_sequence = clipboard_sequence();
    }
    success
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_backup_has_no_data() {
        let backup = ClipboardBackup::empty();
        assert!(backup.is_empty);
        assert!(!backup.has_data());
    }

    #[test]
    fn backup_with_formats_has_data() {
        let backup = ClipboardBackup {
            formats: vec![ClipboardFormatEntry { format: 49161, data: vec![1, 2, 3], metafile: false }],
            is_empty: false,
        };
        assert!(backup.has_data());
    }

    #[test]
    fn synthesized_and_unbackupable_formats_are_classified() {
        for format in [
            CF_TEXT.0 as u32,
            CF_OEMTEXT.0 as u32,
            CF_LOCALE.0 as u32,
            CF_BITMAP.0 as u32,
            CF_PALETTE.0 as u32,
            CF_METAFILEPICT.0 as u32,
            CF_OWNERDISPLAY.0 as u32,
        ] {
            assert!(is_skipped_format(format), "{format} must be skipped");
        }
        // A registered application format is neither skipped nor unbackupable.
        assert!(!is_skipped_format(49161));
        assert!(!is_unbackupable_format(49161));
        assert!(is_unbackupable_format(CF_PRIVATEFIRST.0 as u32));
        assert!(is_unbackupable_format(CF_PRIVATELAST.0 as u32));
        assert!(is_unbackupable_format(CF_GDIOBJFIRST.0 as u32));
        assert!(is_unbackupable_format(CF_DSPTEXT.0 as u32));
    }

    #[test]
    fn a_backup_that_lost_its_formats_is_not_restorable() {
        let broken = ClipboardBackup { formats: Vec::new(), is_empty: false };
        assert!(!restore(&broken, true, &mut || true));
    }

    #[test]
    fn window_helpers_tolerate_null_handles() {
        assert_eq!(window_process_id(HWND::default()), 0);
        assert_eq!(window_class_name(HWND::default()), "");
        assert!(!window_is_on_calling_thread(HWND::default()));
    }

    #[test]
    fn read_text_without_an_open_clipboard_does_not_panic() {
        // The confined CI host has no interactive clipboard; the call may fail,
        // but it must fail closed instead of panicking or hanging.
        let _ = read_text(false);
    }
}
