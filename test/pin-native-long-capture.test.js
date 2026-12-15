'use strict'

// Native pin for long-capture strips (`meta.longCapture`).
//
// Round 30 removed the blanket WebView exclusion: an eligible long capture is
// drawn by the Rust pin like any other bitmap, inside the payload/texture budget
// (16384 px edge, 24 MP, 32 MiB). The native host scrolls the strip on the
// wheel, opens on its top edge and keeps rotation disabled, matching the WebView
// body.long-capture pin. Above the budget the WebView pin stays the fallback.
// These tests also pin the display scale factor contract: pin zoom 1.0 is
// 100% = one source pixel per physical pixel, so aux_pin divides points by the
// OS scale factor and the native view export composes the same geometry.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const sharp = require('sharp')

const { createPinNativeSession } = require('../main/services/pin-native-session')
const {
  createPinDomain,
  nativeLongCaptureEligible,
  NATIVE_LONG_CAPTURE_MAX_EDGE,
  NATIVE_LONG_CAPTURE_MAX_PIXELS,
  NATIVE_LONG_CAPTURE_MAX_BYTES
} = require('../main/domains/pin')
const { planNativePinView } = require('../main/services/pin-native-view-export')

const ROOT = path.join(__dirname, '..')

function makeDisplay({ x = 0, y = 0, width = 1920, height = 1080, scaleFactor = 1 } = {}) {
  return {
    scaleFactor,
    bounds: { x, y, width, height },
    workArea: { x, y, width, height: height - 40 }
  }
}

function createNativeHarness({ display = makeDisplay() } = {}) {
  const session = createPinNativeSession()
  const created = []
  const opened = []
  const closedNative = []
  const loads = []
  const handlers = new Map()
  const domain = createPinDomain({
    BrowserWindow: { fromWebContents: (sender) => sender?.window || null },
    clipboard: { writeImage: () => {}, writeText: () => {} },
    nativeImage: {
      createFromBuffer: () => ({
        getSize: () => ({ width: 100, height: 50 }),
        toDataURL: () => 'data:image/png;base64,AA=='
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
        _ops: [],
        _bounds: [],
        _events: new Map(),
        isDestroyed: () => false,
        getBounds: () => ({ ...current }),
        setBounds: (bounds) => { current = { ...current, ...bounds }; win._bounds.push({ ...bounds }) },
        setPosition: (x, y) => { current = { ...current, x, y } },
        setContentSize: (width, height) => { current = { ...current, width, height } },
        setAlwaysOnTop: () => {},
        setOpacity: () => {},
        setIgnoreMouseEvents: () => {},
        show: () => win._ops.push('show'),
        hide: () => win._ops.push('hide'),
        showInactive: () => win._ops.push('showInactive'),
        moveTop: () => {},
        focus: () => {},
        isVisible: () => true,
        loadFile: (file) => { loads.push(file); return Promise.resolve() },
        close: () => { win._closed?.() },
        destroy: () => { win._destroyed = true },
        on: (event, callback) => {
          win._events.set(event, callback)
          if (event === 'closed') win._closed = callback
        },
      }
      win.webContents = { window: win, isDestroyed: () => false, send: () => {} }
      created.push(win)
      return win
    },
    getSettings: () => ({
      fixedContent: { opacity: 1, zoomWithMouse: true },
      plugins: { ocr: true },
      pinned: { clickThrough: false }
    }),
    saveImageBuffer: async () => 'saved',
    createRecognitionWindow: () => {},
    recognizePin: async () => ({ phase: 'result' }),
    getCreateCaptureWindow: () => async () => null,
    log: () => {},
    ipcMain: { on: (channel, handler) => handlers.set(channel, handler) },
    getNativePinSession: () => session,
    canOpenNativePin: () => true,
    openNativePin: (payload) => { opened.push({ payload }); return true },
    closeNativePin: () => ({ ok: true })
  })
  return { domain, session, created, opened, closedNative, loads, handlers, display }
}

function pngHeader(width, height) {
  const bytes = Buffer.alloc(24)
  bytes.writeUInt32BE(0x89504e47, 0)
  bytes.writeUInt32BE(0x0d0a1a0a, 4)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

function solidPng(width, height) {
  return sharp({ create: { width, height, channels: 3, background: { r: 40, g: 90, b: 160 } } }).png().toBuffer()
}

// 480x600 long capture on a 1920x1080 display (work area 1040): maxWidth =
// 1056, maxHeight = 572 -> zoom 1 and the work-area height cap of 55%.
async function longCaptureHarness() {
  const harness = createNativeHarness()
  const bytes = await solidPng(480, 600)
  const win = harness.domain.createPinWindow(bytes, { source: 'long-capture', longCapture: true })
  return { harness, win, bytes, payload: harness.opened[0]?.payload }
}

test('an eligible long capture opens the native pin with longCapture and the work-area height cap', async () => {
  const { harness, win, payload } = await longCaptureHarness()
  assert.equal(harness.opened.length, 1)
  assert.equal(harness.loads.length, 0, 'the native long capture never loads pin.html')
  assert.equal(win._nativePin, true)
  assert.equal(win._pinData.longCapture, true)
  assert.equal(payload.longCapture, true)
  assert.equal(payload.annotate, false, 'a long capture stays out of the annotation entry')
  assert.equal(payload.width, 480)
  assert.equal(payload.height, 600)
  assert.equal(payload.scale, 1)
  assert.equal(payload.windowWidth, 480)
  assert.equal(payload.windowHeight, 572, '55% of the 1040px work area')
  assert.deepEqual(
    { width: win.getBounds().width, height: win.getBounds().height },
    { width: 480, height: 572 }
  )
  assert.equal(payload.windowHeight < payload.height, true, 'the window is a viewport, not the whole strip')
})

test('a long capture with a selection-sourced meta keeps the selection window box', async () => {
  // The long-capture domain passes the on-screen selection as meta.selectionBounds:
  // it places the pin and is the DIP base size (pixelWidth / scaleFactor).
  const harness = createNativeHarness()
  const win = harness.domain.createPinWindow(await solidPng(480, 600), {
    longCapture: true,
    selectionBounds: { x: 100, y: 80, width: 480, height: 200 }
  })
  assert.equal(harness.opened.length, 1)
  const payload = harness.opened[0].payload
  assert.equal(payload.windowWidth, 480)
  assert.equal(payload.windowHeight, 200, 'the window keeps the selection height at zoom 1')
  assert.deepEqual(
    { x: win.getBounds().x, y: win.getBounds().y },
    { x: 100, y: 80 }
  )
})

test('the native long-capture budget is 16384 px, 24 MP and 32 MiB of source bytes', () => {
  assert.equal(nativeLongCaptureEligible({ size: { width: 480, height: 600 }, bytes: { length: 10 } }), true)
  assert.equal(nativeLongCaptureEligible({ size: { width: NATIVE_LONG_CAPTURE_MAX_EDGE, height: 10 }, bytes: { length: 1 } }), true)
  assert.equal(nativeLongCaptureEligible({ size: { width: NATIVE_LONG_CAPTURE_MAX_EDGE + 1, height: 10 }, bytes: { length: 1 } }), false)
  assert.equal(nativeLongCaptureEligible({ size: { width: 4800, height: 5000 }, bytes: { length: 1 } }), true, 'exactly 24 MP')
  assert.equal(nativeLongCaptureEligible({ size: { width: 5000, height: 5000 }, bytes: { length: 1 } }), false, '25 MP')
  assert.equal(nativeLongCaptureEligible({ size: { width: 480, height: 600 }, bytes: { length: NATIVE_LONG_CAPTURE_MAX_BYTES } }), true)
  assert.equal(nativeLongCaptureEligible({ size: { width: 480, height: 600 }, bytes: { length: NATIVE_LONG_CAPTURE_MAX_BYTES + 1 } }), false)
  assert.equal(nativeLongCaptureEligible({ size: { width: 0, height: 0 }, bytes: { length: 1 } }), false)
  assert.equal(NATIVE_LONG_CAPTURE_MAX_PIXELS, 24000000)
})

test('a long capture over the native budget falls back to the WebView pin', async () => {
  // 5000x5000 = 25 MP > 24 MP: only the PNG header is read (readPngSize).
  let harness = createNativeHarness()
  let win = harness.domain.createPinWindow(pngHeader(5000, 5000), { longCapture: true })
  assert.equal(harness.opened.length, 0)
  assert.equal(harness.loads.length, 1)
  assert.equal(win._nativePin, undefined)
  assert.equal(win._pinData.longCapture, true)

  // 20000 px edge > 16384.
  harness = createNativeHarness()
  win = harness.domain.createPinWindow(pngHeader(20000, 10), { longCapture: true })
  assert.equal(harness.opened.length, 0)
  assert.equal(harness.loads.length, 1)
  assert.equal(win._nativePin, undefined)

  // The same size as an ordinary (non long-capture) pin is not subject to this budget.
  harness = createNativeHarness()
  win = harness.domain.createPinWindow(pngHeader(5000, 5000), { source: 'capture' })
  assert.equal(harness.opened.length, 1)
  assert.equal(win._nativePin, true)
})

test('a 125% display: the native long-capture window is width-fit and zoom stays physical pixels', async () => {
  const display = makeDisplay({ width: 1440, height: 2560, scaleFactor: 1.25 })
  const harness = createNativeHarness({ display })
  const win = harness.domain.createPinWindow(await solidPng(1000, 4000), { longCapture: true })
  assert.equal(harness.opened.length, 1)
  const payload = harness.opened[0].payload
  // workArea 2520 -> maxWidth 792, maxHeight 1386; baseWidth = 1000 / 1.25 = 800
  assert.ok(Math.abs(payload.scale - 0.99) < 1e-9, `zoom ${payload.scale}`)
  assert.equal(payload.windowWidth, 792)
  assert.equal(payload.windowHeight, 1386)
  assert.equal(payload.width, 1000, 'the payload width stays the source pixel width')
  assert.deepEqual(
    { width: win.getBounds().width, height: win.getBounds().height },
    { width: 792, height: 1386 }
  )
  // aux_pin shows 1000 * 0.99 / 1.25 = 792 points: exactly the window width.
  const view = planNativePinView({
    pixelWidth: 1000, pixelHeight: 4000, zoom: payload.scale, rotation: 0,
    viewport: { width: 792, height: 1386 }, scaleFactor: 1.25, pan: { x: 0, y: 0 }
  })
  assert.equal(view.width, 990, 'output = viewport points * display scale')
  assert.equal(view.baseWidth, 990, '100% zoom is one source pixel per physical pixel')
  assert.equal(view.baseWidth, view.width, 'width fit fills the exported view')
})

test('a native long capture ignores rotate, keeps zoom/pan state and keeps its window size', async () => {
  const { harness, win, payload } = await longCaptureHarness()
  const pinId = payload.pinId
  await harness.session.act(pinId, 'ready', {})
  const before = win.getBounds()
  const rotated = await harness.session.act(pinId, 'rotate', { value: 90 })
  assert.equal(rotated.rotation, 0, 'long captures never rotate, like rotatePin')
  assert.equal(win._pinData.rotation, 0)
  assert.deepEqual(win.getBounds(), before, 'a refused rotation does not resize the window')

  const zoomed = await harness.session.act(pinId, 'zoom', { value: 1.5, panX: 12, panY: 34 })
  assert.equal(zoomed.zoom, 1.5)
  assert.equal(win._pinData.zoom, 1.5)
  assert.equal(win._pinNativeZoom, 1.5)
  assert.deepEqual(win._pinPan, { x: 12, y: 34 })
  assert.deepEqual(win.getBounds(), before, 'a native zoom does not rebuild the window box')

  await harness.session.act(pinId, 'pan', { x: 0, y: 240 })
  assert.deepEqual(win._pinPan, { x: 0, y: 240 })
})

test('reflow re-applies the long-capture height cap and pushes the new bounds to native', async () => {
  const { harness, win, payload } = await longCaptureHarness()
  await harness.session.act(payload.pinId, 'ready', {})
  harness.display.workArea.height = 400
  assert.equal(harness.domain.reflowPinWindows(), 1)
  assert.equal(win.getBounds().height, 220, '55% of the new 400px work area')
  assert.equal(win.getBounds().width, 480)
  const poll = harness.session.poll(payload.pinId, 0)
  assert.ok(poll.commands.some((command) => command.type === 'bounds' && command.height === 220))
})

test('an ordinary pin payload still opts out of the long-capture behaviours', async () => {
  const harness = createNativeHarness()
  harness.domain.createPinWindow(await solidPng(480, 600), { source: 'capture' })
  assert.equal(harness.opened.length, 1)
  assert.equal(harness.opened[0].payload.longCapture, false)
  assert.equal(harness.opened[0].payload.annotate, true)
})

test('the native split action opens the image-split editor on the pin bytes', async () => {
  const { harness, bytes, payload } = await longCaptureHarness()
  const split = []
  harness.domain.setImageSplitOpener({
    open: async (input) => { split.push(input); return { ok: true } },
    openFile: () => {}
  })
  const result = await harness.session.act(payload.pinId, 'split', {})
  assert.deepEqual(result, { ok: true })
  assert.equal(split.length, 1)
  assert.equal(Buffer.compare(split[0].imageData, bytes), 0)
  assert.equal(split[0].meta.longCapture, true)
})
