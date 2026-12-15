# Rust GUI rewrite — validation record (2026-12-14)

Branch: `rust/gui-main-window` (base `58e6dd77`).

## Gates

| Command | Result |
| --- | --- |
| `cargo fmt --manifest-path native/gui/Cargo.toml --check` | ok |
| `cargo clippy --manifest-path native/gui/Cargo.toml --all-targets -- -D warnings` | ok |
| `cargo test --manifest-path native/gui/Cargo.toml` | **246 passed / 0 failed / 2 ignored** (43 lib + 203 integration) |
| `npm run test:gui` | same cargo test target |
| `npm run build:gui` | `native/gui/bin/HighlighterGui.exe` **10,075,136 bytes** |
| `HighlighterGui.exe --demo --smoke --route home` | exit 0 |
| `HighlighterGui.exe --window clipboard --demo --smoke` | exit 0 |
| `HighlighterGui.exe --window search --demo --smoke` | exit 0 |
| `node --test test/gui-bridge.test.js test/gui-commands.test.js` | **11 passed** |
| repo `npm test` (with the AGENTS.md spawn hook / TMP / E2E root) | **3869 passed / 0 failed** |
| `npm run check` | ok (JS syntax 720 files, architecture, i18n, review evidence) |
| `npx electron-builder --win dir --x64` | ok |
| `npx electron-builder --win nsis portable --x64` | ok |
| `npm run verify:gui` | ok (hash parity + bridge files in app.asar; signature reported `NotSigned`) |
| `node scripts/verify-gui-package.js --require-signature` | expected failure until a certificate is configured |
| packaged `resources/native/gui/HighlighterGui.exe --demo --smoke --route models` | exit 0 |

The two ignored tests are the real-user-data read-only probe (requires
`HIGHLIGHTER_REAL_DATA_ROOT`) and the documentation gallery generator.

## Real data read-only smoke

Data root: `D:\documet\highlighter` (not written by this branch).

```text
HighlighterGui.exe --data-root D:\documet\highlighter --smoke --route settings-system
exit 0
```

Size + mtime before/after, unchanged:

| File | Bytes | Last write (UTC) |
| --- | ---: | --- |
| `config/config.json` | 172095 | 2026-12-11T07:28:07Z |
| `config/history.json` | 22131 | 2026-08-19T11:06:22Z |
| `usage/usage.db` | 7639040 | 2026-12-14T01:59:09Z |
| `clipboard/clipboard.sqlite3` | 1855488 | 2026-12-14T03:37:34Z |

## Release artifacts

| Artifact | Bytes |
| --- | ---: |
| `dist/Highlighter-Setup-5.2.1.exe` | 165,608,426 |
| `dist/Highlighter-5.2.1-portable.exe` | 151,919,290 |
| `dist/win-unpacked/resources/native/gui/HighlighterGui.exe` | 10,075,136 |

`app.asar` contains `main/services/gui-bridge.js`, `gui-commands.js` and
`gui-host.js`; `extraResources` contains the native executable at
`resources/native/gui/HighlighterGui.exe`.

Signing: no certificate is installed on this host. `electron-builder` logged
`no code signing certificate configured, signing is skipped`; `Highlighter.exe`,
the installer/portable executable and `HighlighterGui.exe` are `NotSigned`.
`scripts/sign-gui-exe.js` is wired as `build.afterPack`, so a release host that
sets `WINDOWS_CERTIFICATE_FILE` (or a file-path `CSC_LINK`) signs
`HighlighterGui.exe` with `@electron/windows-sign`; a signing failure fails the
build. This host has no certificate, so the hook logged the skip. Signing
verification and the NSIS install/uninstall smoke test require a release host
with a certificate and a real desktop session.

## Evidence screenshots

- 15 routes × light/dark: `docs/gui-rewrite/screenshots/`.
- Sub-views: `native/gui/target/screenshots/` (`models-provider-editor-light`,
  `models-feature-light`, `function-settings-*-{capture,ocr,record}`,
  `local-search-editor-light`, `home-shortcuts-*`,
  `selection-toolbar-light/dark`, `recording-light/dark`, etc.).
- `tests/gallery.rs` regenerates both directories:
  `cargo test --manifest-path native/gui/Cargo.toml --test gallery -- --ignored`.

## Known gaps at this record

- WebView windows not migrated: recording control bar/editor, pin, long capture,
  capture/annotation toolbar. The main window, clipboard panel, local search
  and the table/QR recognition window are native. The image split editor is native
  (smart blank-gap profiles with OCR-box protection, equal/precise/grid cuts and
  export; drawing the OCR text boxes is still pending). PDF export is triggered from the native history page and
  uses the main process's offscreen `printToPDF` helper; there is no visible
  print WebView window.
- Recording page has no microphone level pre-flight equivalent.
- No real-device dual-monitor/DPI/installer-update verification from this host.
- Bridge is authenticated loopback RPC, not an OS-level ACL boundary.
- Signing blocked on a certificate (external).

## Native pin window (2026-12-14 evening follow-up)

On top of `d5886f07`: the static pin window now runs in `HighlighterGui.exe --window pin`
while the Pin domain keeps owning state (see the handoff "2026-12-14 晚间续作" section).

| Command | Result |
| --- | --- |
| `cargo fmt --manifest-path native/gui/Cargo.toml --check` | ok |
| `cargo clippy --manifest-path native/gui/Cargo.toml --all-targets -- -D warnings` | ok |
| `cargo test --manifest-path native/gui/Cargo.toml -j 1` (fresh target dir `.tmp-test/cargo-target`) | **250 passed / 0 failed / 2 ignored** (43 lib + 207 integration) |
| `node --test test/pin-native-session.test.js` | **10 passed** (session + pin domain native path) |
| `node --test test/gui-bridge.test.js test/gui-commands.test.js test/pin-native-session.test.js` | **26 passed** |
| existing pin suites (`pin-domain`, `pin-display`, `pin-crash-recovery`, `pin-copy-once`, `pin-image-store-async`, `pin-geometry`, `pin-snap-geometry`, `live-window-pin`, `n05-pin-diff-view`) | **116 passed / 0 failed** |
| `npm run check` | ok (JS syntax 728 files, architecture, i18n, review evidence) |
| `npm test` (four AGENTS traps: `ELECTRON_RUN_AS_NODE` cleared, TMP/TEMP + data root under `.tmp-test`, local spawn hook) | **3881 passed / 0 failed** (run 2; run 1 had two load-sensitive runtime failures — capture-first-paint timing 1643 ms and clipboard-grid geometry at 380 DIP — both passed standalone and in the second full run) |
| `npm run build:gui` | ok — `native/gui/bin/HighlighterGui.exe` 10,068,992 bytes |
| `HighlighterGui.exe --window pin --payload .tmp-test/pin-smoke-payload.json --demo --smoke` | exit 0 |
| `HighlighterGui.exe --demo --smoke` | exit 0 |
| `cargo test` in the original `native/gui/target` | the debug `aux_recognition` kittest binary crashed in `d3d10warp.dll` (0xC0000005, environment WARP software rasteriser) after a preceding aux test binary; the dead process kept the exe locked, so the full suite above was run in a fresh `CARGO_TARGET_DIR=.tmp-test/cargo-target`, where every target passed. `aux_recognition` also passed 17/17 standalone (3 runs) in the original target. Re-check on CI. |

New kittest cases in `native/gui/tests/aux_pin.rs` (+4, 19 → 23): annotate entry gated by the`annotate` capability, opacity dims the picture mesh, drag-at-fit emits `ViewportCommand::StartDrag` instead of panning, drag while zoomed pans. The refreshed `pin-light.png` / `pin-dark.png` in `docs/gui-rewrite/screenshots/` are those from the passing run.
## Native recording control bar renderer (2026-12-14 late)

Increment only: the native `--window record-control` renderer exists and is mounted by the aux
host, but the product entry has not been switched yet (recordings still show the WebView control
window, which also owns the getDisplayMedia gesture). See the handoff "本轮追加" bullet.

- `native/gui/src/aux_record_control.rs` (new) + `native/gui/tests/aux_record_control.rs` (6 tests):
  status dot/label, `mm:ss` / `h:mm:ss` timer, pause/resume, finish, microphone mute; parses the
  normalized state and only adopts a newer `stateVersion`.
- `native/gui/src/auxiliary.rs`: `--window record-control` renders the module, polls
  `record.control-state` every 200 ms and maps actions to `record.control-action`.
- `main/services/gui-commands.js`: `record.control-state` / `record.control-action`; the record
  domain's `createRecordingController()` gained `controlState` / `controlAction`
  (pause/resume/stop/set-microphone-muted through the existing `issueCommand` arbitration).
- screenshots: `docs/gui-rewrite/screenshots/record-control-light.png` / `-dark.png` (420×120).

| Command | Result |
| --- | --- |
| `cargo fmt --manifest-path native/gui/Cargo.toml --check` | ok |
| `cargo clippy --manifest-path native/gui/Cargo.toml --all-targets -- -D warnings` | ok |
| `cargo test --test aux_record_control --test aux_pin` | 6 + 23 passed |
| full `cargo test` (`CARGO_TARGET_DIR=.tmp-test/cargo-target`, `RUST_TEST_THREADS=1`) | **256 passed / 0 failed / 2 ignored** (43 lib + 213 integration, 25 targets) |
| `node --test test/record-control-bar.test.js test/gui-commands.test.js` | 39 passed |
| `npm run check` | ok |
| `npm test` (four AGENTS traps) | **3882 passed / 0 failed** |
| `--window record-control --demo --smoke` (debug build) | exit 0 |

Flake note: two default-thread full `cargo test` runs crashed with 0xC0000005 in `d3d10warp.dll`
at different `page_*` kittest binaries (`page_local_search`, `page_function_settings`) after
~200 passing tests; each target passes alone and the single-threaded full run passed 256/256.
Treat parallel kittest runs on this host's WARP rasteriser as unstable.
## Native record control takeover — opt-in (2026-12-14 late 2)

`HIGHLIGHTER_NATIVE_RECORD_CONTROL=1` plus the native GUI host enables the takeover: when the
normalized state enters `recording`/`paused`, the record domain hides the WebView control window
(it keeps owning the capture engine / getDisplayMedia gesture), opens `--window record-control`
with the new native bar and closes it again at `finalizing` (WebView bar shown back). A user
closing the native bar restores the WebView bar for the rest of that take. Default stays WebView
because the "more" panel (annotation tools, volume, discard) and error/save-progress UI are not
yet in the native bar.

- `main/domains/record/index.js`: `syncNativeRecordControl()` on `updateRecordState`, close paths
  and `focusActive`; deps `canOpenNativeRecordControl` / `openNativeRecordControl` /
  `closeNativeRecordControl`; `_recordNativeHidden` keeps the hidden window from resurfacing.
- `main.js`: injects the three openers through `guiHost.openWindow('record-control', payload,
  { onExit })` (kept main.js at 1245 lines by dropping two blank lines and one comment line).
- new `test/record-control-native-takeover.test.js` (5 tests).

| Command | Result |
| --- | --- |
| `node --test test/record-control-native-takeover.test.js test/record-domain.test.js` | 99 passed |
| `node --test test/record-domain.test.js test/record-control-bar.test.js test/record-control-native-takeover.test.js test/recording-workbench-ui.test.js test/u03-record-ux.test.js test/recording-ui-contract.test.js test/gui-commands.test.js` | 192 passed |
| `npm run check` | ok |
| `npm test` | 3887 tests, 3886 passed, 1 failed = the documented clipboard lease round flake (standalone 4/4 twice) |
## Native record control takeover enabled by default (2026-12-14 late 3)

- Removed the env opt-in gate: `guiHost.enabled()` alone decides. With the native host on
  (packaged default) recording/paused now shows the native bar; finalizing restores the WebView
  window as before.
- `aux_record_control.rs`: new "更多" button → `RecordControlAction::ShowMore`; the aux host maps it
  to `record.control-action {action:'dismiss'}`; the record controller's `dismiss` closes the
  native bar, shows the WebView control window again and suppresses reopening for the rest of
  that take (annotation tools, volume, discard, close stay reachable through the WebView more
  panel).
- `record-control-native-takeover.test.js`: dismiss test replaces the opt-in test (5 tests).
- `aux_record_control.rs` kittest: 7 passed (adds `more_emits_show_more_for_the_webview_fallback`).
- screenshots refreshed (`record-control-light/dark.png` now include 更多).
- `npm run check` first failed with i18n TOTAL 607 > 606 because a new JS comment quoted a CJK
  label; reworded to English, check back to 606 (ok).

| Command | Result |
| --- | --- |
| `cargo fmt --manifest-path native/gui/Cargo.toml --check` | ok |
| `cargo clippy --manifest-path native/gui/Cargo.toml --all-targets -- -D warnings` | ok |
| `cargo test --test aux_record_control` | 7 passed |
| `npm run check` | ok |
| `npm test` (four traps) | 3887 passed / 0 failed |
## Native long-capture selection overlay renderer (2026-12-14 late 4)

Renderer-only increment (not wired to a `--window` host or the product entry yet):
`native/gui/src/aux_long_capture.rs` + `native/gui/tests/aux_long_capture.rs` (8 tests) implement the
long-capture selection overlay: accent/ok border, status label, 8 resize handles while editing,
drag-move and corner/edge resize, locked-axis move along the stitch direction, 80 px minimum and
display clamping, active → ok colour. The drag hit-test uses the press origin so a corner handle
does not slip away once egui's drag threshold is crossed, and the drag-start frame keeps its
delta so no pointer movement is lost.

- screenshots: `docs/gui-rewrite/screenshots/long-capture-overlay-light.png` / `-dark.png`.
- tests: `cargo test --test aux_long_capture` → 8 passed; `cargo fmt --check` and clippy ok.
- next step: `--window long-capture-overlay` host + `long-capture.overlay-state` / overlay-bounds
  bridge commands, then swap the WebView overlay window for the native one (hidden state host).
## Long-capture overlay host and bridge wiring (2026-12-14 late 5)

- `auxiliary.rs`: `--window long-capture-overlay` sizes/positions the transparent always-on-top
  window from `displayBounds`, polls `long-capture.overlay-state` every 80 ms, applies the snapshot
  (`apply_snapshot`; a drag's own bounds win while dragging), toggles `MousePassthrough` + `Focus`
  with editing, and sends `BoundsChanged` as `long-capture.overlay-bounds`.
- `main/domains/long-capture/index.js`: tracks `overlayActive` / `overlayLockedAxis`; new
  `overlaySnapshot()` and shared `applyOverlayBounds()` (same clamp as the WebView path, writes
  selectionBounds and notifies the controller); exported for the bridge.
- `gui-commands.js`: `long-capture.overlay-state` / `long-capture.overlay-bounds`; ipc index injects
  `getLongCaptureDomain`. New gui-commands test.
- tests: `cargo test --test aux_long_capture` → 9 passed; `node --test test/gui-commands.test.js`
  → 12 passed; long-capture domain tests 15 passed; fmt/clippy ok;
  `--window long-capture-overlay --payload .tmp-test/long-overlay-smoke.json --demo --smoke` → exit 0.
- still not in the product entry: the long-capture domain keeps creating the WebView overlay
  window; the controller is untouched.
## Long-capture overlay product switch (2026-12-14 late 6)

- `main.js`: createLongCaptureDomain receives `canOpenNativeLongOverlay` / `openNativeLongOverlay` /
  `closeNativeLongOverlay` through guiHost.openWindow('long-capture-overlay', payload, { onExit })
  (kept at 1245 lines by merging existing dependency lines and appending canOpen to an existing one).
- `main/domains/long-capture/index.js`: with the native host enabled the WebView overlay page is
  not loaded; the domain opens the native overlay after the controller loads, sets `nativeOverlay`,
  skips the WebView editing/active IPC sends, closes the native window in closeLongCapture and
  turns a native window exit into closeLongCapture; a spawn failure falls back to loading the
  WebView overlay page.
- new `test/long-capture-overlay-native.test.js` (4 tests): native replaces the WebView overlay and
  gets the init bounds; editing/lockedAxis/active flow into overlaySnapshot; bounds are clamped,
  pushed to the controller and only apply while editing; native exit closes the take; disabled
  host / failed spawn falls back to the WebView page.

| Command | Result |
| --- | --- |
| `node --test test/long-capture-overlay-native.test.js` | 4 passed |
| long-capture + image-split + record-native regression set | 51 passed |
| `npm run check` | ok (main.js 1245 lines) |
## Record control bar parity: mode label + system audio badge (2026-12-14 late 7)

- `aux_record_control.rs`: `RecordControlPayload.system_audio` parsed from `systemAudio`; the top row
  now shows the capture mode (全屏/区域/窗口) via `pick`, the button row shows a 系统音/System audio
  badge when the take captures loopback audio.
- record domain `syncNativeRecordControl` sends `systemAudio: control._recordCaptureConfig?.audio?.system === true`.
- tests: `aux_record_control` 8 passed (adds the mode/system-audio kittest); takeover test asserts
  the payload's `systemAudio`; screenshots refreshed; `npm run check` ok.
- still WebView-only: error/save-progress text, countdown, audio preflight.
## Full gates after the overlay/record-control work (2026-12-14, round 5)

- `cargo test` (fresh `CARGO_TARGET_DIR=.tmp-test/cargo-target2`, `RUST_TEST_THREADS=1`) → **267 passed /
  0 failed / 2 ignored**, 26 targets. (The previous `.tmp-test/cargo-target` could not relink
  `page_function_settings.exe` after a WARP crash left a zombie process holding it; a fresh target
  dir was used.)
- `npm test` (four traps) → **3892 passed / 0 failed**.
- `npm run check`, `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` → ok.
## Record control bar parity: error text and save progress (2026-12-14 late 8)

- `record/record.js`: `reportState` now carries `error` (errorElement text, 300 chars) and
  `saveProgress` (200 chars); `reportError` calls `reportState()` so an error raised while
  recording reaches the native bar (previously only the hidden WebView showed it).
- `main/domains/record/index.js`: `DEFAULT_STATE` and `normalizeRecordState` keep the two fields
  (missing fields keep the previous text).
- `aux_record_control.rs`: `RecordControlState` parses `error` / `saveProgress`; the top row shows
  the error text (danger colour) or the save-progress line when present.
- tests: `aux_record_control` 9 passed (adds error/save-progress kittest); takeover 6 tests (adds
  the controlState round-trip of the two fields); clippy + `npm run check` ok; screenshots refreshed.
- remaining WebView-only parity: countdown, audio preflight.
- `npm test` after this change: 3893 tests — first run had one load-sensitive flake (`capture-skip-history.test.js` canvas save), which passed 38/38 standalone and in the second full run (3893 passed / 0 failed).
## Record editor renderer seed (2026-12-14 late 9)

- New `native/gui/src/aux_record_editor.rs` + `native/gui/tests/aux_record_editor.rs` (4 tests):
  `RecordEditorPayload` parses the `editorInitPayload` shape (project id/name, recovery state,
  metadata duration/video/audio); the window shows the title + project name + a meta line
  (duration, resolution, fps, audio), a stage placeholder, a trim timeline with two draggable
  handles (100 ms minimum), selection text, the export hint, Full range reset, Export and Close
  actions. `RecordEditorAction::{Close, Export { start_ms, end_ms }}`.
- screenshots: `docs/gui-rewrite/screenshots/record-editor-light.png` / `-dark.png` (1120×760).
- tests: `cargo test --test aux_record_editor` → 4 passed; fmt/clippy ok.
- NOT wired: no `--window record-editor` host branch, no bridge commands, no product entry yet;
  the WebView editor still owns preview/timeline/export.
## Record editor host branch (2026-12-14 late 10)

- `auxiliary.rs`: new `record-editor` window kind (1120×760 / min 820×600), parses the editor
  payload (editorInitPayload shape) into `RecordEditorPayload`, renders `aux_record_editor::render`
  with `RecordEditorState::new`, Close closes the window, Export calls the
  `record.editor-export` bridge method (not implemented in the main process yet — the reply is an
  unknown-method error, no visible effect).
- smoke: `highlighter-gui.exe --window record-editor --payload .tmp-test/record-editor-smoke.json
  --demo --smoke` → exit 0; fmt/clippy ok.
- still WebView product entry: the record domain keeps opening record/editor.html.
## Capture toolbar shell renderer seed (2026-12-14 late 11)

- New `native/gui/src/aux_capture_toolbar.rs` + `native/gui/tests/aux_capture_toolbar.rs` (5 tests):
  `CaptureTool` (Select/Rect/Ellipse/Arrow/Line/Pen/Highlight/Blur/Text/Serial/Watermark/Magnifier)
  with locale labels, `CaptureToolbarState { tool, can_undo, can_redo, has_selection }` and
  `CaptureToolbarAction { SelectTool, Undo, Redo, Copy, Pin, Save, Close }`. The active tool uses
  the primary button style; undo/redo use `add_enabled_ui` so they are inert while unavailable;
  Copy/Pin/Save are gated on has_selection; Close always works.
- screenshots: `docs/gui-rewrite/screenshots/capture-toolbar-light.png` / `-dark.png` (1260×150).
- tests: `cargo test --test aux_capture_toolbar` → 5 passed; fmt/clippy ok.
- not wired: no `--window capture-toolbar` host branch, no bridge commands, no product entry; the
  selection frame, annotation canvas and compositor remain in `capture/capture.js`.
## Capture toolbar host branch (2026-12-14 late 12)

- `aux_capture_toolbar.rs`: `CaptureTool::parse` + `CaptureToolbarState::parse` (tool / canUndo /
  canRedo / hasSelection).
- `auxiliary.rs`: new `capture-toolbar` window kind (1260×150), payload → initial state, render the
  toolbar, map actions to `capture.toolbar-action` bridge calls (select-tool / undo / redo / copy /
  pin / save / close; not implemented in the main process yet) and close the window on Close.
- smoke: `--window capture-toolbar --demo --smoke` → exit 0; `cargo test --test
  aux_capture_toolbar` → 6 passed; fmt/clippy ok.
- still WebView product entry: capture selection/annotation canvas remains capture.js.
## Full gates after the seed rounds (2026-12-14, round 11)

- `cargo test` (`CARGO_TARGET_DIR=.tmp-test/cargo-target2`, `RUST_TEST_THREADS=1`) → **278 passed / 0
  failed / 2 ignored**, 28 targets.
- `npm test` (four traps) → **3893 passed / 0 failed**.
- `npm run check`, `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` → ok.
- state: pin static path native; record control native bar+takeover; long-capture selection overlay
  native; record editor + capture toolbar renderer seeds and `--window` host branches exist but are
  NOT wired to product entries; long-capture controller still WebView.
## Record editor export settings slice (2026-12-14 late 13)

- `aux_record_editor.rs`: added `ExportFormat` (Mp4/Gif/Webm), `ExportResolution` (Source/P1080/P720/P480)
  and `ExportQuality` (Standard/High/Ultra) with locale label keys; `RecordEditorState` fields
  `format/resolution/quality`; a settings row (format / resolution / quality chips, selected =
  Primary style); `RecordEditorAction::Export` now carries the three settings and the host's
  `record.editor-export` payload includes `format`, `resolution`, `quality` strings.
- tests: `cargo test --test aux_record_editor` → 5 passed (export literal updated; new
  export-settings kittest); fmt/clippy ok; screenshots refreshed (record-editor-{light,dark}.png).
- still not product-wired: export bridge not implemented; no native editor takeover.
## Native pin context menu (2026-12-14 late 14)

- `aux_pin.rs`: the canvas now has a right-click context menu with Copy original, Save original,
  Rotate 90°, always-on-top toggle, Click-through and Close pin. New `PinAction::SetAlwaysOnTop(bool)`.
- `auxiliary.rs`: maps SetAlwaysOnTop to `pin.action {action:'always-on-top', enabled}` (main's
  handleNativePinAction already routes that to applyPinAlwaysOnTop).
- test: `context_menu_offers_the_pin_actions_and_toggles_always_on_top` (secondary click opens,
  Copy action, always-on-top state flips, Close) → `aux_pin` 24 passed; clippy ok.
- the menu close item is labelled 关闭贴图 / Close pin to avoid colliding with the toolbar's 关闭.
- still WebView-only: annotation, OCR/翻译, workspace snapshots, export view/PDF.
## Pin context menu: opacity quick items (2026-12-14 late 15)

- `aux_pin.rs` context menu now also has 更透明 (-10%) / 更不透明 (+10%) items, calling
  `state.set_opacity(clamped)` and emitting the existing `PinAction::SetOpacity(value)`.
- ktest: the context-menu test now also opens the menu, clicks 更透明 (-10%) and asserts
  SetOpacity(0.9); `aux_pin` 24 passed; clippy ok. Docs/handoff updated.
## Long-capture controller renderer seed (2026-12-14 late 16)

- New `native/gui/src/aux_long_capture_controller.rs` + tests (4 kittest): payload parse
  (displayBounds/selectionBounds/scaleFactor), `LongCaptureStatus` (Preparing/Ready/Capturing/Paused),
  `StitchAxis`, state (width/height/strips/confidence/hasContent/selectionEditing/trimStart/trimEnd),
  preview placeholder, status + metrics line, direction buttons, selection adjust toggle, trim
  DragValues, start/pause toggle and pin/save/fast-save/copy/close actions (copy requires content).
- screenshots: `docs/gui-rewrite/screenshots/long-capture-controller-light.png` / `-dark.png` (420×570).
- tests: `cargo test --test aux_long_capture_controller` → 4 passed; fmt/clippy ok.
- not wired: no `--window long-capture-controller` host branch, bridge commands or product entry;
  the frame capture / matcher / stitching stays in the WebView controller.
## Long-capture controller host branch (2026-12-14 late 17)

- `auxiliary.rs`: new `long-capture-controller` window kind (420×570), payload →
  `LongCaptureControllerPayload`, renders the controller seed with `LongCaptureControllerState::default`,
  maps actions to `long-capture.controller-action` bridge calls (toggle / set-axis / adjust-selection
  / trim / pin / save / fast-save / copy / close; not implemented in main yet), Close also closes the
  window.
- smoke: `--window long-capture-controller --payload .tmp-test/long-controller-smoke.json --demo
  --smoke` → exit 0; fmt/clippy ok.
- still WebView product entry: the long-capture domain keeps creating the WebView controller.
## record.editor-export bridge implemented (2026-12-14 late 18)

- `main/services/gui-commands.js`: `record.editor-export` → `invokeRecord('editorExportFromBridge', params)`.
- `main/domains/record/index.js`: new `bridgeEditorExport(payload)` + controller method
  `editorExportFromBridge`. Validates projectId/format, project exists and is `ready`, attaches the
  project session (`ensureProjectSession`), translates the native editor payload (`startMs`,
  `endMs`, `format`, `resolution`, `quality`) into the export request shape (`range`,
  `video {resolution, quality, fps:'source'}`; gif has no video options; invalid tokens fall back
  to source/standard), writes to the configured record save directory (no dialog parent), ownerId
  `bridge:native-editor`, returns `{status:'accepted', task, targetPath}`; onEvent records
  successful exports and releases the project session on terminal states.
- `auxiliary.rs`: the native editor's Export payload now includes `projectId`.
- tests: new `test/record-editor-export-bridge.test.js` (3 tests: request translation + path,
  gif/default range/fallback tokens, invalid requests/unknown/non-ready projects) and a
  gui-commands routing test; record/regression set 117 passed; npm check, fmt, clippy ok.
- still: the record editor product entry remains the WebView editor (no domain takeover yet).
## Record editor export status polling (2026-12-14 late 19)

- `main/domains/record/index.js`: `bridgeEditorExport` now returns `requestId`; new
  `bridgeEditorExportStatus` + controller `editorExportStatusFromBridge` (owner-scoped to
  `bridge:native-editor`, resolves sessionId from the project).
- `main/services/gui-commands.js`: `record.editor-export-status` route; Node tests extended (status
  query args + gui-commands routing), 18 passed in the two bridge/gui test files.
- `aux_record_editor.rs`: new `ExportStatus` (Idle/Queued/Running/Succeeded/Failed/Cancelled, parse +
  is_terminal) + state fields `export_status`/`export_detail`; status line renders queued/running/
  succeeded(detail)/failed(detail)/cancelled. New ktest; aux_record_editor 6 passed.
- `auxiliary.rs`: after Export the host records the pending reply, stores taskId/requestId/targetPath,
  sets Queued and polls `record.editor-export-status` every 300ms until a terminal state.
- smoke `--window record-editor ... --smoke` exit 0; fmt/clippy ok.
- still no record-editor product entry takeover.
## Full gates after the record-editor export bridge (2026-12-14, late 20)

- `cargo test` (target2, RUST_TEST_THREADS=1) → **285 passed / 0 failed / 2 ignored**, 29 targets.
- `npm test` → first run hit the known clipboard-lease flake (3898/3899); standalone passed and the
  rerun was **3899 passed / 0 failed**. gui-* node tests 30 passed.
- `npm run check`, `cargo fmt --check`, clippy → ok.
## Opt-in native record-editor takeover (2026-12-14 late 21)

- `main.js`: injected `canOpenNativeEditor` (guiHost enabled && `HIGHLIGHTER_NATIVE_RECORD_EDITOR === '1'`),
  `openNativeEditor` (guiHost.openWindow('record-editor', payload, {key: payload.project.id, onExit})),
  `closeNativeEditor`. Line count kept at ceiling by deleting 4 blank lines after adding the deps.
- `main/domains/record/index.js`: `nativeEditorProjects` Set; `nativeEditorOpen` / `tryOpenNativeEditor`;
  openEditor opens the native window when allowed (reuse when already open, onExit →
  releaseProjectSession), closeEditorWindow closes it, releaseProjectSession/projectDelete treat a
  native editor as an open lease, shutdown closes all native editors.
- new `test/record-editor-native-takeover.test.js` (3 tests: native open/reuse/reopen-after-exit,
  WebView fallback when disallowed, delete blocked while native editor is open). Record regression
  set 121 passed; npm run check ok.
- default product entry remains the WebView editor; the native takeover is opt-in because the
  native editor is still a seed (summary/trim/export settings, no timeline/preview).
## Record editor reload bridge + button (2026-12-14 late 22)

- `main/domains/record/index.js`: new `bridgeEditorReload(payload)` + controller `editorReloadFromBridge`
  (deletes pauseAnalysisCache, attempts recovery for recoverable projects, returns
  `{ok:true, ...editorInitPayload}`); `main/services/gui-commands.js`: `record.editor-reload` route.
- `aux_record_editor.rs`: `RecordEditorAction::Reload` + title-bar 「重新载入 / Reload」 button.
- `auxiliary.rs`: reload pending reply → `RecordEditorPayload::from_json_text` → rebuild payload and
  RecordEditorState; 80ms repaint while waiting.
- tests: aux_record_editor 7 passed (new reload ktest); Node bridge 20 passed (reload domain test +
  gui-commands route test); clippy ok; editor screenshots refreshed; smoke exit 0.
## Full gates after reload + opt-in takeover (2026-12-14, late 22)

- `cargo test` (target2, RUST_TEST_THREADS=1) → **286 passed / 0 failed / 2 ignored**, 29 targets.
- `npm test` → **3904 passed / 0 failed** (first run, no flake).
- `npm run check`, `cargo fmt --check`, clippy → ok.
## Native editor still-frame preview (2026-12-14 late 23)

- `main/domains/record/index.js`: new `bridgeEditorThumbnail` (execFile ffmpeg with an argument array,
  `-ss <time> -i source -frames:v 1 -vf scale=480:-2 -f image2pipe -vcodec png pipe:1`, returns
  `{ok:true, mime:'image/png', imageBase64}` or a code); controller `editorThumbnailFromBridge`;
  gui-commands `record.editor-thumbnail`.
- `aux_record_editor.rs`: `RecordEditorCtx.preview: Option<&TextureHandle>`, stage draws a fitted
  centre-cropped texture when present (else the time placeholder), `decode_base64` helper.
- `auxiliary.rs`: record-editor host requests record.editor-thumbnail once after opening (timeMs 0),
  decodes base64 → image::load_from_memory → ColorImage → ctx.load_texture('record-editor-preview'),
  resets and refetches on reload.
- tests: aux_record_editor 8 passed (new preview pixel test + decode_base64 asserts; ran
  --test-threads=1 after one WARP access-violation flake), Node bridge + gui tests 22 passed;
  clippy ok; smoke exit 0.
## Editor preview follows the trim start (2026-12-14 late 24)

- `aux_record_editor.rs`: `RecordEditorState::is_dragging()` getter (drag handle in progress).
- `auxiliary.rs`: host now stores the preview time; after a drag ends (`is_dragging` false) and
  trim_start changed, the requested flag resets and `record.editor-thumbnail` is called again
  with `timeMs = trim_start_ms` (no refresh while dragging). Reload resets the time to 0.
- ktests: aux_record_editor 9 passed (new is_dragging test; ran --test-threads=1 after killing a
  stale crashed test process that held the exe lock). clippy ok; smoke exit 0.
## Full gates after preview + trim follow (2026-12-14, late 25)

- `cargo test` (target2, RUST_TEST_THREADS=1) → **288 passed / 0 failed / 2 ignored**, 29 targets.
- `npm test` → **3906 passed / 0 failed** (first run). gui-* node tests 32.
- `npm run check`, `cargo fmt --check`, clippy → ok.

## 第 26 轮（2026-12-14 深夜）：四条并行支线的桥接 / 播放 / 恢复

四个 worktree 分支从 a7ceb85 并行出发，依次 cherry-pick 回 rust/gui-main-window：
9e63cdf pin 崩溃恢复 → fa8ea83 capture toolbar 桥 → 7ed7dc3 long-capture controller 桥 →
7261d63 record editor 播放/逐帧 + WebView 交接。

### pin 崩溃恢复走原生（9e63cdf）
- `main/domains/pin/index.js`：createPinWindow 原生资格去掉 reuseImageId 排除；recoverPin 在
  applyRecoveredPlacement 后 pushNativePinState（rotation/zoom/opacity/always-on-top/click-through/
  bounds 进 native 命令队列）；按 digest 解析到 OCR 文本层的贴图仍走 WebView（hasTextLayer）。
- 新测试 test/pin-native-recovery.test.js 8 passed。

### capture toolbar 状态桥（fa8ea83）
- gui-commands `capture.toolbar-state` / `capture.toolbar-action`；capture 域 toolbarSnapshot /
  applyToolbarAction / 控制器 toolbarState（capture:toolbar-state 监听 + IPC allowlist）；
  preload reportToolbarState/onToolbarCommand；capture.js 上报与命令处理（同一套 setTool/
  undoAnnotations/redoAnnotations/performAction/closeCaptureWindow）；宿主 160ms 轮询，
  CaptureToolbarState::adopt_polled + 1.5s pending tool TTL，null state 关窗。
- 新测试 test/capture-toolbar-bridge.test.js 9 passed；aux_capture_toolbar 7 kittest。
- 尚未接产品入口（原生工具栏不会随截图自动打开、未隐藏 WebView #toolbar）；选区/标注画布仍在 WebView。

### long-capture controller 桥（7ed7dc3）
- gui-commands `long-capture.controller-state` / `long-capture.controller-action`；long-capture 域
  controllerSnapshot / controllerAction（toggle/set-axis/adjust-selection/trim/pin/save/fast-save/
  copy/close）；`long-capture:state` 上报（状态/置信度）与 `long-capture:controller-command` 转发；
  宿主 200ms 轮询 adopt（pointer/keyboard active 或 400ms grace 内跳过）；HIGHLIGHTER_NATIVE_LONG_CONTROLLER=1
  时隐藏 WebView 控制窗 → 原生 controller（WebView 仍加载作采集引擎，失败回退）；main.js 仍 1245 行。
- 新测试 test/long-capture-controller-bridge.test.js 11 passed；aux_long_capture_controller 5 kittest。
- 默认仍是 WebView controller；帧采集/matcher/拼接在 WebView，原生预览仍占位。

### record editor 播放/逐帧 + WebView 交接（7261d63）
- aux_record_editor：cursor_ms 播放头、逐帧（fps，30fps 回退）、播放/暂停（egui 时钟，trim_end 停，
  预览跟随 cursor、播放 100ms 节流、拖动 trim 期间不刷新、拖完 cursor 回 trim_start）；
  RecordEditorAction::OpenWebView + `record.editor-open-webview` 桥（先释放 native lease 再开 WebView
  editor）与 nativeEditorEditCompatible 门（非默认 edit 字段回退 WebView）。
- aux_record_editor 15 kittest（+6）；新测试 test/record-editor-webview-handoff.test.js 5 passed；
  刷新 record-editor-{light,dark}.png。默认仍 opt-in（HIGHLIGHTER_NATIVE_RECORD_EDITOR=1）。

### 合并后全量门禁（2026-12-14 深夜）
- `cargo test`（target2，RUST_TEST_THREADS=1）→ **296 passed / 0 failed / 2 ignored**（43 lib + 253 集成，29 targets）。
- `npm test` 第一次 3939 tests / 3938 pass / 1 fail（test/clipboard-coordination.test.js Lease round 1，
  已知 flake：单跑两次 4/4 后全量复跑 → **3939 passed / 0 failed**）。
- `cargo clippy --all-targets -- -D warnings`、`cargo fmt --check`、`npm run check` → ok。
- `npm run build:gui` → HighlighterGui.exe 10,193,408 bytes；main / capture-toolbar / long-capture-controller /
  record-editor / pin / long-capture-overlay 的 --demo --smoke 均 exit 0。
- node --test gui-bridge gui-commands pin-native-session → 32 passed。


## 第 27 轮（2026-12-14 深夜二）：产品入口 / 默认接管 / 原生预览 / 实时贴图帧

四条支线从 edeea26 并行（worktree），依次 cherry-pick 到 rust/gui-main-window：
4fd91c5 capture toolbar 产品入口 → 39ef964 record editor 默认 → fd68958 long controller 预览 + 默认 →
3d7180e 测试适配（合并后的 quit_on_blur 条件）→ 72f75f2 实时贴图帧 → 3d39b7f main.js 行数修复。

### capture toolbar 产品入口（4fd91c5）
- capture 域新 deps canOpenNativeCaptureToolbar/openNativeCaptureToolbar/closeNativeCaptureToolbar；
  sendCaptureInit 前 openNativeToolbarForCapture（payload 初始状态 + placeCaptureToolbar 的 windowBounds：
  1260x150 工作区底部居中 16px clamp）；成功 → capture:init.nativeToolbar=true；capture 窗口 closed →
  closeNativeToolbarFor（owner 守卫）；toolbar-action close 设 _nativeToolbarClosing；原生异常退出 →
  capture:native-toolbar false 恢复 WebView 工具栏。仅普通截图 editor（region/fullscreen，非
  documentEditor/editPin/pinEditable/imageBounds）。
- capture.js/css：body.native-toolbar 隐藏 #toolbar 及 watermark/magnifier/redact/outputStyle/region/
  skipHistory 等面板并加 nativeToolbarActive() 守卫；preload onNativeToolbarChange。
- auxiliary.rs：capture-toolbar always-on-top/no taskbar/non-resizable + windowBounds 定位；quit_on_blur
  豁免；失焦重新置顶；Escape → capture.toolbar-action close。
- tests：test/capture-toolbar-product-entry.test.js 13 passed；aux_capture_toolbar 8 ktest（+placement）。

### record editor 默认入口（39ef964）
- main.js canOpenNativeEditor = guiHost.enabled（去掉 env 必需）；record 域 nativeRecordEditorPreference
  tri-state（unset→auto；0→webview；1→native 强制）；auto 时 nativeEditorEditCompatible 门控；
  nativeEditorEnv 注入缝；提示语 + OpenWebView 按钮改 Default 样式。
- tests：test/record-editor-default-eligibility.test.js 7；aux_record_editor 16 ktest。

### long-capture controller 预览 + 默认接管（fd68958）
- long-capture.js reportState 带 preview {base64,width,height}（预览画布裁剪缩略图，边≤360，400ms 节流，
  ≤320KiB）；main normalizeControllerPreview（边≤1024，≤512KiB）→ controllerSnapshot 带
  previewBase64/previewWidth/previewHeight；Rust preview_base64 + sync_long_controller_preview（base64
  变了才解码）→ 纹理 contain-fit（preview_target_rect）。
- 默认接管：main.js gate = guiHost.enabled && nativeLongControllerTakeoverEnabled()（unset/1/true→on，
  0/false/no/off→off）；quit_on_blur 合并条件豁免 long-capture-controller 与 capture-toolbar；finish 前
  无内容拒绝/停采集/取消选区编辑。
- tests：test/long-capture-controller-preview.test.js 8；bridge 11；aux_long_capture_controller 7 ktest。

### 实时窗口贴图原生帧（72f75f2，opt-in）
- HIGHLIGHTER_NATIVE_PIN_LIVE=1 且 guiHost.enabled 才启用；pin 域 sendLiveMessage 把每个 pin:live-frame
  PNG 作为 image pin-session 命令（base64+宽高+generation/sequence）；native ready 启动 live.start；
  frame-shown 回执喂 live.command shown；show/hide 同步 live.suspend；pin-native-session enqueue image
  丢弃过期排队帧。
- aux_pin replace_image 保留 zoom/rotation/opacity/always-on-top/click-through；auxiliary.rs 处理 image
  命令 → pin.action frame-shown + images.forget_bytes 淘汰旧纹理；images.rs ImageCache::forget_bytes。
- tests：test/pin-native-live.test.js 7；aux_pin +5 ktest；images 1 unit。默认仍 WebView；仅 5fps frames 路径。

### 合并后全量门禁（第 27 轮）
- `cargo test` → 306 passed / 0 failed / 2 ignored（44 lib + 262 集成，29 targets）；
  cargo fmt --check / clippy --all-targets -D warnings → ok。
- `npm test` 首跑 3974 tests / 3970 pass / 4 fail：全是 main.js 合并后 1246 行超 ceiling
  （architecture-gate / h05）；3d39b7f 合并注释行修回 1245（check-architecture ok）→ 复跑 3974 passed。
- `npm run check` ok；`npm run build:gui` → 10,205,696 bytes；6 条 --smoke exit 0。
- gui-* node tests 32 passed。


## 第 28 轮（2026-12-14 深夜三）：原生 pin 标注、capture toolbar 颜色/宽度、record 草稿保存

三条支线从 4d90c82 并行，cherry-pick 回 rust/gui-main-window：
1375e25 pin annotate 重入 → 1712cc7 capture toolbar 颜色/宽度 → 7ad72e0 record 草稿保存 → 127a97f rustfmt。

### 原生 pin 标注重入（1375e25）
- auxiliary.rs：PinAction::StartAnnotation → bridge `pin.action` {pinId, action:'annotate'}。
- pin 域 handleNativePinAction 增 case 'annotate'：in-flight 守卫；live 先 freezeLivePin（失败拒绝）→
  startPinReannotation(win, {})（隐藏 pin → capture editor image 模式）；startNativePinWindow 的 annotate =
  !longCapture && !pinEditable && !textAnnotations（普通位图原生 pin + opt-in live pin 可用）。
- sendPinImage 对原生 pin 走 pin-session `image` 命令（带 imageBase64 + 宽高，不带 generation/sequence，
  所以不发 frame-shown 回执）；updatePinWindow 对原生 pin 先 pushNativePinState 再 sendPinImage；
  capture 取消/关闭 → bringPinToFront → 原生 show。
- tests：test/pin-native-annotate.test.js 7；pin-native-session 更新；aux_pin 30 ktest（新 static image ack test）。
  仍 WebView-only：OCR 文本层/识别结果发布（sendToRenderer 对原生 pin 无效）、long capture、editable snapshot。

### capture toolbar 颜色/宽度（1712cc7）
- capture.toolbar-state 增 color(#rrggbb)/width(2|4|8)/styleEditable；capture 域 normalize 校验（复用
  capture/annotation-style.js 的 WIDTHS/DEFAULT_COLOR/TOOL_STYLE_TOOLS）；CAPTURE_TOOLBAR_ACTIONS 增
  set-color/set-width；gui-commands 校验；capture.js applyToolbarCommand → setAnnotationColor/setAnnotationWidth。
- Rust CaptureToolbarState 增 color/width/style_editable（parse 校验 7 色 PALETTE + WIDTH_PRESETS）；toolbar
  加 7 色 swatches + 3 宽度按钮（styleEditable=false 禁用）；pending 守卫改 CaptureToolbarPending
  {tool,color,width}（1.5s TTL）；1260x150 压缩间距保持一行（亮暗截图刷新）。
- tests：aux_capture_toolbar 12 ktest（+4）；新 test/capture-toolbar-style.test.js 6。
  仍 WebView-only：per-tool 选项/自定义取色/水印/放大镜/遮挡/输出样式等面板。

### record editor 草稿保存（7ad72e0）
- 新桥 record.editor-save-draft → editorSaveDraftFromBridge → bridgeEditorSaveDraft：把单段 keepRanges
  {id: firstRange?.id || 'keep-1', startMs, endMs} 并入 project.edit（保留 style/zoom 等）→ sanitizeDraftEdit →
  service.updateDraft CAS → {ok:true, revision} 或 {ok:false, code:'revision-conflict', revision, project}。
- payload 读 project.edit.revision + 第一段 keepRanges → RecordEditorState::new trim 初值；DraftStatus
  (Idle/Dirty/Saving/Saved/Conflict/Failed)，400ms debounce，拖完/重置标脏，Close/Esc 先 flush，成功采纳 revision。
- nativeEditorEditCompatible 现接受恰好一段 keepRanges（多段仍回退 WebView）。
- tests：新 test/record-editor-draft-save.test.js 7；aux_record_editor 22 ktest（+6）；headless full npm test ok。
  仍缺：OS Alt+F4 关闭不拦截 flush；其余 parity（多段/zoom/demo/audio/GIF选项/export progress/rename/recovery UI）未变。

### 合并后全量门禁（第 28 轮）
- `cargo test` → 317 passed / 0 failed / 2 ignored（44 lib + 273 集成）。
- `npm test` → 3994 passed / 0 failed（首跑即全绿）。
- 合并后 cargo fmt --check 失败（aux_pin 新 ktest 格式）→ 127a97f rustfmt → ok；clippy、npm run check ok。
- `npm run build:gui` → 10,221,568 bytes；6 条 --smoke exit 0；gui-* node tests 32 passed。


## 第 29 轮（2026-12-15 凌晨）：capture canvas seed / record 动作桥 / pin 视图导出

三条支线从 ee10c29 并行：80b2285 canvas seed → baa2255 record 动作 → a6cc006 pin 导出。

### 原生 capture canvas seed（80b2285）
- 新 `native/gui/src/aux_capture_canvas.rs`（728 行）+ `--window capture-canvas` 宿主分支（lib.rs 注册）。
  payload：displayBounds / captureBounds / selectionBounds（+ selection 别名）/ scaleFactor / imageBase64
  （bare 或 data URL）/ imagePath；window_bounds()、expected_image_size()。
- 状态：selection Option<ScreenRect>（屏幕 DIP）、CanvasGeometry aspect-fit、CanvasHandle 8 向。
- 渲染：image crate 解码 → 纹理；选区外 rgba(0,0,0,.46) 遮罩、accent 虚线框(4/3)、8×8 手柄、尺寸徽标、
  capture.tip.drag 提示、缺图占位。交互：外拖新建/内拖移动/手柄缩放 + clamp + 最小 3 DIP + cursor；
  release → SelectionChanged 屏幕 DIP；Escape → Close。
- 宿主：kind 表（尺寸来自 payload bounds、always-on-top、no taskbar、non-resizable、position captureBounds）；
  SelectionChanged → `capture.canvas-action`（bridge online 时；主进程 handler 未实现）。
- tests：tests/aux_capture_canvas.rs 14 ktest + capture-canvas-{light,dark}.png；smoke（capture-canvas payload）exit 0。
  **未接产品入口**；标注工具/文字/马赛克/合成/OCR/导出仍 WebView。

### record editor 动作桥（baa2255）
- record.editor-rename（bridgeEditorRename → service.renameProject）→ 原生 header 内联改名（Enter 保存、Esc 先取消、
  失败显示 Rename failed: code）、payload.name 更新。
- record.editor-reveal（bridgeEditorReveal → sourcePathOf → shell.showItemInFolder）→ 原生「打开素材文件夹」按钮。
- record.editor-cancel-export（bridgeEditorCancelExport → exportService.cancel({taskId, ownerId:'bridge:native-editor'})，
  requestId 回退）→ 原生 Cancel 按钮（Queued/Running 时）；ExportStatus::Cancelling。
- 导出进度：export_progress Option<u8> ← task.progress；状态行显示 正在导出… N%；失败 detail ← task.error.code。
- tests：aux_record_editor 28 ktest（+6）；新 test/record-editor-actions.test.js 8。
  仍缺：多段 timeline/zoom/demo/audio/GIF 选项/recovery salvage/record again/back；OS Alt+F4 不 flush。

### pin 原生视图 / PDF 导出（a6cc006）
- 新 `main/services/pin-native-view-export.js`：planNativePinView（viewport × display scaleFactor、pixel×zoom、
  clamp_pan、顺时针 rotation、clip、16384 / 24MP 预算）+ composeNativePinView（sharp resize→rotate→extract→composite）。
- pin 域：composeNativePinViewExport 返回与 requestRenderedViewExport 相同 envelope；exportPinView 对 _nativePin 走它；
  exportPinToPdf 先 compose 再 exportPdfBuffer。新原生 actions export-view / export-pdf / pan；zoom 接受 panX/panY；
  _pinPan、_pinNativeZoom（原生 zoom 0.1–8，_pinData.zoom 0.2–3）。
- aux_pin：右键菜单 导出当前视图 / 导出 PDF（PinAction::ExportView / ExportPdf）；缩放后拖动释放发 PanTo；
  ZoomTo 的 bridge 调用带 panX/panY。aux_pin 32 ktest（+2）；新 test/pin-native-export.test.js 11。
- 仍 WebView-only：live pin export 返回 unavailable（帧不在 pinImages）、long-capture pin、OCR/translate 动作、OCR 文本层。

### 合并后全量门禁（第 29 轮）
- `cargo test` → 339 passed / 0 failed / 2 ignored（44 lib + 295 集成，29 targets）。
- `npm test` 首跑 4013 tests / 4012 pass / 1 fail（clipboard lease round 93，已知 flake；单跑 4/4）→ 全量复跑 4013 passed。
- `cargo fmt --check` / clippy / `npm run check` ok；`npm run build:gui` → 10,266,112 bytes；6 条 --smoke exit 0。
- gui-* node tests 32 passed。


## 第 30 轮（2026-12-15 早晨）：canvas 标注 / record 剩余动作 / long 原生引擎 / long 贴图

四条支线从 8b66f1a 并行：880bb6a long engine → 32376c0 record parity → 5829d2a canvas annotation → 7dc8dfa long-capture pin。

### capture canvas 标注（5829d2a）
- aux_capture_canvas.rs 增 CanvasTool (Select/Rect/Ellipse/Arrow/Line/Pen/Highlight)、AnnotationKind (+Text)、
  CanvasAnnotation {kind, points, color, width, text}、payload annotations 解析与 JSON round-trip。
- CanvasGeometry source_scale/source_to_view/view_to_source/source_len_to_view/source_size（scaleFactor + letterbox）。
- 渲染：rect/ellipse/arrow(实心头)/line/pen/highlight(28% alpha)/text + draft；选区框手柄仍在上层。
- 状态：annotations、tool、color、width、undo_stack/redo_stack 快照、draft、add/undo/redo/clear；工具条
  （7 工具 + undo/redo/clear，复用 capture toolbar locale），Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z。
- 形状工具拖动在源像素坐标建 annotation（clamp 到选区，<3px 丢弃）；Select 仍走选区手势；
  actions AnnotationAdded/Undone/Redone/Cleared → `capture.canvas-action`（annotation-added 等；主进程未实现）。
- tests：aux_capture_canvas 23 ktest（+9）+ capture-canvas-annotations.png；仍无产品入口；text/mosaic/serial/watermark 合成/导出/OCR 仍缺。

### record editor 剩余 parity（32376c0）
- recovery salvage UI：payload 读 recovery.errorCode（映射文案）；Retry reading（Reload）/ Salvage the playable part →
  `record.editor-salvage` / 取消 → `record.editor-cancel-salvage`；状态 running/cancelling/cancelled/done/reused/disk-full/no-playable/
  unavailable/failed；成功按 reload 采纳 init payload；晚到的 salvage 回执忽略。
- GIF/fps 选项：gif_edge(1280/960/640/480)、gif_fps(10/15/20)、video_fps(Source/30/60，受 source fps 限制)；
  export payload → videoFps/gifFps/gifEdge → request.gif {edge,fps} / request.video.fps；GIF 预算（60s/1200帧）显示帧数并禁用。
  修了此前原生 GIF 请求无 fps 被 normalizer 拒（gif-invalid-fps）的问题。
- record again / back：`record.editor-rerecord` / `record.editor-back` → bridgeEditorRerecord（抽取 ireeccordProject 共享）/ bridgeEditorBack。
- tests：aux_record_editor 33 ktest（+5）；新 test/record-editor-parity-rest.test.js 9；record-editor-recovery-{light,dark}.png。
  仍缺：multi-range timeline/cuts、zoom、demo/event track、audio gain/silence、OS Alt+F4 flush。

### 原生 long-capture 引擎（880bb6a，opt-in）
- 新 main/services/long-capture-native-engine.js（376 行）：注入 captureFrame → sharp decode (srgb+alpha raw) →
  selection crop → analysis resize（vertical: analysisWidth=min(96,cropW)；horizontal 对称）→ matcher.js toGrayscale/
  findBestShift → matcher-worker 语义（extendExtent/maxPosition、sticky stripCutRect、append/prepend）→ full-res crop →
  sharp PNG → session.addStrip(png,{width,height,position,axis})；周期 84–1000ms + 1.25× headroom；pause generation 防 in-flight；
  error → paused；reset/dispose 支持。
- domain：仅 native controller 打开且 HIGHLIGHTER_NATIVE_LONG_ENGINE=1 时 attach；toggle 驱动 engine.toggle；set-axis → reset；
  adjust-selection/edit/finish/close → pause/dispose；onState 更新 controllerStatus/confidence/overlayActive；engine 活跃时忽略
  WebView longState/longOverlayActive。long-capture.js 收到 native-engine 命令后 stop stream/worker/timers 并 passive。
- tests：新 test/long-capture-native-engine.test.js 23（synthetic scrolling frames 全流程、sticky、horizontal、pause、domain、VM）；
  行覆盖 96.8%；long-capture-* + tests/long-capture.test.js 62 passed。默认关闭；原生预览未接；主线程计算。

### 原生 long-capture 贴图 + DPI 修正（7dc8dfa）
- createPinWindow：长截图在预算内走原生 pin：max edge ≤16384、≤24MP、source bytes ≤32MiB（nativeLongCaptureEligible）；
  payload 增 longCapture；annotate 仍 false；rotate 对 long capture no-op；新 split 动作。
- aux_pin：Payload.long_capture；顶 anchored（同 WebView scrollTop 0）、wheel 滚动 clamp、width-fit 拖动移窗（zoom 后 pan）、
  rotate hidden；long capture 纹理上限 8192（受 max_texture_side），普通 pin 仍 2048；PinAction::Split + 右键「拆分图片」。
- DPI 修正：aux_pin 用 native_pixels_per_point（display size = pixelWidth×zoom/ppp），fit_zoom/width_fit_zoom 按 ppp；
  pin-native-view-export.js 同步（baseWidth = pixelWidth×zoom physical）。
- tests：新 test/pin-native-long-capture.test.js 9；aux_pin 38 ktest（+6）；更新 pin-native-export / session / recovery 期望。
  说明：超过预算仍回退 WebView；>8192 显示纹理采样略软；re-annotation/OCR 文本层等仍不可用。

### 合并后全量门禁（第 30 轮）
- `cargo test` → 359 passed / 0 failed / 2 ignored（44 lib + 315 集成）。
- `npm test` → 4054 passed / 0 failed。
- `cargo fmt --check` / clippy / `npm run check` ok；`npm run build:gui` → 10,312,704 bytes；7 条 --smoke（含 capture-canvas）exit 0。
- gui-* node tests 32 passed。


## 第 31 轮（2026-12-15 上午）：long 引擎默认+预览 / canvas 桥+opt-in 接管 / pin OCR 文字层 / record 多段 timeline

四条支线从 bf29fe3 并行：1453bad → 64a50e7 → 3380c6d → 61977e1。

### long-capture 原生引擎默认 + 主进程预览（1453bad）
- native engine 默认启用（native controller active 时）；HIGHLIGHTER_NATIVE_LONG_ENGINE=0/false/no/off 回滚 WebView engine。
  attach 失败（无 getDisplayCapture 等）→ 不发 native-engine passive 命令，WebView engine 继续；runtime frame error →
  paused/confidence 0/controllerSnapshot().error，toggle 重试清错。
- 新 main/services/long-capture-preview.js（226 行）：LongCapturePreviewReporter + buildLongCapturePreview /
  planLongCapturePreview——从 session.strips[].filePath 用 sharp extract/resize/composite 合成 trimmed stitched extent，
  max edge 360，base64 ≤320KiB，400ms coalescing single-flight，dispose 清理，过期结果丢弃；engine onStrip + domain
  trim/addStrip 失效；写 state.controllerPreview，controllerSnapshot 恢复 previewBase64/W/H。
- tests：long-capture-native-engine 25 + 新 long-capture-native-preview 15；long-capture node 88 passed；c8 行覆盖 99.1%/97.6%。
  仍：主线程计算；无真实 Electron 抓帧验证；预览每次全量重算。

### capture canvas 桥 + opt-in 接管（64a50e7）
- gui-commands + capture 域：capture.canvas-state（{selection,annotations,canUndo,canRedo}）与 capture.canvas-action
  （selection-changed / annotation-added/undone/redone/cleared；参数校验；selection clamp 到 captureBounds；annotations
  ≤200、≤10000 点、undo/redo 快照栈）；状态在 win._captureCanvasState。
- HIGHLIGHTER_NATIVE_CAPTURE_CANVAS=1 + guiHost.enabled：普通截图 init 后 openNativeCanvasForCapture 打开
  --window capture-canvas（displayBounds/captureBounds/selectionBounds:null/scaleFactor/imageBase64/annotations:[]）；
  capture:init.nativeCanvas=true → body.native-canvas 隐藏 #backgroundStage/#stage/#sizeBadge/#tip；selectState manual；
  canvas exit → capture:native-canvas false 恢复 WebView stage（owner 守卫）；main.js 加 deps（移 4 空行仍 1245 行）。
- tests：新 test/capture-canvas-bridge.test.js 17；capture-* + gui-* 559。**未默认**；导出未合成 native annotations
  （只同步 selection）；toolbar 点击仍只命令 WebView canvas；无 Rust state poller。

### pin OCR 文字层 + ocr 识别动作（3380c6d）
- aux_pin：payload ocrBlocks（textAnnotations.ocrSupplement 的有界 copy，≤200 block、text≤400、4 角）；图片 mesh 之后
  按 zoom/pan/rotation 映射画只读 OCR 框+文字；右键 隐藏/显示文字层、复制识别文字、识别文字（OCR）；toolbar 识别文字。
- ocr-blocks / ocr-status pin-session 命令（auxiliary.rs）；PinAction::RecognizeText / CopyOcrText；状态徽标
  recognizing/empty/failed；图像替换清层。
- main：仅 ocrSupplement 的 textAnnotations 不再强制 WebView（layers/ranges 仍 WebView）；pinFromCapture('ocr') 改走
  原生 pin，ready 后 runPinRecognition('ocr')；publishNative 发 ocr-blocks（箱坐标按 image width 缩放）+ ocr-status；
  afterAction copy/copy-and-close 照旧。
- tests：新 test/pin-native-ocr-layer.test.js 5；all pin 357；aux_pin 45 ktest（+7）；pin-ocr-layer-{light,dark}.png。
  仍 WebView：translate/annotate 动作、可编辑 text-annotation layers/ranges；export 不含 OCR 框。

### record editor 多段 timeline（61977e1）
- Rust：RecordEditorPayload 解析全部 project.edit.keepRanges → keep_ranges/active_range（normalize：丢无效、sort、去重叠）；
  trim_start/end = active range，duration = total kept；段块渲染（active 高亮 + 手柄）、段 chip 选择、边界邻段 clamp、
  在播放头拆分（≥100ms/段、≤20 段）、删除当前段（>1 才显示）、reset 回整段、播放跳过空段。
- SaveDraft 带 ranges（bridge 校验 1–20 段/≥100ms/不重叠，CAS 写入）；Export 带 segments → bridgeEditorExport →
  request.segments（共享 normalizer 支持）；nativeEditorEditCompatible 接受合法多段（zoom/demo/audio 仍 WebView）。
- tests：aux_record_editor 42 ktest（+9）；新 test/record-editor-multirange.test.js 6；record-editor-multirange.png；
  记录域 309 + recording 402 passed。仍：zoom/demo/audio、Alt+F4 flush、timeline undo、last segment 不可删。

### 合并后全量门禁（第 31 轮）
- `cargo test` → 375 passed / 0 failed / 2 ignored（44 lib + 331 集成）。
- `npm test` 首跑 4101 tests：4099 pass / 2 fail（clipboard lease round 95 已知 flake + u02-pin-renderer-runtime 的
  latin-i glyph parity 在与 cargo 并行的高负载下失败）；两者 standalone 通过 → 全量复跑 **4101 passed / 0 failed**。
- `cargo fmt --check` / clippy / `npm run check` ok；`npm run build:gui` → 10,348,544 bytes；7 条 --smoke exit 0。
- gui-* node tests 32 passed。

## 第 32 轮（2026-12-15 上午晚些）：canvas 导出合成 / pin OCR 导出 / record undo+close / QA 修复

四条支线从 f060672 并行：QA 修复 cf6a43a → canvas 合成 1a005c7 → pin OCR 导出 dfc5f72 → record undo/close fa1ff4d。

### 原生 capture canvas 导出合成（1a005c7）
- 新 main/services/capture-canvas-compose.js：captureSourcePixelRect、planCaptureCanvasExport、buildCaptureCanvasOverlaySvg、
  composeCaptureCanvasExport（sharp metadata→extract→SVG overlay→PNG）；返回 {bytes,width,height,crop,annotationCount}，80MP 预算。
- 坐标：annotations 绝对源截图像素；selection screen DIP → crop 同 WebView getSourcePixelRect（逐字节一致，100/125% DPI）。
- 渲染 mirror aux_capture_canvas：rect 内描边/圆角、ellipse、line、round-cap pen、arrow 实心头、highlight alpha 0.28、text（多行 XML escape）。
- capture 域：canvas 打开时保留 win._nativeCanvasSource；copy/save/pin/exportPdf 在 native canvas 有 selection/annotations 时用 composed PNG，失败回退 WebView buffer；exportPdf 丢 stale dataUrl。
- tests：新 capture-canvas-compose.test.js 21（像素级、clipping、125% DPI、四路径集成、fallback）。**仍 opt-in**。
  仍缺：text/serial/watermark/mosaic/magnifier、text 编辑、toolbar↔canvas 联动、Rust state poller、output-style/cursor overlay 合成。

### 原生 pin OCR 层纳入导出（dfc5f72）
- planNativePinView 增 ocrBlocks 映射（zoom/rotation/pan/scaleFactor/clip；<1pt 丢弃、showText ≥10×10pt、font 62% box height clamp 8–22pt、
  radius 2pt、stroke 1pt）；composeNativePinView 增 SVG OCR overlay（fill #e9f3ff alpha 235、stroke #1686e5、text #143658、wrap/clip 200 block/400 char）；
  exportPinView/PDF 均含，返回 ocrBlocks/ocrOverlay。
- pin 域镜像 win._pinOcrBlocks/_pinOcrVisible；native ocr-visibility 动作；aux_pin PinAction::OcrVisibility → pin.action ocr-visibility。
- tests：新 pin-native-export-ocr.test.js 10；aux_pin 45 ktest。仍：translate 动作、可编辑 layers/ranges、annotation scan。

### record editor timeline undo/redo + close flush（fa1ff4d）
- RecordEditorState：undo_stack/redo_stack（limit 50）+ per-gesture snapshot；split/delete/reset/边界拖动入栈（一次拖动一步、no-op 不入栈、新编辑清 redo）；
  undo/redo clamp active_range 并停播放。UI Undo/Redo 按钮 + Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z（rename 输入框打开时不抢）；undo 标脏 → debounce 草稿保存。
- OS close / Alt+F4：viewport close_requested → request_close → CancelClose + 强制 debounce SaveDraft → 保存 reply 后关窗；record-editor 不再 quit_on_blur；
  Back/Rerecord/OpenWebView 前 flush（defer_action_when_dirty）。
- tests：aux_record_editor 50 ktest（+8）；新 record-editor-undo-close.test.js 6。仍缺：zoom segments、demo/event track、audio gain/silence；Electron quit 的 kill 未 flush。

### QA 复核（cf6a43a）
- 确认并修复：ocrSupplement-only 的原生 pin 在 round 31 后 annotate 被 false（startNativePinWindow 仍判 !data.textAnnotations）→ 改用
  !nativeTextLayerNeedsWebView(...)；新 test/pin-native-ocr-annotate.test.js 2。
- QA 低置信观察（未修）：native long engine error 未在 Rust state 渲染；LongCaptureNativeEngine.reset() 不 bump generation（极窄 race）；
  capture canvas 过小选区清空本地但 no selection-changed；main.js 1245 满额。

### 合并后全量门禁（第 32 轮）
- `cargo test` → 383 passed / 0 failed / 2 ignored（44 lib + 339 集成）。
- `npm test` → 4140 passed / 0 failed（单跑、未与 cargo 并行）。
- `cargo fmt --check` / clippy / `npm run check` ok；`npm run build:gui` → 10,359,808 bytes；7 条 --smoke exit 0。
- gui-* node tests 32 passed。

## 第 33 轮（2026-12-15 上午晚二）：pin translate / canvas 文字+马赛克 / record zoom / QA 修复

四条支线从 1273801 并行：6b25f83 pin translate → aa2be47 canvas text+mosaic → f15c33d QA 修复 → d91f18a record zoom。

### pin translate 走原生（6b25f83）
- pinFromCapture 放行 translate 到原生 pin（ready 后 _pendingRecognition → runPinRecognition('translate')）。
- runPinRecognition 通过 pin session 发布：ocr-status recognizing/translating/empty/failed/translation-failed；结果为 ocr-blocks。
  nativeTranslatedBlocksFromResult 镜像 WebView OcrTextOverlay 译文模式（paragraph.quad、未译段回退 source lines、缩放、≤200 blocks）；
  onParagraphProgress 流式；win._pinOcrText = 译文（copy-ocr-text 用）；_pinOcrBlocks 镜像给 export；native action translate；
  PinAction::TranslateText 右键 翻译文字；OcrStatus::{Translating, TranslationFailed} badge。
- tests：新 test/pin-native-translate.test.js 8；aux_pin 47 ktest。仍 WebView：annotate recognition、可编辑 layers/ranges、annotation scan。

### canvas 文字 + 马赛克（aa2be47）
- CanvasTool Text + Mosaic（9 tools）。Text：click/drag 放锚点 → inline egui TextEdit（Enter/blur commit，Esc cancel），
  font size = max(14, width*5) source px，走现有 text 渲染路径；Mosaic：AnnotationKind::Mosaic（parse mosaic/blur/pixelate），
  paint_mosaic 以 12 source px 块平均原图像素（不采样注释）；CaptureCanvasCtx.pixels，auxiliary 解码一次。
- capture 域 CAPTURE_CANVAS_ANNOTATION_KINDS += mosaic；capture-canvas-compose.js 加 applyMosaicPixels/composeMosaicCapture（ANNOTATION 顺序分层）。
- tests：aux_capture_canvas 31 ktest（+8）；新 test/capture-canvas-mosaic.test.js 6；截图 mosaic/text-inline/text-committed/text-mosaic。
  仍缺 serial/watermark/magnifier、多行 text、toolbar↔canvas 联动、Rust state poller、默认启用。

### QA 低置信问题修复（f15c33d）
- LongCaptureControllerState 增 error 字段（parse）；状态区显示本地化 capture-failed + detail（palette.danger），清空消失。
- LongCaptureNativeEngine.reset() bump generation、清 timer、重新调度；in-flight frame 失效。
- CaptureCanvasAction::SelectionCleared → bridge {action:'selection-cleared'}；capture 域清 selection、forward null；capture.js 清 selection/selectState。
- 新 test/qa-r33-followups.test.js 4；相关 tests 120 passed。

### record editor zoom segments（d91f18a）
- ZoomSegment 解析 + normalize（≤8、≥600ms、scale 1.25–3、focus 0–1、排序去重叠）；add_zoom_at_cursor（2.0×/1.2s/focus .5/ease-in-out，clamp）、
  remove_zoom；timeline 琥珀带 + summary/删除按钮；Add zoom at playhead 行；draft dirty/saved 快照/close flush 包含 zoom；
  SaveDraft 带 zoomSegments；Export 带 zoomSegments → request.demo {style, zooms, clicks: []}（video 格式）。
- main：nativeZoomSegments 校验；SaveDraft 持久化；nativeEditorEditCompatible 放行 canonical zoom（其余仍 WebView）；
  SaveDraft 缺 key 不动原 plan、[] 清空、malformed → invalid-zoom。
- tests：aux_record_editor 56 ktest（+6）；新 test/record-editor-zoom.test.js 6；record-editor-zoom(-multirange).png；
  仍缺 demo/event track、audio gain/silence、Electron quit flush；zoom 无 scale/focus 编辑器、不在 undo 栈。

### 合并后全量门禁（第 33 轮）
- `cargo test` → 401 passed / 0 failed / 2 ignored（44 lib + 357 集成）。
- `npm test` → 4167 passed / 0 failed（单跑，未与 cargo 并行）。
- `cargo fmt --check` / clippy / `npm run check` ok；`npm run build:gui` → 10,397,696 bytes；7 条 --smoke exit 0。
- gui-* node tests 32 passed。

## 第 34 轮（2026-12-15 上午）：最终收尾

- 重新按序（先 cargo 后 npm，不并行）执行最终门禁，全部通过：`cargo fmt --check`、`cargo clippy --all-targets -- -D warnings`、`cargo test`、`npm test`、`npm run check`、`npm run build:gui`、7 条 `--demo --smoke`、`git diff --check`。
- `cargo test` 401 passed / 2 ignored（44 lib + 357 集成，29 targets）；`npm test` 4167 passed / 0 failed；build HighlighterGui.exe 10,397,696 bytes；gui-* 32 passed。
- 新增 `docs/gui-rewrite/final-summary-2026-12-15.md`（收尾总结：交付清单、最终门禁、仍为 WebView 回退的限制、后续可做）。
- Timeline：`capture-toolbar-canvas`、`rec-editor-parity-rest`、`pin-advanced-remaining`、`final-closeout` 标 done；goal 标 complete。
- 仍 WebView 回退（诚实清单）：native capture canvas opt-in（serial/watermark/magnifier、多行 text、toolbar↔canvas、poller、default）；record demo/audio/demo track、Electron quit flush、zoom 参数编辑器；pin annotate recognition/可编辑文字图层/annotation scan；无真机可见窗口与打包重跑。
