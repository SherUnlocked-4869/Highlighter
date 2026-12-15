'use strict'

// Native pin "export the current view" / PDF: the WebView pin asks its renderer
// for an offscreen composition (pin/pin-view-export.js). The native pin has no
// renderer, so main composes the same view from the mirrored native state (zoom,
// rotation, pan) and the picture bytes. These tests pin both halves: the pure
// sharp compositor and the pin-domain wiring that consumes its envelope.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const sharp = require('sharp')

const { createPinDomain } = require('../main/domains/pin')
const { createPinNativeSession } = require('../main/services/pin-native-session')
const { planNativePinView, composeNativePinView } = require('../main/services/pin-native-view-export')

const ROOT = path.join(__dirname, '..')

async function pngFromRaw(width, height, bytes) {
  return sharp(Buffer.from(bytes), { raw: { width, height, channels: 4 } }).png().toBuffer()
}

async function rawPixels(buffer) {
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return {
    width: info.width,
    height: info.height,
    at(x, y) {
      const index = (y * info.width + x) * info.channels
      return Array.from(data.subarray(index, index + 4))
    }
  }
}

// 2x2 quadrants: red / green / blue / yellow.
async function quadrantPng() {
  return pngFromRaw(2, 2, [
    255, 0, 0, 255, 0, 255, 0, 255,
    0, 0, 255, 255, 255, 255, 0, 255
  ])
}

// 100x40 left-to-right: red for x < 50, blue for x >= 50.
async function splitPng() {
  const bytes = Buffer.alloc(100 * 40 * 4)
  for (let y = 0; y < 40; y++) {
    for (let x = 0; x < 100; x++) {
      const index = (y * 100 + x) * 4
      const colour = x < 50 ? [255, 0, 0, 255] : [0, 0, 255, 255]
      bytes.set(colour, index)
    }
  }
  return pngFromRaw(100, 40, bytes)
}

// ---------------------------------------------------------------------------
// 1. Pure layout
// ---------------------------------------------------------------------------

test('plan: mirrors the native pin geometry (zoom, rotation, scale factor)', () => {
  const identity = planNativePinView({
    pixelWidth: 100, pixelHeight: 50, zoom: 1, rotation: 0,
    viewport: { width: 100, height: 50 }, scaleFactor: 1, pan: { x: 0, y: 0 }
  })
  assert.equal(identity.width, 100)
  assert.equal(identity.height, 50)
  assert.deepEqual(identity.extract, { left: 0, top: 0, width: 100, height: 50 })
  assert.deepEqual(identity.place, { left: 0, top: 0, width: 100, height: 50 })
  assert.equal(identity.tooLarge, false)

  const scaled = planNativePinView({
    pixelWidth: 100, pixelHeight: 50, zoom: 1, rotation: 0,
    viewport: { width: 100, height: 50 }, scaleFactor: 2, pan: { x: 0, y: 0 }
  })
  assert.deepEqual([scaled.width, scaled.height], [200, 100], 'output is viewport * display scale')
  assert.deepEqual([scaled.baseWidth, scaled.baseHeight], [100, 50], '100% zoom is one source pixel per physical pixel')
  assert.deepEqual(scaled.place, { left: 50, top: 25, width: 100, height: 50 }, 'the picture is centred in the 2x viewport')

  const turned = planNativePinView({
    pixelWidth: 100, pixelHeight: 50, zoom: 1, rotation: 90,
    viewport: { width: 100, height: 50 }, scaleFactor: 1, pan: { x: 0, y: 0 }
  })
  assert.deepEqual([turned.rotatedWidth, turned.rotatedHeight], [50, 100])
  assert.equal(turned.left, 25)
  assert.equal(turned.top, -25)
  assert.deepEqual(turned.extract, { left: 0, top: 25, width: 50, height: 50 })
  assert.deepEqual(turned.place, { left: 25, top: 0, width: 50, height: 50 })

  const zoomed = planNativePinView({
    pixelWidth: 100, pixelHeight: 50, zoom: 2, rotation: 0,
    viewport: { width: 100, height: 50 }, scaleFactor: 1, pan: { x: 0, y: 0 }
  })
  assert.deepEqual([zoomed.baseWidth, zoomed.baseHeight], [200, 100])
  assert.equal(zoomed.left, -50)
  assert.equal(zoomed.top, -25)
  assert.deepEqual(zoomed.extract, { left: 50, top: 25, width: 100, height: 50 })
})

test('plan: pan clamps like aux_pin::clamp_pan and an oversized view is flagged', () => {
  const bounded = planNativePinView({
    pixelWidth: 1000, pixelHeight: 1000, zoom: 1, rotation: 0,
    viewport: { width: 100, height: 100 }, scaleFactor: 1, pan: { x: 99999, y: -99999 }
  })
  // 1000/2 + 100/2 - MIN_VISIBLE_IMAGE(24) = 526
  assert.equal(bounded.pan.x, 526)
  assert.equal(bounded.pan.y, -526)

  const moderate = planNativePinView({
    pixelWidth: 300, pixelHeight: 300, zoom: 1, rotation: 0,
    viewport: { width: 100, height: 100 }, scaleFactor: 1, pan: { x: 30, y: -30 }
  })
  assert.deepEqual(moderate.pan, { x: 30, y: -30 })

  const smaller = planNativePinView({
    pixelWidth: 50, pixelHeight: 50, zoom: 1, rotation: 0,
    viewport: { width: 100, height: 100 }, scaleFactor: 1, pan: { x: 100, y: 100 }
  })
  assert.deepEqual(smaller.pan, { x: 25, y: 25 }, 'a picture smaller than the viewport centres within the slack')

  const huge = planNativePinView({
    pixelWidth: 10, pixelHeight: 10, zoom: 1, rotation: 0,
    viewport: { width: 20000, height: 10 }, scaleFactor: 1, pan: { x: 0, y: 0 }
  })
  assert.equal(huge.tooLarge, true)
})

// ---------------------------------------------------------------------------
// 2. Pixel composition
// ---------------------------------------------------------------------------

test('compose: an unzoomed, unrotated view is the source pixels at the window size', async () => {
  const source = await quadrantPng()
  const out = await composeNativePinView({
    image: source, pixelWidth: 2, pixelHeight: 2, zoom: 1, rotation: 0,
    viewport: { width: 2, height: 2 }, scaleFactor: 1, pan: { x: 0, y: 0 }
  })
  assert.equal(out.width, 2)
  assert.equal(out.height, 2)
  const pixels = await rawPixels(out.bytes)
  assert.deepEqual(pixels.at(0, 0), [255, 0, 0, 255])
  assert.deepEqual(pixels.at(1, 0), [0, 255, 0, 255])
  assert.deepEqual(pixels.at(0, 1), [0, 0, 255, 255])
  assert.deepEqual(pixels.at(1, 1), [255, 255, 0, 255])
})

test('compose: zoom crops around the centre and rotation turns the picture clockwise', async () => {
  const source = await quadrantPng()
  const zoomed = await composeNativePinView({
    image: source, pixelWidth: 2, pixelHeight: 2, zoom: 2, rotation: 0,
    viewport: { width: 4, height: 4 }, scaleFactor: 1, pan: { x: 0, y: 0 }
  })
  assert.deepEqual([zoomed.width, zoomed.height], [4, 4])
  const z = await rawPixels(zoomed.bytes)
  assert.deepEqual(z.at(0, 0), [255, 0, 0, 255], 'top-left red block')
  assert.deepEqual(z.at(3, 0), [0, 255, 0, 255], 'top-right green block')
  assert.deepEqual(z.at(0, 3), [0, 0, 255, 255], 'bottom-left blue block')
  assert.deepEqual(z.at(3, 3), [255, 255, 0, 255], 'bottom-right yellow block')

  const strip = await pngFromRaw(2, 1, [255, 0, 0, 255, 0, 0, 255, 255])
  const turned = await composeNativePinView({
    image: strip, pixelWidth: 2, pixelHeight: 1, zoom: 1, rotation: 90,
    viewport: { width: 1, height: 2 }, scaleFactor: 1, pan: { x: 0, y: 0 }
  })
  assert.deepEqual([turned.width, turned.height], [1, 2])
  const t = await rawPixels(turned.bytes)
  assert.deepEqual(t.at(0, 0), [255, 0, 0, 255], 'clockwise: left pixel becomes the top pixel')
  assert.deepEqual(t.at(0, 1), [0, 0, 255, 255])
})

test('compose: the mirrored pan scrolls the crop and zoom-out leaves transparency', async () => {
  const source = await splitPng()
  const plain = await composeNativePinView({
    image: source, pixelWidth: 100, pixelHeight: 40, zoom: 1, rotation: 0,
    viewport: { width: 50, height: 40 }, scaleFactor: 1, pan: { x: 0, y: 0 }
  })
  const p = await rawPixels(plain.bytes)
  assert.deepEqual(p.at(1, 1), [255, 0, 0, 255])
  assert.deepEqual(p.at(48, 1), [0, 0, 255, 255])
  // Pan -40 points: the centre moves left, so the visible window shows source x=66..116 -> blue.
  const panned = await composeNativePinView({
    image: source, pixelWidth: 100, pixelHeight: 40, zoom: 1, rotation: 0,
    viewport: { width: 50, height: 40 }, scaleFactor: 1, pan: { x: -40, y: 0 }
  })
  const q = await rawPixels(panned.bytes)
  assert.deepEqual(q.at(1, 1), [0, 0, 255, 255], 'pan shifts the crop right')

  const small = await quadrantPng()
  const letterboxed = await composeNativePinView({
    image: small, pixelWidth: 2, pixelHeight: 2, zoom: 0.5, rotation: 0,
    viewport: { width: 4, height: 4 }, scaleFactor: 1, pan: { x: 0, y: 0 }
  })
  const l = await rawPixels(letterboxed.bytes)
  assert.equal(l.at(0, 0)[3], 0, 'outside the picture stays transparent')
  assert.equal(l.at(2, 2)[3], 255, 'the 1x1 picture is centred')
})

test('compose: display scaleFactor scales the output, while zoom 100% stays physical pixels', async () => {
  const source = await quadrantPng()
  const out = await composeNativePinView({
    image: source, pixelWidth: 2, pixelHeight: 2, zoom: 1, rotation: 0,
    viewport: { width: 2, height: 2 }, scaleFactor: 2, pan: { x: 0, y: 0 }
  })
  assert.deepEqual([out.width, out.height], [4, 4])
  const pixels = await rawPixels(out.bytes)
  assert.equal(pixels.at(0, 0)[3], 0, 'a 2x2 picture at 100% leaves the 4x4 viewport around it transparent')
  assert.deepEqual(pixels.at(1, 1), [255, 0, 0, 255], 'the picture is centred, one physical pixel per source pixel')
  assert.deepEqual(pixels.at(2, 2), [255, 255, 0, 255])
  assert.equal(pixels.at(3, 3)[3], 0)
})

// ---------------------------------------------------------------------------
// 3. Pin domain wiring
// ---------------------------------------------------------------------------

function createNativeExportHarness(options = {}) {
  const session = createPinNativeSession()
  const opened = []
  const composedCalls = []
  const sent = []
  const saved = []
  const errors = []
  const dialogs = []
  const pdfExports = []
  const pdfWrites = []
  const handlers = new Map()
  const display = {
    scaleFactor: options.scaleFactor === undefined ? 1 : options.scaleFactor,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 }
  }
  const domain = createPinDomain({
    BrowserWindow: { fromWebContents: (sender) => sender?.window || null },
    clipboard: { writeImage: () => {} },
    nativeImage: {
      createFromBuffer: (bytes) => ({
        bytes: Buffer.from(bytes),
        getSize: () => ({ width: 1, height: 1 }),
        isEmpty: () => false,
        resize: () => ({})
      })
    },
    screen: {
      getDisplayMatching: () => display,
      getDisplayNearestPoint: () => display,
      getAllDisplays: () => [display],
      getPrimaryDisplay: () => display,
      getCursorScreenPoint: () => ({ x: 10, y: 10 })
    },
    Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
    path,
    rootDirectory: ROOT,
    createLocalWindow: () => {
      let current = { x: 0, y: 0, width: 100, height: 50 }
      const win = {
        _events: new Map(),
        _bounds: [],
        isDestroyed: () => win._destroyed === true,
        getBounds: () => ({ ...current }),
        getContentBounds: () => ({ ...current }),
        setBounds: (bounds) => { current = { ...current, ...bounds }; win._bounds.push(bounds) },
        setPosition: (x, y) => { current.x = x; current.y = y },
        setContentSize: (width, height) => { current.width = width; current.height = height },
        setAlwaysOnTop: () => {},
        setOpacity: () => {},
        setIgnoreMouseEvents: () => {},
        show: () => win._ops.push('show'),
        hide: () => win._ops.push('hide'),
        showInactive: () => win._ops.push('showInactive'),
        moveTop: () => {},
        focus: () => {},
        isVisible: () => true,
        loadFile: (file) => { win._loaded = file; return Promise.resolve() },
        close: () => { if (win._closed) win._closed() },
        destroy: () => { win._destroyed = true },
        on: (event, handler) => {
          win._events.set(event, handler)
          if (event === 'closed') win._closed = handler
        },
        _ops: []
      }
      win.webContents = {
        window: win,
        isDestroyed: () => false,
        send: (channel, payload) => sent.push({ channel, payload })
      }
      return win
    },
    getSettings: () => ({
      fixedContent: { opacity: 1, zoomWithMouse: true },
      plugins: { ocr: true },
      pinned: { clickThrough: false },
      ai: {}
    }),
    saveImageBuffer: async (buffer) => { saved.push(Buffer.from(buffer)); return 'saved.png' },
    createRecognitionWindow: () => {},
    recognizePin: async () => ({ phase: 'result' }),
    getCreateCaptureWindow: () => async () => null,
    log: () => {},
    ipcMain: { on: (channel, handler) => handlers.set(channel, handler), handle: (channel, handler) => handlers.set(channel, handler) },
    showMessageBox: async (_win, dialog) => { dialogs.push(dialog); return { response: 0 } },
    showErrorBox: (message, detail) => errors.push({ message, detail }),
    showSaveDialog: async () => ({ canceled: false, filePath: 'out.pdf' }),
    writeFile: async (filePath, data) => { pdfWrites.push({ filePath, data: Buffer.from(data) }) },
    exportPdfBuffer: async (bytes, pdfOptions) => {
      pdfExports.push({ bytes: Buffer.from(bytes), options: pdfOptions })
      return Buffer.from('%PDF-1.4\nnative-pin')
    },
    getNativePinSession: () => session,
    canOpenNativePin: () => true,
    openNativePin: (payload) => { opened.push(payload); return true },
    closeNativePin: () => {},
    composeNativePinView: async (input) => {
      composedCalls.push(input)
      if (typeof options.compose === 'function') return options.compose(input)
      return composeNativePinView(input)
    }
  })
  return { domain, session, opened, composedCalls, sent, saved, errors, dialogs, pdfExports, pdfWrites }
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return predicate()
}

test('domain: a native pin export composes the current view in main and never asks a renderer', async () => {
  const source = await splitPng()
  const harness = createNativeExportHarness()
  const win = harness.domain.createPinWindow(source, { source: 'capture' })
  assert.equal(win._nativePin, true)
  const pinId = harness.opened[0].pinId
  await harness.session.act(pinId, 'ready', {})
  assert.equal(harness.opened[0].annotate, true)

  const receipt = await harness.domain.exportPinView(win)
  assert.equal(receipt.status, 'saved')
  assert.equal(receipt.filePath, 'saved.png')
  assert.equal(harness.composedCalls.length, 1)
  const call = harness.composedCalls[0]
  assert.deepEqual([call.pixelWidth, call.pixelHeight], [100, 40])
  assert.deepEqual([call.zoom, call.rotation], [1, 0])
  assert.deepEqual(call.viewport, { width: 100, height: 40 })
  assert.deepEqual(call.pan, { x: 0, y: 0 })
  assert.equal(call.scaleFactor, 1)
  assert.equal(harness.sent.filter(({ channel }) => channel === 'pin:view-export-request').length, 0,
    'the native pin has no renderer to answer the WebView export request')
  assert.equal(harness.saved.length, 1)
  assert.deepEqual(harness.saved[0], (await composeNativePinView(call)).bytes)
  assert.match(harness.dialogs[0].detail, /100 × 40/)
  assert.match(harness.dialogs[0].detail, /OCR/)
  assert.equal(harness.errors.length, 0)
  win._closed()
})

test('domain: mirrored pan and wheel zoom feed the composer; rotation resets the pan', async () => {
  const source = await splitPng()
  const harness = createNativeExportHarness()
  const win = harness.domain.createPinWindow(source, { source: 'capture' })
  const pinId = harness.opened[0].pinId
  await harness.session.act(pinId, 'ready', {})

  await harness.session.act(pinId, 'zoom', { value: 1.5, panX: 12, panY: -3 })
  assert.equal(win._pinData.zoom, 1.5)
  assert.deepEqual(win._pinPan, { x: 12, y: -3 })
  await harness.session.act(pinId, 'pan', { x: 20, y: -6 })
  assert.deepEqual(win._pinPan, { x: 20, y: -6 })

  await harness.domain.exportPinView(win)
  const call = harness.composedCalls.at(-1)
  assert.equal(call.zoom, 1.5)
  assert.deepEqual(call.pan, { x: 20, y: -6 })
  assert.deepEqual(call.viewport, { width: 100, height: 40 })

  await harness.session.act(pinId, 'rotate', { value: 90 })
  assert.equal(win._pinData.rotation, 90)
  assert.deepEqual(win._pinPan, { x: 0, y: 0 }, 'native set_rotation resets the pan')
  assert.deepEqual([win.getBounds().width, win.getBounds().height], [60, 150]) // 100x40 at zoom 1.5, turned
  await harness.domain.exportPinView(win)
  const turnedCall = harness.composedCalls.at(-1)
  assert.equal(turnedCall.rotation, 90)
  assert.deepEqual(turnedCall.pan, { x: 0, y: 0 })
  assert.deepEqual([turnedCall.viewport.width, turnedCall.viewport.height], [60, 150])
  win._closed()
})

test('domain: the raw native zoom (0.1..8) is used for the export even when the WebView clamp differs', async () => {
  const source = await splitPng()
  const harness = createNativeExportHarness()
  const win = harness.domain.createPinWindow(source, { source: 'capture' })
  const pinId = harness.opened[0].pinId
  await harness.session.act(pinId, 'ready', {})
  await harness.session.act(pinId, 'zoom', { value: 4, panX: 0, panY: 0 })
  assert.equal(win._pinData.zoom, 3, 'the shared pin state keeps the WebView zoom clamp')
  await harness.domain.exportPinView(win)
  assert.equal(harness.composedCalls.at(-1).zoom, 4, 'the export follows the zoom the native window really shows')
  assert.match(harness.dialogs.at(-1).detail, /400%/, 'the preview names the same zoom')
  win._closed()
})

test('domain: native export-view and export-pdf actions route through the shared composition', async () => {
  const source = await splitPng()
  const harness = createNativeExportHarness()
  const win = harness.domain.createPinWindow(source, { source: 'capture' })
  const pinId = harness.opened[0].pinId
  await harness.session.act(pinId, 'ready', {})

  assert.deepEqual(await harness.session.act(pinId, 'export-view', {}), { ok: true })
  assert.equal(await waitFor(() => harness.saved.length === 1), true, 'export-view saved the view')
  assert.equal(harness.saved[0].slice(1, 4).toString(), 'PNG')

  assert.deepEqual(await harness.session.act(pinId, 'export-pdf', {}), { ok: true })
  assert.equal(await waitFor(() => harness.pdfWrites.length === 1), true, 'export-pdf wrote a PDF')
  assert.equal(harness.pdfExports.length, 1)
  assert.deepEqual(harness.pdfExports[0].bytes, harness.saved[0])
  assert.deepEqual([harness.pdfExports[0].options.pxW, harness.pdfExports[0].options.pxH], [100, 40])
  assert.equal(harness.pdfWrites[0].filePath, 'out.pdf')
  assert.equal(harness.pdfWrites[0].data.toString().startsWith('%PDF'), true)
  win._closed()
})

test('domain: a composition failure reports the existing view-export copy and saves nothing', async () => {
  const source = await splitPng()
  const harness = createNativeExportHarness({
    compose: async () => { const error = new Error('too big'); error.code = 'too-large'; throw error }
  })
  const win = harness.domain.createPinWindow(source, { source: 'capture' })
  const pinId = harness.opened[0].pinId
  await harness.session.act(pinId, 'ready', {})
  const receipt = await harness.domain.exportPinView(win)
  assert.equal(receipt.status, 'failed')
  assert.equal(receipt.code, 'TOO_LARGE')
  assert.equal(harness.saved.length, 0)
  assert.equal(harness.errors.length, 1)
  assert.match(harness.errors[0].detail, /too large|过大/)
  win._closed()
})
