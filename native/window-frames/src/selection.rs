use std::{ffi::c_void, mem::size_of};
use windows::Win32::{
    Foundation::{CloseHandle, FILETIME, HWND, LPARAM, POINT, RECT},
    Graphics::{Dwm::*, Gdi::ClientToScreen},
    System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
    UI::{HiDpi::GetDpiForWindow, WindowsAndMessaging::*},
};

pub struct Source {
    pub handle: HWND,
    pub pid: u32,
    pub title: String,
    pub frame: RECT,
    pub client: RECT,
}

pub struct Binding {
    pub handle: HWND,
    pub pid: u32,
    pub identity: u64,
    relative: [i32; 4],
    dpi: u32,
}

pub fn process_identity(pid: u32) -> windows::core::Result<u64> {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)?;
        let (mut start, mut exit, mut kernel, mut user) = (
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
        );
        let result = GetProcessTimes(process, &mut start, &mut exit, &mut kernel, &mut user);
        let _ = CloseHandle(process);
        result?;
        Ok(u64::from(start.dwHighDateTime) << 32 | u64::from(start.dwLowDateTime))
    }
}

impl Binding {
    pub fn parse(args: &[String]) -> crate::Result<Self> {
        let [handle, pid, left, top, right, bottom, dpi, identity] = args else {
            return Err("invalid-arguments".into());
        };
        let relative = [left.parse()?, top.parse()?, right.parse()?, bottom.parse()?];
        let dpi = dpi.parse()?;
        if relative.iter().any(|edge| !(0..=131_072).contains(edge))
            || !((48..=960).contains(&dpi))
            || relative[0] >= relative[2]
            || relative[1] >= relative[3]
        {
            return Err("invalid-arguments".into());
        }
        Ok(Self {
            handle: HWND(handle.parse::<usize>()? as _),
            pid: pid.parse()?,
            identity: identity.parse()?,
            relative,
            dpi,
        })
    }

    pub fn validate(&self) -> crate::Result<()> {
        allowed(self.handle, self.pid)?;
        if process_identity(self.pid).ok() != Some(self.identity) {
            return Err("source-closed".into());
        }
        Ok(())
    }

    pub fn crop(&self, window: &Source, require_full: bool) -> crate::Result<RECT> {
        let current_dpi = unsafe { GetDpiForWindow(self.handle) };
        if current_dpi == 0 {
            return Err("source-hidden".into());
        }
        let scale = f64::from(current_dpi) / f64::from(self.dpi);
        let [l, t, r, b] = self
            .relative
            .map(|edge| (f64::from(edge) * scale).round() as i32);
        let client = window.client;
        let rect = RECT {
            left: client.left + l,
            top: client.top + t,
            right: client.left + r,
            bottom: client.top + b,
        };
        intersect(rect, client)
            .and_then(|area| intersect(area, window.frame))
            .filter(|area| !require_full || *area == rect)
            .ok_or_else(|| "client-no-intersection".into())
    }
}

pub fn bounds(rect: RECT) -> [i32; 4] {
    [rect.left, rect.top, rect.right, rect.bottom]
}

pub fn intersect(a: RECT, b: RECT) -> Option<RECT> {
    let result = RECT {
        left: a.left.max(b.left),
        top: a.top.max(b.top),
        right: a.right.min(b.right),
        bottom: a.bottom.min(b.bottom),
    };
    (result.left < result.right && result.top < result.bottom).then_some(result)
}

fn attribute<T: Default>(handle: HWND, id: DWMWINDOWATTRIBUTE) -> Option<T> {
    let mut value = T::default();
    unsafe {
        DwmGetWindowAttribute(
            handle,
            id,
            (&mut value as *mut T).cast(),
            size_of::<T>() as u32,
        )
    }
    .ok()?;
    Some(value)
}

pub fn allowed(handle: HWND, pid: u32) -> Result<(), &'static str> {
    unsafe {
        let mut current_pid = 0;
        if GetWindowThreadProcessId(handle, Some(&mut current_pid)) == 0 || current_pid != pid {
            return Err("source-closed");
        }
        if !IsWindowVisible(handle).as_bool()
            || IsIconic(handle).as_bool()
            || attribute::<u32>(handle, DWMWA_CLOAKED).unwrap_or_default() != 0
        {
            return Err("source-hidden");
        }
        let mut affinity = 0;
        if GetWindowDisplayAffinity(handle, &mut affinity).is_err() || affinity != 0 {
            return Err("source-protected");
        }
    }
    Ok(())
}

pub fn source(handle: HWND, excluded: u32) -> Option<Source> {
    unsafe {
        let mut pid = 0;
        GetWindowThreadProcessId(handle, Some(&mut pid));
        if pid == 0
            || pid == excluded
            || !IsWindowVisible(handle).as_bool()
            || IsIconic(handle).as_bool()
        {
            return None;
        }
        let style = GetWindowLongPtrW(handle, GWL_EXSTYLE) as u32;
        if style & (WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE).0 != 0
            || attribute::<u32>(handle, DWMWA_CLOAKED).unwrap_or_default() != 0
        {
            return None;
        }
        let mut text = [0; 512];
        let len = GetWindowTextW(handle, &mut text);
        if len <= 0 || len as usize >= text.len() {
            return None;
        }
        let title = String::from_utf16_lossy(&text[..len as usize]);
        if title == "Program Manager" {
            return None;
        }
        let frame: RECT = attribute(handle, DWMWA_EXTENDED_FRAME_BOUNDS)?;
        let mut client = RECT::default();
        let mut origin = POINT::default();
        GetClientRect(handle, &mut client).ok()?;
        if !ClientToScreen(handle, &mut origin).as_bool() {
            return None;
        }
        client.left += origin.x;
        client.right += origin.x;
        client.top += origin.y;
        client.bottom += origin.y;
        Some(Source {
            handle,
            pid,
            title,
            frame,
            client,
        })
    }
}

pub fn locate(selection: RECT, excluded: u32) -> Result<(Source, RECT), &'static str> {
    struct Search {
        points: [(i32, i32); 5],
        excluded: u32,
        best: Option<(usize, Source)>,
    }
    unsafe extern "system" fn visit(handle: HWND, data: LPARAM) -> windows::core::BOOL {
        let search = unsafe { &mut *(data.0 as *mut Search) };
        if let Some(source) = source(handle, search.excluded) {
            let r = source.frame;
            let hit = search
                .points
                .iter()
                .position(|&(x, y)| x >= r.left && x < r.right && y >= r.top && y < r.bottom);
            if let Some(index) = hit {
                if search.best.as_ref().is_none_or(|(best, _)| index < *best) {
                    search.best = Some((index, source));
                }
            }
        }
        true.into()
    }

    let [x0, y0, x1, y1] = bounds(selection);
    let mut search = Search {
        points: [
            (x0 + (x1 - x0) / 2, y0 + (y1 - y0) / 2),
            (x0, y0),
            (x1 - 1, y0),
            (x1 - 1, y1 - 1),
            (x0, y1 - 1),
        ],
        excluded,
        best: None,
    };
    unsafe {
        EnumWindows(
            Some(visit),
            LPARAM((&mut search as *mut Search).cast::<c_void>() as isize),
        )
    }
    .map_err(|_| "enumeration-failed")?;
    let (_, source) = search.best.ok_or("source-not-found")?;
    allowed(source.handle, source.pid)?;
    let crop = intersect(selection, source.client)
        .and_then(|rect| intersect(rect, source.frame))
        .ok_or("client-no-intersection")?;
    Ok((source, crop))
}
