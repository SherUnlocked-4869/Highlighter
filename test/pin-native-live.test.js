'use strict'

// Native pin live-window frames (opt-in): the live session's frames path sends
// its PNGs as `image` pin commands instead of the WebView's `pin:live-frame`
// IPC, and the native pin acknowledges each frame with `frame-shown` so the
// live session can release its in-flight frame and publish the next one.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const { readSource } = require('./helpers/source-read')
const { createPinNativeSession } = require('../main/services/pin-native-session')
const { createPinDomain } = require('../main/domains/pin')

const root = path.join(__dirname, '..')
const IMAGE = Buffer.from([137, 80, 78, 71, 1, 2, 3, 4])
const SELECTION = [10, 20, 50, 60]

function makeDisplay(x = 0, y = 0, width = 1920, height = 1080) {
  return {
    scaleFactor: 1,
    bounds: { x, y, width, height },
    workArea: { x, y, width, height: height - 40 }
  }
}

// A PNG header is all readPngSize needs (it only reads the IHDR width/height).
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

function createHarness({ canOpenLive = true } = {}) {
  const session = createPinNativeSession()
  const opened = []
  const closedNative = []
  const loads = []
  const sends = []
  const streams = []
  const handlers = new Map()
  const display = makeDisplay()

  const domain = createPinDomain({
    BrowserWindow: { fromWebContents: (sender) => sender?.window || null },
    clipboard: { writeImage: () => {} },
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
    rootDirectory: root,
    createLocalWindow: () => {
      let current = { x: 0, y: 0, width: 100, height: 50 }
      const listeners = new Map()
      const win = {
        _bounds: [],
        _events: listeners,
        isDestroyed: () => false,
        getBounds: () => ({ ...current }),
        setBounds: (bounds) => { current = { ...current, ...bounds }; win._bounds.push(bounds) },
        setPosition: () => {},
        setContentSize: () => {},
        setAlwaysOnTop: () => {},
        setOpacity: () => {},
        setIgnoreMouseEvents: () => {},
        show: () => {},
        hide: () => {},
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
        // A real BrowserWindow always exposes a native handle: the native-pin
        // gate, not a missing handle, is what keeps live pins off the DWM path.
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
    getCreateCaptureWindow: () => async () => null,
    log: () => {},
    ipcMain: { on: (channel, handler) => handlers.set(channel, handler) },
    getNativePinSession: () => session,
    canOpenNativePin: () => true,
    canOpenNativeLivePin: () => canOpenLive,
    openNativePin: (payload, hooks) => { opened.push({ payload, hooks }); return true },
    closeNativePin: (pinId) => { closedNative.push(pinId); return { ok: true } },
    // The live session calls this instead of spawning the window-frames helper.
    startLiveWindowFrames: (_paths, region, options) => {
      const stream = { region, options, stopped: false }
      streams.push(stream)
      return { stop: () => { stream.stopped = true } }
    }
  })

  return { domain, session, opened, closedNative, loads, sends, streams, handlers }
}

function imageCommands(session, pinId, since) {
  return session.poll(pinId, since).commands.filter((command) => command.type === 'image')
}

test('an opted-in live pin starts the frames stream only after the native ready gate', async () => {
  const harness = createHarness()
  const win = harness.domain.createPinWindow(IMAGE, { liveClean: true })
  assert.equal(win._nativePin, true)
  const pinId = harness.opened[0].payload.pinId
  assert.equal(harness.streams.length, 0, 'no frames before the window is ready')

  harness.domain.startLivePin(win, SELECTION)
  assert.equal(harness.domain.getLivePinSession(win), null)
  assert.equal(harness.streams.length, 0)

  assert.equal((await harness.session.act(pinId, 'ready', {})).ok, true)
  assert.equal(harness.streams.length, 1)
  assert.deepEqual(harness.streams[0].region, SELECTION)
  const live = harness.domain.getLivePinSession(win)
  assert.equal(live.mode, 'frames', 'the hidden BrowserWindow shell cannot drive the DWM presentation')
  assert.equal(win._pendingLiveSelection, null)
  assert.equal(harness.sends.some(({ channel }) => channel === 'pin:live-frame'), false)
})

test('frames arrive as image commands and wait for the frame-shown acknowledgement', async () => {
  const harness = createHarness()
  const win = harness.domain.createPinWindow(IMAGE, { liveClean: true })
  const pinId = harness.opened[0].payload.pinId
  harness.domain.startLivePin(win, SELECTION)
  await harness.session.act(pinId, 'ready', {})
  const stream = harness.streams[0]
  stream.options.onSource(source())
  const cursor = harness.session.poll(pinId, 0).cursor
  const first = pngOf(50, 40, 1)
  const second = pngOf(50, 40, 2)
  stream.options.onFrame({ sequence: 1, width: 50, height: 40, png: first })
  let commands = imageCommands(harness.session, pinId, cursor)
  assert.equal(commands.length, 1)
  assert.equal(commands[0].imageBase64, first.toString('base64'))
  assert.equal(commands[0].width, 50)
  assert.equal(commands[0].height, 40)
  assert.equal(commands[0].generation, harness.domain.getLivePinSession(win).generation)
  assert.equal(commands[0].sequence, 1)
  assert.equal(harness.sends.some(({ channel }) => channel === 'pin:live-frame'), false)

  // The in-flight frame blocks the next one until the native pin acknowledges it.
  stream.options.onFrame({ sequence: 2, width: 50, height: 40, png: second })
  assert.equal(imageCommands(harness.session, pinId, cursor).length, 1)
  let after = harness.session.poll(pinId, 0).cursor
  assert.deepEqual(
    await harness.session.act(pinId, 'frame-shown', { generation: commands[0].generation, sequence: 99 }),
    { ok: false },
    'a stale sequence does not release the in-flight frame'
  )
  assert.equal(imageCommands(harness.session, pinId, after).length, 0)
  assert.deepEqual(
    await harness.session.act(pinId, 'frame-shown', { generation: commands[0].generation, sequence: 1 }),
    { ok: true }
  )
  const live = harness.domain.getLivePinSession(win)
  assert.deepEqual(live.last, first, 'the acknowledged frame is the one copy/save snapshot')
  assert.equal(live.state, 'live')

  assert.equal(harness.session.poll(pinId, 0).commands.filter((c) => c.type === 'image').length, 1,
    'the superseded frame is dropped from the replay queue')
  commands = imageCommands(harness.session, pinId, after)
  assert.equal(commands.length, 1, 'the acknowledged frame releases the pending one')
  assert.equal(commands[0].sequence, 2)
  assert.equal(commands[0].imageBase64, second.toString('base64'))
  assert.deepEqual(
    await harness.session.act(pinId, 'frame-shown', { generation: commands[0].generation, sequence: 2 }),
    { ok: true }
  )
  assert.deepEqual(harness.domain.getLivePinSession(win).last, second)
})

test('closing the native live pin stops its frame stream', async () => {
  const harness = createHarness()
  const win = harness.domain.createPinWindow(IMAGE, { liveClean: true })
  const pinId = harness.opened[0].payload.pinId
  harness.domain.startLivePin(win, SELECTION)
  await harness.session.act(pinId, 'ready', {})
  assert.equal(harness.streams.length, 1)
  win.close()
  assert.equal(harness.streams[0].stopped, true)
  assert.equal(harness.domain.getLivePinSession(win), null)
  assert.equal(harness.session.has(pinId), false)
  assert.deepEqual(harness.closedNative, [pinId])
})

test('a superseded image frame is dropped from the pin session queue', () => {
  const session = createPinNativeSession()
  assert.equal(session.register('pin-a', {}), true)
  session.enqueue('pin-a', { type: 'image', imageBase64: 'a', sequence: 1 })
  session.enqueue('pin-a', { type: 'bounds', x: 1, y: 2, width: 3, height: 4 })
  session.enqueue('pin-a', { type: 'image', imageBase64: 'b', sequence: 2 })
  const polled = session.poll('pin-a', 0)
  assert.deepEqual(polled.commands.map((command) => command.type), ['bounds', 'image'])
  assert.equal(polled.commands[1].imageBase64, 'b')
  assert.equal(polled.commands[1].sequence, 2)
  assert.deepEqual(polled.commands.map((command) => command.seq), [2, 3], 'the cursor still counts dropped commands')
})

test('hiding a native live pin suspends the stream and showing it resumes', async () => {
  const harness = createHarness()
  const win = harness.domain.createPinWindow(IMAGE, { liveClean: true })
  const pinId = harness.opened[0].payload.pinId
  harness.domain.startLivePin(win, SELECTION)
  await harness.session.act(pinId, 'ready', {})
  assert.equal(harness.streams.length, 1)
  win.hide()
  assert.equal(harness.streams[0].stopped, true)
  assert.equal(harness.domain.getLivePinSession(win).state, 'paused')
  win.show()
  assert.equal(harness.streams.length, 2)
  assert.equal(harness.domain.getLivePinSession(win).state, 'waiting')
})

test('a live pin stays on the WebView window until the native-live opt-in is on', () => {
  const gated = createHarness({ canOpenLive: false })
  const win = gated.domain.createPinWindow(IMAGE, { liveClean: true })
  assert.equal(win._nativePin, undefined)
  assert.equal(gated.opened.length, 0)
  assert.equal(gated.loads.length, 1)
  assert.equal(gated.streams.length, 0)

  const opted = createHarness()
  const native = opted.domain.createPinWindow(IMAGE, { liveClean: true })
  assert.equal(native._nativePin, true)
  assert.equal(opted.opened.length, 1)

  const plain = createHarness({ canOpenLive: false })
  const bitmap = plain.domain.createPinWindow(IMAGE, {})
  assert.equal(bitmap._nativePin, true, 'the opt-in only gates live-window pins')
  assert.equal(plain.opened.length, 1)
})

test('capture start-live-pin delegates host eligibility and main gates it by env', () => {
  const capture = readSource('main/domains/capture/index.js')
  const block = capture.slice(
    capture.indexOf('startLivePin: (event'),
    capture.indexOf('openRecognition: (event')
  )
  assert.ok(block.includes("pinDomain.pinFromCapture(event, buffer, { ...meta, skipHistory }, '')"))
  assert.doesNotMatch(block, /disableNative/)
  const main = readSource('main.js')
  assert.match(main, /canOpenNativeLivePin: \(\) => guiHost\?\.enabled\?\.\(\) === true && process\.env\.HIGHLIGHTER_NATIVE_PIN_LIVE === '1'/)
})
