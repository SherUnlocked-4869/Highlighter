'use strict'

// Crash recovery rebuilds a pin from the image store through `reuseImageId`
// (recoverPin in main/domains/pin/index.js). The rebuilt window is a flat bitmap
// pin - the editable snapshot never survives a crash - so it is eligible for the
// native pin host too: the retained store reference is the same picture the
// payload inlines, and the restored placement is pushed to the pin command queue.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const { createPinNativeSession } = require('../main/services/pin-native-session')
const { createPinDomain } = require('../main/domains/pin')
const { createPinImageStore } = require('../main/services/pin-image-store')

const root = path.join(__dirname, '..')
const IMAGE = Buffer.from([137, 80, 78, 71, 1, 2, 3, 4])
const DATA_URL = 'data:image/png;base64,AA=='

function makeDisplay(x = 0, y = 0, width = 1920, height = 1080) {
  return {
    scaleFactor: 1,
    bounds: { x, y, width, height },
    workArea: { x, y, width, height: height - 40 }
  }
}

// A window fake with the four surfaces the crash-recovery path touches: the
// 'close'/'closed' pair, destroy(), getBounds/setBounds and the webContents
// render-process-gone listener. `crash()` replays what Electron emits when the
// WebView renderer disappears.
function createFakeWindow(loads, sends) {
  const listeners = new Map()
  let destroyed = false
  let bounds = { x: 0, y: 0, width: 100, height: 50 }
  const ops = []
  const win = {
    _ops: ops,
    _bounds: [],
    _pinData: null,
    isDestroyed: () => destroyed,
    getBounds: () => ({ ...bounds }),
    setBounds: (next) => {
      bounds = { ...bounds, ...next }
      win._bounds.push({ ...next })
    },
    setPosition: (x, y) => { bounds.x = x; bounds.y = y },
    setContentSize: (width, height) => { bounds.width = width; bounds.height = height },
    setAlwaysOnTop: (flag) => ops.push(['always-on-top', flag]),
    setOpacity: (value) => ops.push(['opacity', value]),
    setIgnoreMouseEvents: (ignore, options) => ops.push(['ignore-mouse', ignore, options]),
    show: () => ops.push(['show']),
    showInactive: () => ops.push(['show-inactive']),
    hide: () => ops.push(['hide']),
    moveTop: () => ops.push(['move-top']),
    focus: () => ops.push(['focus']),
    isVisible: () => true,
    loadFile: (file) => { loads.push(file); return Promise.resolve() },
    on: (event, callback) => {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(callback)
    },
    emit: (event, ...args) => {
      for (const callback of listeners.get(event) || []) callback(...args)
    },
    destroy: () => {
      if (destroyed) return
      destroyed = true
      win.emit('closed')
    },
    close: () => {
      win.emit('close')
      win.destroy()
    },
    webContents: {
      window: null,
      isDestroyed: () => destroyed,
      send: (channel, payload) => sends.push({ win, channel, payload }),
      on: (event, callback) => {
        if (event === 'render-process-gone') win._rendererGone = callback
      }
    }
  }
  win.webContents.window = win
  win.crash = (details = { reason: 'crashed' }) => win._rendererGone?.({}, details)
  return win
}

function createHarness({ canOpen = true, openResult = null, textAnnotationStore = null } = {}) {
  const session = createPinNativeSession()
  const pinImages = createPinImageStore()
  const created = []
  const opened = []
  const closedNative = []
  const loads = []
  const sends = []
  const handlers = new Map()
  const display = makeDisplay()
  let nativeAllowed = canOpen

  const domain = createPinDomain({
    BrowserWindow: { fromWebContents: (sender) => sender?.window || null },
    clipboard: { writeImage: () => {}, writeText: () => {} },
    nativeImage: {
      createFromBuffer: () => ({
        getSize: () => ({ width: 100, height: 50 }),
        toDataURL: () => DATA_URL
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
    rootDirectory: root,
    createLocalWindow: () => {
      const win = createFakeWindow(loads, sends)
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
    ...(textAnnotationStore ? { textAnnotationStore } : {}),
    pinImages,
    getNativePinSession: () => session,
    canOpenNativePin: () => nativeAllowed === true,
    openNativePin: (payload, hooks) => {
      const result = typeof openResult === 'function' ? openResult(payload, hooks) : true
      if (result === false) return false
      opened.push({ payload, hooks })
      return true
    },
    closeNativePin: (pinId) => { closedNative.push(pinId); return { ok: true } }
  })

  return {
    domain,
    session,
    pinImages,
    created,
    opened,
    closedNative,
    loads,
    sends,
    handlers,
    setNativeAllowed: (value) => { nativeAllowed = value === true }
  }
}

test('a crashed WebView pin is rebuilt as a native pin from its retained image id', async () => {
  const harness = createHarness({ canOpen: false })
  const first = harness.domain.createPinWindow(IMAGE, { source: 'capture', skipHistory: true })
  assert.equal(first._nativePin, undefined, 'the original pin was a WebView pin')
  assert.equal(harness.loads.length, 1)
  const imageId = first._pinData.imageId
  const originalBounds = first.getBounds()

  first.crash({ reason: 'crashed' })
  assert.equal(first.isDestroyed(), true)
  assert.equal(harness.domain.getPinnedCount(), 0)
  assert.equal(harness.domain.getRecoverablePins().length, 1)

  harness.setNativeAllowed(true)
  const ticketId = harness.domain.getRecoverablePins()[0].id
  const result = await harness.domain.recoverPin(ticketId)
  assert.equal(result.status, 'recovered')

  const win = result.window
  assert.equal(win._nativePin, true, 'the recovered pin uses the native host')
  assert.equal(harness.opened.length, 1)
  assert.equal(harness.loads.length, 1, 'the recovered native pin never loads pin.html')
  assert.equal(win._pinData.imageId, imageId, 'recovery reuses the retained entry, not a copy')
  assert.deepEqual(win.getBounds(), originalBounds, 'the placement survives the native rebuild')
  assert.equal(win._skipHistory, true, 'the private flag still applies to a native recovery')
  assert.equal(harness.pinImages.stats().assets, 1, 'recovery does not double the image')
  assert.equal(harness.domain.getRecoverablePins().length, 0)

  const { payload } = harness.opened[0]
  assert.equal(payload.pinId, win._pinId)
  assert.equal(payload.imageBase64, IMAGE.toString('base64'))
  assert.equal(payload.width, 100)
  assert.equal(payload.height, 50)
  assert.equal(harness.session.has(payload.pinId), true)

  win.close()
  assert.equal(harness.pinImages.stats().assets, 0)
  assert.equal(harness.session.has(payload.pinId), false)
  assert.deepEqual(harness.closedNative, [payload.pinId])
  await assert.rejects(harness.pinImages.read(imageId), /已释放/)
})

test('recovery pushes the retained placement to the native pin command queue', async () => {
  const harness = createHarness({ canOpen: false })
  const first = harness.domain.createPinWindow(IMAGE, { source: 'capture' })
  harness.domain.setPinOpacity(first, 0.4)
  harness.handlers.get('pin:resize')({ sender: first.webContents }, { factor: 1.5, anchor: null })
  harness.domain.rotatePin(first, 90)
  harness.domain.setPinClickThrough(first, true)
  assert.equal(first._pinData.zoom, 1.5)
  assert.equal(first._pinData.rotation, 90)
  assert.equal(first._pinData.clickThrough, true)
  const placementBounds = first.getBounds()

  first.crash()
  harness.setNativeAllowed(true)
  const result = await harness.domain.recoverPin(harness.domain.getRecoverablePins()[0].id)
  assert.equal(result.status, 'recovered')
  const win = result.window
  assert.equal(win._nativePin, true)
  assert.equal(win._pinData.rotation, 90)
  assert.equal(win._pinData.zoom, 1.5)
  assert.ok(Math.abs(win._pinData.opacity - 0.4) < 1e-6)
  assert.equal(win._pinData.clickThrough, true)
  assert.deepEqual(win.getBounds(), placementBounds)

  const pinId = harness.opened[0].payload.pinId
  const commands = harness.session.poll(pinId, 0).commands
  const has = (type, predicate = () => true) => commands.some((command) => command.type === type && predicate(command))
  assert.ok(has('rotation', (command) => command.degrees === 90), 'rotation is pushed')
  assert.ok(has('zoom', (command) => Math.abs(command.value - 1.5) < 1e-6), 'zoom is pushed')
  assert.ok(has('opacity', (command) => Math.abs(command.value - 0.4) < 1e-6), 'opacity is pushed')
  assert.ok(has('click-through', (command) => command.enabled === true), 'click-through is pushed')
  assert.ok(has('bounds', (command) =>
    command.x === placementBounds.x && command.y === placementBounds.y &&
    command.width === placementBounds.width && command.height === placementBounds.height),
  'the restored window box is pushed')
})

test('a recovered native pin releases its image when closed or when its process exits', async () => {
  let harness = createHarness({ canOpen: false })
  let first = harness.domain.createPinWindow(IMAGE, {})
  let imageId = first._pinData.imageId
  first.crash()
  harness.setNativeAllowed(true)
  await harness.domain.recoverPin(harness.domain.getRecoverablePins()[0].id)
  let pinId = harness.opened[0].payload.pinId
  assert.equal(harness.pinImages.stats().assets, 1)

  assert.equal((await harness.session.act(pinId, 'close', {})).ok, true)
  assert.equal(harness.pinImages.stats().assets, 0)
  assert.equal(harness.session.has(pinId), false)
  assert.deepEqual(harness.closedNative, [pinId])
  await assert.rejects(harness.pinImages.read(imageId), /已释放/)

  harness = createHarness({ canOpen: false })
  first = harness.domain.createPinWindow(IMAGE, {})
  imageId = first._pinData.imageId
  first.crash()
  harness.setNativeAllowed(true)
  await harness.domain.recoverPin(harness.domain.getRecoverablePins()[0].id)
  pinId = harness.opened[0].payload.pinId

  assert.equal(harness.session.handleExit(pinId), true)
  assert.equal(harness.domain.getPinnedCount(), 0)
  assert.equal(harness.pinImages.stats().assets, 0)
  assert.equal(harness.session.has(pinId), false)
  await assert.rejects(harness.pinImages.read(imageId), /已释放/)
})

test('a failed native spawn during recovery falls back to the WebView pin', async () => {
  const harness = createHarness({ canOpen: false, openResult: () => false })
  const first = harness.domain.createPinWindow(IMAGE, {})
  const imageId = first._pinData.imageId
  first.crash()
  harness.setNativeAllowed(true)

  const result = await harness.domain.recoverPin(harness.domain.getRecoverablePins()[0].id)
  assert.equal(result.status, 'recovered')
  assert.equal(result.window._nativePin, undefined)
  assert.equal(harness.opened.length, 0)
  assert.equal(harness.loads.length, 2, 'the failed spawn loads the WebView pin instead')
  assert.deepEqual(harness.session.list(), [], 'the failed spawn leaks no session entry')
  assert.equal(result.window._pinData.imageId, imageId)
  assert.equal(harness.pinImages.stats().assets, 1)

  result.window.close()
  assert.equal(harness.pinImages.stats().assets, 0)
  await assert.rejects(harness.pinImages.read(imageId), /已释放/)
})

test('a retained long-capture pin recovers into the native host with its longCapture flag', async () => {
  const harness = createHarness({ canOpen: false })
  const first = harness.domain.createPinWindow(IMAGE, { longCapture: true })
  assert.equal(first._nativePin, undefined)
  assert.equal(harness.loads.length, 1)
  first.crash()

  harness.setNativeAllowed(true)
  const result = await harness.domain.recoverPin(harness.domain.getRecoverablePins()[0].id)
  assert.equal(result.status, 'recovered')
  assert.equal(result.window._nativePin, true)
  assert.equal(harness.opened.length, 1)
  assert.equal(harness.loads.length, 1, 'the recovered long capture no longer loads pin.html')
  assert.equal(harness.opened[0].payload.longCapture, true)
  assert.equal(result.window._pinData.longCapture, true)

  result.window.close()
  assert.equal(harness.pinImages.stats().assets, 0)
})

test('reuseImageId gives the native pin its own reference and keeps the ticket reference alive', async () => {
  const harness = createHarness()
  const imageId = harness.pinImages.add({ bytes: IMAGE, mime: 'image/png' })
  const win = harness.domain.createPinWindow(IMAGE, {}, { reuseImageId: imageId })
  assert.equal(win._nativePin, true)
  assert.equal(harness.opened.length, 1)
  assert.equal(harness.opened[0].payload.imageBase64, IMAGE.toString('base64'))
  assert.equal(win._pinData.imageId, imageId)
  assert.equal(harness.pinImages.stats().assets, 1, 'the retained entry is reused, not copied')

  win.close()
  assert.equal(harness.pinImages.stats().assets, 1, 'closing the window only drops its own reference')
  assert.deepEqual((await harness.pinImages.read(imageId)).bytes, IMAGE)

  harness.pinImages.release(imageId)
  assert.equal(harness.pinImages.stats().assets, 0)
  await assert.rejects(harness.pinImages.read(imageId), /已释放/)
})

test('a pin with only an OCR scan supplement goes native and carries the blocks', async () => {
  const block = { text: 'hello', text_score: 0.9,
    box_points: [{ x: 5, y: 5 }, { x: 60, y: 5 }, { x: 60, y: 20 }, { x: 5, y: 20 }] }
  const layer = { schema: 1, layers: [], ranges: [], ocrSupplement: [block] }
  const store = { load: () => ({ annotations: layer }) }
  const harness = createHarness({ textAnnotationStore: store })
  const win = harness.domain.createPinWindow(IMAGE, { source: 'capture' })
  assert.equal(win._pinData.textAnnotations, layer)
  assert.equal(win._nativePin, true, 'the native pin paints the read-only OCR scan supplement')
  assert.equal(harness.opened.length, 1)
  assert.equal(harness.loads.length, 0)
  assert.deepEqual(harness.opened[0].payload.ocrBlocks, [block])
})

test('editable text-annotation layers keep the WebView pin', () => {
  const layer = {
    schema: 1,
    layers: [{ id: 'source', blocks: [{ id: 'block-1', index: 0, text: 'hello' }] }],
    ranges: []
  }
  const harness = createHarness({ textAnnotationStore: { load: () => ({ annotations: layer }) } })
  const win = harness.domain.createPinWindow(IMAGE, { source: 'capture' })
  assert.equal(win._pinData.textAnnotations, layer)
  assert.equal(win._nativePin, undefined, 'a native pin does not paint editable text layers')
  assert.equal(harness.opened.length, 0)
  assert.equal(harness.loads.length, 1)
})

test('a recovered pin that reloads its OCR scan supplement stays native with the blocks', async () => {
  const block = { text: 'hello', text_score: 1,
    box_points: [{ x: 5, y: 5 }, { x: 60, y: 5 }, { x: 60, y: 20 }, { x: 5, y: 20 }] }
  const layer = { schema: 1, layers: [], ranges: [], ocrSupplement: [block] }
  const harness = createHarness({ textAnnotationStore: { load: () => ({ annotations: layer }) } })
  const first = harness.domain.createPinWindow(IMAGE, { source: 'capture' })
  first.crash()
  const result = await harness.domain.recoverPin(harness.domain.getRecoverablePins()[0].id)
  assert.equal(result.status, 'recovered')
  assert.equal(result.window._pinData.textAnnotations, layer)
  assert.equal(result.window._nativePin, true)
  assert.equal(harness.opened.length, 2)
  assert.equal(harness.loads.length, 0)
  assert.deepEqual(harness.opened[1].payload.ocrBlocks, [block])
  result.window.close()
  assert.equal(harness.pinImages.stats().assets, 0)
})
