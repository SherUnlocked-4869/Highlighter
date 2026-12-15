'use strict'

// Round 32: native capture-canvas export composition.
//
// The native canvas keeps its annotations in screen-domain state in SOURCE pixels, while
// the WebView capture page only ever received the selection. These tests pin the
// coordinate conversion (selection DIP -> source-pixel crop, same math as the WebView's
// getSourcePixelRect), the SVG painter for every native annotation kind, and the capture
// domain wiring that substitutes the composed PNG for the WebView-supplied imageBuffer on
// copy / save / pin / export-pdf.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const sharp = require('sharp')

const { getSourcePixelRect } = require('../capture/selection-utils')
const {
  captureSourcePixelRect,
  planCaptureCanvasExport,
  buildCaptureCanvasOverlaySvg,
  composeCaptureCanvasExport,
  HIGHLIGHT_ALPHA,
  MAX_COMPOSE_PIXELS
} = require('../main/services/capture-canvas-compose')
const { createCaptureDomain } = require('../main/domains/capture')
const { readPngSize } = require('../main/services/capture-geometry')

const WHITE = { r: 255, g: 255, b: 255 }

function isRed(r, g, b) { return r > 190 && g < 120 && b < 120 }
function isBlue(r, g, b) { return b > 180 && r < 120 }
function isDark(r, g, b) { return r < 100 && g < 100 && b < 100 }

async function solidPng(width, height, background = WHITE) {
  return sharp({ create: { width, height, channels: 3, background } }).png().toBuffer()
}

async function decodePng(buffer) {
  const { data, info } = await sharp(buffer).raw().toBuffer({ resolveWithObject: true })
  const channels = info.channels
  return {
    width: info.width,
    height: info.height,
    pixel(x, y) {
      const index = (y * info.width + x) * channels
      return [data[index], data[index + 1], data[index + 2]]
    },
    count(predicate) {
      let count = 0
      for (let index = 0; index < data.length; index += channels) {
        if (predicate(data[index], data[index + 1], data[index + 2])) count += 1
      }
      return count
    },
    // Any pixel inside the (2r+1)^2 window that satisfies the predicate.
    hasNear(x, y, predicate, radius = 2) {
      for (let dy = -radius; dy <= radius; dy += 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
          const px = x + dx
          const py = y + dy
          if (px < 0 || py < 0 || px >= info.width || py >= info.height) continue
          const index = (py * info.width + px) * channels
          if (predicate(data[index], data[index + 1], data[index + 2])) return true
        }
      }
      return false
    }
  }
}

// 140x120 white screenshot; selection is (10,10)-(110,100) in capture DIP == source pixels.
const COMPOSE_OPTIONS = {
  captureBounds: { x: 0, y: 0, width: 140, height: 120 },
  selection: { x: 10, y: 10, width: 100, height: 90 }
}

async function composeOnWhite(annotations) {
  const source = await solidPng(140, 120)
  const out = await composeCaptureCanvasExport(source, { ...COMPOSE_OPTIONS, annotations })
  return { out, decoded: await decodePng(out.bytes) }
}

test('the crop uses the WebView getSourcePixelRect rounding for selection DIP and scale', () => {
  const cases = [
    { image: { width: 1000, height: 750 }, bounds: { x: -1000, y: 200, width: 800, height: 600 }, selection: { x: -990, y: 220, width: 100, height: 50 } },
    { image: { width: 800, height: 600 }, bounds: { x: 0, y: 0, width: 800, height: 600 }, selection: { x: 0, y: 0, width: 800, height: 600 } },
    { image: { width: 3200, height: 1800 }, bounds: { x: -1280, y: 0, width: 2560, height: 1440 }, selection: { x: 100, y: 50, width: 400, height: 300 } },
    // A selection sticking out past the image clamps like the WebView helper does.
    { image: { width: 1000, height: 750 }, bounds: { x: 0, y: 0, width: 800, height: 600 }, selection: { x: -50, y: -20, width: 400, height: 300 } }
  ]
  for (const entry of cases) {
    const local = {
      x: entry.selection.x - entry.bounds.x,
      y: entry.selection.y - entry.bounds.y,
      w: entry.selection.width,
      h: entry.selection.height
    }
    const webview = getSourcePixelRect(local, { x: 0, y: 0, w: entry.bounds.width, h: entry.bounds.height }, entry.image)
    const expected = { left: webview.x, top: webview.y, width: webview.width, height: webview.height }
    assert.deepEqual(captureSourcePixelRect(entry.selection, entry.bounds, entry.image), expected, JSON.stringify(entry))
  }
})

test('planCaptureCanvasExport translates source-pixel annotations into output coordinates', () => {
  const plan = planCaptureCanvasExport({
    imageWidth: 1000,
    imageHeight: 750,
    captureBounds: { x: -1000, y: 200, width: 800, height: 600 },
    selection: { x: -990, y: 220, width: 100, height: 50 },
    annotations: [{ kind: 'line', points: [[100, 200], [300, 500]], color: '#ff3b30', width: 4 }]
  })
  assert.deepEqual(plan.crop, { left: 13, top: 25, width: 125, height: 63 })
  assert.equal(plan.width, 125)
  assert.equal(plan.height, 63)
  assert.equal(plan.sourceScale, 1000 / 800)
  assert.deepEqual(plan.annotations[0].points, [[87, 175], [287, 475]])
  // The caller's annotation objects are not mutated.
  assert.deepEqual(plan.annotations[0].points[0], [87, 175])
})

test('planCaptureCanvasExport rejects missing selections and enforces the pixel budget', () => {
  assert.equal(planCaptureCanvasExport({ imageWidth: 100, imageHeight: 100 }), null)
  assert.equal(planCaptureCanvasExport({ imageWidth: 100, imageHeight: 100, selection: { x: 0, y: 0, width: 0, height: 20 } }), null)
  assert.equal(planCaptureCanvasExport({ imageWidth: 0, imageHeight: 100, selection: { x: 0, y: 0, width: 10, height: 10 } }), null)
  assert.ok(MAX_COMPOSE_PIXELS > 0)
  assert.throws(
    () => planCaptureCanvasExport({
      imageWidth: 10000,
      imageHeight: 10000,
      selection: { x: 0, y: 0, width: 10000, height: 10000 }
    }),
    (error) => error.code === 'too-large'
  )
})

test('composeCaptureCanvasExport rejects empty and undecodable screenshots', async () => {
  await assert.rejects(() => composeCaptureCanvasExport(Buffer.alloc(0)), (error) => error.code === 'empty')
  await assert.rejects(() => composeCaptureCanvasExport(Buffer.from('not a png')), (error) => error.code === 'decode-failed')
})

test('rect: an inside outline in source pixels, no fill and outside stays untouched', async () => {
  const { out, decoded } = await composeOnWhite([
    { kind: 'rect', points: [[30, 30], [80, 60]], color: '#ff3b30', width: 4 }
  ])
  assert.deepEqual(out.crop, { left: 10, top: 10, width: 100, height: 90 })
  assert.equal(out.annotationCount, 1)
  assert.equal(decoded.width, 100)
  assert.equal(decoded.height, 90)
  // Output box is (20,20)-(70,50); the inside stroke covers 20..24 on the top edge.
  assert.ok(isRed(...decoded.pixel(40, 21)), 'top edge stroke')
  assert.ok(isRed(...decoded.pixel(21, 35)), 'left edge stroke')
  assert.deepEqual(decoded.pixel(45, 35), [255, 255, 255], 'rect is outline-only')
  assert.deepEqual(decoded.pixel(5, 5), [255, 255, 255], 'outside the annotation')
  assert.ok(decoded.count(isRed) > 100)
})

test('ellipse: outlined in the annotation colour, centre untouched', async () => {
  const { decoded } = await composeOnWhite([
    { kind: 'ellipse', points: [[30, 30], [80, 60]], color: '#1687ff', width: 4 }
  ])
  // Box (30,30)-(80,60) -> output (20,20)-(70,50): centre (45,35), rx 25, ry 15.
  assert.ok(decoded.hasNear(20, 35, isBlue, 3), 'left boundary of the ellipse')
  assert.ok(decoded.hasNear(45, 20, isBlue, 3), 'top boundary of the ellipse')
  assert.deepEqual(decoded.pixel(45, 35), [255, 255, 255], 'ellipse is outline-only')
  assert.ok(decoded.count(isBlue) > 120)
})

test('line and pen polyline: round stroked paths in source-pixel space', async () => {
  const line = await composeOnWhite([
    { kind: 'line', points: [[30, 20], [70, 50]], color: '#ff3b30', width: 4 }
  ])
  // Output (20,10)-(60,40); midpoint (40,25).
  assert.ok(line.decoded.hasNear(40, 25, isRed, 2), 'line midpoint')
  assert.ok(line.decoded.hasNear(20, 10, isRed, 3), 'line start cap')
  assert.deepEqual(line.decoded.pixel(40, 15), [255, 255, 255])

  const pen = await composeOnWhite([
    { kind: 'pen', points: [[20, 70], [40, 80], [60, 75]], color: '#34c759', width: 4 }
  ])
  const isGreen = (r, g, b) => g > 150 && r < 120 && b < 140
  // Output points (10,60) (30,70) (50,65); every vertex and segment midpoint is inked.
  assert.ok(pen.decoded.hasNear(30, 70, isGreen, 2), 'polyline vertex')
  assert.ok(pen.decoded.hasNear(20, 65, isGreen, 2), 'first segment midpoint')
  assert.ok(pen.decoded.hasNear(40, 67, isGreen, 2), 'second segment midpoint')
  assert.ok(pen.decoded.count(isGreen) > 80)
})

test('arrow: shaft plus a filled triangular head at the drag target', async () => {
  const { decoded } = await composeOnWhite([
    { kind: 'arrow', points: [[70, 70], [105, 90]], color: '#ff3b30', width: 4 }
  ])
  // Output shaft (60,60)->(95,80), length ~40.3, head ~16 long; the head half-width at
  // 10px behind the tip is ~5px, so a point 4px off-axis is inked only by the filled head.
  assert.ok(decoded.hasNear(78, 70, isRed, 3), 'arrow shaft')
  assert.ok(decoded.hasNear(84, 79, isRed, 2), 'filled arrow head')
  assert.ok(decoded.hasNear(95, 80, isRed, 3), 'arrow tip')
  assert.deepEqual(decoded.pixel(70, 70), [255, 255, 255])
})

test('highlight: a 28% translucent fill blends with the screenshot underneath', async () => {
  assert.equal(HIGHLIGHT_ALPHA, 0.28)
  const { decoded } = await composeOnWhite([
    { kind: 'highlight', points: [[40, 40], [70, 60]], color: '#ffcc00', width: 4 }
  ])
  // Output rect (30,30)-(60,50). White + #ffcc00 at .28: [255, 240.7, 183.6].
  const [r, g, b] = decoded.pixel(45, 40)
  assert.equal(r, 255)
  assert.ok(Math.abs(g - 241) <= 5, 'green blend: ' + g)
  assert.ok(Math.abs(b - 184) <= 5, 'blue blend: ' + b)
  assert.ok(b < 250, 'the fill must stay translucent')
  assert.deepEqual(decoded.pixel(65, 40), [255, 255, 255], 'outside the highlight')
  assert.ok(decoded.count((rr, gg, bb) => bb < 240) > 500)
})

test('text: top-left anchored, sized by the source-pixel width, escaped and multi-line', async () => {
  const { decoded } = await composeOnWhite([
    { kind: 'text', points: [[30, 30]], text: 'Hi', color: '#111111', width: 20 }
  ])
  // Output anchor (20,20). The glyphs live to the right/below and stay dark.
  assert.ok(decoded.count(isDark) > 20, 'text ink')
  assert.ok(decoded.hasNear(24, 26, isDark, 8), 'ink near the top-left anchor')
  assert.deepEqual(decoded.pixel(90, 80), [255, 255, 255])

  const plan = planCaptureCanvasExport({
    imageWidth: 140,
    imageHeight: 120,
    ...COMPOSE_OPTIONS,
    annotations: [
      { kind: 'text', points: [[30, 30]], text: 'A\n<B & C>', color: '#111111', width: 20 }
    ]
  })
  const svg = buildCaptureCanvasOverlaySvg(plan)
  assert.match(svg, /&lt;B &amp; C&gt;/)
  assert.equal(svg.split('<text ').length - 1, 2, 'one <text> per line')
})

test('annotations are clipped to the selection crop like the WebView export canvas', async () => {
  const { decoded } = await composeOnWhite([
    { kind: 'line', points: [[0, 30], [300, 30]], color: '#ff3b30', width: 6 }
  ])
  assert.equal(decoded.width, 100)
  assert.equal(decoded.height, 90)
  assert.ok(decoded.hasNear(0, 20, isRed, 2), 'line reaches the left edge')
  assert.ok(decoded.hasNear(99, 20, isRed, 2), 'line reaches the right edge')
  assert.deepEqual(decoded.pixel(50, 60), [255, 255, 255])
})

test('clipping to the selection uses the same crop as the WebView export at 125% DPI', async () => {
  // 800x600 DIP capture at 1.25 -> a 1000x750 screenshot. Select local (10,20,100,50):
  // the WebView would write the 125x63 crop starting at source pixel (13,25).
  const source = await solidPng(1000, 750)
  const out = await composeCaptureCanvasExport(source, {
    captureBounds: { x: -1000, y: 200, width: 800, height: 600 },
    selection: { x: -990, y: 220, width: 100, height: 50 },
    annotations: [{ kind: 'rect', points: [[20, 30], [60, 60]], color: '#ff3b30', width: 4 }]
  })
  assert.equal(out.width, 125)
  assert.equal(out.height, 63)
  assert.deepEqual(out.crop, { left: 13, top: 25, width: 125, height: 63 })
  const decoded = await decodePng(out.bytes)
  // Annotation (20,30) is 7px right and 5px below the crop origin in source pixels.
  assert.ok(decoded.hasNear(7, 5, isRed, 4), 'the annotation lands at the scaled source position')
})

// ---------------------------------------------------------------------------
// Capture domain wiring: copy / save / pin substitute the composed buffer.
// ---------------------------------------------------------------------------

const CANVAS_DISPLAY = {
  id: 1,
  scaleFactor: 2,
  bounds: { x: 100, y: 50, width: 100, height: 80 },
  workArea: { x: 100, y: 50, width: 100, height: 80 }
}
const SOURCE_WIDTH = 200
const SOURCE_HEIGHT = 160
// Local (10,5,60,40) DIP at scale 2 -> source crop (20,10,120,80).
const CANVAS_SELECTION = { x: 110, y: 55, width: 60, height: 40 }
const CANVAS_RECT = { kind: 'rect', points: [[50, 30], [110, 70]], color: '#ff3b30', width: 4 }
const CANVAS_META = { selectionBounds: CANVAS_SELECTION, scaleFactor: 2 }

function createFakePrintWindow() {
  const listeners = new Map()
  const win = {
    destroyed: false,
    scripts: [],
    loadFile: async () => {},
    webContents: {
      executeJavaScript: async (script) => { win.scripts.push(script); return { width: 1, height: 1 } }
    },
    once: (event, handler) => { listeners.set(event, handler) },
    isDestroyed: () => win.destroyed,
    destroy: () => {
      win.destroyed = true
      listeners.get('closed')?.()
    }
  }
  return win
}

function createCanvasHarness(overrides = {}) {
  const created = []
  const calls = { opened: [], clipboard: [], saved: [], persisted: [], pins: [], printWindows: [] }
  const domain = createCaptureDomain({
    app: { isPackaged: false },
    spawn: () => ({ stdout: { setEncoding: () => {}, on: () => {} }, stderr: { setEncoding: () => {}, on: () => {} }, once: () => {}, stdin: { write: () => {}, end: () => {} }, kill: () => {} }),
    fs: { existsSync: () => false },
    path,
    screen: {
      getDisplayMatching: () => CANVAS_DISPLAY,
      getDisplayNearestPoint: () => CANVAS_DISPLAY,
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      dipToScreenRect: (_display, bounds) => bounds
    },
    BrowserWindow: { fromWebContents: (sender) => sender?.__window || created[created.length - 1] || null },
    nativeImage: { createFromBuffer: (buffer) => ({ buffer }) },
    clipboard: { writeImage: (image) => calls.clipboard.push(image) },
    dialog: { showErrorBox: () => {} },
    performance: { now: () => 0 },
    rootDirectory: path.join(__dirname, '..'),
    readPngSize,
    isWin: false,
    createLocalWindow: (pagePath) => {
      if (typeof pagePath === 'string' && pagePath.endsWith('print.html')) {
        const printWindow = createFakePrintWindow()
        calls.printWindows.push(printWindow)
        return printWindow
      }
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
    pinDomain: {
      bringPinToFront: () => {},
      pinFromCapture: (event, buffer, meta) => { calls.pins.push({ event, buffer, meta }); return {} }
    },
    createRecordWindow: async () => {},
    createLongCaptureFromSelection: async () => {},
    createRecognitionWindow: () => {},
    persistHistory: (buffer, meta) => { calls.persisted.push({ buffer, meta }); return { id: 'h1' } },
    saveImageBuffer: async (buffer, options) => { calls.saved.push({ buffer, options }); return 'C:/out/capture.png' },
    imageDataToBuffer: (value) => (Buffer.isBuffer(value) ? value : Buffer.from(String(value || ''))),
    dataUrlToBuffer: () => Buffer.from([1]),
    bufferToDataUrl: (value) => 'data:image/png;base64,' + Buffer.from(value).toString('base64'),
    performanceMonitor: { record: () => {}, snapshot: () => {} },
    canOpenNativeCaptureCanvas: () => true,
    openNativeCaptureCanvas: (payload) => { calls.opened.push(payload); return true },
    closeNativeCaptureCanvas: () => true,
    ...overrides
  })
  return { domain, calls, created }
}

async function waitFor(predicate, attempts = 200) {
  for (let index = 0; index < attempts; index += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('condition was not met')
}

async function openCanvasCapture(harness, source) {
  const win = await harness.domain.createCaptureWindow({ mode: 'region', imageBuffer: source })
  assert.equal(win._captureInit.nativeCanvas, true)
  assert.equal(win._nativeCaptureCanvas, true)
  assert.equal(win._nativeCanvasSource, source)
  return win
}

test('capture:copy puts the composed native canvas export on the clipboard and in history', async () => {
  const harness = createCanvasHarness()
  const source = await solidPng(SOURCE_WIDTH, SOURCE_HEIGHT)
  const win = await openCanvasCapture(harness, source)
  try {
    assert.equal(harness.domain.applyCanvasAction({ action: 'selection-changed', selectionBounds: CANVAS_SELECTION }).ok, true)
    assert.equal(harness.domain.applyCanvasAction({ action: 'annotation-added', annotation: CANVAS_RECT }).ok, true)
    const controller = harness.domain.createCaptureController()
    const webviewBuffer = Buffer.from('webview-unannotated-crop')
    await controller.copy({ sender: win.webContents }, { imageBuffer: webviewBuffer, meta: CANVAS_META })
    assert.equal(harness.calls.clipboard.length, 1)
    const image = harness.calls.clipboard[0]
    assert.ok(Buffer.isBuffer(image.buffer))
    assert.notEqual(image.buffer, webviewBuffer)
    const decoded = await decodePng(image.buffer)
    assert.equal(decoded.width, 120)
    assert.equal(decoded.height, 80)
    assert.ok(decoded.count(isRed) > 80, 'the native rectangle is in the exported pixels')
    assert.ok(decoded.hasNear(60, 21, isRed, 3), 'rect top edge lands at the scaled source position')
    assert.deepEqual(decoded.pixel(60, 40), [255, 255, 255], 'outline-only rect centre stays white')
    await waitFor(() => harness.calls.persisted.length === 1)
    assert.equal(harness.calls.persisted[0].buffer, image.buffer, 'history keeps the composed pixels')
  } finally {
    win.close()
  }
})

test('capture:save composes before the window closes and writes the composed PNG', async () => {
  const harness = createCanvasHarness()
  const source = await solidPng(SOURCE_WIDTH, SOURCE_HEIGHT)
  const win = await openCanvasCapture(harness, source)
  harness.domain.applyCanvasAction({ action: 'selection-changed', selectionBounds: CANVAS_SELECTION })
  harness.domain.applyCanvasAction({ action: 'annotation-added', annotation: CANVAS_RECT })
  const controller = harness.domain.createCaptureController()
  controller.save({ sender: win.webContents }, { imageBuffer: Buffer.from('webview-crop'), meta: CANVAS_META, fast: true })
  await waitFor(() => harness.calls.saved.length === 1)
  const decoded = await decodePng(harness.calls.saved[0].buffer)
  assert.equal(decoded.width, 120)
  assert.equal(decoded.height, 80)
  assert.ok(decoded.count(isRed) > 80)
  assert.deepEqual(harness.calls.saved[0].options, { fast: true })
  await waitFor(() => harness.calls.persisted.length === 1)
  assert.equal(harness.calls.persisted[0].buffer, harness.calls.saved[0].buffer)
  assert.equal(win.isDestroyed(), true, 'save still closes the capture window')
})

test('capture:pin receives the composed native canvas export', async () => {
  const harness = createCanvasHarness()
  const source = await solidPng(SOURCE_WIDTH, SOURCE_HEIGHT)
  const win = await openCanvasCapture(harness, source)
  try {
    harness.domain.applyCanvasAction({ action: 'selection-changed', selectionBounds: CANVAS_SELECTION })
    harness.domain.applyCanvasAction({ action: 'annotation-added', annotation: CANVAS_RECT })
    const controller = harness.domain.createCaptureController()
    await controller.pin({ sender: win.webContents }, { imageBuffer: Buffer.from('webview-crop'), meta: CANVAS_META })
    assert.equal(harness.calls.pins.length, 1)
    const decoded = await decodePng(harness.calls.pins[0].buffer)
    assert.equal(decoded.width, 120)
    assert.equal(decoded.height, 80)
    assert.ok(decoded.count(isRed) > 80)
  } finally {
    win.close()
  }
})

test('capture:exportPdf prints the composed PNG and drops the renderer data URL', async () => {
  let savedPdf = null
  const harness = createCanvasHarness({
    printToPdf: async () => Buffer.from('%PDF-composed'),
    savePdfBuffer: async (buffer, options) => { savedPdf = { buffer, options }; return 'C:/out/capture.pdf' }
  })
  const source = await solidPng(SOURCE_WIDTH, SOURCE_HEIGHT)
  const win = await openCanvasCapture(harness, source)
  try {
    harness.domain.applyCanvasAction({ action: 'selection-changed', selectionBounds: CANVAS_SELECTION })
    harness.domain.applyCanvasAction({ action: 'annotation-added', annotation: CANVAS_RECT })
    const result = await harness.domain.createCaptureController().exportPdf(
      { sender: win.webContents },
      {
        imageBuffer: Buffer.from('webview-crop'),
        dataUrl: 'data:image/png;base64,QUJD',
        meta: CANVAS_META
      }
    )
    assert.equal(result, 'C:/out/capture.pdf')
    assert.equal(harness.calls.printWindows.length, 1)
    const script = harness.calls.printWindows[0].scripts.join('\n')
    assert.doesNotMatch(script, /data:image\/png;base64,QUJD/, 'stale renderer data URL must not be reused')
    const match = script.match(/data:image\/png;base64,[A-Za-z0-9+/=]+/)
    assert.ok(match, 'the print page receives the composed PNG')
    const printed = await decodePng(Buffer.from(match[0].split(',')[1], 'base64'))
    assert.equal(printed.width, 120)
    assert.equal(printed.height, 80)
    assert.ok(printed.count(isRed) > 80)
    assert.equal(savedPdf.buffer.toString('utf8'), '%PDF-composed')
  } finally {
    win.close()
  }
})

test('the compose seam receives the source screenshot, selection and source-pixel annotations', async () => {
  let seen = null
  const sentinel = Buffer.from('composed-sentinel')
  const harness = createCanvasHarness({
    composeCaptureCanvas: async (source, options) => {
      seen = { source, options }
      return { bytes: sentinel, width: 1, height: 1 }
    }
  })
  const source = await solidPng(SOURCE_WIDTH, SOURCE_HEIGHT)
  const win = await openCanvasCapture(harness, source)
  try {
    harness.domain.applyCanvasAction({ action: 'selection-changed', selectionBounds: CANVAS_SELECTION })
    harness.domain.applyCanvasAction({ action: 'annotation-added', annotation: CANVAS_RECT })
    // renderReady nulls _captureInit.imageBuffer; the compose source must survive that.
    const controller = harness.domain.createCaptureController()
    controller.ready({ sender: win.webContents })
    controller.renderReady({ sender: win.webContents })
    assert.equal(win._captureInit.imageBuffer, null)
    assert.equal(win._nativeCanvasSource, source)
    await controller.copy({ sender: win.webContents }, { imageBuffer: Buffer.from('webview'), meta: CANVAS_META })
    assert.equal(harness.calls.clipboard[0].buffer, sentinel)
    assert.equal(seen.source, source)
    assert.deepEqual(seen.options.captureBounds, CANVAS_DISPLAY.bounds)
    assert.deepEqual(seen.options.selection, CANVAS_SELECTION)
    assert.deepEqual(seen.options.annotations, [CANVAS_RECT])
    assert.equal(seen.options.scaleFactor, 2)
  } finally {
    win.close()
  }
})

test('native canvas copy leaves the WebView buffer untouched without a takeover or selection', async () => {
  const source = await solidPng(SOURCE_WIDTH, SOURCE_HEIGHT)
  const webviewBuffer = Buffer.from('webview-buffer-untouched')
  const off = createCanvasHarness({ canOpenNativeCaptureCanvas: () => false })
  const offWin = await off.domain.createCaptureWindow({ mode: 'region', imageBuffer: source })
  try {
    await off.domain.createCaptureController().copy({ sender: offWin.webContents }, { imageBuffer: webviewBuffer, meta: CANVAS_META })
    assert.equal(off.calls.clipboard[0].buffer, webviewBuffer, 'takeover off keeps the renderer buffer')
  } finally {
    offWin.close()
  }
  const on = createCanvasHarness()
  const onWin = await openCanvasCapture(on, source)
  try {
    await on.domain.createCaptureController().copy({ sender: onWin.webContents }, { imageBuffer: webviewBuffer, meta: CANVAS_META })
    assert.equal(on.calls.clipboard[0].buffer, webviewBuffer, 'no native selection or annotation -> renderer buffer')
  } finally {
    onWin.close()
  }
})

test('annotations without a canvas selection fall back to the selectionBounds the renderer exported', async () => {
  let seen = null
  const harness = createCanvasHarness({
    composeCaptureCanvas: async (_source, options) => { seen = options; return { bytes: Buffer.from('composed') } }
  })
  const source = await solidPng(SOURCE_WIDTH, SOURCE_HEIGHT)
  const win = await openCanvasCapture(harness, source)
  try {
    harness.domain.applyCanvasAction({ action: 'annotation-added', annotation: CANVAS_RECT })
    assert.equal(harness.domain.canvasSnapshot().selection, null)
    await harness.domain.createCaptureController().copy(
      { sender: win.webContents },
      { imageBuffer: Buffer.from('webview'), meta: { selectionBounds: CANVAS_SELECTION, scaleFactor: 2 } }
    )
    assert.deepEqual(seen.selection, CANVAS_SELECTION)
    assert.equal(seen.annotations.length, 1)
    assert.equal(harness.calls.clipboard[0].buffer.toString(), 'composed')
  } finally {
    win.close()
  }
})

test('a compose failure logs and falls back to the renderer-supplied buffer', async () => {
  const logs = []
  const harness = createCanvasHarness({
    log: (...args) => logs.push(args.join(' ')),
    composeCaptureCanvas: async () => { throw new Error('compose exploded') }
  })
  const source = await solidPng(SOURCE_WIDTH, SOURCE_HEIGHT)
  const win = await openCanvasCapture(harness, source)
  try {
    harness.domain.applyCanvasAction({ action: 'selection-changed', selectionBounds: CANVAS_SELECTION })
    harness.domain.applyCanvasAction({ action: 'annotation-added', annotation: CANVAS_RECT })
    const webviewBuffer = Buffer.from('webview-fallback')
    await harness.domain.createCaptureController().copy({ sender: win.webContents }, { imageBuffer: webviewBuffer, meta: CANVAS_META })
    assert.equal(harness.calls.clipboard[0].buffer, webviewBuffer)
    assert.ok(logs.some((line) => line.includes('compose exploded')))
  } finally {
    win.close()
  }
})

test('the native canvas source buffer is cleared when the canvas exits or the window closes', async () => {
  let exit = null
  const harness = createCanvasHarness({
    openNativeCaptureCanvas: (_payload, hooks) => { exit = hooks?.onExit || null; return true }
  })
  const source = await solidPng(SOURCE_WIDTH, SOURCE_HEIGHT)
  const win = await openCanvasCapture(harness, source)
  assert.equal(typeof exit, 'function')
  exit()
  assert.equal(win._nativeCaptureCanvas, false)
  assert.equal(win._captureCanvasState, null)
  assert.equal(win._nativeCanvasSource, null)
  win.close()
})
