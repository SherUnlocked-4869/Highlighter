 'use strict'

// Round 32: the native pin view export (PNG / PDF) includes the read-only OCR
// text layer. The geometry mirrors aux_pin::ocr_overlay / source_to_view exactly
// (zoom, pan, quarter-turn rotation, display scale factor, viewport clipping),
// and the domain mirrors the OCR blocks and visibility the native window holds.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const sharp = require('sharp')

const { createPinDomain } = require('../main/domains/pin')
const { createPinNativeSession } = require('../main/services/pin-native-session')
const {
  planNativePinView,
  composeNativePinView,
  MAX_OCR_BLOCKS
} = require('../main/services/pin-native-view-export')

const ROOT = path.join(__dirname, '..')
const BASE = [20, 20, 20]

function box(x, y, width, height) {
  return [
    { x, y },
    { x: x + width, y },
    { x: x + width, y: y + height },
    { x, y: y + height }
  ]
}

function ocrBlock(text, x, y, width, height, score = 0.9) {
  return { text, text_score: score, box_points: box(x, y, width, height) }
}

function roundedRect(block) {
  return [block.x, block.y, block.width, block.height].map((value) => Math.round(value * 1000) / 1000)
}

async function solidPng(width, height) {
  return sharp({
    create: { width, height, channels: 4, background: { r: BASE[0], g: BASE[1], b: BASE[2], alpha: 1 } }
  }).png().toBuffer()
}

async function rawPixels(buffer) {
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return {
    width: info.width,
    height: info.height,
    channels: info.channels,
    data,
    at(x, y) {
      const index = (y * info.width + x) * info.channels
      return Array.from(data.subarray(index, index + 4))
    }
  }
}

function countWhere(pixels, region, predicate) {
  let count = 0
  for (let y = region.top; y < region.bottom; y++) {
    for (let x = region.left; x < region.right; x++) {
      if (predicate(pixels.at(x, y))) count++
    }
  }
  return count
}

function isBase(pixel) {
  return pixel[0] === BASE[0] && pixel[1] === BASE[1] && pixel[2] === BASE[2] && pixel[3] === 255
}

// ---------------------------------------------------------------------------
// 1. Pure OCR geometry
// ---------------------------------------------------------------------------

test('plan: OCR boxes use the source_to_view transform for zoom, rotation, scale and pan', () => {
  const block = [ocrBlock('alpha', 10, 10, 20, 10)]
  const input = {
    pixelWidth: 100, pixelHeight: 40, zoom: 1, rotation: 0,
    viewport: { width: 100, height: 40 }, scaleFactor: 1, pan: { x: 0, y: 0 },
    ocrBlocks: block
  }

  const plain = planNativePinView(input)
  assert.equal(plain.ocrOverlay, true)
  assert.equal(plain.ocrBlocks.length, 1)
  assert.deepEqual(roundedRect(plain.ocrBlocks[0]), [10, 10, 20, 10])
  assert.equal(plain.ocrBlocks[0].text, 'alpha')
  assert.equal(plain.ocrBlocks[0].showText, true, 'a 20x10 pt box is large enough for text')
  assert.equal(plain.ocrBlocks[0].fontSize, 8, 'height * 0.62 clamps up to the 8 pt floor')
  assert.equal(plain.ocrBlocks[0].radius, 2)
  assert.equal(plain.ocrBlocks[0].strokeWidth, 1)

  const zoomed = planNativePinView({ ...input, zoom: 2, viewport: { width: 200, height: 80 } })
  assert.deepEqual(roundedRect(zoomed.ocrBlocks[0]), [20, 20, 40, 20])
  assert.ok(Math.abs(zoomed.ocrBlocks[0].fontSize - 12.4) < 1e-9, 'font is 62% of the zoomed box height')

  const turned = [
    { rotation: 90, viewport: { width: 40, height: 100 }, expected: [20, 10, 10, 20] },
    { rotation: 180, viewport: { width: 100, height: 40 }, expected: [70, 20, 20, 10] },
    { rotation: 270, viewport: { width: 40, height: 100 }, expected: [10, 70, 10, 20] }
  ]
  for (const entry of turned) {
    const rotated = planNativePinView({ ...input, rotation: entry.rotation, viewport: entry.viewport })
    assert.equal(rotated.ocrBlocks.length, 1, `rotation ${entry.rotation}`)
    assert.deepEqual(roundedRect(rotated.ocrBlocks[0]), entry.expected, `rotation ${entry.rotation}`)
  }

  const scaled = planNativePinView({ ...input, scaleFactor: 2 })
  assert.deepEqual([scaled.width, scaled.height], [200, 80])
  assert.deepEqual(roundedRect(scaled.ocrBlocks[0]), [60, 30, 20, 10], 'the picture is centred in the scaled viewport')
  assert.equal(scaled.ocrBlocks[0].showText, false, 'the 5 pt clipped box is below the 10 pt text floor')
  assert.equal(scaled.ocrBlocks[0].fontSize, 16)

  const panned = planNativePinView({
    ...input, zoom: 2, pan: { x: 10, y: -5 }
  })
  assert.deepEqual(roundedRect(panned.ocrBlocks[0]), [0, 0, 20, 15], 'the box is clipped to the current viewport')
  assert.equal(panned.ocrBlocks[0].showText, true)
})

test('plan: OCR boxes are clipped to the current view and tiny or invalid entries are dropped', () => {
  const input = {
    pixelWidth: 100, pixelHeight: 40, zoom: 1, rotation: 0,
    viewport: { width: 100, height: 40 }, scaleFactor: 1, pan: { x: 0, y: 0 }
  }
  const clipped = planNativePinView({ ...input, ocrBlocks: [ocrBlock('edge', 90, 10, 20, 10)] })
  assert.deepEqual(roundedRect(clipped.ocrBlocks[0]), [90, 10, 10, 10])

  const dropped = planNativePinView({
    ...input,
    ocrBlocks: [
      ocrBlock('off-left', -30, 10, 20, 10),
      ocrBlock('off-right', 120, 10, 10, 10),
      ocrBlock('sliver', 99.6, 10, 20, 10),
      ocrBlock('flat', 10, 10, 50, 0.5),
      ocrBlock('', 10, 10, 30, 20),
      { text: 'three', box_points: box(0, 0, 10, 10).slice(0, 3) },
      { text: 'nan', box_points: [{ x: NaN, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }] },
      null
    ]
  })
  assert.deepEqual(dropped.ocrBlocks, [])
  assert.equal(dropped.ocrOverlay, false)

  const hidden = planNativePinView({ ...input, ocrBlocks: [ocrBlock('hidden', 10, 10, 30, 20)], ocrVisible: false })
  assert.deepEqual(hidden.ocrBlocks, [], 'hiding the layer removes it from the export')
  assert.equal(hidden.ocrOverlay, false)
})

test('plan: OCR input is bounded like the native payload (200 blocks, 400 chars)', () => {
  const input = {
    pixelWidth: 400, pixelHeight: 300, zoom: 1, rotation: 0,
    viewport: { width: 400, height: 300 }, scaleFactor: 1, pan: { x: 0, y: 0 }
  }
  const many = Array.from({ length: 250 }, (_, index) => ocrBlock(`line ${index}`, 10, 10, 50, 12))
  const capped = planNativePinView({ ...input, ocrBlocks: many })
  assert.equal(MAX_OCR_BLOCKS, 200)
  assert.equal(capped.ocrBlocks.length, 200)

  const long = [ocrBlock('x'.repeat(600), 10, 10, 100, 24)]
  const bounded = planNativePinView({ ...input, ocrBlocks: long })
  assert.equal(bounded.ocrBlocks[0].text.length, 400)
})

// ---------------------------------------------------------------------------
// 2. Pixel composition
// ---------------------------------------------------------------------------

test('compose: the OCR layer paints its translucent box and text over the picture only', async () => {
  const source = await solidPng(100, 40)
  const blocks = [ocrBlock('hello', 10, 10, 60, 24)]
  const out = await composeNativePinView({
    image: source, pixelWidth: 100, pixelHeight: 40, zoom: 1, rotation: 0,
    viewport: { width: 100, height: 40 }, scaleFactor: 1, pan: { x: 0, y: 0 },
    ocrBlocks: blocks
  })
  assert.equal(out.ocrOverlay, true)
  assert.equal(out.ocrBlocks, 1)
  assert.deepEqual([out.width, out.height], [100, 40])
  const pixels = await rawPixels(out.bytes)
  assert.ok(isBase(pixels.at(2, 2)), 'pixels outside the box keep the picture')
  const region = { left: 12, right: 68, top: 12, bottom: 32 }
  const light = countWhere(pixels, region, (p) => p[0] > 150 && p[1] > 160 && p[2] > 180)
  assert.ok(light > 400, `the translucent light OCR box fill is painted (${light} px)`)
  const ink = countWhere(pixels, region, (p) => p[0] < 90 && p[1] < 110 && p[2] < 140)
  assert.ok(ink > 10, `the OCR text ink is painted inside the box (${ink} px)`)
  let leaked = 0
  for (let y = 0; y < 40; y++) {
    for (let x = 0; x < 100; x++) {
      if (x >= 8 && x <= 72 && y >= 8 && y <= 36) continue
      if (!isBase(pixels.at(x, y))) leaked++
    }
  }
  assert.equal(leaked, 0, 'the box stroke and text are clipped to the block, not smeared over the picture')

  const plain = await composeNativePinView({
    image: source, pixelWidth: 100, pixelHeight: 40, zoom: 1, rotation: 0,
    viewport: { width: 100, height: 40 }, scaleFactor: 1, pan: { x: 0, y: 0 }
  })
  assert.equal(plain.ocrOverlay, false)
  assert.equal(plain.ocrBlocks, 0)
  assert.ok(isBase((await rawPixels(plain.bytes)).at(30, 20)))
})

test('compose: a hidden OCR layer and text-less small boxes leave the picture untouched', async () => {
  const source = await solidPng(100, 40)
  const hidden = await composeNativePinView({
    image: source, pixelWidth: 100, pixelHeight: 40, zoom: 1, rotation: 0,
    viewport: { width: 100, height: 40 }, scaleFactor: 1, pan: { x: 0, y: 0 },
    ocrBlocks: [ocrBlock('hidden', 10, 10, 30, 20)], ocrVisible: false
  })
  assert.equal(hidden.ocrOverlay, false)
  const hiddenPixels = await rawPixels(hidden.bytes)
  let changed = 0
  for (let y = 0; y < 40; y++) for (let x = 0; x < 100; x++) if (!isBase(hiddenPixels.at(x, y))) changed++
  assert.equal(changed, 0, 'ocrVisible:false composes exactly the picture')

  const small = planNativePinView({
    pixelWidth: 100, pixelHeight: 40, zoom: 1, rotation: 0,
    viewport: { width: 100, height: 40 }, scaleFactor: 1, pan: { x: 0, y: 0 },
    ocrBlocks: [ocrBlock('tiny', 10, 10, 30, 8)]
  })
  assert.equal(small.ocrBlocks[0].showText, false, 'an 8 pt box is below the 10 pt text floor')
  const onlyBox = await composeNativePinView({
    image: source, pixelWidth: 100, pixelHeight: 40, zoom: 1, rotation: 0,
    viewport: { width: 100, height: 40 }, scaleFactor: 1, pan: { x: 0, y: 0 },
    ocrBlocks: [ocrBlock('tiny', 10, 10, 30, 8)]
  })
  assert.equal(onlyBox.ocrOverlay, true, 'the box is still drawn')
  const pixels = await rawPixels(onlyBox.bytes)
  const interior = { left: 12, right: 38, top: 12, bottom: 16 }
  const light = countWhere(pixels, interior, (p) => p[0] > 150 && p[1] > 160 && p[2] > 180)
  assert.ok(light > 50, `the small box has its fill (${light} px)`)
  const ink = countWhere(pixels, interior, (p) => p[0] < 90 && p[1] < 110 && p[2] < 140)
  assert.equal(ink, 0, 'no text is drawn inside a box under 10 pt tall')
})

test('compose: the OCR overlay follows rotation, zoom, pan and viewport clipping', async () => {
  const source = await solidPng(100, 40)
  const block = [ocrBlock('alpha', 10, 10, 20, 10)]
  const turned = await composeNativePinView({
    image: source, pixelWidth: 100, pixelHeight: 40, zoom: 1, rotation: 90,
    viewport: { width: 40, height: 100 }, scaleFactor: 1, pan: { x: 0, y: 0 },
    ocrBlocks: block
  })
  assert.deepEqual([turned.width, turned.height], [40, 100])
  assert.equal(turned.ocrOverlay, true)
  const rotatedPixels = await rawPixels(turned.bytes)
  // The 20x10 source box maps to x 20..30, y 10..30 after a clockwise quarter turn.
  const inside = countWhere(rotatedPixels, { left: 20, right: 30, top: 10, bottom: 30 },
    (p) => !isBase(p))
  assert.ok(inside > 100, `the rotated OCR box covers the mapped rect (${inside} px)`)
  assert.ok(isBase(rotatedPixels.at(5, 5)))
  assert.ok(isBase(rotatedPixels.at(12, 15)), 'the unrotated box position is left empty')
  assert.ok(isBase(rotatedPixels.at(25, 40)))

  const zoomed = await composeNativePinView({
    image: source, pixelWidth: 100, pixelHeight: 40, zoom: 2, rotation: 0,
    viewport: { width: 100, height: 40 }, scaleFactor: 1, pan: { x: 10, y: -5 },
    ocrBlocks: block
  })
  const zoomedPixels = await rawPixels(zoomed.bytes)
  // Clipped to the viewport: x 0..20, y 0..15.
  const zoomedInside = countWhere(zoomedPixels, { left: 0, right: 20, top: 0, bottom: 15 },
    (p) => !isBase(p))
  assert.ok(zoomedInside > 80, `the zoomed/panned box is clipped to the current view (${zoomedInside} px)`)
  assert.ok(isBase(zoomedPixels.at(30, 5)), 'outside the clipped box the zoomed picture is unchanged')
  assert.ok(isBase(zoomedPixels.at(10, 25)), 'below the clipped box the zoomed picture is unchanged')
})

// ---------------------------------------------------------------------------
// 3. Pin domain wiring
// ---------------------------------------------------------------------------

function createHarness(options = {}) {
  const session = createPinNativeSession()
  const opened = []
  const composedCalls = []
  const sent = []
  const saved = []
  const errors = []
  const dialogs = []
  const handlers = new Map()
  const recognitionCalls = []
  const pdfExports = []
  const pdfWrites = []
  const display = {
    scaleFactor: options.scaleFactor === undefined ? 1 : options.scaleFactor,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 }
  }
  const recognize = options.recognizePin ||
    (async () => ({ phase: 'result', result: { text: '', textBlocks: [] } }))
  const textAnnotationStore = {
    load: () => null,
    save: () => ({ ok: true }),
    delete: () => {},
    prune: () => {}
  }
  const domain = createPinDomain({
    BrowserWindow: { fromWebContents: (sender) => sender?.window || null },
    clipboard: { writeImage: () => {}, writeText: () => {} },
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
        _ops: [],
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
        loadFile: () => Promise.resolve(),
        close: () => { if (win._closed) win._closed() },
        destroy: () => { win._destroyed = true },
        on: (event, callback) => {
          win._events.set(event, callback)
          if (event === 'closed') win._closed = callback
        }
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
      ai: { targetLanguage: 'en' }
    }),
    saveImageBuffer: async (buffer) => { saved.push(Buffer.from(buffer)); return 'saved.png' },
    createRecognitionWindow: () => {},
    recognizePin: (action, payload, control) => {
      recognitionCalls.push({ action, payload, control })
      return recognize(action, payload, control)
    },
    getCreateCaptureWindow: () => async () => null,
    log: () => {},
    ipcMain: { on: (channel, handler) => handlers.set(channel, handler), handle: (channel, handler) => handlers.set(channel, handler) },
    showMessageBox: async (_win, dialog) => { dialogs.push(dialog); return { response: 0 } },
    showErrorBox: (message, detail) => errors.push({ message, detail }),
    showSaveDialog: async () => ({ canceled: false, filePath: 'out.pdf' }),
    writeFile: async (filePath, data) => { pdfWrites.push({ filePath, data: Buffer.from(data) }) },
    exportPdfBuffer: async (bytes) => {
      pdfExports.push(Buffer.from(bytes))
      return Buffer.from('%PDF-1.4\nnative-pin')
    },
    getNativePinSession: () => session,
    canOpenNativePin: () => true,
    openNativePin: (payload) => { opened.push(payload); return true },
    closeNativePin: () => {},
    textAnnotationStore,
    composeNativePinView: async (input) => {
      composedCalls.push(input)
      return composeNativePinView(input)
    }
  })
  return { domain, session, opened, composedCalls, sent, saved, errors, dialogs, recognitionCalls, pdfExports, pdfWrites }
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return predicate()
}

function ocrLayer(blocks) {
  return { schema: 1, layers: [], ranges: [], ocrSupplement: blocks }
}

test('domain: persisted OCR blocks reach the native export and the preview says OCR is included', async () => {
  const source = await solidPng(100, 40)
  const harness = createHarness()
  const layer = ocrLayer([ocrBlock('hello', 10, 10, 20, 10)])
  const win = harness.domain.createPinWindow(source, { source: 'capture' }, { textAnnotations: layer })
  assert.equal(win._nativePin, true, 'an ocrSupplement-only layer stays with the native pin')
  const pinId = harness.opened[0].pinId
  await harness.session.act(pinId, 'ready', {})
  assert.equal(harness.opened[0].ocrBlocks.length, 1)
  assert.deepEqual(win._pinOcrBlocks, harness.opened[0].ocrBlocks)
  assert.equal(win._pinOcrVisible, true)

  const receipt = await harness.domain.exportPinView(win)
  assert.equal(receipt.status, 'saved')
  assert.equal(receipt.plan.ocrOverlay, true, 'the preview names the OCR overlay as included')
  assert.ok(receipt.plan.included.includes('ocr'))
  const call = harness.composedCalls.at(-1)
  assert.equal(call.ocrBlocks.length, 1)
  assert.equal(call.ocrBlocks[0].text, 'hello')
  assert.equal(call.ocrVisible, true)
  assert.match(harness.dialogs.at(-1).detail, /OCR/)
  assert.equal(harness.errors.length, 0)

  // The saved PNG really carries the overlay: the box area is no longer the dark picture.
  const pixels = await rawPixels(harness.saved[0])
  const boxArea = { left: 10, right: 30, top: 10, bottom: 20 }
  const overlaid = countWhere(pixels, boxArea, (p) => !isBase(p))
  assert.ok(overlaid > 20, `the exported pixels include the OCR box fill (${overlaid} px)`)

  // PDF uses the very same composition, so its input bytes carry the OCR layer too.
  await harness.domain.exportPinToPdf(win)
  assert.equal(harness.pdfExports.length, 1)
  assert.deepEqual(harness.pdfExports[0], harness.saved[0])
  assert.equal(harness.pdfWrites.length, 1)
  win._closed()
})

test('domain: the native text-layer toggle reaches the export and hiding omits the OCR overlay', async () => {
  const source = await solidPng(100, 40)
  const harness = createHarness()
  const win = harness.domain.createPinWindow(source, { source: 'capture' },
    { textAnnotations: ocrLayer([ocrBlock('hello', 10, 10, 20, 10)]) })
  const pinId = harness.opened[0].pinId
  await harness.session.act(pinId, 'ready', {})

  assert.deepEqual(await harness.session.act(pinId, 'ocr-visibility', { visible: false }),
    { ok: true, ocrVisible: false })
  const hidden = await harness.domain.exportPinView(win)
  assert.equal(hidden.plan.ocrOverlay, false)
  assert.equal(harness.composedCalls.at(-1).ocrVisible, false)
  assert.equal(harness.composedCalls.at(-1).ocrBlocks.length, 1, 'the blocks stay mirrored; visibility filters them')
  const hiddenPixels = await rawPixels(harness.saved.at(-1))
  assert.ok(isBase(hiddenPixels.at(20, 20)), 'a hidden layer exports the plain picture')

  assert.deepEqual(await harness.session.act(pinId, 'ocr-visibility', { visible: true }),
    { ok: true, ocrVisible: true })
  const shown = await harness.domain.exportPinView(win)
  assert.equal(shown.plan.ocrOverlay, true)
  assert.equal(harness.composedCalls.at(-1).ocrVisible, true)
  win._closed()
})

test('domain: a fresh native OCR result feeds the export layer without a WebView renderer', async () => {
  let finish
  const harness = createHarness({
    recognizePin: () => new Promise((resolve) => { finish = resolve })
  })
  const source = await solidPng(100, 40)
  const win = harness.domain.createPinWindow(source, { source: 'capture' })
  const pinId = harness.opened[0].pinId
  await harness.session.act(pinId, 'ready', {})
  assert.equal(win._pinOcrBlocks.length, 0)

  assert.equal((await harness.session.act(pinId, 'ocr', {})).ok, true)
  await waitFor(() => typeof finish === 'function')
  finish({
    phase: 'result',
    result: {
      text: 'hello',
      imageWidth: 200,
      imageHeight: 100,
      textBlocks: [{ text: 'hello', text_score: 0.9, box_points: box(20, 20, 100, 20) }]
    }
  })
  await waitFor(() => harness.session.poll(pinId, 0).commands.some((command) =>
    command.type === 'ocr-blocks' && command.blocks.length === 1))
  assert.equal(win._pinOcrBlocks.length, 1)
  // 200x100 result space -> the 100x40 source: x * 0.5, y * 0.4.
  assert.deepEqual(win._pinOcrBlocks[0].box_points, box(10, 8, 50, 8),
    'result boxes are mapped back to source pixels')

  const receipt = await harness.domain.exportPinView(win)
  assert.equal(receipt.plan.ocrOverlay, true)
  assert.equal(harness.composedCalls.at(-1).ocrBlocks[0].text, 'hello')
  win._closed()
})

test('domain: replacing the native picture resets the mirrored OCR export layer', async () => {
  const source = await solidPng(100, 40)
  const harness = createHarness()
  const win = harness.domain.createPinWindow(source, { source: 'capture' },
    { textAnnotations: ocrLayer([ocrBlock('old', 10, 10, 20, 10)]) })
  const pinId = harness.opened[0].pinId
  await harness.session.act(pinId, 'ready', {})
  assert.equal(win._pinOcrBlocks.length, 1)

  const replacement = await solidPng(100, 40)
  harness.domain.updatePinWindow(win, replacement, {}, { textAnnotations: ocrLayer([ocrBlock('new', 20, 10, 30, 14)]) })
  assert.equal(win._pinOcrBlocks.length, 1)
  assert.equal(win._pinOcrBlocks[0].text, 'new')
  assert.equal(win._pinOcrVisible, true)
  await harness.domain.exportPinView(win)
  assert.equal(harness.composedCalls.at(-1).ocrBlocks[0].text, 'new')

  harness.domain.updatePinWindow(win, await solidPng(100, 40), {})
  assert.deepEqual(win._pinOcrBlocks, [])
  const cleared = await harness.domain.exportPinView(win)
  assert.equal(cleared.plan.ocrOverlay, false)
  win._closed()
})
