mod presentation;
mod selection;

use serde_json::{json, Value};
use std::{
    io::{self, Write},
    sync::mpsc,
    time::{Duration, Instant},
};
use windows::{
    core::{factory, Interface},
    Foundation::TypedEventHandler,
    Graphics::{
        Capture::*,
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
    },
    Win32::{
        Foundation::{HMODULE, RECT},
        Graphics::{
            Direct3D::D3D_DRIVER_TYPE_HARDWARE,
            Direct3D11::*,
            Dxgi::{Common::*, IDXGIDevice},
        },
        System::WinRT::{
            Direct3D11::*, Graphics::Capture::IGraphicsCaptureItemInterop, RoInitialize,
            RO_INIT_MULTITHREADED,
        },
        UI::{
            HiDpi::{
                GetDpiForWindow, SetThreadDpiAwarenessContext,
                DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
            },
            WindowsAndMessaging::GetForegroundWindow,
        },
    },
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const MAX_WINDOW_FRAME_PIXELS: i64 = 3840 * 2160;
const MAX_WINDOW_FRAME_EDGE: i32 = 4096;

fn emit(output: &mut impl Write, header: Value, bytes: &[u8]) -> io::Result<()> {
    writeln!(output, "{header}")?;
    output.write_all(bytes)?;
    output.flush()
}

struct Readback {
    context: ID3D11DeviceContext,
    texture: ID3D11Texture2D,
    region: D3D11_BOX,
}

impl Readback {
    fn new(
        device: &ID3D11Device,
        context: ID3D11DeviceContext,
        crop: RECT,
        frame: RECT,
    ) -> Result<Self> {
        let region = D3D11_BOX {
            left: (crop.left - frame.left) as u32,
            right: (crop.right - frame.left) as u32,
            top: (crop.top - frame.top) as u32,
            bottom: (crop.bottom - frame.top) as u32,
            front: 0,
            back: 1,
        };
        let desc = D3D11_TEXTURE2D_DESC {
            Width: region.right - region.left,
            Height: region.bottom - region.top,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_STAGING,
            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
            ..Default::default()
        };
        let mut texture = None;
        unsafe {
            device.CreateTexture2D(&desc, None, Some(&mut texture))?;
        }
        Ok(Self {
            context,
            texture: texture.ok_or("staging-texture")?,
            region,
        })
    }

    fn read(&self, frame: &Direct3D11CaptureFrame, rgb: &mut Vec<u8>) -> Result<()> {
        let surface: IDirect3DDxgiInterfaceAccess = frame.Surface()?.cast()?;
        let texture: ID3D11Texture2D = unsafe { surface.GetInterface()? };
        let mut info = D3D11_TEXTURE2D_DESC::default();
        unsafe {
            texture.GetDesc(&mut info);
        }
        let r = &self.region;
        if r.right > info.Width || r.bottom > info.Height {
            return Err("frame-size-mismatch".into());
        }
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe {
            self.context
                .CopySubresourceRegion(&self.texture, 0, 0, 0, 0, &texture, 0, Some(r));
            self.context
                .Map(&self.texture, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
            rgb.clear();
            for y in 0..(r.bottom - r.top) as usize {
                let start = mapped.pData.cast::<u8>().add(y * mapped.RowPitch as usize);
                let row = std::slice::from_raw_parts(start, (r.right - r.left) as usize * 4);
                for pixel in row.chunks_exact(4) {
                    rgb.extend_from_slice(&[pixel[2], pixel[1], pixel[0]]);
                }
            }
            self.context.Unmap(&self.texture, 0);
        }
        Ok(())
    }
}

fn physical_thread() -> Result<()> {
    unsafe {
        if SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)
            .0
            .is_null()
        {
            return Err("dpi-unavailable".into());
        }
    }
    Ok(())
}

fn capture(args: &[String], output: &mut impl Write) -> Result<()> {
    physical_thread()?;
    unsafe {
        RoInitialize(RO_INIT_MULTITHREADED)?;
    }
    let (source, crop, count, interval, identity) = match args {
        [left, top, right, bottom, exclude, frames] => {
            let area = RECT {
                left: left.parse()?,
                top: top.parse()?,
                right: right.parse()?,
                bottom: bottom.parse()?,
            };
            let count: u32 = frames.parse()?;
            if selection::bounds(area)
                .iter()
                .any(|n| n.abs_diff(0) > 131_072)
                || area.left >= area.right
                || area.top >= area.bottom
                || count > 8
            {
                return Err("invalid-arguments".into());
            }
            let (source, crop) = selection::locate(area, exclude.parse()?)?;
            let identity = selection::process_identity(source.pid)?;
            (source, crop, count, 200, identity)
        }
        [mode, rate, binding @ ..] if mode == "bound" || mode == "snapshot" => {
            let binding = selection::Binding::parse(binding)?;
            binding.validate()?;
            let source = selection::source(binding.handle, std::process::id())
                .ok_or("source-unavailable")?;
            let interval = rate.parse::<u64>()?;
            if ![200, 1000].contains(&interval) {
                return Err("invalid-arguments".into());
            }
            let crop = binding.crop(&source, mode == "snapshot")?;
            (
                source,
                crop,
                u32::from(mode == "snapshot"),
                interval,
                binding.identity,
            )
        }
        _ => return Err("invalid-arguments".into()),
    };
    let width = (crop.right - crop.left) as u32;
    let height = (crop.bottom - crop.top) as u32;
    if width > 1920 || height > 1080 {
        return Err("crop-over-budget".into());
    }
    emit(
        output,
        json!({ "type": "source", "title": source.title,
        "hwnd": (source.handle.0 as usize).to_string(), "pid": source.pid, "identity": identity.to_string(),
        "foreground": (unsafe { GetForegroundWindow() }.0 as usize).to_string(),
        "dpi": unsafe { GetDpiForWindow(source.handle) },
        "client": selection::bounds(source.client), "crop": selection::bounds(crop) }),
        &[],
    )?;

    if !GraphicsCaptureSession::IsSupported()? {
        return Err("wgc-unsupported".into());
    }
    let interop = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
    let item: GraphicsCaptureItem = unsafe { interop.CreateForWindow(source.handle)? };
    let size = item.Size()?;
    if size.Width <= 0
        || size.Height <= 0
        || size.Width > MAX_WINDOW_FRAME_EDGE
        || size.Height > MAX_WINDOW_FRAME_EDGE
        || i64::from(size.Width) * i64::from(size.Height) > MAX_WINDOW_FRAME_PIXELS
    {
        return Err("source-over-budget".into());
    }
    if size.Width != source.frame.right - source.frame.left
        || size.Height != source.frame.bottom - source.frame.top
    {
        return Err("frame-geometry-mismatch".into());
    }

    let (mut device, mut context) = (None, None);
    unsafe {
        D3D11CreateDevice(
            None::<&windows::Win32::Graphics::Dxgi::IDXGIAdapter>,
            D3D_DRIVER_TYPE_HARDWARE,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            Some(&mut context),
        )?;
    }
    let device = device.ok_or("d3d-device")?;
    let dxgi: IDXGIDevice = device.cast()?;
    let winrt: IDirect3DDevice = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi)? }.cast()?;
    let readback = Readback::new(&device, context.ok_or("d3d-context")?, crop, source.frame)?;
    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
        &winrt,
        DirectXPixelFormat::B8G8R8A8UIntNormalized,
        2,
        size,
    )?;
    let (notify, ready) = mpsc::sync_channel(1);
    let token = pool.FrameArrived(&TypedEventHandler::new(move |_, _| {
        let _ = notify.try_send(());
        Ok(())
    }))?;
    let session = pool.CreateCaptureSession(&item)?;
    let _ = session.SetIsCursorCaptureEnabled(false);
    session.StartCapture()?;

    let started = Instant::now();
    let mut next_frame = started;
    let mut sequence = 0;
    let mut previous = Vec::new();
    let mut pixels = Vec::with_capacity(width as usize * height as usize * 3);
    while count == 0 || sequence < count {
        selection::allowed(source.handle, source.pid)?;
        let continuous = count == 0;
        let remaining = if continuous && sequence > 0 {
            Duration::from_millis(300)
        } else {
            Duration::from_secs(5).saturating_sub(started.elapsed())
        };
        if remaining.is_zero() || ready.recv_timeout(remaining).is_err() {
            if continuous && sequence > 0 {
                continue;
            }
            return Err(if sequence == 0 {
                "first-frame-timeout"
            } else {
                "frame-change-timeout"
            }
            .into());
        }
        if Instant::now() < next_frame {
            std::thread::sleep(next_frame.saturating_duration_since(Instant::now()));
        }
        let mut current = None;
        // At most two frames can be held in the pool. Keep the newer one for readback.
        for _ in 0..2 {
            let Ok(frame) = pool.TryGetNextFrame() else {
                break;
            };
            current = Some(frame);
        }
        let Some(frame) = current else {
            continue;
        };
        // Keep the configured cadence independent of PNG encoding and stdout backpressure.
        let step = Duration::from_millis(interval);
        next_frame += step;
        if next_frame <= Instant::now() {
            next_frame = Instant::now() + step;
        }
        if frame.ContentSize()? != size {
            return Err("frame-geometry-changed".into());
        }
        readback.read(&frame, &mut pixels)?;
        selection::allowed(source.handle, source.pid)?;
        if pixels == previous {
            continue;
        }
        std::mem::swap(&mut pixels, &mut previous);
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut bytes, width, height);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        encoder.write_header()?.write_image_data(&previous)?;
        sequence += 1;
        emit(
            output,
            json!({ "type": "frame", "sequence": sequence, "width": width, "height": height,
            "bytes": bytes.len(), "elapsedMs": started.elapsed().as_millis() as u64 }),
            &bytes,
        )?;
    }
    session.Close()?;
    pool.RemoveFrameArrived(token)?;
    pool.Close()?;
    Ok(())
}

fn main() -> std::process::ExitCode {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let mut output = io::stdout().lock();
    let result = if args.first().is_some_and(|mode| mode == "present") {
        presentation::run(&args[1..], &mut output)
    } else {
        capture(&args, &mut output)
    };
    match result {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            let _ = emit(
                &mut output,
                json!({ "type": "error", "stage": error.to_string() }),
                &[],
            );
            std::process::ExitCode::FAILURE
        }
    }
}
