use crate::{emit, physical_thread, selection, Result};
use serde_json::json;
use std::{
    cell::Cell,
    io::{self, BufRead, Write},
};
use windows::{
    core::w,
    Win32::{
        Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        Graphics::{Dwm::*, Gdi::ClientToScreen},
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK},
            WindowsAndMessaging::*,
        },
    },
};

const REFRESH: u32 = WM_APP + 1;
const SOURCE_CLOSED: u32 = WM_APP + 2;
const SHELL_CLOSED: u32 = WM_APP + 3;
const APPEARANCE: u32 = WM_APP + 4;
const IDLE_CHECK: u32 = 500;

thread_local! {
    // Out-of-context hooks are delivered on the thread that registered them.
    static WATCH: Cell<Option<(HWND, HWND, HWND)>> = const { Cell::new(None) };
}

unsafe extern "system" fn window_proc(window: HWND, message: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match message {
        WM_NCHITTEST => LRESULT(HTTRANSPARENT as isize),
        WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
        _ => unsafe { DefWindowProcW(window, message, w, l) },
    }
}

unsafe extern "system" fn changed(
    _: HWINEVENTHOOK,
    event: u32,
    window: HWND,
    object: i32,
    child: i32,
    _: u32,
    _: u32,
) {
    if child != 0 || object != OBJID_WINDOW.0 {
        return;
    }
    WATCH.with(|state| {
        if let Some((host, source, shell)) = state.get() {
            if window == source || window == shell {
                let message = match event {
                    EVENT_OBJECT_DESTROY if window == source => SOURCE_CLOSED,
                    EVENT_OBJECT_DESTROY => SHELL_CLOSED,
                    _ => REFRESH,
                };
                let _ = unsafe { PostMessageW(Some(host), message, WPARAM(0), LPARAM(0)) };
            }
        }
    });
}

struct Host {
    window: HWND,
    thumbnail: Option<isize>,
    hooks: Vec<HWINEVENTHOOK>,
    layout: Option<(RECT, RECT, bool, u8)>,
    last_state: Option<&'static str>,
    rounded: bool,
}

impl Drop for Host {
    fn drop(&mut self) {
        WATCH.with(|state| state.set(None));
        for hook in self.hooks.drain(..) {
            let _ = unsafe { UnhookWinEvent(hook) };
        }
        if let Some(thumbnail) = self.thumbnail.take() {
            let _ = unsafe { DwmUnregisterThumbnail(thumbnail) };
        }
        let _ = unsafe { DestroyWindow(self.window) };
    }
}

fn client_bounds(hwnd: HWND) -> Result<RECT> {
    let mut rect = RECT::default();
    let mut origin = POINT::default();
    unsafe {
        GetClientRect(hwnd, &mut rect)?;
    }
    if !unsafe { ClientToScreen(hwnd, &mut origin) }.as_bool() {
        return Err("host-geometry".into());
    }
    Ok(RECT {
        left: origin.x,
        top: origin.y,
        right: origin.x + rect.right,
        bottom: origin.y + rect.bottom,
    })
}

impl Host {
    fn new(shell: HWND, shell_pid: u32, source: &selection::Binding) -> Result<Self> {
        let instance = unsafe { GetModuleHandleW(None)? };
        let class = w!("HighlighterLivePresentation");
        let definition = WNDCLASSW {
            hInstance: instance.into(),
            lpszClassName: class,
            lpfnWndProc: Some(window_proc),
            ..Default::default()
        };
        if unsafe { RegisterClassW(&definition) } == 0 {
            return Err("host-class".into());
        }
        let window = unsafe {
            CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_LAYERED | WS_EX_TRANSPARENT,
                class,
                w!("Highlighter Live Presentation"),
                WS_POPUP,
                0,
                0,
                1,
                1,
                None,
                None,
                Some(instance.into()),
                None,
            )?
        };
        let mut host = Self {
            window,
            thumbnail: None,
            hooks: Vec::new(),
            layout: None,
            last_state: None,
            rounded: false,
        };
        unsafe {
            SetLayeredWindowAttributes(window, COLORREF(0), 255, LWA_ALPHA)?;
            // On Windows 11 the thumbnail needs compositor rounding. An HWND region
            // does not clip it. Older systems can present with matching square corners.
            let corner = DWMWCP_ROUND;
            host.rounded = DwmSetWindowAttribute(
                window,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                (&corner as *const DWM_WINDOW_CORNER_PREFERENCE).cast(),
                std::mem::size_of_val(&corner) as u32,
            )
            .is_ok();
            host.thumbnail = Some(DwmRegisterThumbnail(window, source.handle)?);
        }
        WATCH.with(|state| state.set(Some((window, source.handle, shell))));
        for pid in [source.pid, shell_pid] {
            for (first, last) in [
                (EVENT_OBJECT_DESTROY, EVENT_OBJECT_HIDE),
                (EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE),
                (EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND),
            ] {
                let hook = unsafe {
                    SetWinEventHook(
                        first,
                        last,
                        None,
                        Some(changed),
                        pid,
                        0,
                        WINEVENT_OUTOFCONTEXT,
                    )
                };
                if !hook.is_invalid() {
                    host.hooks.push(hook);
                }
            }
        }
        if unsafe { SetTimer(Some(window), 1, IDLE_CHECK, None) } == 0 {
            return Err("host-timer".into());
        }
        Ok(host)
    }

    fn state(&mut self, output: &mut impl Write, state: &'static str) -> Result<()> {
        if self.last_state != Some(state) {
            emit(
                output,
                json!({"type":"presentation", "state":state, "rounded":self.rounded}),
                &[],
            )?;
            self.last_state = Some(state);
        }
        Ok(())
    }

    fn hide(&mut self, output: &mut impl Write, state: &'static str) -> Result<()> {
        if self.layout.take().is_some() {
            let _ = unsafe { ShowWindow(self.window, SW_HIDE) };
        }
        self.state(output, state)
    }

    fn update(
        &mut self,
        shell: HWND,
        source: &selection::Binding,
        opacity: u8,
        output: &mut impl Write,
    ) -> Result<()> {
        if let Err(error) = source.validate() {
            return if error.to_string() == "source-hidden" {
                self.hide(output, "source-hidden")
            } else {
                Err(error)
            };
        }
        let Some(window) = selection::source(source.handle, std::process::id()) else {
            return self.hide(output, "source-hidden");
        };
        let crop = match source.crop(&window, true) {
            Ok(crop) => crop,
            Err(error) if error.to_string() == "client-no-intersection" => {
                return self.hide(output, "source-crop-unavailable")
            }
            Err(error) => return Err(error),
        };
        if !unsafe { IsWindowVisible(shell) }.as_bool() || unsafe { IsIconic(shell) }.as_bool() {
            return self.hide(output, "shell-hidden");
        }
        let position = client_bounds(shell)?;
        let width = position.right - position.left;
        let height = position.bottom - position.top;
        if width <= 0 || height <= 0 {
            return self.hide(output, "shell-hidden");
        }
        let mut frame = RECT::default();
        unsafe {
            GetWindowRect(window.handle, &mut frame)?;
        }
        // DWM uses the Win32 window rectangle, not the WGC visible frame origin.
        let crop = RECT {
            left: crop.left - frame.left,
            top: crop.top - frame.top,
            right: crop.right - frame.left,
            bottom: crop.bottom - frame.top,
        };
        let topmost =
            |hwnd| unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOPMOST.0 != 0 };
        let band = topmost(shell);
        let layout = (position, crop, band, opacity);
        let previous = self.layout;
        let resized = previous.map(|(old, _, _, _)| (old.right - old.left, old.bottom - old.top))
            != Some((width, height));
        let crop_changed = previous.map(|(_, old, _, _)| old) != Some(crop);
        if resized || crop_changed {
            let properties = DWM_THUMBNAIL_PROPERTIES {
                dwFlags: DWM_TNP_RECTDESTINATION
                    | DWM_TNP_RECTSOURCE
                    | DWM_TNP_OPACITY
                    | DWM_TNP_VISIBLE,
                rcDestination: RECT {
                    left: 0,
                    top: 0,
                    right: width,
                    bottom: height,
                },
                rcSource: crop,
                opacity: 255,
                fVisible: true.into(),
                ..Default::default()
            };
            unsafe {
                DwmUpdateThumbnailProperties(self.thumbnail.ok_or("host-thumbnail")?, &properties)?;
            }
        }
        if previous.map(|(_, _, _, old)| old) != Some(opacity) {
            unsafe {
                SetLayeredWindowAttributes(self.window, COLORREF(0), opacity, LWA_ALPHA)?;
            }
        }
        let flags = SWP_NOACTIVATE | SWP_NOOWNERZORDER;
        unsafe {
            if topmost(self.window) != band {
                let insert = if band { HWND_TOPMOST } else { HWND_NOTOPMOST };
                SetWindowPos(
                    self.window,
                    Some(insert),
                    0,
                    0,
                    0,
                    0,
                    flags | SWP_NOMOVE | SWP_NOSIZE,
                )?;
            }
            if previous != Some(layout) || GetWindow(shell, GW_HWNDNEXT).ok() != Some(self.window) {
                SetWindowPos(
                    self.window,
                    Some(shell),
                    position.left,
                    position.top,
                    width,
                    height,
                    flags | SWP_SHOWWINDOW,
                )?;
            }
        }
        self.layout = Some(layout);
        self.state(output, "visible")
    }
}

pub fn run(args: &[String], output: &mut impl Write) -> Result<()> {
    physical_thread()?;
    let [shell, shell_pid, opacity, binding @ ..] = args else {
        return Err("invalid-arguments".into());
    };
    let shell = HWND(shell.parse::<usize>()? as _);
    let shell_pid = shell_pid.parse()?;
    let mut opacity = opacity.parse::<u8>()?;
    let source = selection::Binding::parse(binding)?;
    let mut owner = 0;
    if shell == source.handle
        || unsafe { GetWindowThreadProcessId(shell, Some(&mut owner)) } == 0
        || shell_pid != owner
    {
        return Err("host-owner".into());
    }
    source.validate()?;
    let mut host = Host::new(shell, shell_pid, &source)?;
    // Parent death closes this private pipe, so a helper cannot leave a stale native window.
    let handle = host.window.0 as usize;
    std::thread::spawn(move || {
        let window = HWND(handle as _);
        for line in io::stdin().lock().lines() {
            let Ok(line) = line else {
                break;
            };
            if let Ok(alpha) = line.parse::<u8>() {
                let _ = unsafe {
                    PostMessageW(Some(window), APPEARANCE, WPARAM(alpha.into()), LPARAM(0))
                };
            }
        }
        let _ = unsafe { PostMessageW(Some(window), SHELL_CLOSED, WPARAM(0), LPARAM(0)) };
    });
    host.update(shell, &source, opacity, output)?;
    let mut message = MSG::default();
    loop {
        let result = unsafe { GetMessageW(&mut message, None, 0, 0) }.0;
        if result < 0 {
            return Err("host-messages".into());
        }
        if result == 0
            || message.message == SHELL_CLOSED
            || !unsafe { IsWindow(Some(shell)) }.as_bool()
        {
            return Ok(());
        }
        match message.message {
            SOURCE_CLOSED => return Err("source-closed".into()),
            REFRESH | WM_TIMER => host.update(shell, &source, opacity, output)?,
            APPEARANCE => {
                opacity = message.wParam.0 as u8;
                host.update(shell, &source, opacity, output)?;
            }
            _ => unsafe {
                DispatchMessageW(&message);
            },
        }
    }
}
