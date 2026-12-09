# Result-window probe (Rust + WebView2 feasibility)

This crate exists only to answer one question with numbers: should the 划词
**result window** follow the selection hook, toolbar and AI transport into Rust?

Run:

```powershell
# from the repo root
cargo run --offline --release --manifest-path native/result-window-probe/Cargo.toml -- synthetic
cargo run --offline --release --manifest-path native/result-window-probe/Cargo.toml -- two
cargo run --offline --release --manifest-path native/result-window-probe/Cargo.toml -- action-html
cargo run --offline --release --manifest-path native/result-window-probe/Cargo.toml -- hold
```

- `synthetic`: first WebView2 creation in a fresh process (environment + browser
  process startup) with a synthetic result viewport.
- `two`: two WebViews in one process, i.e. what a warm second window costs.
- `action-html`: the product's real `action/action.html`.
- `hold`: stays alive 20 s so the process tree memory can be measured.

Windows are parked off-screen; nothing flashes over the desktop.

The measured comparison against the current Electron result window is recorded in
[docs/performance/2026-12-09-result-window-feasibility.json](../../docs/performance/2026-12-09-result-window-feasibility.json)
and discussed in
[docs/performance/2026-12-08-selection-toolbar-rust.md](../../docs/performance/2026-12-08-selection-toolbar-rust.md) §8.1.
Short version: a Rust/WebView2 result window is **slower to create cold**
(~390–540 ms first environment vs ~180 ms for the Electron window), heavier in
private bytes, and would still need the whole result-window contract (preload
shim, pin/blur, size persistence, IME, tray restore) re-implemented. It is not
part of the product build; the Electron result window stays.
