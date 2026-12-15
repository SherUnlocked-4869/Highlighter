'use strict'

// Native pin windows: while the pin domain still owns the state, a plain bitmap
// pin is drawn by `HighlighterGui.exe --window pin` and this suite pins the
// main-process half of that contract (session queue, action routing, fallbacks).

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const { createPinNativeSession } = require('../main/services/pin-native-session')
const { createPinDomain } = require('../main/domains/pin')

const root = path.join(__dirname, '..')
const IMAGE = Buffer.from([137, 80, 78, 71, 1, 2, 3, 4])

function makeDisplay(x = 0, y = 0, width = 1920, height = 1080) {
  return {
    scaleFactor: 1,
    bounds: { x, y, width, height },
    workArea: { x, y, width, height: height - 40 }
  }
}

function createNativeHarness({ canOpen = () => true, openResult = null } = {}) {
  const session = createPinNativeSession()
  const created = []
  const opened = []
  const closedNative = []
  const loads = []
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
      const win = {
        _ops: [],
        _ignoreMouse: [],
        _bounds: [],
        _events: new Map(),
        isDestroyed: () => false,
        getBounds: () => ({ ...current }),
        setBounds: (bounds) => { current = { ...current, ...bounds }; win._bounds.push(bounds) },
        setPosition: () => {},
        setContentSize: () => {},
        setAlwaysOnTop: () => {},
        setOpacity: () => {},
        setIgnoreMouseEvents: (ignore, options) => { win._ignoreMouse.push({ ignore, options }) },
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
        }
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
    canOpenNativePin: () => canOpen() === true,
    openNativePin: (payload, hooks) => {
      const result = typeof openResult === 'function' ? openResult(payload, hooks) : true
      if (result === false) return false
      opened.push({ payload, hooks })
      return true
    },
    closeNativePin: (pinId) => { closedNative.push(pinId); return { ok: true } }
  })

  return { domain, session, created, opened, closedNative, loads, handlers }
}

function commandsSince(session, pinId, cursor) {
  return session.poll(pinId, cursor).commands
}

test('the pin session queues commands per pin and tracks its cursor', () => {
  const session = createPinNativeSession()
  assert.equal(session.register('pin-a', { act: async (action) => ({ action }) }), true)
  assert.equal(session.register('pin-a', {}), false, 'duplicate ids are refused')
  assert.equal(session.register('', {}), false, 'an empty id is refused')

  assert.equal(session.enqueue('pin-a', { type: 'show' }), true)
  assert.equal(session.enqueue('pin-a', { type: 'opacity', value: 0.5 }), true)
  assert.equal(session.enqueue('pin-missing', { type: 'show' }), false)

  const first = session.poll('pin-a', 0)
  assert.equal(first.closed, false)
  assert.equal(first.cursor, 2)
  assert.deepEqual(first.commands.map((command) => command.type), ['show', 'opacity'])
  assert.deepEqual(first.commands.map((command) => command.seq), [1, 2])

  const drained = session.poll('pin-a', 2)
  assert.equal(drained.cursor, 2)
  assert.deepEqual(drained.commands, [])
  assert.equal(session.poll('pin-missing', 0).closed, true)
  assert.equal(session.has('pin-a'), true)
  assert.equal(session.unregister('pin-a'), true)
  assert.equal(session.poll('pin-a', 0).closed, true)
})

test('the pin session routes actions and window exits to the owning handler', async () => {
  const session = createPinNativeSession()
  const calls = []
  session.register('pin-b', {
    act: async (action, params) => { calls.push([action, params]); return { ok: true } },
    exited: () => calls.push(['exited'])
  })
  assert.deepEqual(await session.act('pin-b', 'ready', {}), { ok: true })
  assert.equal(await session.act('pin-missing', 'ready', {}), null)
  assert.equal(session.handleExit('pin-b'), true)
  assert.equal(session.handleExit('pin-missing'), false)
  assert.deepEqual(calls.map((call) => call[0]), ['ready', 'exited'])
})

test('a plain pin opens the native window with the full initial payload', () => {
  const harness = createNativeHarness()
  const win = harness.domain.createPinWindow(IMAGE, { source: 'capture', scaleFactor: 1 })
  assert.equal(harness.opened.length, 1)
  assert.equal(harness.loads.length, 0, 'the native pin never loads pin.html')
  assert.equal(win._nativePin, true)

  const { payload } = harness.opened[0]
  assert.equal(payload.pinId, win._pinId)
  assert.equal(payload.imageBase64, IMAGE.toString('base64'))
  assert.equal(payload.width, 100)
  assert.equal(payload.height, 50)
  assert.equal(payload.annotate, true, 'a plain bitmap pin offers the annotate entry')
  assert.equal(payload.windowX, 0)
  assert.equal(payload.windowY, 0)
  assert.equal(payload.windowWidth, 100)
  assert.equal(payload.windowHeight, 50)
  assert.equal(payload.opacity, 1)
  assert.equal(payload.alwaysOnTop, true)
  assert.equal(payload.clickThrough, false)
  assert.equal(harness.session.has(payload.pinId), true)
})

test('ready reveals the pin and every native action round-trips through the pin state', async () => {
  const harness = createNativeHarness()
  const win = harness.domain.createPinWindow(IMAGE, { source: 'capture' })
  const pinId = harness.opened[0].payload.pinId

  assert.equal(win._pinVisible, false)
  assert.equal((await harness.session.act(pinId, 'ready', {})).ok, true)
  assert.equal(win._pinVisible, true)
  const revealed = harness.session.poll(pinId, 0)
  assert.ok(revealed.commands.some((command) => command.type === 'show'))
  assert.ok(revealed.commands.some((command) => command.type === 'always-on-top'))
  await new Promise(setImmediate)
  const afterReveal = commandsSince(harness.session, pinId, revealed.cursor)
  assert.ok(afterReveal.some((command) => command.type === 'opacity' && command.value === 1))
  assert.ok(afterReveal.some((command) => command.type === 'focus'))
  let cursor = harness.session.poll(pinId, 0).cursor

  let result = await harness.session.act(pinId, 'click-through', { enabled: true })
  assert.equal(result.clickThrough, true)
  assert.equal(win._pinData.clickThrough, true)
  let commands = commandsSince(harness.session, pinId, cursor)
  assert.ok(commands.some((command) => command.type === 'click-through' && command.enabled === true))
  const clickCursor = harness.session.poll(pinId, 0).cursor
  cursor = harness.session.poll(pinId, 0).cursor

  result = await harness.session.act(pinId, 'click-through', { enabled: false })
  assert.equal(win._pinData.clickThrough, false)
  assert.ok(commandsSince(harness.session, pinId, clickCursor).some((command) =>
    command.type === 'click-through' && command.enabled === false))
  cursor = harness.session.poll(pinId, 0).cursor

  result = await harness.session.act(pinId, 'opacity', { value: 0.4 })
  assert.ok(Math.abs(result.opacity - 0.4) < 1e-6)
  assert.ok(Math.abs(win._pinData.opacity - 0.4) < 1e-6)

  result = await harness.session.act(pinId, 'zoom', { value: 1.5 })
  assert.equal(result.zoom, 1.5)
  assert.equal(win._pinData.zoom, 1.5)

  result = await harness.session.act(pinId, 'rotate', { value: 90 })
  assert.equal(result.rotation, 90)
  assert.equal(win._pinData.rotation, 90)
  assert.deepEqual(
    { width: win.getBounds().width, height: win.getBounds().height },
    { width: 75, height: 150 },
    'a quarter turn swaps the zoomed window box like the WebView pin'
  )
  commands = commandsSince(harness.session, pinId, cursor)
  assert.ok(commands.some((command) => command.type === 'bounds' && command.width === 75))
  cursor = harness.session.poll(pinId, 0).cursor

  result = await harness.session.act(pinId, 'always-on-top', { enabled: false })
  assert.equal(result.alwaysOnTop, false)
  assert.equal(win._pinData.alwaysOnTop, false)
  assert.ok(commandsSince(harness.session, pinId, cursor).some((command) =>
    command.type === 'always-on-top' && command.enabled === false))
})

test('a native move updates the owned bounds and snap state', async () => {
  const harness = createNativeHarness()
  const win = harness.domain.createPinWindow(IMAGE, { source: 'capture' })
  const pinId = harness.opened[0].payload.pinId
  await harness.session.act(pinId, 'ready', {})
  const result = await harness.session.act(pinId, 'moved', {
    x: 320, y: 200, width: 100, height: 50, altKey: true
  })
  assert.equal(result.dragged, true)
  assert.deepEqual(win.getBounds(), { x: 320, y: 200, width: 100, height: 50 })
  assert.equal(win._pinMove, null, 'the move-end path clears the drag marker')
})

test('closing from the native window tears the pin down and releases the session', async () => {
  const harness = createNativeHarness()
  const win = harness.domain.createPinWindow(IMAGE, { source: 'capture' })
  const pinId = harness.opened[0].payload.pinId
  await harness.session.act(pinId, 'ready', {})
  assert.equal((await harness.session.act(pinId, 'close', {})).ok, true)
  assert.equal(harness.domain.ownsWindow(win), false)
  assert.equal(harness.domain.getPinnedCount(), 0)
  assert.equal(harness.session.has(pinId), false)
  assert.deepEqual(harness.closedNative, [pinId])
})

test('a native window that exits on its own closes the pin it owned', () => {
  const harness = createNativeHarness()
  const win = harness.domain.createPinWindow(IMAGE, { source: 'capture' })
  const { payload, hooks } = harness.opened[0]
  assert.equal(typeof hooks.onExit, 'function')
  hooks.onExit()
  assert.equal(harness.domain.ownsWindow(win), false)
  assert.equal(harness.session.has(payload.pinId), false)
  assert.deepEqual(harness.closedNative, [payload.pinId])
})

test('ocr and translate recognition go native while annotate keeps the WebView window', () => {
  for (const action of ['ocr', 'translate']) {
    const harness = createNativeHarness()
    const { pinWindow } = harness.domain.pinFromCapture({ sender: {} }, IMAGE, {}, action)
    assert.equal(harness.opened.length, 1, `${action} opens the native pin`)
    assert.equal(harness.loads.length, 0)
    assert.equal(harness.opened[0].payload.ocr, true)
    assert.equal(harness.opened[0].payload.ocrBlocks.length, 0)
    assert.equal(pinWindow._pendingRecognition, action, `${action} waits for ready`)
  }

  const annotate = createNativeHarness()
  annotate.domain.pinFromCapture({ sender: {} }, IMAGE, {}, 'annotate')
  assert.equal(annotate.opened.length, 0, 'annotate still needs the editable WebView layers')
  assert.equal(annotate.loads.length, 1)

  const plain = createNativeHarness()
  plain.domain.pinFromCapture({ sender: {} }, IMAGE, {}, '')
  assert.equal(plain.opened.length, 1)
  assert.equal(plain.loads.length, 0)
})

test('a failed native spawn falls back to the WebView pin without leaking a session entry', () => {
  const harness = createNativeHarness({ openResult: () => false })
  const win = harness.domain.createPinWindow(IMAGE, { source: 'capture' })
  assert.equal(harness.loads.length, 1)
  assert.equal(harness.opened.length, 0)
  assert.equal(win._nativePin, undefined)
  assert.deepEqual(harness.session.list(), [])
})

test('a disabled native entry never calls the opener', () => {
  const harness = createNativeHarness({ canOpen: () => false })
  harness.domain.createPinWindow(IMAGE, { source: 'capture' })
  assert.equal(harness.opened.length, 0)
  assert.equal(harness.loads.length, 1)
})
