'use strict'

// Round 33 QA follow-ups for two low-confidence round-32 observations:
//  * LongCaptureNativeEngine.reset() must invalidate an in-flight frame (generation bump)
//    and reschedule the capture loop from a fresh reference frame;
//  * the native capture canvas must report a too-small new selection when it discards it
//    (selection-cleared) so the capture domain and the WebView mirror stop claiming a
//    selection that no longer exists.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const sharp = require('sharp')

const { readSource } = require('./helpers/source-read')
const { createGuiCommands } = require('../main/services/gui-commands')
const { LongCaptureNativeEngine, cropRgba } = require('../main/services/long-capture-native-engine')
const { createCaptureDomain, CAPTURE_CANVAS_ACTIONS } = require('../main/domains/capture')

const ROOT = path.join(__dirname, '..')
const ENGINE_DISPLAY = { x: 0, y: 0, width: 200, height: 220 }
const ENGINE_SELECTION = { x: 10, y: 20, width: 90, height: 160 }

function solidRgba(value) {
  const { width, height } = ENGINE_DISPLAY
  const rgba = Buffer.alloc(width * height * 4)
  for (let index = 0; index < rgba.length; index += 4) {
    rgba[index] = value
    rgba[index + 1] = value
    rgba[index + 2] = value
    rgba[index + 3] = 255
  }
  return rgba
}

function solidPng(value) {
  return sharp(solidRgba(value), { raw: { width: ENGINE_DISPLAY.width, height: ENGINE_DISPLAY.height, channels: 4 } })
    .png()
    .toBuffer()
}

async function decodePng(buffer) {
  const decoded = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return { data: decoded.data, width: decoded.info.width, height: decoded.info.height }
}

function createScheduler() {
  let id = 0
  const timers = new Map()
  return {
    timers,
    setTimeout: (callback) => { id += 1; timers.set(id, callback); return id },
    clearTimeout: (token) => { timers.delete(token) },
    take: () => {
      const first = timers.entries().next()
      if (first.done) return null
      timers.delete(first.value[0])
      return first.value[1]
    }
  }
}

// ---------------------------------------------------------------------------
// LongCaptureNativeEngine.reset() vs an in-flight frame (deferred capture)
// ---------------------------------------------------------------------------

test('reset supersedes an in-flight native-engine frame and reschedules from the fresh reference', async () => {
  const scheduler = createScheduler()
  const session = {
    strips: [],
    axis: 'vertical',
    addStrip(buffer, metadata) { this.strips.push({ buffer, metadata }); return this.strips.length }
  }
  let call = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const engine = new LongCaptureNativeEngine({
    session,
    displayBounds: ENGINE_DISPLAY,
    selectionBounds: ENGINE_SELECTION,
    getAxis: () => 'vertical',
    captureFrame: async () => {
      call += 1
      return call === 1 ? gate : solidPng(80)
    },
    setTimeout: scheduler.setTimeout,
    clearTimeout: scheduler.clearTimeout,
    now: () => 0
  })

  assert.equal(engine.toggle(), true)
  const generation = engine._generation
  const inFlight = scheduler.take()()
  assert.equal(call, 1, 'the first frame is paused on the deferred capture')

  engine.reset()
  assert.equal(engine._generation, generation + 1, 'reset bumps the generation')
  assert.equal(engine.capturing, true, 'reset keeps a running capture alive')
  assert.equal(scheduler.timers.size, 1, 'reset queues the next frame')

  release(await solidPng(20))
  await inFlight
  assert.equal(session.strips.length, 0, 'the superseded pre-reset frame never adds a strip')

  const next = scheduler.take()
  assert.equal(typeof next, 'function')
  await next()
  assert.equal(call, 2, 'the reset loop requests a fresh frame')
  assert.equal(session.strips.length, 1, 'the post-reset frame seeds exactly one initial strip')
  const stored = await decodePng(session.strips[0].buffer)
  const expected = cropRgba(solidRgba(80), 200, 220, { x: 10, y: 20, width: 90, height: 160 })
  assert.ok(stored.data.equals(expected), 'the strip comes from the post-reset frame')
  assert.equal(engine.confidence, 100)
  assert.equal(engine.getState().status, 'capturing')
})

// ---------------------------------------------------------------------------
// Capture canvas: selection-cleared contract
// ---------------------------------------------------------------------------

const DISPLAY = {
  id: 1,
  scaleFactor: 1.25,
  bounds: { x: -1280, y: 0, width: 2560, height: 1440 },
  workArea: { x: -1280, y: 0, width: 2560, height: 1400 }
}

function createCommands(getCaptureDomain) {
  return createGuiCommands({
    app: { getVersion: () => '1.0.0', getPath: () => ROOT },
    getPaths: () => null,
    getSettings: () => ({}),
    settingsService: {
      getPublicSettings: (value) => value,
      updateSettings: (patch) => ({ patch, settings: patch }),
      resetSettings: () => ({})
    },
    historyService: {},
    windowActions: {},
    functionRouter: {},
    getCaptureDomain
  })
}

function createCanvasHarness() {
  const created = []
  const calls = { open: [], close: 0 }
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
    rootDirectory: ROOT,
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
    getDisplayCapture: async () => ({ imageBuffer: Buffer.from([1]), sourceId: 's', scaleFactor: 1.25 }),
    pinDomain: { bringPinToFront: () => {}, pinFromCapture: () => ({}) },
    createRecordWindow: async () => {},
    createLongCaptureFromSelection: async () => {},
    createRecognitionWindow: () => {},
    persistHistory: () => {},
    saveImageBuffer: async () => '',
    imageDataToBuffer: (value) => (Buffer.isBuffer(value) ? value : Buffer.from(String(value || ''))),
    dataUrlToBuffer: () => Buffer.from([1]),
    bufferToDataUrl: (value) => 'data:image/png;base64,' + Buffer.from(value).toString('base64'),
    performanceMonitor: { record: () => {}, snapshot: () => {} },
    canOpenNativeCaptureToolbar: () => false,
    openNativeCaptureToolbar: () => false,
    closeNativeCaptureToolbar: () => true,
    canOpenNativeCaptureCanvas: () => true,
    openNativeCaptureCanvas: () => { calls.open.push(1); return true },
    closeNativeCaptureCanvas: () => { calls.close += 1; return true }
  })
  return { domain, created, calls }
}

function selectionSent(win) {
  return win._sent.filter((entry) => entry.channel === 'capture:native-canvas-selection')
}

test('selection-cleared drops the canvas selection and tells the WebView mirror to clear too', async () => {
  const h = createCanvasHarness()
  const win = await h.domain.createCaptureWindow({ mode: 'region', imageBuffer: Buffer.from([1]) })
  assert.equal(h.domain.canvasSnapshot().selection, null)

  h.domain.applyCanvasAction({ action: 'selection-changed', selectionBounds: { x: 100, y: 50, width: 400, height: 300 } })
  assert.deepEqual(h.domain.canvasSnapshot().selection, { x: 100, y: 50, width: 400, height: 300 })
  assert.equal(selectionSent(win).length, 1)

  assert.deepEqual(
    h.domain.applyCanvasAction({ action: 'selection-cleared' }),
    { ok: true, action: 'selection-cleared', selection: null }
  )
  assert.equal(h.domain.canvasSnapshot().selection, null)
  const forwarded = selectionSent(win)
  assert.equal(forwarded.length, 2)
  assert.equal(forwarded.at(-1).payload, null, 'the WebView mirror is told to clear its selection')

  // A repeated clear is an idempotent no-op for the state contract.
  assert.deepEqual(
    h.domain.applyCanvasAction({ action: 'selection-cleared' }),
    { ok: true, action: 'selection-cleared', selection: null }
  )
  assert.equal(h.domain.canvasSnapshot().selection, null)
})

test('capture.canvas-action accepts selection-cleared through the gui command layer', async () => {
  assert.ok(CAPTURE_CANVAS_ACTIONS.includes('selection-cleared'))
  const calls = []
  const commands = createCommands(() => ({
    applyCanvasAction: (payload) => { calls.push(payload); return { ok: true, action: payload.action } }
  }))
  assert.deepEqual(
    await commands.invoke('capture.canvas-action', { action: 'selection-cleared' }),
    { ok: true, action: 'selection-cleared' }
  )
  assert.deepEqual(calls, [{ action: 'selection-cleared' }])
})

test('capture.js clears its mirrored selection when the native canvas reports a null selection', () => {
  const source = readSource('capture/capture.js')
  const start = source.indexOf('function applyNativeCanvasSelection(bounds) {')
  assert.ok(start >= 0, 'applyNativeCanvasSelection exists')
  const body = source.slice(start, source.indexOf('\n}', start) + 2)
  assert.match(body, /if \(!nativeCanvasActive\(\)\) return/)
  assert.match(body, /if \(!bounds\) \{/)
  assert.match(body, /selection = null/)
  assert.match(body, /selectState = 'manual'/)
  assert.match(body, /render\(\)/)
  assert.match(body, /syncRegionInputs\(\)/)
})
