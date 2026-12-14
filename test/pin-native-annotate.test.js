'use strict'

// Native pin annotate re-entry: the native toolbar's Annotate button sends
// `pin.action annotate`; the pin domain reopens the capture editor on the pin's
// stored pixels (freezing a live pin first, exactly like the WebView context
// menu), and a re-annotation save (updatePinWindow) reaches the native window
// as a pin-session `image` command plus the display state it changed.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const { readSource } = require('./helpers/source-read')
const { createPinNativeSession } = require('../main/services/pin-native-session')
const { createPinDomain } = require('../main/domains/pin')

const root = path.join(__dirname, '..')
const SELECTION = [10, 20, 50, 60]

// A PNG header is all readPngSize needs (it reads the IHDR width/height).
function pngOf(width, height, tag = 0) {
  const buffer = Buffer.alloc(24)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buffer, 0)
  buffer.writeUInt32BE(13, 8)
  buffer.write('IHDR', 12, 'ascii')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  return tag ? Buffer.concat([buffer, Buffer.from([tag])]) : buffer
}

function source(hwnd = 301) {
  return { hwnd, pid: 15, client: [0, 0, 100, 100], crop: SELECTION, dpi: 96 }
}

function createFakePinImages() {
  const assets = new Map()
  const refs = new Map()
  let sequence = 0
  return {
    assets,
    add: ({ bytes, mime }) => {
      const id = `pin-image-${++sequence}`
      assets.set(id, { bytes, mime })
      refs.set(id, 1)
      return id
    },
    read: async (id) => {
      const entry = assets.get(id)
      if (!entry) throw new Error('pin image released')
      return entry
    },
    retain: (id) => {
      if (!assets.has(id)) return false
      refs.set(id, (refs.get(id) || 0) + 1)
      return true
    },
    release: (id) => {
      if (!assets.has(id)) return
      const next = (refs.get(id) || 1) - 1
      if (next > 0) { refs.set(id, next); return }
      refs.delete(id)
      assets.delete(id)
    },
    stats: () => ({ resident: 0, assets: assets.size, handles: 0 })
  }
}

function createHarness({ canOpenLive = false } = {}) {
  const session = createPinNativeSession()
  const pinImages = createFakePinImages()
  const opened = []
  const closedNative = []
  const loads = []
  const sends = []
  const captures = []
  const streams = []
  const handlers = new Map()
  const display = {
    scaleFactor: 1,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 }
  }
  const domain = createPinDomain({
    BrowserWindow: { fromWebContents: (sender) => sender?.window || null },
    clipboard: { writeImage: () => {} },
    nativeImage: {
      createFromBuffer: () => ({
        getSize: () => ({ width: 0, height: 0 }),
        toDataURL: () => 'data:image/png;base64,AA==',
        isEmpty: () => false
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
      let current = { x: 0, y: 0, width: 100, height: 50 }
      const listeners = new Map()
      const win = {
        _events: listeners,
        isDestroyed: () => false,
        getBounds: () => ({ ...current }),
        setBounds: (bounds) => { current = { ...current, ...bounds } },
        setPosition: () => {},
        setContentSize: () => {},
        setAlwaysOnTop: () => {},
        setOpacity: () => {},
        setIgnoreMouseEvents: () => {},
        show: () => { win._shown = true },
        hide: () => { win._hidden = true },
        showInactive: () => {},
        moveTop: () => {},
        focus: () => {},
        isVisible: () => true,
        loadFile: (file) => { loads.push(file); return Promise.resolve() },
        close: () => { for (const callback of listeners.get('close') || []) callback(); for (const callback of listeners.get('closed') || []) callback() },
        destroy: () => { win._destroyed = true },
        on: (event, callback) => {
          if (!listeners.has(event)) listeners.set(event, [])
          listeners.get(event).push(callback)
        },
        getNativeWindowHandle: () => Buffer.from([1, 2, 3, 4])
      }
      win.webContents = {
        window: win,
        isDestroyed: () => false,
        send: (channel, payload) => { sends.push({ channel, payload }) }
      }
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
    pinImages,
    getCreateCaptureWindow: () => async (options) => {
      captures.push(options)
      return { isDestroyed: () => false, close: () => {} }
    },
    log: () => {},
    ipcMain: { on: (channel, handler) => handlers.set(channel, handler) },
    getNativePinSession: () => session,
    canOpenNativePin: () => true,
    canOpenNativeLivePin: () => canOpenLive,
    openNativePin: (payload, hooks) => { opened.push({ payload, hooks }); return true },
    closeNativePin: (pinId) => { closedNative.push(pinId); return { ok: true } },
    startLiveWindowFrames: (_paths, region, options) => {
      const stream = { region, options, stopped: false }
      streams.push(stream)
      return { stop: () => { stream.stopped = true } }
    }
  })
  return { domain, session, pinImages, opened, closedNative, loads, sends, captures, streams, handlers }
}

function commandsSince(session, pinId, cursor) {
  return session.poll(pinId, cursor).commands
}

async function flushAsync() {
  for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setImmediate(resolve))
}

test('the native pin payload offers annotate for a plain bitmap pin', () => {
  const harness = createHarness()
  const win = harness.domain.createPinWindow(pngOf(100, 50), { source: 'capture' })
  assert.equal(win._nativePin, true)
  assert.equal(harness.opened.length, 1)
  assert.equal(harness.opened[0].payload.annotate, true)
  assert.equal(harness.loads.length, 0, 'no WebView pin is loaded')
})

test('an opted-in native live pin is annotate-eligible too', () => {
  const harness = createHarness({ canOpenLive: true })
  const win = harness.domain.createPinWindow(pngOf(100, 50), { liveClean: true })
  assert.equal(win._nativePin, true)
  assert.equal(harness.opened[0].payload.annotate, true)
})

test('auxiliary.rs routes the native StartAnnotation action to pin.action annotate', () => {
  const auxiliary = readSource('native/gui/src/auxiliary.rs')
  assert.doesNotMatch(auxiliary, /PinAction::StartAnnotation \| PinAction::None => \{\}/,
    'the old no-op arm must be gone')
  const start = auxiliary.indexOf('PinAction::StartAnnotation =>')
  assert.ok(start > 0, 'the StartAnnotation arm exists')
  const arm = auxiliary.slice(start, auxiliary.indexOf('PinAction::None => {}', start))
  assert.match(arm, /self\.bridge\.call\(\s*"pin\.action",/)
  assert.match(arm, /"pinId": pin_id/)
  assert.match(arm, /"action": "annotate"/)
  // Only a frame that carries BOTH a generation and a sequence is acknowledged
  // with frame-shown; the re-annotation image command carries neither.
  assert.match(auxiliary, /if let \(Some\(generation\), Some\(sequence\)\) = \(ack\.generation, ack\.sequence\)/)
})

test('a native annotate action reopens the capture editor on the pin pixels and hides the pin', async () => {
  const harness = createHarness()
  const original = pngOf(100, 50, 1)
  const win = harness.domain.createPinWindow(original, { source: 'capture' })
  const pinId = harness.opened[0].payload.pinId
  await harness.session.act(pinId, 'ready', {})
  const cursor = harness.session.poll(pinId, 0).cursor

  const result = await harness.session.act(pinId, 'annotate', {})
  assert.deepEqual(result, { ok: true })
  assert.equal(harness.captures.length, 1, 'the capture editor was opened exactly once')
  const options = harness.captures[0]
  assert.equal(options.source, 'pin-reannotate')
  assert.equal(options.mode, 'image')
  assert.equal(options.autoAction, '')
  assert.equal(options.editPin, true)
  assert.equal(options.editingPinWindow, win)
  assert.equal(options.pinEditable, null, 'a flat native pin has no vector snapshot')
  assert.deepEqual(options.imageBuffer, original, 'the editor reads the pin stored pixels')
  assert.ok(options.windowBounds.width > 0 && options.windowBounds.height > 0)
  assert.ok(options.imageBounds.width > 0 && options.imageBounds.height > 0)
  assert.ok(options.sourceScaleFactor > 0)
  assert.ok(commandsSince(harness.session, pinId, cursor).some((command) => command.type === 'hide'),
    'the pin hides while the editor is open')
  const hideCursor = harness.session.poll(pinId, 0).cursor

  // The capture window's closed handler calls bringPinToFront(editingPinWindow);
  // for a native pin that is a `show` (plus focus) command on the pin session.
  assert.match(readSource('main/domains/capture/index.js'),
    /const pinWindow = captureWindow\._pendingPinWindow \|\| captureWindow\._editingPinWindow\n\s*if \(!pinWindow\?\._pendingRecognition \|\| pinWindow\._pinVisible\) setImmediate\(\(\) => pinDomain\?\.bringPinToFront\(pinWindow\)\)/)
  harness.domain.bringPinToFront(win)
  const afterCancel = commandsSince(harness.session, pinId, hideCursor)
  assert.ok(afterCancel.some((command) => command.type === 'show'), 'cancel brings the native pin back')
  assert.ok(afterCancel.some((command) => command.type === 'focus'))
})

test('a native live pin is frozen before its capture editor opens', async () => {
  const harness = createHarness({ canOpenLive: true })
  const win = harness.domain.createPinWindow(pngOf(100, 50), { liveClean: true })
  const pinId = harness.opened[0].payload.pinId
  harness.domain.startLivePin(win, SELECTION)
  await harness.session.act(pinId, 'ready', {})
  assert.ok(harness.domain.getLivePinSession(win), 'the live session is running after ready')
  const cursor = harness.session.poll(pinId, 0).cursor
  const result = await harness.session.act(pinId, 'annotate', {})
  assert.deepEqual(result, { ok: true })
  assert.equal(harness.domain.getLivePinSession(win), null, 'the live session was disposed by the freeze')
  assert.equal(harness.streams[0].stopped, true, 'the frame stream stopped before the editor opened')
  assert.equal(harness.captures.length, 1)
  assert.equal(harness.captures[0].source, 'pin-reannotate')
  assert.ok(commandsSince(harness.session, pinId, cursor).some((command) => command.type === 'hide'))
})

test('a live pin whose session cannot freeze refuses annotate and stays live', async () => {
  const harness = createHarness({ canOpenLive: true })
  const win = harness.domain.createPinWindow(pngOf(100, 50), { liveClean: true })
  const pinId = harness.opened[0].payload.pinId
  harness.domain.startLivePin(win, SELECTION)
  await harness.session.act(pinId, 'ready', {})
  const live = harness.domain.getLivePinSession(win)
  live.reason = 'source-protected'
  const cursor = harness.session.poll(pinId, 0).cursor
  const result = await harness.session.act(pinId, 'annotate', {})
  assert.deepEqual(result, { ok: false })
  assert.equal(harness.captures.length, 0)
  assert.equal(harness.domain.getLivePinSession(win), live, 'the live pin was not frozen or disposed')
  assert.equal(commandsSince(harness.session, pinId, cursor).some((command) => command.type === 'hide'), false)
})

test('updatePinWindow pushes the annotated PNG and reset display state to the native pin', async () => {
  const harness = createHarness()
  const win = harness.domain.createPinWindow(pngOf(100, 50), { source: 'capture' })
  const pinId = harness.opened[0].payload.pinId
  await harness.session.act(pinId, 'ready', {})
  // Simulate a zoomed native pin: re-annotation resets the JS zoom to 1, so the
  // native state must be told too or it would keep drawing at the old scale.
  win._pinData.zoom = 1.5
  const cursor = harness.session.poll(pinId, 0).cursor
  const previousImageId = win._pinData.imageId
  const annotated = pngOf(140, 90, 7)

  harness.domain.updatePinWindow(win, annotated, { source: 'pin-reannotate' })
  await flushAsync()

  const commands = commandsSince(harness.session, pinId, cursor)
  const images = commands.filter((command) => command.type === 'image')
  assert.equal(images.length, 1, 'one image command carries the replacement')
  assert.equal(images[0].imageBase64, annotated.toString('base64'))
  assert.equal(images[0].width, 140)
  assert.equal(images[0].height, 90)
  assert.equal(images[0].generation, undefined, 'not a live frame: no generation')
  assert.equal(images[0].sequence, undefined, 'not a live frame: no sequence/ack')
  assert.ok(commands.some((command) => command.type === 'zoom' && command.value === 1),
    'the native pin zoom follows the reset JS zoom')
  assert.ok(commands.some((command) => command.type === 'bounds' && command.width === 140 && command.height === 90))
  assert.equal(win._pinData.zoom, 1)
  assert.equal(harness.pinImages.assets.has(previousImageId), false, 'the previous image lease was released')
  assert.equal(harness.pinImages.assets.has(win._pinData.imageId), true, 'the new image is owned')
})
