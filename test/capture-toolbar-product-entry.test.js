'use strict'

// Native capture toolbar product entry (round 27).
//
// The round-26 bridge gave the Rust `--window capture-toolbar` shell its state polling
// and action path. This file covers the product entry added on top: an ordinary
// screenshot editor opens the native strip (with placement + initial state) and hides
// the in-page strip through capture:init.nativeToolbar; closing the capture window
// closes the native window; a disabled host / failed open leaves the WebView strip
// untouched; an unexpected native exit restores the WebView strip.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { EventEmitter } = require('node:events')

const { readSource } = require('./helpers/source-read')
const {
  createCaptureDomain,
  placeCaptureToolbar,
  nativeCaptureToolbarEligible,
  CAPTURE_TOOLBAR_WIDTH,
  CAPTURE_TOOLBAR_HEIGHT
} = require('../main/domains/capture')

const root = path.join(__dirname, '..')
const DISPLAY = {
  id: 1,
  scaleFactor: 1,
  bounds: { x: 0, y: 0, width: 2560, height: 1440 },
  workArea: { x: 0, y: 0, width: 2560, height: 1400 }
}

function createHarness({
  nativeAllowed = true,
  openResult = true,
  openThrows = false
} = {}) {
  const created = []
  const calls = { open: [], close: [], exit: null }
  const domain = createCaptureDomain({
    app: { isPackaged: false },
    spawn: () => ({
      stdout: { setEncoding: () => {}, on: () => {} },
      stderr: { setEncoding: () => {}, on: () => {} },
      once: () => {},
      stdin: { write: () => {}, end: () => {} },
      kill: () => {}
    }),
    fs: { existsSync: () => false },
    path,
    screen: {
      getDisplayMatching: () => DISPLAY,
      getDisplayNearestPoint: () => DISPLAY,
      getCursorScreenPoint: () => ({ x: 10, y: 10 }),
      dipToScreenRect: (_display, bounds) => bounds
    },
    BrowserWindow: { fromWebContents: (sender) => sender?.__window || created[created.length - 1] || null },
    nativeImage: { createFromBuffer: () => ({}) },
    clipboard: { writeImage: () => {} },
    dialog: { showErrorBox: () => {} },
    performance: { now: () => 0 },
    rootDirectory: root,
    isWin: false,
    createLocalWindow: () => {
      const win = Object.assign(new EventEmitter(), {
        isDestroyed: () => win._closed === true,
        setAlwaysOnTop: () => {},
        setPosition: () => {},
        setBounds: () => {},
        setResizable: () => {},
        setOpacity: () => {},
        showInactive: () => {},
        focus: () => {},
        close: () => {
          if (win._closed) return
          win.emit('close')
          win._closed = true
          win.emit('closed')
        },
        loadFile: () => Promise.resolve(),
        getContentBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
        getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
        _sent: []
      })
      win.webContents = {
        __window: win,
        isDestroyed: () => false,
        send: (channel, payload) => win._sent.push({ channel, payload })
      }
      created.push(win)
      return win
    },
    getSettings: () => ({ screenshot: {} }),
    log: () => {},
    assertGameModeDisabled: () => {},
    getDisplayCapture: async () => ({ imageBuffer: Buffer.from([1]), sourceId: 's', scaleFactor: 1 }),
    pinDomain: { bringPinToFront: () => {}, pinFromCapture: () => ({}) },
    createRecordWindow: async () => {},
    createLongCaptureFromSelection: async () => {},
    createRecognitionWindow: () => {},
    persistHistory: () => {},
    saveImageBuffer: async () => '',
    imageDataToBuffer: (value) => (Buffer.isBuffer(value) ? value : Buffer.from(String(value || ''))),
    dataUrlToBuffer: () => Buffer.from([1]),
    bufferToDataUrl: () => 'data:image/png;base64,AA==',
    performanceMonitor: { record: () => {}, snapshot: () => {} },
    canOpenNativeCaptureToolbar: () => nativeAllowed,
    openNativeCaptureToolbar: (payload, hooks) => {
      calls.open.push(payload)
      calls.exit = hooks?.onExit || null
      if (openThrows) throw new Error('open exploded')
      return openResult
    },
    closeNativeCaptureToolbar: () => { calls.close.push(true); return true }
  })
  return { domain, created, calls, exitNative: () => calls.exit && calls.exit() }
}

async function makeCapture(harness, options = {}) {
  return harness.domain.createCaptureWindow({
    mode: 'region',
    imageBuffer: Buffer.from([1]),
    ...options
  })
}

function sentInit(win) {
  return win._sent.filter((entry) => entry.channel === 'capture:init').at(-1)
}

function sentFallbacks(win) {
  return win._sent.filter((entry) => entry.channel === 'capture:native-toolbar')
}

test('a standard capture opens the native toolbar with initial state and placement and flags capture:init', async () => {
  const h = createHarness()
  const win = await makeCapture(h)
  assert.equal(h.calls.open.length, 1, 'one native toolbar window opens for the capture')
  assert.deepEqual(h.calls.open[0], {
    tool: 'select',
    canUndo: false,
    canRedo: false,
    hasSelection: true,
    color: '#ff3b30',
    width: 4,
    styleEditable: false,
    windowBounds: { x: 650, y: 1234, width: 1260, height: 150 }
  })
  assert.equal(win._captureInit.nativeToolbar, true)
  assert.equal(win._nativeCaptureToolbar, true)

  // capture:init is sent on capture:ready and carries the flag the renderer needs to
  // add the body class hiding its in-page toolbar.
  assert.equal(sentInit(win), undefined)
  const controller = h.domain.createCaptureController()
  controller.ready({ sender: win.webContents })
  const init = sentInit(win)
  assert.ok(init, 'capture:init was sent after capture:ready')
  assert.equal(init.payload.nativeToolbar, true)
  assert.equal(sentFallbacks(win).length, 0, 'a successful open never restores the WebView toolbar')
})

test('closing the capture window closes the native toolbar (any capture close path)', async () => {
  const h = createHarness()
  const win = await makeCapture(h)
  assert.equal(h.calls.close.length, 0)
  win.close()
  assert.equal(h.calls.close.length, 1)
  assert.equal(win._nativeCaptureToolbar, false)
  // The auxiliary exit event arrives after the window's own close: it must not restore
  // the in-page strip (the capture no longer exists and nothing is left orphaned).
  h.exitNative()
  assert.equal(sentFallbacks(win).length, 0)
})

test('a superseded capture does not close the new capture window toolbar', async () => {
  const h = createHarness()
  const first = await makeCapture(h)
  const second = await makeCapture(h)
  assert.equal(h.calls.open.length, 2)
  h.exitNative()
  assert.equal(h.calls.close.length, 1, 'only the first capture closed its native toolbar')
  assert.equal(second.isDestroyed(), false)
})

test('host disabled leaves the WebView toolbar untouched (no native window)', async () => {
  const h = createHarness({ nativeAllowed: false })
  const win = await makeCapture(h)
  assert.equal(h.calls.open.length, 0)
  assert.notEqual(win._captureInit.nativeToolbar, true)
  const controller = h.domain.createCaptureController()
  controller.ready({ sender: win.webContents })
  assert.equal(sentInit(win).payload.nativeToolbar, false)
  assert.equal(h.calls.close.length, 0)
})

test('an open failure or a thrown open falls back to the WebView toolbar', async () => {
  for (const variant of [{ openResult: false }, { openThrows: true }]) {
    const h = createHarness(variant)
    const win = await makeCapture(h)
    assert.equal(h.calls.open.length, 1)
    assert.equal(win._captureInit.nativeToolbar, false)
    assert.notEqual(win._nativeCaptureToolbar, true)
    const controller = h.domain.createCaptureController()
    controller.ready({ sender: win.webContents })
    assert.equal(sentInit(win).payload.nativeToolbar, false)
  }
})

test('an unexpected native toolbar exit restores the WebView toolbar instead of orphaning the editor', async () => {
  const h = createHarness()
  const win = await makeCapture(h)
  h.exitNative()
  assert.equal(win.isDestroyed(), false, 'the capture stays open')
  assert.equal(win._captureInit.nativeToolbar, false)
  assert.deepEqual(sentFallbacks(win), [{ channel: 'capture:native-toolbar', payload: false }])
  // The strip is already gone: the later window close has no native window to close.
  win.close()
  assert.equal(h.calls.close.length, 0)
})

test('the native close action goes through capture:toolbar-command and suppresses the fallback', async () => {
  const h = createHarness()
  const win = await makeCapture(h)
  win._sent.length = 0
  assert.equal(h.domain.applyToolbarAction({ action: 'close' }).ok, true)
  assert.deepEqual(win._sent, [{ channel: 'capture:toolbar-command', payload: { action: 'close' } }])
  h.exitNative()
  assert.equal(sentFallbacks(win).length, 0, 'a requested close is not an unexpected exit')
})

test('document editor, pin re-annotation and canvas windows keep the WebView toolbar', async () => {
  const ineligible = [
    { mode: 'canvas' },
    { mode: 'image', documentEditor: { documentId: 'd1', sessionId: 's1' } },
    { mode: 'image', editPin: true },
    { mode: 'image', pinEditable: { document: {} } },
    { mode: 'region', imageBounds: { x: 0, y: 0, width: 400, height: 300 } }
  ]
  for (const options of ineligible) {
    const h = createHarness()
    const win = await makeCapture(h, options)
    assert.equal(h.calls.open.length, 0, JSON.stringify(options))
    assert.notEqual(win._captureInit.nativeToolbar, true)
  }
  const fullscreen = createHarness()
  await makeCapture(fullscreen, { mode: 'fullscreen' })
  assert.equal(fullscreen.calls.open.length, 1, 'fullscreen screenshots are an ordinary editor')
})

test('nativeCaptureToolbarEligible only allows the ordinary screenshot editor', () => {
  assert.equal(nativeCaptureToolbarEligible({ mode: 'region' }), true)
  assert.equal(nativeCaptureToolbarEligible({ mode: 'fullscreen' }), true)
  assert.equal(nativeCaptureToolbarEligible({ mode: 'canvas' }), false)
  assert.equal(nativeCaptureToolbarEligible({ mode: 'image' }), false)
  assert.equal(nativeCaptureToolbarEligible({ mode: 'region', documentEditor: {} }), false)
  assert.equal(nativeCaptureToolbarEligible({ mode: 'region', editPin: true }), false)
  assert.equal(nativeCaptureToolbarEligible({ mode: 'region', pinEditable: {} }), false)
  assert.equal(nativeCaptureToolbarEligible({ mode: 'region', imageBounds: {} }), false)
  assert.equal(nativeCaptureToolbarEligible(null), false)
})

test('placeCaptureToolbar puts the strip bottom-centre inside the work area and clamps it', () => {
  assert.equal(CAPTURE_TOOLBAR_WIDTH, 1260)
  assert.equal(CAPTURE_TOOLBAR_HEIGHT, 150)
  assert.deepEqual(
    placeCaptureToolbar(DISPLAY.bounds, DISPLAY.workArea),
    { x: 650, y: 1234, width: 1260, height: 150 }
  )
  // A small capture bounds clamps the strip to its left/top edge instead of off-screen.
  assert.deepEqual(
    placeCaptureToolbar({ x: 100, y: 50, width: 1000, height: 700 }, { x: 100, y: 50, width: 1000, height: 650 }),
    { x: 100, y: 534, width: 1260, height: 150 }
  )
  // A monitor to the left of the primary has negative DIP coordinates.
  assert.deepEqual(
    placeCaptureToolbar({ x: -1920, y: 0, width: 1920, height: 1080 }, { x: -1920, y: 0, width: 1920, height: 1040 }),
    { x: -1590, y: 874, width: 1260, height: 150 }
  )
  // No work area (test hosts): fall back to the capture bounds.
  assert.deepEqual(
    placeCaptureToolbar({ x: 0, y: 0, width: 800, height: 600 }, null),
    { x: 0, y: 434, width: 1260, height: 150 }
  )
})

test('main.js wires the native capture toolbar through guiHost', () => {
  const main = readSource('main.js')
  assert.match(main, /canOpenNativeCaptureToolbar: \(\) => guiHost\?\.enabled\?\.\(\) === true/)
  assert.match(main, /closeNativeCaptureToolbar: \(\) => guiHost\?\.closeWindow\?\.\('capture-toolbar'\)/)
  assert.match(main, /openNativeCaptureToolbar: \(payload, hooks\) => guiHost\?\.enabled\?\.\(\) === true &&\s+guiHost\.openWindow\('capture-toolbar', payload, \{ onExit: hooks\?\.onExit \}\)\?\.ok === true/)
})

test('capture.js applies nativeToolbar and hides the in-page strip and option panels', () => {
  const source = readSource('capture/capture.js')
  assert.match(source, /function nativeToolbarActive\(\)/)
  assert.match(source, /document\.body\.classList\.contains\('native-toolbar'\)/)
  assert.match(source, /document\.body\.classList\.toggle\('native-toolbar', enabled === true\)/)
  assert.match(source, /applyNativeToolbarMode\(data\.nativeToolbar === true\)/)
  assert.match(source, /onNativeToolbarChange\?\.\(\(enabled\) => applyNativeToolbarMode\(enabled === true\)\)/)
  assert.match(source, /currentTool === 'watermark'[^\n]*!nativeToolbarActive\(\)/)
  assert.match(source, /function magnifierPanelVisible\(\) \{\n  if \(nativeToolbarActive\(\)\) return false/)
  assert.match(source, /function redactPanelVisible\(\) \{\n  if \(nativeToolbarActive\(\)\) return false/)
  assert.match(source, /selectState !== 'auto' && !toolbar\.classList\.contains\('hidden'\) && !nativeToolbarActive\(\)/)
  assert.match(source, /!selecting && !dragging && !resizing && !nativeToolbarActive\(\)/)
  assert.match(source, /selectState !== 'auto' && !documentEditor && !nativeToolbarActive\(\)/)
  const css = readSource('capture/capture.css')
  assert.match(css, /body\.native-toolbar #toolbar,/)
  for (const id of ['watermarkPanel', 'magnifierPanel', 'redactPanel', 'outputStylePanel', 'regionPanel', 'regionToggle', 'skipHistoryToggle', 'skipHistoryHint']) {
    assert.match(css, new RegExp('body\\.native-toolbar #' + id + '(?:,|\\s*\\{)'), id)
  }
  const preload = readSource('preload-capture.js')
  assert.match(preload, /onNativeToolbarChange: \(callback\) => \{/)
  assert.match(preload, /ipcRenderer\.on\('capture:native-toolbar', handler\)/)
})

test('the capture-toolbar host is positioned, always-on-top, taskbar-less and does not quit on blur', () => {
  const auxiliary = readSource('native/gui/src/auxiliary.rs')
  assert.match(auxiliary, /let capture_toolbar_bounds: Option<\[f32; 4\]> = if kind == "capture-toolbar"/)
  assert.match(auxiliary, /aux_capture_toolbar::window_bounds\(&value\)/)
  assert.match(auxiliary, /if kind == "capture-toolbar" \{[\s\S]{0,500}\.with_window_level\(egui::WindowLevel::AlwaysOnTop\)[\s\S]{0,200}\.with_taskbar\(false\)[\s\S]{0,200}\.with_resizable\(false\)/)
  assert.match(auxiliary, /if let Some\(\[x, y, width, height\]\) = capture_toolbar_bounds \{[\s\S]{0,200}\.with_position\(\[x, y\]\)/)
  assert.match(auxiliary, /let quit_on_blur = [^;]*kind != "capture-toolbar"[^;]*kind != "long-capture-controller";/)
  assert.match(auxiliary, /self\.kind == "capture-toolbar" && self\.was_focused && !focused/)
  assert.match(auxiliary, /self\.kind == "capture-toolbar"[\s\S]{0,200}key_pressed\(egui::Key::Escape\)[\s\S]{0,200}capture\.toolbar-action/)
})
