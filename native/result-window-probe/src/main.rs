// Feasibility probe: can a Rust process own the 划词 result window with WebView2,
// and what does that window cost to create and to paint?
//
// The answer decides whether the result window should follow the hook/toolbar/AI
// into Rust. Scenarios (one per process; the event loop never returns):
//   cargo run --release -- synthetic   # hidden window, synthetic viewport
//   cargo run --release -- action-html # hidden window, real action/action.html
//   cargo run --release -- two         # two WebViews in one process (warm reuse)
//   cargo run --release -- hold        # hidden window, prints pid, holds 20 s
// Output: one JSON object on stdout. Windows are parked off-screen: this probe
// must never flash over the user's desktop.

use std::time::Instant;

use tao::dpi::{LogicalPosition, LogicalSize};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoop};
use tao::window::{Window, WindowBuilder};
use wry::{WebView, WebViewBuilder};

const SYNTHETIC: &str = r#"<!DOCTYPE html><html><body style="margin:0;background:#191713;color:#f4efe4;font:14px 'Microsoft YaHei UI'">
<div style="height:48px;display:flex;align-items:center;padding:0 14px;border-bottom:1px solid #3a352d">翻译 · 结果</div>
<div style="padding:16px;line-height:1.6" id="body">正在生成…</div>
<script>
  requestAnimationFrame(() => requestAnimationFrame(() => window.ipc.postMessage(JSON.stringify({ type: 'painted', at: performance.timeOrigin + performance.now() }))));
  const chunks = ['Rust 原生', '结果窗', '可行性探针', '：', 'WebView2', ' 承载现有 HTML。'];
  let index = 0;
  const timer = setInterval(() => {
    if (index >= chunks.length) { clearInterval(timer); return; }
    document.getElementById('body').textContent += chunks[index++];
  }, 16);
</script></body></html>"#;

fn action_html_url() -> String {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("action")
        .join("action.html");
    let normalized = path.to_string_lossy().replace('\\', "/");
    format!("file:///{}", normalized.trim_start_matches('/'))
}

fn make_window(event_loop: &EventLoop<()>) -> Window {
    WindowBuilder::new()
        .with_title("result-window-probe")
        .with_inner_size(LogicalSize::new(600.0, 420.0))
        // Park off-screen: the probe must not flash over the user's desktop.
        .with_position(LogicalPosition::new(-4000.0, -4000.0))
        .with_visible(false)
        .build(event_loop)
        .expect("window")
}

fn build_webview(window: &Window, html: Option<&str>, url: Option<String>) -> WebView {
    let mut builder = WebViewBuilder::new().with_devtools(false).with_ipc_handler(|request| {
        let body = request.body();
        if body.contains("painted") {
            println!("{{\"event\":\"painted\",\"body\":{body}}}");
        }
    });
    if let Some(html) = html {
        builder = builder.with_html(html);
    } else if let Some(url) = url {
        builder = builder.with_url(url);
    }
    builder.build(window).expect("webview")
}

fn main() {
    let scenario = std::env::args().nth(1).unwrap_or_else(|| "synthetic".to_string());
    let event_loop = EventLoop::new();
    let window = make_window(&event_loop);

    let created_at = Instant::now();
    let first = build_webview(&window, Some(SYNTHETIC), None);
    let created_ms = created_at.elapsed().as_secs_f64() * 1000.0;
    let pid = std::process::id();

    if scenario == "two" {
        let second_at = Instant::now();
        let second_window = make_window(&event_loop);
        let _second = build_webview(&second_window, Some(SYNTHETIC), None);
        let second_ms = second_at.elapsed().as_secs_f64() * 1000.0;
        println!(
            "{{\"scenario\":\"two\",\"firstCreateMs\":{created_ms:.2},\"secondCreateMs\":{second_ms:.2},\"pid\":{pid}}}"
        );
        std::thread::sleep(std::time::Duration::from_millis(500));
        return;
    }

    if scenario == "hold" {
        println!("{{\"scenario\":\"hold\",\"createMs\":{created_ms:.2},\"pid\":{pid}}}");
        std::thread::sleep(std::time::Duration::from_secs(20));
        return;
    }

    let _keep = first;
    if scenario == "action-html" {
        let created_at = Instant::now();
        let _real = build_webview(&window, None, Some(action_html_url()));
        let real_ms = created_at.elapsed().as_secs_f64() * 1000.0;
        println!("{{\"scenario\":\"action-html\",\"createMs\":{real_ms:.2},\"pid\":{pid}}}");
        std::thread::sleep(std::time::Duration::from_millis(500));
        return;
    }

    println!("{{\"scenario\":\"{scenario}\",\"createMs\":{created_ms:.2},\"pid\":{pid}}}");
    // Let the hidden WebView paint; hidden windows may throttle rAF, so the
    // paint event is reported when/if it arrives rather than blocking the result.
    let deadline = Instant::now() + std::time::Duration::from_secs(5);
    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::WaitUntil(deadline);
        if let Event::WindowEvent { event: WindowEvent::CloseRequested, .. } = event {
            *control_flow = ControlFlow::Exit;
        }
        if Instant::now() >= deadline {
            *control_flow = ControlFlow::Exit;
        }
    });
}
