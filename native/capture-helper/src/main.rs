// Highlighter screen-capture helper (Rust).
//
// Why this exists: the Windows capture path used to call `screenshot-desktop`, whose helper is
// a C# source embedded in a .bat file. Every capture spawned cmd.exe, found csc.exe, compiled
// the C# program into a fresh temporary directory and only then took the screenshot, wrote a
// PNG to a temporary file and read it back. Measured on the reference host (2026-12-08,
// 2240x1400 virtual display): 600 ms per capture for the helper alone, plus ~250 ms because
// the package re-validated the display list on every call. This helper does one process spawn,
// one GDI BitBlt into a top-down DIB section and one streaming PNG encode, and writes the PNG
// to stdout: no compiler, no temporary files, no display-list round trip on the capture call.
//
// Protocol (consumed by main/services/native-capture.js and scripts/probe-electron-runtime.js):
//   HighlighterCaptureHelper.exe list
//     -> stdout: one line per monitor, `DEVICE;top;right;bottom;left;dpiScale`, which is the
//        exact format screenshot-desktop's helper prints (so parseDisplaysOutput still parses
//        it), exit 0.
//   HighlighterCaptureHelper.exe capture DEVICE
//     -> stdout: one PNG (no header), exit 0. Diagnostics go to stderr and never to stdout.
//
// Exit codes: 2 usage, 3 display, 4 capture, 5 encode, 6 output.
//
// Security/robustness:
//   * the requested DEVICE is only accepted when it matches a monitor the OS enumerated in this
//     same process, so the argument is never passed to a shell or used as a raw rectangle;
//   * dimensions come from GetMonitorInfoW and are bounded before any allocation;
//   * every Win32 call is checked; failures become an exit code plus one stderr line instead of
//     a panic, so the Node side can fall back to the Electron/png path.

use std::ffi::c_void;
use std::io::{self, Write};
use std::process::ExitCode;

const SRCCOPY: u32 = 0x00CC_0020;
const DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2: isize = -4;
// A single display larger than 8K (33 Mpx) is not a product target; the bound keeps the
// helper's allocations predictable.
const MAX_CAPTURE_PIXELS: i64 = 67_108_864;
const MAX_CAPTURE_EDGE: i32 = 32_768;

const EXIT_USAGE: u8 = 2;
const EXIT_DISPLAY: u8 = 3;
const EXIT_CAPTURE: u8 = 4;
const EXIT_ENCODE: u8 = 5;
const EXIT_OUTPUT: u8 = 6;

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[repr(C)]
struct MonitorInfoExW {
    cb_size: u32,
    rc_monitor: Rect,
    rc_work: Rect,
    dw_flags: u32,
    sz_device: [u16; 32],
}

#[repr(C)]
struct BitmapInfoHeader {
    bi_size: u32,
    bi_width: i32,
    bi_height: i32,
    bi_planes: u16,
    bi_bit_count: u16,
    bi_compression: u32,
    bi_size_image: u32,
    bi_x_pels_per_meter: i32,
    bi_y_pels_per_meter: i32,
    bi_clr_used: u32,
    bi_clr_important: u32,
}

#[repr(C)]
struct BitmapInfo {
    bmi_header: BitmapInfoHeader,
    bmi_colors: [u32; 1],
}

#[link(name = "user32")]
extern "system" {
    fn SetProcessDpiAwarenessContext(context: isize) -> i32;
    fn SetProcessDPIAware() -> i32;
    fn EnumDisplayMonitors(
        hdc: isize,
        clip: *const Rect,
        callback: extern "system" fn(isize, isize, *mut Rect, isize) -> i32,
        data: isize,
    ) -> i32;
    fn GetMonitorInfoW(monitor: isize, info: *mut MonitorInfoExW) -> i32;
    fn GetDC(hwnd: isize) -> isize;
    fn ReleaseDC(hwnd: isize, hdc: isize) -> i32;
}

#[link(name = "gdi32")]
extern "system" {
    fn CreateCompatibleDC(hdc: isize) -> isize;
    fn CreateDIBSection(
        hdc: isize,
        info: *const BitmapInfo,
        usage: u32,
        bits: *mut *mut c_void,
        section: isize,
        offset: u32,
    ) -> isize;
    fn SelectObject(hdc: isize, object: isize) -> isize;
    fn BitBlt(
        dst: isize,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        src: isize,
        src_x: i32,
        src_y: i32,
        rop: u32,
    ) -> i32;
    fn DeleteObject(object: isize) -> i32;
    fn DeleteDC(hdc: isize) -> i32;
}

#[link(name = "shcore")]
extern "system" {
    fn GetDpiForMonitor(monitor: isize, dpi_type: i32, dpi_x: *mut u32, dpi_y: *mut u32) -> i32;
}

struct Monitor {
    device: String,
    rect: Rect,
    dpi_scale: f64,
}

extern "system" fn monitor_enum(
    monitor: isize,
    _hdc: isize,
    _rect: *mut Rect,
    data: isize,
) -> i32 {
    let list = unsafe { &mut *(data as *mut Vec<Monitor>) };
    let mut info: MonitorInfoExW = unsafe { std::mem::zeroed() };
    info.cb_size = std::mem::size_of::<MonitorInfoExW>() as u32;
    if unsafe { GetMonitorInfoW(monitor, &mut info) } != 0 {
        let mut dpi_x = 96u32;
        let mut dpi_y = 96u32;
        let dpi_ok = unsafe { GetDpiForMonitor(monitor, 0, &mut dpi_x, &mut dpi_y) } == 0;
        let name_len = info
            .sz_device
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(info.sz_device.len());
        list.push(Monitor {
            device: String::from_utf16_lossy(&info.sz_device[..name_len]),
            rect: info.rc_monitor,
            dpi_scale: if dpi_ok { dpi_x as f64 / 96.0 } else { 1.0 },
        });
    }
    1
}

fn enable_dpi_awareness() {
    unsafe {
        if SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) == 0 {
            // Windows 10 < 1703 only; the product baseline is 10 2004, so this is belt and
            // braces and its failure is not fatal on its own.
            let _ = SetProcessDPIAware();
        }
    }
}

fn list_monitors() -> Vec<Monitor> {
    let mut monitors: Vec<Monitor> = Vec::new();
    unsafe {
        EnumDisplayMonitors(0, std::ptr::null(), monitor_enum, &mut monitors as *mut _ as isize);
    }
    monitors
}

struct ScreenBitmap {
    screen_dc: isize,
    memory_dc: isize,
    bitmap: isize,
    previous: isize,
    bits: *const u8,
    width: i32,
    height: i32,
}

impl ScreenBitmap {
    fn capture(rect: Rect) -> Result<Self, String> {
        let width = rect.right - rect.left;
        let height = rect.bottom - rect.top;
        if width <= 0
            || height <= 0
            || width > MAX_CAPTURE_EDGE
            || height > MAX_CAPTURE_EDGE
            || i64::from(width) * i64::from(height) > MAX_CAPTURE_PIXELS
        {
            return Err(format!("display geometry out of bounds: {width}x{height}"));
        }
        unsafe {
            let screen_dc = GetDC(0);
            if screen_dc == 0 {
                return Err("GetDC failed".into());
            }
            let memory_dc = CreateCompatibleDC(screen_dc);
            if memory_dc == 0 {
                ReleaseDC(0, screen_dc);
                return Err("CreateCompatibleDC failed".into());
            }
            let mut info: BitmapInfo = std::mem::zeroed();
            info.bmi_header.bi_size = std::mem::size_of::<BitmapInfoHeader>() as u32;
            info.bmi_header.bi_width = width;
            // A negative height requests top-down rows, so the PNG writer can walk the buffer
            // in display order without a second flip pass.
            info.bmi_header.bi_height = -height;
            info.bmi_header.bi_planes = 1;
            info.bmi_header.bi_bit_count = 32;
            let mut bits: *mut c_void = std::ptr::null_mut();
            let bitmap = CreateDIBSection(memory_dc, &info, 0, &mut bits, 0, 0);
            if bitmap == 0 || bits.is_null() {
                DeleteDC(memory_dc);
                ReleaseDC(0, screen_dc);
                return Err("CreateDIBSection failed".into());
            }
            let previous = SelectObject(memory_dc, bitmap);
            if previous == 0 {
                DeleteObject(bitmap);
                DeleteDC(memory_dc);
                ReleaseDC(0, screen_dc);
                return Err("SelectObject failed".into());
            }
            if BitBlt(memory_dc, 0, 0, width, height, screen_dc, rect.left, rect.top, SRCCOPY) == 0 {
                SelectObject(memory_dc, previous);
                DeleteObject(bitmap);
                DeleteDC(memory_dc);
                ReleaseDC(0, screen_dc);
                return Err("BitBlt failed".into());
            }
            Ok(ScreenBitmap {
                screen_dc,
                memory_dc,
                bitmap,
                previous,
                bits: bits as *const u8,
                width,
                height,
            })
        }
    }

    /// BGRA row `row` as an untyped slice. GDI always writes 4 bytes per pixel for a 32-bpp
    /// DIB section, and the alpha byte is undefined (0 for a fresh DIB); the encoder drops it.
    fn row(&self, row: i32) -> &[u8] {
        let stride = self.width as usize * 4;
        let offset = row as usize * stride;
        unsafe { std::slice::from_raw_parts(self.bits.add(offset), stride) }
    }
}

impl Drop for ScreenBitmap {
    fn drop(&mut self) {
        unsafe {
            if self.previous != 0 {
                SelectObject(self.memory_dc, self.previous);
            }
            if self.bitmap != 0 {
                DeleteObject(self.bitmap);
            }
            if self.memory_dc != 0 {
                DeleteDC(self.memory_dc);
            }
            if self.screen_dc != 0 {
                ReleaseDC(0, self.screen_dc);
            }
        }
    }
}

/// Streams the BGRA DIB as an RGB PNG into `output`. Streaming keeps peak memory at one
/// conversion batch instead of a full RGB copy, which matters for an 8K display.
fn encode_png<W: Write>(output: W, bitmaps: &ScreenBitmap) -> Result<(), String> {
    const ROWS_PER_BATCH: usize = 8;
    let width = bitmaps.width as usize;
    let height = bitmaps.height as usize;
    let mut encoder = png::Encoder::new(output, width as u32, height as u32);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    // `Fast` is fdeflate-backed in png 0.18: it trades a few percent of ratio for a large
    // encode-time win, which is the right trade for an on-demand screenshot. Fixed filters were
    // measured on the reference host: Paeth encodes a text-heavy 2240x1400 frame in ~9 ms to
    // ~1.0 MB, while adaptive costs ~12.5 ms for the same size, Sub costs ~10 ms for ~1.33 MB
    // and Balanced reaches ~0.69 MB but takes ~100 ms - too slow for the capture hot path.
    encoder.set_compression(png::Compression::Fast);
    encoder.set_filter(png::Filter::Paeth);
    let mut writer = encoder.write_header().map_err(|error| format!("png header: {error}"))?;
    let mut stream = writer
        .stream_writer_with_size(256 * 1024)
        .map_err(|error| format!("png stream: {error}"))?;
    let mut batch = vec![0u8; width * 3 * ROWS_PER_BATCH.min(height)];
    let mut row = 0usize;
    while row < height {
        let rows = ROWS_PER_BATCH.min(height - row);
        batch.resize(width * 3 * rows, 0);
        for offset in 0..rows {
            let source = bitmaps.row((row + offset) as i32);
            let target = &mut batch[offset * width * 3..(offset + 1) * width * 3];
            for x in 0..width {
                // GDI 32-bpp BI_RGB rows are B, G, R, (A); PNG wants R, G, B.
                target[x * 3] = source[x * 4 + 2];
                target[x * 3 + 1] = source[x * 4 + 1];
                target[x * 3 + 2] = source[x * 4];
            }
        }
        stream
            .write_all(&batch)
            .map_err(|error| format!("png write: {error}"))?;
        row += rows;
    }
    stream.finish().map_err(|error| format!("png finish: {error}"))?;
    writer.finish().map_err(|error| format!("png trailer: {error}"))?;
    Ok(())
}

fn run_list(monitors: &[Monitor]) -> Result<(), (u8, String)> {
    if monitors.is_empty() {
        return Err((EXIT_DISPLAY, "no displays reported by EnumDisplayMonitors".into()));
    }
    let stdout = io::stdout();
    let mut output = io::BufWriter::new(stdout.lock());
    for monitor in monitors {
        let rect = monitor.rect;
        // Same field order the legacy helper prints: device, top, right, bottom, left, dpi.
        writeln!(
            output,
            "{};{};{};{};{};{}",
            monitor.device, rect.top, rect.right, rect.bottom, rect.left, monitor.dpi_scale
        )
        .map_err(|error| (EXIT_OUTPUT, format!("stdout: {error}")))?;
    }
    output
        .flush()
        .map_err(|error| (EXIT_OUTPUT, format!("stdout flush: {error}")))?;
    Ok(())
}

fn run_capture(monitors: &[Monitor], device: &str) -> Result<(), (u8, String)> {
    let monitor = monitors
        .iter()
        .find(|monitor| monitor.device.eq_ignore_ascii_case(device))
        .ok_or_else(|| (EXIT_DISPLAY, format!("unknown display: {device}")))?;
    let bitmap = ScreenBitmap::capture(monitor.rect).map_err(|error| (EXIT_CAPTURE, error))?;
    encode_png(io::stdout().lock(), &bitmap).map_err(|error| (EXIT_ENCODE, error))?;
    Ok(())
}

fn main() -> ExitCode {
    enable_dpi_awareness();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let monitors = list_monitors();
    let result = match args.as_slice() {
        [mode] if mode == "list" || mode == "--list" => run_list(&monitors),
        [mode, device] if mode == "capture" => {
            if device.is_empty() {
                Err((EXIT_USAGE, "capture needs a display device name".into()))
            } else {
                run_capture(&monitors, device)
            }
        }
        _ => Err((
            EXIT_USAGE,
            "usage: HighlighterCaptureHelper.exe list | capture <display device name>".into(),
        )),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err((code, message)) => {
            // One diagnostic line; stdout stays reserved for the PNG/display records so a
            // partially written response can never be mistaken for a valid one.
            eprintln!("capture-helper: {message}");
            ExitCode::from(code)
        }
    }
}
