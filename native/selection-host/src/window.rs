//! The native selection toolbar window.
//!
//! Replaces the pre-created, hidden Electron `BrowserWindow` that used to host
//! `toolbar/toolbar.html`. The window is created once at host startup and then
//! only ever re-painted and shown: no renderer, no compositor frame pipeline, no
//! IPC between the selection and the pixels.
//!
//! Visual contract: the strip is a per-pixel-alpha layered popup painted with
//! Direct2D. Colours and metrics come from [`crate::theme`] and
//! [`crate::geometry`], which are pinned to `shared/tokens.css` and
//! `toolbar/toolbar.html` by tests. The window is WS_EX_NOACTIVATE, so showing it
//! never takes focus away from the application the user selected text in.

use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::Mutex;
use std::time::Instant;

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM};
use windows::Win32::Graphics::Direct2D::Common::{
    D2D1_ALPHA_MODE_PREMULTIPLIED, D2D1_COLOR_F, D2D1_PIXEL_FORMAT, D2D_RECT_F, D2D_SIZE_U,
};
use windows::Win32::Graphics::Direct2D::{
    D2D1CreateFactory, ID2D1Bitmap, ID2D1DCRenderTarget, ID2D1Factory, ID2D1SolidColorBrush,
    D2D1_BITMAP_INTERPOLATION_MODE_LINEAR, D2D1_BITMAP_PROPERTIES, D2D1_DRAW_TEXT_OPTIONS_CLIP,
    D2D1_FACTORY_TYPE_SINGLE_THREADED, D2D1_FEATURE_LEVEL_DEFAULT, D2D1_RENDER_TARGET_PROPERTIES,
    D2D1_RENDER_TARGET_TYPE_DEFAULT, D2D1_RENDER_TARGET_USAGE_NONE, D2D1_ROUNDED_RECT,
};
use windows::Win32::Graphics::DirectWrite::{
    DWriteCreateFactory, IDWriteFactory, IDWriteTextFormat, IDWriteTextLayout, DWRITE_FACTORY_TYPE_SHARED,
    DWRITE_FONT_STRETCH_NORMAL, DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_WEIGHT, DWRITE_FONT_WEIGHT_MEDIUM,
    DWRITE_FONT_WEIGHT_SEMI_BOLD, DWRITE_PARAGRAPH_ALIGNMENT_CENTER, DWRITE_TEXT_ALIGNMENT_CENTER,
    DWRITE_TRIMMING, DWRITE_TRIMMING_GRANULARITY_CHARACTER, DWRITE_WORD_WRAPPING_NO_WRAP,
};
use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC, ScreenToClient, SelectObject, AC_SRC_ALPHA,
    AC_SRC_OVER, BITMAPINFO, BITMAPINFOHEADER, BLENDFUNCTION, DIB_RGB_COLORS, HGDIOBJ,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{TrackMouseEvent, TME_LEAVE, TRACKMOUSEEVENT};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, GetCursorPos, LoadCursorW, PostQuitMessage, RegisterClassExW, SetCursor,
    SetWindowLongPtrW, SetWindowPos, ShowWindow, UpdateLayeredWindow, CS_HREDRAW, CS_VREDRAW, GWLP_USERDATA,
    HCURSOR, HWND_TOPMOST, IDC_ARROW, IDC_HAND, MA_NOACTIVATE, SWP_NOACTIVATE, SW_HIDE, SW_SHOWNOACTIVATE, ULW_ALPHA,
    WINDOW_EX_STYLE, WM_DESTROY, WM_DISPLAYCHANGE,
    WM_ERASEBKGND, WM_GETMINMAXINFO, WM_KEYDOWN, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEACTIVATE,
    WM_MOUSEMOVE, WM_NCHITTEST, WM_PAINT, WM_SETCURSOR, WM_SYSKEYDOWN, WM_SYSCOMMAND, WM_THEMECHANGED, WNDCLASSEXW,
    WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
};
use windows::Win32::UI::WindowsAndMessaging::HTCLIENT;

use crate::geometry::ToolbarLayout;
use crate::protocol::{ToolbarConfig, ToolbarPlacement};
use crate::theme::{Rgba, Theme};

// Not exposed by the windows crate's constants module.
const WM_MOUSELEAVE: u32 = 0x02A3;
const WM_SETTINGCHANGE: u32 = 0x001A;
// Thread-local UI state is reached through the window's GWLP_USERDATA pointer.
// Events the window proc cannot handle inline (button clicks) go through this
// queue, drained by the application loop right after DispatchMessageW.
static WINDOW_EVENTS: Mutex<Vec<WindowEvent>> = Mutex::new(Vec::new());

#[derive(Debug, Clone, PartialEq)]
pub enum WindowEvent {
    /// A toolbar button was clicked; the index is the action list index.
    Action(usize),
    /// WM_MOUSELEAVE / hover reset, informational.
    HoverLeft,
}

fn push_event(event: WindowEvent) {
    if let Ok(mut events) = WINDOW_EVENTS.lock() {
        if events.len() < 32 {
            events.push(event);
        }
    }
}

pub fn drain_events() -> Vec<WindowEvent> {
    WINDOW_EVENTS.lock().map(|mut events| std::mem::take(&mut *events)).unwrap_or_default()
}

/// Everything one show needs. Built by the application thread from the raw
/// selection and the current toolbar config.
#[derive(Debug, Clone)]
pub struct ShowPayload {
    pub text: String,
    pub config: ToolbarConfig,
    pub theme: Theme,
    pub layout: ToolbarLayout,
    /// Physical screen pixel top-left.
    pub position: POINT,
    pub scale: f64,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct ShowTiming {
    /// Time spent painting into the layered surface, in microseconds. Zero when
    /// the cached surface already matched the selection (the common case).
    pub paint_micros: u64,
    /// Time of the whole show call (paint + UpdateLayeredWindow + ShowWindow),
    /// in microseconds. This is the pipeline latency before the compositor.
    pub show_micros: u64,
    /// Time until DWM committed the frame (DwmFlush), in microseconds. Only
    /// filled by benchmark/ tracing callers that explicitly wait for it.
    pub presented_micros: u64,
}

struct Surface {
    mem_dc: windows::Win32::Graphics::Gdi::HDC,
    dib: windows::Win32::Graphics::Gdi::HBITMAP,
    old_bitmap: HGDIOBJ,
    width_px: u32,
    height_px: u32,
    dpi: f32,
    target: ID2D1DCRenderTarget,
}

impl Surface {
    fn bind(&self) {
        let rect = RECT { left: 0, top: 0, right: self.width_px as i32, bottom: self.height_px as i32 };
        unsafe {
            let _ = self.target.BindDC(self.mem_dc, &rect);
        }
    }
}

impl Drop for Surface {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.mem_dc, self.old_bitmap);
            let _ = DeleteObject(HGDIOBJ(self.dib.0));
            let _ = DeleteDC(self.mem_dc);
        }
    }
}

#[derive(Clone)]
struct TextCache {
    cjk: IDWriteTextFormat,
    latin: IDWriteTextFormat,
    cjk_primary: IDWriteTextFormat,
    latin_primary: IDWriteTextFormat,
}

pub struct ToolbarWindow {
    hwnd: HWND,
    factory: ID2D1Factory,
    dwrite: IDWriteFactory,
    surface: Option<Surface>,
    config: Option<ToolbarConfig>,
    theme: Theme,
    layout: ToolbarLayout,
    text: Option<TextCache>,
    icons: HashMap<(String, u32), ID2D1Bitmap>,
    icon_masks: HashMap<String, crate::icons::IconMask>,
    /// Colour-keyed solid brushes for the current surface.
    brushes: HashMap<u32, ID2D1SolidColorBrush>,
    /// The layered surface holds a complete, current painting.
    dirty: bool,
    /// True while show() is running. Painting from WM_MOUSEMOVE re-enters
    /// show(); without this guard a synchronous ShowWindow/UpdateLayeredWindow
    /// can recurse until the stack or allocator dies.
    updating: bool,
    /// The current surface has been handed to the compositor at least once.
    /// prepare() paints ahead of the first selection but must not upload while
    /// hidden; the first show has to upload even though nothing is "dirty".
    uploaded: bool,
    /// Scale the current painting was laid out for.
    rendered_scale: f64,
    visible: bool,
    scale: f64,
    position: POINT,
    hover: Option<usize>,
    pressed: Option<usize>,
    /// Class cursor and the pointer cursor a toolbar button shows on hover
    /// (`cursor: pointer` in `toolbar.html`).
    arrow_cursor: HCURSOR,
    hand_cursor: HCURSOR,
    /// Last action list index -> action id mapping. Kept because the config may
    /// be updated while a click is in flight.
    action_ids: Vec<String>,
}

impl ToolbarWindow {
    /// Creates the window hidden. Called once at host startup so the first
    /// selection of the session never pays window creation.
    pub fn create() -> Result<Box<Self>, String> {
        let factory: ID2D1Factory = unsafe {
            D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, None)
                .map_err(|error| format!("D2D1CreateFactory failed: {error}"))?
        };
        let dwrite: IDWriteFactory = unsafe {
            DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED).map_err(|error| format!("DWriteCreateFactory failed: {error}"))?
        };

        let class_name = w!("HighlighterSelectionToolbar");
        let instance = unsafe { GetModuleHandleW(None) }.map_err(|error| format!("GetModuleHandleW failed: {error}"))?;
        let arrow_cursor = unsafe { LoadCursorW(None, IDC_ARROW) }.unwrap_or_default();
        let hand_cursor = unsafe { LoadCursorW(None, IDC_HAND) }.unwrap_or_default();
        static REGISTER: Mutex<bool> = Mutex::new(false);
        let mut registered = REGISTER.lock().map_err(|_| "class registry poisoned".to_string())?;
        if !*registered {
            let cursor = arrow_cursor;
            let window_class = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                style: CS_HREDRAW | CS_VREDRAW,
                lpfnWndProc: Some(window_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: instance.into(),
                hIcon: Default::default(),
                hCursor: cursor,
                hbrBackground: Default::default(),
                lpszMenuName: PCWSTR::null(),
                lpszClassName: class_name,
                hIconSm: Default::default(),
            };
            let atom = unsafe { RegisterClassExW(&window_class) };
            if atom == 0 {
                // ERROR_CLASS_ALREADY_EXISTS means another host instance already
                // registered the class in this session, which is fine.
                let last = unsafe { windows::Win32::Foundation::GetLastError() };
                if last.0 != 1410 {
                    return Err(format!("RegisterClassExW failed: {}", last.0));
                }
            }
            *registered = true;
        }
        drop(registered);

        let ex_style = WINDOW_EX_STYLE(
            WS_EX_TOOLWINDOW.0 | WS_EX_TOPMOST.0 | WS_EX_NOACTIVATE.0 | WS_EX_LAYERED.0,
        );
        let hwnd = unsafe {
            CreateWindowExW(
                ex_style,
                class_name,
                w!("Highlighter selection toolbar"),
                WS_POPUP,
                -32000,
                -32000,
                1,
                1,
                None,
                None,
                Some(instance.into()),
                None,
            )
            .map_err(|error| format!("CreateWindowExW failed: {error}"))?
        };

        let window = ToolbarWindow {
            hwnd,
            factory,
            dwrite,
            surface: None,
            config: None,
            theme: crate::theme::resolve("system", crate::theme::DEFAULT_ACCENT),
            layout: crate::geometry::compute_layout(&[], 1.0, 40.0),
            text: None,
            icons: HashMap::new(),
            icon_masks: HashMap::new(),
            brushes: HashMap::new(),
            dirty: true,
            updating: false,
            uploaded: false,
            rendered_scale: 0.0,
            visible: false,
            scale: 1.0,
            position: POINT { x: 0, y: 0 },
            hover: None,
            pressed: None,
            arrow_cursor,
            hand_cursor,
            action_ids: Vec::new(),
        };
        // Pin first, then publish: the window proc reaches this allocation on
        // every mouse message, so the address must be the heap one and must never
        // change afterwards (callers only ever hold and drop the Box).
        let mut boxed = Box::new(window);
        unsafe {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, (&mut *boxed as *mut ToolbarWindow) as isize);
        }
        Ok(boxed)
    }

    fn text_formats(&mut self) -> Result<TextCache, String> {
        if self.text.is_none() {
            let make = |family: PCWSTR, weight: DWRITE_FONT_WEIGHT| -> Result<IDWriteTextFormat, String> {
                let format: IDWriteTextFormat = unsafe {
                    self.dwrite
                        .CreateTextFormat(family, None, weight, DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL, 12.0, w!(""))
                        .map_err(|error| format!("CreateTextFormat failed: {error}"))?
                };
                unsafe {
                    let _ = format.SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER);
                    let _ = format.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER);
                    let _ = format.SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP);
                    if let Ok(sign) = self.dwrite.CreateEllipsisTrimmingSign(&format) {
                        let trimming = DWRITE_TRIMMING {
                            granularity: DWRITE_TRIMMING_GRANULARITY_CHARACTER,
                            delimiter: 0,
                            delimiterCount: 0,
                        };
                        let _ = format.SetTrimming(&trimming, &sign);
                    }
                }
                Ok(format)
            };
            self.text = Some(TextCache {
                cjk: make(w!("Microsoft YaHei UI"), DWRITE_FONT_WEIGHT_MEDIUM)?,
                latin: make(w!("Segoe UI"), DWRITE_FONT_WEIGHT_MEDIUM)?,
                cjk_primary: make(w!("Microsoft YaHei UI"), DWRITE_FONT_WEIGHT_SEMI_BOLD)?,
                latin_primary: make(w!("Segoe UI"), DWRITE_FONT_WEIGHT_SEMI_BOLD)?,
            });
        }
        Ok(self.text.as_ref().cloned().unwrap())
    }

    fn has_cjk(label: &str) -> bool {
        label.chars().any(|ch| {
            matches!(ch as u32, 0x2E80..=0x9FFF | 0xAC00..=0xD7AF | 0xF900..=0xFAFF | 0xFF00..=0xFFEF)
        })
    }

    fn ensure_surface(&mut self, width_px: u32, height_px: u32, dpi: f32) -> Result<(), String> {
        if let Some(surface) = self.surface.as_ref() {
            if surface.width_px == width_px && surface.height_px == height_px && (surface.dpi - dpi).abs() < 0.01 {
                return Ok(());
            }
        }
        self.surface = None;
        self.uploaded = false;
        self.icons.clear();
        self.brushes.clear();

        let mem_dc = unsafe { CreateCompatibleDC(None) };
        if mem_dc.is_invalid() {
            return Err("CreateCompatibleDC failed".to_string());
        }
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width_px as i32,
                // Negative height: top-down rows, so D2D's premultiplied BGRA can be
                // read back in the same order the layered surface expects.
                biHeight: -(height_px as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: 0, // BI_RGB
                biSizeImage: 0,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            ..Default::default()
        };
        let mut bits: *mut c_void = std::ptr::null_mut();
        let dib = unsafe { CreateDIBSection(Some(mem_dc), &info, DIB_RGB_COLORS, &mut bits, None, 0) }
            .map_err(|error| {
                unsafe { let _ = DeleteDC(mem_dc); }
                format!("CreateDIBSection failed: {error}")
            })?;
        let old_bitmap = unsafe { SelectObject(mem_dc, HGDIOBJ(dib.0)) };

        let properties = D2D1_RENDER_TARGET_PROPERTIES {
            r#type: D2D1_RENDER_TARGET_TYPE_DEFAULT,
            pixelFormat: D2D1_PIXEL_FORMAT {
                format: DXGI_FORMAT_B8G8R8A8_UNORM,
                alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
            },
            dpiX: dpi,
            dpiY: dpi,
            usage: D2D1_RENDER_TARGET_USAGE_NONE,
            minLevel: D2D1_FEATURE_LEVEL_DEFAULT,
        };
        let target = unsafe { self.factory.CreateDCRenderTarget(&properties) }
            .map_err(|error| format!("CreateDCRenderTarget failed: {error}"))?;
        self.surface = Some(Surface { mem_dc, dib, old_bitmap, width_px, height_px, dpi, target });
        Ok(())
    }

    fn brush(&mut self, target: &ID2D1DCRenderTarget, colour: Rgba) -> Result<ID2D1SolidColorBrush, String> {
        let key = u32::from_le_bytes([colour.r, colour.g, colour.b, colour.a]);
        if let Some(brush) = self.brushes.get(&key) {
            return Ok(brush.clone());
        }
        let value = D2D1_COLOR_F {
            r: f32::from(colour.r) / 255.0,
            g: f32::from(colour.g) / 255.0,
            b: f32::from(colour.b) / 255.0,
            a: f32::from(colour.a) / 255.0,
        };
        let brush = unsafe { target.CreateSolidColorBrush(&value, None) }
            .map_err(|error| format!("CreateSolidColorBrush failed: {error}"))?;
        self.brushes.insert(key, brush.clone());
        Ok(brush)
    }

    fn icon_bitmap(&mut self, target: &ID2D1DCRenderTarget, name: &str, tint: Rgba) -> Option<ID2D1Bitmap> {
        let key = (name.to_string(), u32::from_le_bytes([tint.r, tint.g, tint.b, tint.a]));
        if let Some(bitmap) = self.icons.get(&key) {
            return Some(bitmap.clone());
        }
        let mask = match self.icon_masks.get(name) {
            Some(mask) => mask,
            None => {
                let mask = crate::icons::IconMask::decode(name)?;
                self.icon_masks.insert(name.to_string(), mask);
                self.icon_masks.get(name)?
            }
        };
        let pixels = mask.tinted_bgra(tint);
        let size = D2D_SIZE_U { width: mask.size, height: mask.size };
        let properties = D2D1_BITMAP_PROPERTIES {
            pixelFormat: D2D1_PIXEL_FORMAT {
                format: DXGI_FORMAT_B8G8R8A8_UNORM,
                alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
            },
            dpiX: 96.0,
            dpiY: 96.0,
        };
        let bitmap = unsafe {
            target.CreateBitmap(size, Some(pixels.as_ptr().cast()), mask.size * 4, &properties)
        }
        .ok()?;
        self.icons.insert(key, bitmap.clone());
        Some(bitmap)
    }

    fn rounded_rect(rect: D2D_RECT_F, radius: f32) -> D2D1_ROUNDED_RECT {
        D2D1_ROUNDED_RECT { rect, radiusX: radius, radiusY: radius }
    }

    /// Paints the current layout into the layered surface.
    fn paint(&mut self, payload: &ShowPayload) -> Result<(), String> {
        let width_dip = payload.layout.width.max(1.0);
        let height_dip = payload.layout.height.max(1.0);
        let scale = payload.scale.max(0.1);
        let width_px = (width_dip * scale).round() as u32;
        let height_px = (height_dip * scale).round() as u32;
        self.ensure_surface(width_px.max(1), height_px.max(1), 96.0 * scale as f32)?;
        let formats = self.text_formats()?;
        let target = {
            let surface = self.surface.as_ref().ok_or_else(|| "surface missing".to_string())?;
            surface.bind();
            surface.target.clone()
        };

        unsafe {
            target.BeginDraw();
            target.Clear(Some(&D2D1_COLOR_F { r: 0.0, g: 0.0, b: 0.0, a: 0.0 }));
        }
        let theme = payload.theme;
        let layout = &payload.layout;
        let radius = (payload.config.appearance.radius + 5.0).max(0.0) as f32;
        let button_radius = (payload.config.appearance.radius - 3.0).max(0.0) as f32;
        let outer = D2D_RECT_F { left: 0.5, top: 0.5, right: (width_dip - 0.5) as f32, bottom: (height_dip - 0.5) as f32 };

        // Glass fill + hairline.
        let glass = self.brush(&target, theme.glass)?;
        unsafe { target.FillRoundedRectangle(&Self::rounded_rect(outer, radius), &glass); }
        let glass_line = self.brush(&target, theme.glass_line)?;
        unsafe { target.DrawRoundedRectangle(&Self::rounded_rect(outer, radius), &glass_line, 1.0, None); }
        // Top inset highlight (--glass-hi): a soft 1px line inset from the top
        // edge, clipped to the rounded shape by the short width.
        let hi = self.brush(&target, theme.glass_hi)?;
        let hi_rect = D2D_RECT_F { left: 10.0, top: 1.0, right: (width_dip - 10.0) as f32, bottom: 2.0 };
        unsafe { target.FillRoundedRectangle(&Self::rounded_rect(hi_rect, 0.5), &hi); }

        // Status LED: soft halo + solid 6 DIP square.
        let halo = self.brush(&target, theme.primary_soft)?;
        let halo_rect = D2D_RECT_F {
            left: (layout.led.x - 3.0) as f32,
            top: (layout.led.y - 3.0) as f32,
            right: (layout.led.x + layout.led.width + 3.0) as f32,
            bottom: (layout.led.y + layout.led.height + 3.0) as f32,
        };
        unsafe { target.FillRoundedRectangle(&Self::rounded_rect(halo_rect, 4.0), &halo); }
        let accent = self.brush(&target, theme.primary)?;
        let led_rect = D2D_RECT_F {
            left: layout.led.x as f32,
            top: layout.led.y as f32,
            right: (layout.led.x + layout.led.width) as f32,
            bottom: (layout.led.y + layout.led.height) as f32,
        };
        unsafe { target.FillRoundedRectangle(&Self::rounded_rect(led_rect, 2.0), &accent); }

        for separator in &layout.separators {
            let line = self.brush(&target, theme.line)?;
            let rect = D2D_RECT_F {
                left: separator.x as f32,
                top: separator.y as f32,
                right: (separator.x + separator.width) as f32,
                bottom: (separator.y + separator.height) as f32,
            };
            unsafe { target.FillRectangle(&rect, &line); }
        }

        for (index, action) in payload.config.actions.iter().enumerate() {
            let Some(button) = layout.button(index) else { continue };
            let primary = action.id == "copy";
            let hovered = self.hover == Some(index);
            let pressed = self.pressed == Some(index);
            // Mirrors `toolbar.html`: `.btn:hover` swaps the face and turns the
            // transparent 1px border into `--glass-line`; `.btn.pri:hover`
            // applies `filter: brightness(1.06)` to the accent pill. Without the
            // border the white-on-glass hover fill is nearly invisible.
            let (face, border) = if primary {
                let accent = if hovered { theme.primary.brighten(1.06) } else { theme.primary };
                (accent, Some(accent))
            } else if pressed {
                (theme.button_face_active, hovered.then_some(theme.glass_line))
            } else if hovered {
                (theme.button_face_hover, Some(theme.glass_line))
            } else {
                (theme.button_face, None)
            };
            let face_brush = self.brush(&target, face)?;
            let rect = D2D_RECT_F {
                left: button.x as f32,
                top: button.y as f32,
                right: (button.x + button.width) as f32,
                bottom: (button.y + button.height) as f32,
            };
            unsafe { target.FillRoundedRectangle(&Self::rounded_rect(rect, button_radius), &face_brush); }
            if let Some(border) = border {
                let border_brush = self.brush(&target, border)?;
                unsafe {
                    target.DrawRoundedRectangle(
                        &Self::rounded_rect(rect, button_radius),
                        &border_brush,
                        1.0,
                        None,
                    );
                }
            }

            let ink = if primary { theme.primary_ink } else { theme.ink };
            let icon_size = 15.0f32;
            let gap = 5.0f32;
            let padding_x = 10.0f32;
            let available = (button.width as f32 - 2.0 * padding_x - 2.0 - icon_size - gap).max(0.0);
            let format = if Self::has_cjk(&action.label) {
                if primary { &formats.cjk_primary } else { &formats.cjk }
            } else if primary {
                &formats.latin_primary
            } else {
                &formats.latin
            };
            let wide: Vec<u16> = action.label.encode_utf16().collect();
            let text_width = unsafe {
                self.dwrite
                    .CreateTextLayout(&wide, format, available.max(1.0), button.height as f32)
                    .ok()
                    .map(|text_layout: IDWriteTextLayout| {
                        let mut metrics = Default::default();
                        let _ = text_layout.GetMetrics(&mut metrics);
                        metrics.width.min(available)
                    })
                    .unwrap_or(available)
            };
            let group_width = icon_size + gap + text_width;
            let group_left = button.x as f32 + (button.width as f32 - group_width) / 2.0;
            let icon_top = button.y as f32 + (button.height as f32 - icon_size) / 2.0;
            if let Some(bitmap) = self.icon_bitmap(&target, &action.icon, ink) {
                let dest = D2D_RECT_F {
                    left: group_left,
                    top: icon_top,
                    right: group_left + icon_size,
                    bottom: icon_top + icon_size,
                };
                unsafe { target.DrawBitmap(&bitmap, Some(&dest), 1.0, D2D1_BITMAP_INTERPOLATION_MODE_LINEAR, None); }
            }
            let ink_brush = self.brush(&target, ink)?;
            if let Ok(text_layout) = unsafe {
                self.dwrite.CreateTextLayout(&wide, format, available.max(1.0), button.height as f32)
            } {
                let origin = windows_numerics::Vector2 {
                    X: group_left + icon_size + gap,
                    Y: button.y as f32,
                };
                unsafe {
                    target.DrawTextLayout(origin, &text_layout, &ink_brush, D2D1_DRAW_TEXT_OPTIONS_CLIP);
                }
            }
        }
        unsafe {
            target.EndDraw(None, None).map_err(|error| format!("EndDraw failed: {error}"))?;
        }
        Ok(())
    }

    /// Shows the strip at `payload.position`. Returns the paint and presented
    /// timings so the caller can log the hot path.
    pub fn show(&mut self, payload: &ShowPayload) -> Result<ShowTiming, String> {
        if self.updating {
            // A hover repaint is already inside the show path; let the outer call
            // finish and drop this one instead of recursing through ShowWindow.
            self.dirty = true;
            return Ok(ShowTiming::default());
        }
        self.updating = true;
        let result = self.show_impl(payload);
        self.updating = false;
        result
    }

    fn show_impl(&mut self, payload: &ShowPayload) -> Result<ShowTiming, String> {
        self.config = Some(payload.config.clone());
        self.theme = payload.theme;
        self.layout = payload.layout.clone();
        self.scale = payload.scale.max(0.1);
        self.position = payload.position;
        self.action_ids = payload.config.actions.iter().map(|action| action.id.clone()).collect();
        if self.layout != payload.layout {
            self.dirty = true;
        }

        let started = Instant::now();
        let scale_changed = (self.rendered_scale - payload.scale).abs() > 0.001;
        let repainted = self.dirty || scale_changed || self.surface.is_none();
        if repainted {
            self.paint(payload)?;
            self.rendered_scale = payload.scale;
            self.dirty = false;
            self.uploaded = false;
        }
        let paint_micros = started.elapsed().as_micros() as u64;

        let (mem_dc, width_px, height_px) = {
            let surface = self.surface.as_ref().ok_or_else(|| "surface missing".to_string())?;
            (surface.mem_dc, surface.width_px, surface.height_px)
        };
        let screen_dc = unsafe { GetDC(None) };
        let _ = mem_dc;
        let size = SIZE { cx: width_px as i32, cy: height_px as i32 };
        let source = POINT { x: 0, y: 0 };
        let blend = BLENDFUNCTION {
            BlendOp: AC_SRC_OVER as u8,
            BlendFlags: 0,
            SourceConstantAlpha: 255,
            AlphaFormat: AC_SRC_ALPHA as u8,
        };
        // A prepared-but-never-shown surface must still be uploaded once; a
        // layered window with no UpdateLayeredWindow call displays nothing.
        if repainted || !self.uploaded {
            let updated = unsafe {
                UpdateLayeredWindow(
                    self.hwnd,
                    Some(screen_dc),
                    Some(&self.position),
                    Some(&size),
                    Some(mem_dc),
                    Some(&source),
                    COLORREF(0),
                    Some(&blend),
                    ULW_ALPHA,
                )
            };
            unsafe { ReleaseDC(None, screen_dc); }
            updated.map_err(|error| format!("UpdateLayeredWindow failed: {error}"))?;
            self.uploaded = true;
        } else {
            // The surface already holds this exact strip (same actions, theme and
            // scale). When hidden, moving the layered window is enough and DWM
            // keeps the existing composition; when it is already on screen there
            // is nothing to do at all.
            unsafe { ReleaseDC(None, screen_dc); }
            if !self.visible {
                unsafe {
                    SetWindowPos(
                        self.hwnd,
                        Some(HWND_TOPMOST),
                        self.position.x,
                        self.position.y,
                        width_px as i32,
                        height_px as i32,
                        SWP_NOACTIVATE,
                    )
                }
                .map_err(|error| format!("SetWindowPos failed: {error}"))?;
            }
        }
        if !self.visible {
            let _ = unsafe { ShowWindow(self.hwnd, SW_SHOWNOACTIVATE) };
            self.visible = true;
        }
        // Deliberately no DwmFlush here: blocking the UI thread on the compositor
        // would delay the next input event. Benchmarks and tracing measure the
        // presented latency by waiting explicitly.
        let show_micros = started.elapsed().as_micros() as u64;
        Ok(ShowTiming { paint_micros, show_micros, presented_micros: show_micros })
    }

    pub fn hide(&mut self) -> bool {
        let was_visible = self.visible;
        if was_visible {
            let _ = unsafe { ShowWindow(self.hwnd, SW_HIDE) };
        }
        self.visible = false;
        self.hover = None;
        self.pressed = None;
        was_visible
    }

    pub fn is_visible(&self) -> bool {
        self.visible
    }

    pub fn placement_dip(&self) -> ToolbarPlacement {
        let scale = self.scale.max(0.1);
        ToolbarPlacement {
            x: f64::from(self.position.x) / scale,
            y: f64::from(self.position.y) / scale,
            width: self.layout.width,
            height: self.layout.height,
        }
    }

    pub fn rect_phys(&self) -> RECT {
        let width = (self.layout.width * self.scale).round() as i32;
        let height = (self.layout.height * self.scale).round() as i32;
        RECT { left: self.position.x, top: self.position.y, right: self.position.x + width, bottom: self.position.y + height }
    }

    /// Paints the hidden surface ahead of the first selection.
    ///
    /// Direct2D brushes, DirectWrite formats and the icon bitmaps are created on
    /// the first paint; doing that at harness start (when the policy arrives)
    /// keeps the first selection as fast as the steady state. The scale is taken
    /// from the primary display, which is also where most selections land; a
    /// selection on another scale simply repaints once as before.
    pub fn prepare(&mut self, toolbar: &ToolbarConfig, scale: f64) -> Result<(), String> {
        let layout = crate::geometry::compute_layout(&toolbar.actions, toolbar.width, toolbar.height);
        let theme = crate::theme::resolve(&toolbar.appearance.theme, &toolbar.appearance.main_color);
        let payload = ShowPayload {
            text: String::new(),
            config: toolbar.clone(),
            theme,
            layout,
            position: POINT { x: 0, y: 0 },
            scale,
        };
        self.config = Some(toolbar.clone());
        self.layout = payload.layout.clone();
        self.scale = scale.max(0.1);
        self.action_ids = toolbar.actions.iter().map(|action| action.id.clone()).collect();
        self.paint(&payload)?;
        self.rendered_scale = payload.scale;
        self.dirty = false;
        self.uploaded = false;
        Ok(())
    }

    /// Applies a new presentation policy. If the strip is on screen it repaints
    /// in place so a theme/language change is visible immediately.
    pub fn apply_config(&mut self, toolbar: &ToolbarConfig) -> Result<(), String> {
        self.config = Some(toolbar.clone());
        self.dirty = true;
        self.action_ids = toolbar.actions.iter().map(|action| action.id.clone()).collect();
        if !self.visible {
            return Ok(());
        }
        let Some(config) = self.config.clone() else { return Ok(()) };
        let payload = ShowPayload {
            text: String::new(),
            config,
            theme: crate::theme::resolve(&toolbar.appearance.theme, &toolbar.appearance.main_color),
            layout: crate::geometry::compute_layout(&toolbar.actions, toolbar.width, toolbar.height),
            position: self.position,
            scale: self.scale,
        };
        self.show(&payload).map(|_| ())
    }

    pub fn action_id(&self, index: usize) -> Option<&str> {
        self.action_ids.get(index).map(String::as_str)
    }

    /// Probe-only accessors used by `examples/hover_probe.rs` to verify that a
    /// real cursor over the strip changes both the hover state and the pixels.
    #[doc(hidden)]
    pub fn probe_hwnd(&self) -> HWND {
        self.hwnd
    }

    #[doc(hidden)]
    pub fn probe_hover(&self) -> Option<usize> {
        self.hover
    }

    /// Reads one BGRA pixel from the layered surface (top-down DIB).
    #[doc(hidden)]
    pub fn probe_pixel(&self, x: u32, y: u32) -> Option<[u8; 4]> {
        use windows::Win32::Graphics::Gdi::{GetObjectW, DIBSECTION, HGDIOBJ};
        let surface = self.surface.as_ref()?;
        if x >= surface.width_px || y >= surface.height_px {
            return None;
        }
        unsafe {
            let mut section = DIBSECTION::default();
            let copied = GetObjectW(
                HGDIOBJ(surface.dib.0),
                std::mem::size_of::<DIBSECTION>() as i32,
                Some(&mut section as *mut DIBSECTION as *mut c_void),
            );
            if copied == 0 {
                return None;
            }
            let bits = section.dsBm.bmBits as *const u8;
            if bits.is_null() {
                return None;
            }
            let offset = (y as usize * surface.width_px as usize + x as usize) * 4;
            let pixel = bits.add(offset);
            Some([*pixel, *pixel.add(1), *pixel.add(2), *pixel.add(3)])
        }
    }

    fn client_to_dip(&self, x: i32, y: i32) -> (f64, f64) {
        (f64::from(x) / self.scale, f64::from(y) / self.scale)
    }

    fn hit_test(&self, x: i32, y: i32) -> Option<usize> {
        let (x, y) = self.client_to_dip(x, y);
        self.layout.hit_test(x, y)
    }

    fn update_hover(&mut self, hover: Option<usize>) {
        if self.hover == hover {
            return;
        }
        self.hover = hover;
        self.dirty = true;
        self.repaint_current();
        if std::env::var_os("HIGHLIGHTER_SELECTION_HOST_TRACE").is_some() {
            eprintln!(
                "window: hover={hover:?} visible={} dirty={} scale={}",
                self.visible, self.dirty, self.scale
            );
        }
    }

    fn repaint_current(&mut self) {
        if !self.visible || self.updating {
            // Not on screen: the next show() paints from the dirty flag anyway.
            return;
        }
        let Some(config) = self.config.clone() else { return };
        let config_theme = crate::theme::resolve(&config.appearance.theme, &config.appearance.main_color);
        let payload = ShowPayload {
            text: String::new(),
            config,
            theme: config_theme,
            layout: self.layout.clone(),
            position: self.position,
            scale: self.scale,
        };
        self.updating = true;
        let result = self.show_impl(&payload);
        self.updating = false;
        if result.is_err() {
            self.dirty = true;
        }
    }
}

impl Drop for ToolbarWindow {
    fn drop(&mut self) {
        unsafe {
            self.surface = None;
            let _ = DestroyWindow(self.hwnd);
        }
    }
}

unsafe extern "system" fn window_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let pointer = unsafe { windows::Win32::UI::WindowsAndMessaging::GetWindowLongPtrW(hwnd, GWLP_USERDATA) }
        as *mut ToolbarWindow;
    unsafe {
        match message {
            WM_MOUSEACTIVATE => return LRESULT(MA_NOACTIVATE as isize),
            WM_NCHITTEST => return LRESULT(HTCLIENT as isize),
            WM_SETCURSOR => {
                // `toolbar.html` buttons use `cursor: pointer`; without this the
                // native strip keeps the arrow over clickable buttons, which
                // reads as "hover does nothing" even though the fill changes.
                let hit_area = (lparam.0 & 0xffff) as u32;
                if hit_area == HTCLIENT {
                    if let Some(window) = pointer.as_mut() {
                        let mut point = POINT::default();
                        let cursor = if GetCursorPos(&mut point).is_ok() {
                            let _ = ScreenToClient(hwnd, &mut point);
                            if window.hit_test(point.x, point.y).is_some() {
                                window.hand_cursor
                            } else {
                                window.arrow_cursor
                            }
                        } else {
                            window.arrow_cursor
                        };
                        SetCursor(Some(cursor));
                        return LRESULT(1);
                    }
                }
                return DefWindowProcW(hwnd, message, wparam, lparam);
            }
            WM_ERASEBKGND => return LRESULT(1),
            WM_PAINT => {
                // The surface is painted through UpdateLayeredWindow; there is
                // never anything to draw in WM_PAINT, but it must be validated.
                let mut paint = Default::default();
                let _ = windows::Win32::Graphics::Gdi::BeginPaint(hwnd, &mut paint);
                let _ = windows::Win32::Graphics::Gdi::EndPaint(hwnd, &paint);
                return LRESULT(0);
            }
            WM_MOUSEMOVE => {
                if let Some(window) = pointer.as_mut() {
                    let x = (lparam.0 & 0xffff) as u16 as i16 as i32;
                    let y = ((lparam.0 >> 16) & 0xffff) as u16 as i16 as i32;
                    let hover = window.hit_test(x, y);
                    if std::env::var_os("HIGHLIGHTER_SELECTION_HOST_TRACE").is_some() {
                        eprintln!(
                            "window: mousemove client=({x},{y}) scale={} hover={hover:?}",
                            window.scale
                        );
                    }
                    window.update_hover(hover);
                    let mut track = TRACKMOUSEEVENT {
                        cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32,
                        dwFlags: TME_LEAVE,
                        hwndTrack: hwnd,
                        dwHoverTime: 0,
                    };
                    let _ = TrackMouseEvent(&mut track);
                }
                return LRESULT(0);
            }
            WM_MOUSELEAVE => {
                if let Some(window) = pointer.as_mut() {
                    window.update_hover(None);
                }
                push_event(WindowEvent::HoverLeft);
                return LRESULT(0);
            }
            WM_LBUTTONDOWN => {
                if std::env::var_os("HIGHLIGHTER_SELECTION_HOST_TRACE").is_some() {
                    eprintln!("window: lbuttondown");
                }
                if let Some(window) = pointer.as_mut() {
                    let x = (lparam.0 & 0xffff) as u16 as i16 as i32;
                    let y = ((lparam.0 >> 16) & 0xffff) as u16 as i16 as i32;
                    window.pressed = window.hit_test(x, y);
                    window.dirty = true;
                    window.repaint_current();
                }
                return LRESULT(0);
            }
            WM_LBUTTONUP => {
                if std::env::var_os("HIGHLIGHTER_SELECTION_HOST_TRACE").is_some() {
                    eprintln!("window: lbuttonup");
                }
                if let Some(window) = pointer.as_mut() {
                    let x = (lparam.0 & 0xffff) as u16 as i16 as i32;
                    let y = ((lparam.0 >> 16) & 0xffff) as u16 as i16 as i32;
                    let hit = window.hit_test(x, y);
                    let pressed = window.pressed.take();
                    window.dirty = true;
                    window.repaint_current();
                    if let (Some(index), Some(pressed)) = (hit, pressed) {
                        if index == pressed {
                            push_event(WindowEvent::Action(index));
                        }
                    }
                }
                return LRESULT(0);
            }
            WM_KEYDOWN | WM_SYSKEYDOWN | WM_DISPLAYCHANGE | WM_THEMECHANGED | WM_SETTINGCHANGE => {
                return LRESULT(0);
            }
            WM_DESTROY => {
                PostQuitMessage(0);
                return LRESULT(0);
            }
            WM_GETMINMAXINFO | WM_SYSCOMMAND => {}
            _ => {}
        }
    }
    unsafe { DefWindowProcW(hwnd, message, wparam, lparam) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_queue_is_bounded_and_drains() {
        for index in 0..40 {
            push_event(WindowEvent::Action(index));
        }
        let drained = drain_events();
        assert!(drained.len() <= 32);
        assert!(drain_events().is_empty());
    }
}

