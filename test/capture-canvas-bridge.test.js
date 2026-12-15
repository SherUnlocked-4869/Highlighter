'use strict'

// Native capture canvas bridge + opt-in takeover (round 31).
//
// The Rust `--window capture-canvas` host posts selection / annotation actions to
// `capture.canvas-action` and polls `capture.canvas-state`. This file covers the capture
// domain state they mutate, the gui-commands validation, the env-gated takeover (opened
// after capture init with the screenshot buffer), and the lifecycle / fallback rules.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { EventEmitter } = require('node:events')

const { readSource } = require('./helpers/source-read')
const { createGuiCommands } = require('../main/services/gui-commands')
const {
  createCaptureDomain,
  CAPTURE_CANVAS_ACTIONS,
  CAPTURE_CANVAS_ANNOTATION_KINDS,
  CAPTURE_CANVAS_MAX_IMAGE_BYTES,
  nativeCaptureCanvasEnabled,
  nativeCaptureCanvasEligible,
  clampCaptureCanvasSelection,
  normalizeCaptureCanvasAnnotation
} = require('../main/domains/capture')

const root = path.join(__dirname, '..')
const DISPLAY = {
  id: 1,
  scaleFactor: 1.25,
  bounds: { x: -1280, y: 0, width: 2560, height: 1440 },
  workArea: { x: -1280, y: 0, width: 2560, height: 1400 }
}
const CAPTURE_BOUNDS = DISPLAY.bounds
const PNG_DATA_URL = 'data:image/png;base64,' + Buffer.from([1]).toString('base64')
const RECT = { kind: 'rect', points: [[10, 20], [30, 40]], color: '#ff3b30', width: 4 }
const LINE = { kind: 'line', points: [[1, 2], [3, 4]], color: '#1687ff', width: 2 }

function createCommands(getCaptureDomain) {
  return createGuiCommands({
    app: { getVersion: () => '1.0.0', getPath: () => root },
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

function createHarness({
  canvasAllowed = true,
  toolbarAllowed = false,
  openResult = true,
  openThrows = false
} = {}) {
  const created = []
  const calls = { open: [], toolbarOpen: [], close: 0, exits: [] }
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
    canOpenNativeCaptureToolbar: () => toolbarAllowed,
    openNativeCaptureToolbar: (payload, hooks) => {
      calls.toolbarOpen.push(payload)
      return false
    },
    closeNativeCaptureToolbar: () => true,
    canOpenNativeCaptureCanvas: () => canvasAllowed,
    openNativeCaptureCanvas: (payload, hooks) => {
      calls.open.push(payload)
      calls.exits.push(hooks?.onExit || null)
      if (openThrows) throw new Error('canvas open exploded')
      return openResult
    },
    closeNativeCaptureCanvas: () => { calls.close += 1; return true }
  })
  return {
    domain,
    created,
    calls,
    exitCanvas: (index = calls.exits.length - 1) => calls.exits[index] && calls.exits[index]()
  }
}

function makeCapture(h, options = {}) {
  return h.domain.createCaptureWindow({ mode: 'region', imageBuffer: Buffer.from([1]), ...options })
}

function sentInit(win) {
  return win._sent.filter((entry) => entry.channel === 'capture:init').at(-1)
}

test('canvas vocabulary, env gate and eligibility are pure contracts', () => {
  assert.deepEqual([...CAPTURE_CANVAS_ACTIONS], [
    'selection-changed', 'selection-cleared', 'annotation-added', 'annotation-undone', 'annotation-redone', 'annotations-cleared'
  ])
  assert.deepEqual([...CAPTURE_CANVAS_ANNOTATION_KINDS], [
    'rect', 'ellipse', 'arrow', 'line', 'pen', 'highlight', 'text', 'mosaic'
  ])
  assert.equal(nativeCaptureCanvasEnabled({ HIGHLIGHTER_NATIVE_CAPTURE_CANVAS: '1' }), true)
  assert.equal(nativeCaptureCanvasEnabled({ HIGHLIGHTER_NATIVE_CAPTURE_CANVAS: ' 1 ' }), true)
  assert.equal(nativeCaptureCanvasEnabled({ HIGHLIGHTER_NATIVE_CAPTURE_CANVAS: 'true' }), false)
  assert.equal(nativeCaptureCanvasEnabled({}), false)

  assert.equal(nativeCaptureCanvasEligible({ mode: 'region' }), true)
  assert.equal(nativeCaptureCanvasEligible({ mode: 'fullscreen' }), true)
  assert.equal(nativeCaptureCanvasEligible({ mode: 'region', autoAction: 'copy' }), false)
  for (const ineligible of [
    { mode: 'canvas' }, { mode: 'image' }, null,
    { mode: 'region', documentEditor: {} }, { mode: 'region', editPin: true },
    { mode: 'region', pinEditable: {} }, { mode: 'region', imageBounds: {} }
  ]) {
    assert.equal(nativeCaptureCanvasEligible(ineligible), false, JSON.stringify(ineligible))
  }
  assert.ok(CAPTURE_CANVAS_MAX_IMAGE_BYTES > 0)
})

test('clampCaptureCanvasSelection rounds and clamps into the capture bounds', () => {
  const bounds = { x: -1280, y: 0, width: 2560, height: 1440 }
  assert.deepEqual(
    clampCaptureCanvasSelection({ x: 10, y: 20, width: 100, height: 50 }, bounds),
    { x: 10, y: 20, width: 100, height: 50 }
  )
  assert.deepEqual(
    clampCaptureCanvasSelection({ x: -5000, y: 2000, width: 9999, height: 9999 }, bounds),
    { x: -1280, y: 0, width: 2560, height: 1440 }
  )
  assert.deepEqual(
    clampCaptureCanvasSelection({ x: 100.4, y: 10.4, width: 90.6, height: 40.2 }, bounds),
    { x: 100, y: 10, width: 91, height: 40 }
  )
  assert.deepEqual(
    clampCaptureCanvasSelection({ x: 2500, y: 100, width: 100, height: 50 }, bounds),
    { x: 1180, y: 100, width: 100, height: 50 }
  )
  assert.deepEqual(
    clampCaptureCanvasSelection({ x: 10, y: 20, width: 100, height: 50 }),
    { x: 10, y: 20, width: 100, height: 50 }
  )
  for (const invalid of [
    null, {}, { x: 0, y: 0, width: 0, height: 10 }, { x: 0, y: 0, width: 10, height: -1 },
    { x: '0', y: 0, width: 10, height: 10 }, { x: 0, y: 0, width: Number.NaN, height: 10 },
    { x: 0, y: 0, width: 10, height: Number.POSITIVE_INFINITY }, []
  ]) {
    assert.equal(clampCaptureCanvasSelection(invalid, bounds), null, JSON.stringify(invalid))
  }
})

test('normalizeCaptureCanvasAnnotation validates the Rust annotation wire shape', () => {
  assert.deepEqual(
    normalizeCaptureCanvasAnnotation({ kind: 'rect', points: [[10, 20], [30, 40]], color: '#FF3B30', width: 4 }),
    { kind: 'rect', points: [[10, 20], [30, 40]], color: '#ff3b30', width: 4 }
  )
  assert.deepEqual(
    normalizeCaptureCanvasAnnotation({ kind: 'line', points: [{ x: 1, y: 2 }, { x: 3, y: 4 }], color: '#1687ff', width: 2 }),
    { kind: 'line', points: [[1, 2], [3, 4]], color: '#1687ff', width: 2 }
  )
  assert.deepEqual(
    normalizeCaptureCanvasAnnotation({ kind: 'text', points: [[10, 20]], color: '#ff3b30', width: 16, text: 'hello' }),
    { kind: 'text', points: [[10, 20]], color: '#ff3b30', width: 16, text: 'hello' }
  )
  // Extra points on the two-point kinds are dropped, like CanvasAnnotation::parse truncates.
  assert.equal(normalizeCaptureCanvasAnnotation({ ...RECT, points: [[1, 1], [2, 2], [3, 3]] }).points.length, 2)
  // Pen polylines keep every point and are clamped to the source-pixel size when given.
  const pen = normalizeCaptureCanvasAnnotation(
    { kind: 'pen', points: [[99999, -50], [30, 40], [50, 60]], color: '#ff3b30', width: 4 },
    { width: 3200, height: 1800 }
  )
  assert.deepEqual(pen.points, [[3200, 0], [30, 40], [50, 60]])

  for (const invalid of [
    null, {}, { ...RECT, kind: 'blur' }, { ...RECT, points: [] }, { ...RECT, points: [[1, 2]] },
    { ...RECT, points: [[1, 2], [3, Number.NaN]] }, { ...RECT, color: 'red' },
    { ...RECT, width: 0 }, { ...RECT, width: 9999 }, { kind: 'pen', points: [[1, 2]], color: '#ff3b30', width: 4 },
    { kind: 'text', points: [[10, 20]], color: '#ff3b30', width: 16 },
    { kind: 'text', points: [[10, 20]], color: '#ff3b30', width: 16, text: '   ' }
  ]) {
    assert.equal(normalizeCaptureCanvasAnnotation(invalid), null, JSON.stringify(invalid))
  }
})

test('capture.canvas-state returns null without a capture domain and reads the snapshot', async () => {
  const none = createCommands(undefined)
  assert.equal(await none.invoke('capture.canvas-state', {}), null)

  const snapshot = { selection: null, annotations: [], canUndo: false, canRedo: false }
  const commands = createCommands(() => ({ canvasSnapshot: () => snapshot }))
  assert.deepEqual(await commands.invoke('capture.canvas-state', {}), snapshot)
})

test('capture.canvas-action validates the action and payload and routes to the domain', async () => {
  const calls = []
  const commands = createCommands(() => ({
    applyCanvasAction: (payload) => { calls.push(payload); return { ok: true, action: payload.action } }
  }))

  assert.deepEqual(
    await commands.invoke('capture.canvas-action', {
      action: 'selection-changed', selectionBounds: { x: 10, y: 20, width: 100, height: 80 }
    }),
    { ok: true, action: 'selection-changed' }
  )
  assert.deepEqual(
    await commands.invoke('capture.canvas-action', { action: 'annotation-added', annotation: RECT }),
    { ok: true, action: 'annotation-added' }
  )
  assert.deepEqual(
    await commands.invoke('capture.canvas-action', { action: 'annotation-undone' }),
    { ok: true, action: 'annotation-undone' }
  )
  assert.deepEqual(calls.map((call) => call.action), ['selection-changed', 'annotation-added', 'annotation-undone'])
  assert.equal(calls[0].selectionBounds.width, 100)

  await assert.rejects(() => commands.invoke('capture.canvas-action', { action: 'explode' }), /unknown capture canvas action/)
  await assert.rejects(() => commands.invoke('capture.canvas-action', { action: 'selection-changed' }), /selectionBounds/)
  await assert.rejects(
    () => commands.invoke('capture.canvas-action', { action: 'selection-changed', selectionBounds: { x: 0, y: 0, width: 0, height: 9 } }),
    /selectionBounds/
  )
  await assert.rejects(() => commands.invoke('capture.canvas-action', { action: 'annotation-added' }), /annotation/)
  await assert.rejects(
    () => commands.invoke('capture.canvas-action', { action: 'annotation-added', annotation: { kind: 'blur' } }),
    /annotation/
  )
  await assert.rejects(() => commands.invoke('capture.canvas-action', { action: 5 }), /action must be a string/)
  await assert.rejects(() => commands.invoke('capture.canvas-action', 'nope'), /expected an object/)
  assert.equal(calls.length, 3, 'invalid requests never reach the domain')

  const unavailable = createCommands(undefined)
  await assert.rejects(
    () => unavailable.invoke('capture.canvas-action', { action: 'annotation-undone' }),
    /capture domain is unavailable/
  )
})

test('an ordinary screenshot opens the opt-in native canvas with the init image and seeds its state', async () => {
  const h = createHarness()
  assert.equal(h.domain.canvasSnapshot(), null)

  const win = await makeCapture(h)
  assert.equal(h.calls.open.length, 1)
  const payload = h.calls.open[0]
  assert.deepEqual(payload.displayBounds, DISPLAY.bounds)
  assert.deepEqual(payload.captureBounds, CAPTURE_BOUNDS)
  assert.equal(payload.selectionBounds, null)
  assert.equal(payload.scaleFactor, 1.25)
  assert.deepEqual(payload.annotations, [])
  assert.equal(payload.imageBase64, PNG_DATA_URL)

  assert.equal(win._captureInit.nativeCanvas, true)
  assert.equal(win._nativeCaptureCanvas, true)
  assert.deepEqual(h.domain.canvasSnapshot(), {
    selection: null, annotations: [], canUndo: false, canRedo: false
  })

  assert.equal(sentInit(win), undefined)
  const controller = h.domain.createCaptureController()
  controller.ready({ sender: win.webContents })
  assert.equal(sentInit(win).payload.nativeCanvas, true)
})

test('takeover disabled, a failed open or a thrown open leaves the WebView canvas untouched', async () => {
  for (const variant of [{ canvasAllowed: false }, { openResult: false }, { openThrows: true }]) {
    const h = createHarness(variant)
    const win = await makeCapture(h)
    assert.equal(h.calls.open.length, variant.canvasAllowed === false ? 0 : 1)
    assert.equal(win._captureInit.nativeCanvas, false)
    assert.notEqual(win._nativeCaptureCanvas, true)
    assert.equal(h.domain.canvasSnapshot(), null)
    assert.deepEqual(h.domain.applyCanvasAction({ action: 'annotation-undone' }), { ok: false, code: 'no-active-canvas' })
  }
})

test('document editors, pin re-annotation, blank canvas and auto-action captures keep the WebView stage', async () => {
  const ineligible = [
    { mode: 'canvas' },
    { mode: 'image', documentEditor: { documentId: 'd1', sessionId: 's1' } },
    { mode: 'image', editPin: true },
    { mode: 'image', pinEditable: { document: {} } },
    { mode: 'region', imageBounds: { x: 0, y: 0, width: 400, height: 300 } },
    { mode: 'region', autoAction: 'copy' }
  ]
  for (const options of ineligible) {
    const h = createHarness()
    const win = await makeCapture(h, options)
    assert.equal(h.calls.open.length, 0, JSON.stringify(options))
    assert.equal(win._captureInit.nativeCanvas, false)
    assert.equal(h.domain.canvasSnapshot(), null)
  }
  const fullscreen = createHarness()
  const win = await makeCapture(fullscreen, { mode: 'fullscreen' })
  assert.equal(fullscreen.calls.open.length, 1, 'fullscreen screenshots are an ordinary editor')
  assert.equal(win._captureInit.nativeCanvas, true)
})

test('a screenshot over the payload cap skips takeover and keeps the WebView canvas', async () => {
  const h = createHarness()
  const win = await makeCapture(h, { imageBuffer: Buffer.alloc(CAPTURE_CANVAS_MAX_IMAGE_BYTES + 1, 1) })
  assert.equal(h.calls.open.length, 0)
  assert.equal(win._captureInit.nativeCanvas, false)
  assert.equal(h.domain.canvasSnapshot(), null)
})

test('selection-changed is clamped, kept in the snapshot and forwarded in local stage coordinates', async () => {
  const h = createHarness()
  const win = await makeCapture(h)

  assert.deepEqual(
    h.domain.applyCanvasAction({ action: 'selection-changed', selectionBounds: { x: -2000, y: -80, width: 400, height: 300 } }),
    { ok: true, action: 'selection-changed', selection: { x: -1280, y: 0, width: 400, height: 300 } }
  )
  assert.deepEqual(h.domain.canvasSnapshot().selection, { x: -1280, y: 0, width: 400, height: 300 })
  let forwarded = win._sent.filter((entry) => entry.channel === 'capture:native-canvas-selection')
  assert.equal(forwarded.length, 1)
  assert.deepEqual(forwarded[0].payload, { x: 0, y: 0, w: 400, h: 300 })

  h.domain.applyCanvasAction({ action: 'selection-changed', selectionBounds: { x: 100, y: 50, width: 400, height: 300 } })
  forwarded = win._sent.filter((entry) => entry.channel === 'capture:native-canvas-selection')
  assert.deepEqual(forwarded.at(-1).payload, { x: 1380, y: 50, w: 400, h: 300 })

  assert.deepEqual(
    h.domain.applyCanvasAction({ action: 'selection-changed', selectionBounds: { x: 0, y: 0, width: 0, height: 0 } }),
    { ok: false, code: 'invalid-selection' }
  )
  assert.deepEqual(h.domain.canvasSnapshot().selection, { x: 100, y: 50, width: 400, height: 300 })
  assert.equal(win._sent.filter((entry) => entry.channel === 'capture:native-canvas-selection').length, 2)
})

test('annotation actions mirror the Rust undo / redo / clear history', async () => {
  const h = createHarness()
  await makeCapture(h)

  assert.deepEqual(h.domain.applyCanvasAction({ action: 'annotation-undone' }), { ok: false, code: 'nothing-to-undo' })
  assert.deepEqual(h.domain.applyCanvasAction({ action: 'annotation-redone' }), { ok: false, code: 'nothing-to-redo' })
  assert.deepEqual(h.domain.applyCanvasAction({ action: 'annotations-cleared' }), {
    ok: true, action: 'annotations-cleared', annotationCount: 0, canUndo: false, canRedo: false, changed: false
  })
  assert.deepEqual(h.domain.applyCanvasAction({ action: 'explode' }), { ok: false, code: 'unknown-action' })

  const first = h.domain.applyCanvasAction({ action: 'annotation-added', annotation: RECT })
  assert.deepEqual(first, {
    ok: true, action: 'annotation-added', annotationCount: 1, canUndo: true, canRedo: false, annotation: RECT
  })
  assert.equal(h.domain.applyCanvasAction({ action: 'annotation-added', annotation: LINE }).annotationCount, 2)
  assert.deepEqual(h.domain.canvasSnapshot().annotations, [RECT, LINE])

  assert.deepEqual(h.domain.applyCanvasAction({ action: 'annotation-undone' }), {
    ok: true, action: 'annotation-undone', annotationCount: 1, canUndo: true, canRedo: true
  })
  assert.deepEqual(h.domain.canvasSnapshot().annotations, [RECT])
  assert.equal(h.domain.applyCanvasAction({ action: 'annotation-undone' }).annotationCount, 0)
  assert.deepEqual(h.domain.canvasSnapshot(), { selection: null, annotations: [], canUndo: false, canRedo: true })
  assert.deepEqual(h.domain.applyCanvasAction({ action: 'annotation-undone' }), { ok: false, code: 'nothing-to-undo' })

  assert.equal(h.domain.applyCanvasAction({ action: 'annotation-redone' }).annotationCount, 1)
  assert.equal(h.domain.applyCanvasAction({ action: 'annotation-redone' }).annotationCount, 2)
  assert.deepEqual(h.domain.applyCanvasAction({ action: 'annotation-redone' }), { ok: false, code: 'nothing-to-redo' })

  assert.deepEqual(h.domain.applyCanvasAction({ action: 'annotations-cleared' }), {
    ok: true, action: 'annotations-cleared', annotationCount: 0, canUndo: true, canRedo: false, changed: true
  })
  assert.equal(h.domain.applyCanvasAction({ action: 'annotation-undone' }).annotationCount, 2)
  assert.deepEqual(h.domain.canvasSnapshot().annotations, [RECT, LINE])
})

test('invalid annotations and out-of-range points never corrupt the canvas state', async () => {
  const h = createHarness()
  await makeCapture(h)

  assert.deepEqual(
    h.domain.applyCanvasAction({ action: 'annotation-added', annotation: { ...RECT, points: [[1, 2]] } }),
    { ok: false, code: 'invalid-annotation' }
  )
  assert.deepEqual(h.domain.canvasSnapshot(), { selection: null, annotations: [], canUndo: false, canRedo: false })

  // The source pixel space is captureBounds * scaleFactor: 2560x1440 * 1.25 = 3200x1800.
  h.domain.applyCanvasAction({
    action: 'annotation-added',
    annotation: { kind: 'pen', points: [[99999, -50], [30, 40]], color: '#ff3b30', width: 4 }
  })
  assert.deepEqual(h.domain.canvasSnapshot().annotations[0].points, [[3200, 0], [30, 40]])

  const snapshot = h.domain.canvasSnapshot()
  snapshot.annotations[0].points[0][0] = 1
  snapshot.annotations.length = 0
  assert.equal(h.domain.canvasSnapshot().annotations.length, 1, 'the snapshot is a copy')
  assert.equal(h.domain.canvasSnapshot().annotations[0].points[0][0], 3200)
})

test('closing the capture window closes the native canvas and clears the state', async () => {
  const h = createHarness()
  const win = await makeCapture(h)
  assert.equal(h.calls.close, 0)
  win.close()
  assert.equal(h.calls.close, 1)
  assert.equal(win._nativeCaptureCanvas, false)
  assert.equal(h.domain.canvasSnapshot(), null)
  h.exitCanvas()
  assert.equal(win._sent.filter((entry) => entry.channel === 'capture:native-canvas').length, 0)
})

test('an unexpected native canvas exit restores the WebView stage instead of orphaning the capture', async () => {
  const h = createHarness()
  const win = await makeCapture(h)
  h.exitCanvas()
  assert.equal(win.isDestroyed(), false)
  assert.equal(win._captureInit.nativeCanvas, false)
  assert.equal(win._nativeCaptureCanvas, false)
  assert.equal(h.domain.canvasSnapshot(), null)
  assert.deepEqual(
    win._sent.filter((entry) => entry.channel === 'capture:native-canvas').map((entry) => entry.payload),
    [false]
  )
  win.close()
  assert.equal(h.calls.close, 0, 'the canvas is already gone, so no second close is sent')
})

test('a superseded capture does not let a stale canvas action reach the new state', async () => {
  const h = createHarness()
  const first = await makeCapture(h)
  assert.equal(h.domain.applyCanvasAction({ action: 'annotation-added', annotation: RECT }).ok, true)

  const second = await makeCapture(h)
  assert.equal(h.calls.open.length, 2)
  assert.equal(h.calls.close, 1, 'superseding closed the first canvas')
  assert.deepEqual(h.domain.canvasSnapshot(), { selection: null, annotations: [], canUndo: false, canRedo: false })

  h.exitCanvas(0)
  assert.equal(h.domain.canvasSnapshot() !== null, true, 'the stale exit does not clear the new state')
  assert.equal(second._captureInit.nativeCanvas, true)
  assert.equal(first._captureInit.nativeCanvas, false)

  second.close()
  assert.equal(h.calls.close, 2)
  assert.equal(h.domain.canvasSnapshot(), null)
  assert.deepEqual(h.domain.applyCanvasAction({ action: 'annotations-cleared' }), { ok: false, code: 'no-active-canvas' })
})

test('main.js wires the canvas through guiHost behind the env gate', () => {
  const main = readSource('main.js')
  assert.match(main, /const \{ createCaptureDomain, nativeCaptureCanvasEnabled \} = require\('\.\/main\/domains\/capture'\)/)
  assert.match(main, /canOpenNativeCaptureCanvas: \(\) => guiHost\?\.enabled\?\.\(\) === true && nativeCaptureCanvasEnabled\(\)/)
  assert.match(main, /closeNativeCaptureCanvas: \(\) => guiHost\?\.closeWindow\?\.\('capture-canvas'\)/)
  assert.match(main, /openNativeCaptureCanvas: \(payload, hooks\) => guiHost\?\.enabled\?\.\(\) === true &&\s+guiHost\.openWindow\('capture-canvas', payload, \{ onExit: hooks\?\.onExit \}\)\?\.ok === true/)
})

test('capture.js hides the WebView stage under nativeCanvas and applies the forwarded selection', () => {
  const source = readSource('capture/capture.js')
  assert.match(source, /function nativeCanvasActive\(\)/)
  assert.match(source, /document\.body\.classList\.contains\('native-canvas'\)/)
  assert.match(source, /document\.body\.classList\.toggle\('native-canvas', enabled === true\)/)
  assert.match(source, /applyNativeCanvasMode\(data\.nativeCanvas === true\)/)
  assert.match(source, /onNativeCanvasChange\?\.\(\(enabled\) => applyNativeCanvasMode\(enabled === true\)\)/)
  assert.match(source, /function applyNativeCanvasSelection\(bounds\)/)
  assert.match(source, /window\.captureAPI\.onNativeCanvasSelection\?\.\(\(bounds\) => applyNativeCanvasSelection\(bounds\)\)/)
  assert.match(source, /if \(enabled === true\) selectState = 'manual'/)

  const css = readSource('capture/capture.css')
  assert.match(css, /body\.native-canvas #backgroundStage,/)
  for (const id of ['stage', 'sizeBadge', 'tip']) {
    assert.match(css, new RegExp('body\\.native-canvas #' + id + '(?:,|\\s*\\{)'), id)
  }

  const preload = readSource('preload-capture.js')
  assert.match(preload, /onNativeCanvasChange: \(callback\) => \{/)
  assert.match(preload, /ipcRenderer\.on\('capture:native-canvas', handler\)/)
  assert.match(preload, /onNativeCanvasSelection: \(callback\) => \{/)
  assert.match(preload, /ipcRenderer\.on\('capture:native-canvas-selection', handler\)/)
})
