# HighlighterCaptureHelper

Rust replacement for the Windows screenshot helper that `screenshot-desktop` runs through
`cmd.exe`. See the header of `src/main.rs` for the why and the protocol. This README records the
operational facts a maintainer needs.

## Protocol

```
HighlighterCaptureHelper.exe list
  stdout: DEVICE;top;right;bottom;left;dpiScale   (one line per monitor, same format as
                                                   screenshot-desktop's /list output)
  exit 0; 2 usage; 3 display

HighlighterCaptureHelper.exe capture DEVICE
  stdout: one PNG, no header
  stderr: one diagnostic line on failure
  exit 0; 2 usage; 3 display; 4 capture; 5 encode; 6 output
```

`DEVICE` must match a monitor enumerated by this process in the same run; it is never passed to
a shell and never used as a raw rectangle.

## Build

```powershell
node scripts/build-capture-helper.js        # cargo build --locked --release, then copy to bin/
```

Output: `native/capture-helper/bin/HighlighterCaptureHelper.exe` (gitignored, shipped through
`extraResources` in `package.json`). Only the Rust standard library plus `png` 0.18 are used.

## Consumer

`main/services/native-capture.js` wraps the helper with timeouts and PNG validation, and
`main/domains/capture/index.js` prefers it inside the existing native capture path, falling back
to `screenshot-desktop` and then Electron's `desktopCapturer` when the helper is missing or
fails. `scripts/probe-electron-runtime.js` exercises the helper when
`HIGHLIGHTER_REQUIRE_CAPTURE_RUNTIME=1`.

## Evidence

`docs/performance/2026-12-08-rust-capture-helper.md` and
`node scripts/benchmark-capture-helper.js` hold the measured before/after numbers and the
pixel-equality check against the legacy helper.
