'use strict'

// Native pin OCR increment (round 31): the persisted OCR scan supplement is a
// read-only text layer aux_pin paints itself, and the `ocr` recognition action
// runs on the native pin. The recognized boxes arrive through the pin session
// (`ocr-blocks`) instead of the WebView-only `pin:recognition` channel.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const { createPinNativeSession } = require('../main/services/pin-native-session')
const { createPinDomain } = require('../main/domains/pin')

const root = path.join(__dirname, '..')
const IMAGE = Buffer.from([137, 80, 78, 71, 1, 2, 3, 4])
const OTHER_IMAGE = Buffer.from([137, 80, 78, 71, 9, 8, 7, 6])

function box(x, y, width, height) {
  return [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }]
}

function makeDisplay(x = 0, y = 0, width = 1920, height = 1080) {
  return {
    scaleFactor: 1,
    bounds: { x, y, width, height },
    workArea: { x, y, width, height: height - 40 }
  }
}

async function waitFor(predicate, message = 'timed out waiting for native OCR state', timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  assert.fail(message)
}

function createHarness({ recognizePin, textAnnotationStore = null, ocrEnabled = true } = {}) {
  const session = createPinNativeSession()
  const created = []
  const opened = []
  const closedNative = []
  const loads = []
  const handlers = new Map()
  const clipboardWrites = []
  const recognitionCalls = []
  const display = makeDisplay()
  const recognize = recognizePin || (async () => ({ phase: 'result', result: { text: '', textBlocks: [] } }))

  const domain = createPinDomain({
    BrowserWindow: { fromWebContents: (sender) => sender?.window || null },
    clipboard: { writeImage: () => {}, writeText: (text) => clipboardWrites.push(text) },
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
      plugins: { ocr: ocrEnabled },
      pinned: { clickThrough: false },
      ai: { targetLanguage: '中文' }
    }),
    saveImageBuffer: async () => 'saved',
    createRecognitionWindow: () => {},
    recognizePin: (action, payload, control) => {
      recognitionCalls.push({ action, payload, control })
      return recognize(action, payload, control)
    },
    getCreateCaptureWindow: () => async () => null,
    log: () => {},
    ipcMain: { on: (channel, handler) => handlers.set(channel, handler) },
    ...(textAnnotationStore ? { textAnnotationStore } : {}),
    getNativePinSession: () => session,
    canOpenNativePin: () => true,
    openNativePin: (payload) => { opened.push({ payload }); return true },
    closeNativePin: (pinId) => { closedNative.push(pinId); return { ok: true } }
  })

  return { domain, session, created, opened, closedNative, loads, handlers, clipboardWrites, recognitionCalls }
}

function commandsSince(session, pinId, cursor) {
  return session.poll(pinId, cursor).commands
}

test('a persisted OCR scan supplement is carried to the native payload bounded', () => {
  const supplement = [
    { text: '  hello  ', text_score: 0.8, box_points: box(10, 10, 50, 14) },
    { text: 'outside', text_score: 0.5, box_points: box(90, 40, 50, 14) },
    { text: '', box_points: box(0, 0, 10, 10) }
  ]
  const layer = { schema: 1, layers: [], ranges: [], ocrSupplement: supplement }
  const harness = createHarness({ textAnnotationStore: { load: () => ({ annotations: layer }) } })
  const win = harness.domain.createPinWindow(IMAGE, { source: 'capture' })

  assert.equal(win._nativePin, true, 'an ocrSupplement-only layer stays with the native pin')
  assert.equal(harness.loads.length, 0)
  assert.equal(harness.opened.length, 1)
  assert.deepEqual(harness.opened[0].payload.ocrBlocks, [
    { text: 'hello', text_score: 0.8, box_points: box(10, 10, 50, 14) }
  ])
  assert.equal(harness.opened[0].payload.ocr, true)
  win._closed()
})

test('the ocr recognition action goes native, runs after ready and streams blocks into the session', async () => {
  let finishRecognition
  const harness = createHarness({
    recognizePin: () => new Promise((resolve) => { finishRecognition = resolve })
  })
  const { pinWindow } = harness.domain.pinFromCapture({ sender: {} }, IMAGE, {}, 'ocr')
  const pinId = harness.opened[0].payload.pinId
  assert.equal(harness.opened.length, 1, 'the ocr action opens the native pin')
  assert.equal(harness.loads.length, 0, 'no pin.html for the native ocr path')
  assert.equal(pinWindow._pendingRecognition, 'ocr')
  assert.equal(harness.recognitionCalls.length, 0, 'recognition waits for the ready gate')

  assert.equal((await harness.session.act(pinId, 'ready', {})).ok, true)
  await waitFor(() => harness.recognitionCalls.length === 1)
  assert.equal(harness.recognitionCalls[0].action, 'ocr')
  await waitFor(() => commandsSince(harness.session, pinId, 0).some((command) =>
    command.type === 'ocr-status' && command.phase === 'recognizing'))
  assert.equal(pinWindow._pendingRecognition, '', 'the pending action is consumed once')

  finishRecognition({
    phase: 'result',
    result: {
      text: 'hello\nworld',
      imageWidth: 200,
      imageHeight: 100,
      textBlocks: [
        { text: 'hello', text_score: 0.9, box_points: box(20, 20, 100, 20) },
        { text: 'world', text_score: 0.8, box_points: box(20, 60, 80, 20) }
      ]
    }
  })
  await waitFor(() => commandsSince(harness.session, pinId, 0).some((command) => command.type === 'ocr-blocks'))
  const blocksCommand = commandsSince(harness.session, pinId, 0).find((command) => command.type === 'ocr-blocks')
  assert.deepEqual(blocksCommand.blocks, [
    { text: 'hello', text_score: 0.9, box_points: box(10, 10, 50, 10) },
    { text: 'world', text_score: 0.8, box_points: box(10, 30, 40, 10) }
  ])
  assert.equal(pinWindow._pinOcrText, 'hello\nworld')

  assert.equal((await harness.session.act(pinId, 'copy-ocr-text', {})).ok, true)
  assert.deepEqual(harness.clipboardWrites, ['hello\nworld'])
})

test('a native ocr trigger reports a failed recognition through ocr-status', async () => {
  const harness = createHarness({
    recognizePin: async () => { throw new Error('ocr offline') }
  })
  const win = harness.domain.createPinWindow(IMAGE, { source: 'capture' })
  const pinId = harness.opened[0].payload.pinId
  assert.equal(harness.opened[0].payload.ocr, true)
  assert.equal((await harness.session.act(pinId, 'copy-ocr-text', {})).ok, false, 'no text yet')

  assert.equal((await harness.session.act(pinId, 'ocr', {})).ok, true)
  await waitFor(() => commandsSince(harness.session, pinId, 0).some((command) =>
    command.type === 'ocr-status' && command.phase === 'failed'))
  assert.equal(harness.recognitionCalls.length, 1)
  assert.equal(win._pinRecognition, null)
})

test('without the OCR plugin the native payload hides the trigger and refuses the action', async () => {
  const harness = createHarness({ ocrEnabled: false })
  harness.domain.createPinWindow(IMAGE, { source: 'capture' })
  const pinId = harness.opened[0].payload.pinId
  assert.equal(harness.opened[0].payload.ocr, false)
  assert.equal((await harness.session.act(pinId, 'ocr', {})).ok, false)
  assert.equal(harness.recognitionCalls.length, 0)
})

test('replacing the picture clears the native OCR layer command and the copied text', async () => {
  const harness = createHarness({
    recognizePin: async () => ({
      phase: 'result',
      result: { text: 'old', textBlocks: [{ text: 'old', box_points: box(0, 0, 20, 10) }] }
    })
  })
  const win = harness.domain.createPinWindow(IMAGE, { source: 'capture' })
  const pinId = harness.opened[0].payload.pinId
  await harness.session.act(pinId, 'ocr', {})
  await waitFor(() => commandsSince(harness.session, pinId, 0).some((command) => command.type === 'ocr-blocks'))
  assert.equal(win._pinOcrText, 'old')
  const cursor = harness.session.poll(pinId, 0).cursor

  harness.domain.updatePinWindow(win, OTHER_IMAGE, { source: 'pin-reannotate' })
  const cleared = commandsSince(harness.session, pinId, cursor).filter((command) => command.type === 'ocr-blocks')
  assert.equal(cleared.length, 1)
  assert.deepEqual(cleared[0].blocks, [])
  assert.equal(win._pinOcrText, '')
  assert.equal((await harness.session.act(pinId, 'copy-ocr-text', {})).ok, false)
})
