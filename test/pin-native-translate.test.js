'use strict'

// Round 33: the capture translate action runs on the native pin instead of the
// WebView. The translate result streams through the same pin-session text layer
// as OCR (`ocr-blocks` / `ocr-status`), using the translated paragraph quads the
// WebView OcrTextOverlay draws (an untranslated paragraph falls back to its
// source lines).

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const { readSource } = require('./helpers/source-read')
const { createPinNativeSession } = require('../main/services/pin-native-session')
const { createPinDomain } = require('../main/domains/pin')
const { planNativePinView } = require('../main/services/pin-native-view-export')

const root = path.join(__dirname, '..')
const IMAGE = Buffer.from([137, 80, 78, 71, 1, 2, 3, 4])
const OTHER_IMAGE = Buffer.from([137, 80, 78, 71, 9, 8, 7, 6])

function box(x, y, width, height) {
  return [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }]
}

function makeDisplay() {
  return {
    scaleFactor: 1,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 }
  }
}

async function waitFor(predicate, message = 'timed out waiting for native translate state', timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  assert.fail(message)
}

function createHarness({ recognizePin, ocrEnabled = true } = {}) {
  const session = createPinNativeSession()
  const opened = []
  const loads = []
  const clipboardWrites = []
  const recognitionCalls = []
  const handlers = new Map()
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
        _events: new Map(),
        isDestroyed: () => false,
        getBounds: () => ({ ...current }),
        setBounds: (bounds) => { current = { ...current, ...bounds } },
        setPosition: () => {},
        setContentSize: () => {},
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
        }
      }
      win.webContents = { window: win, isDestroyed: () => false, send: () => {} }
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
    getNativePinSession: () => session,
    canOpenNativePin: () => true,
    openNativePin: (payload) => { opened.push({ payload }); return true },
    closeNativePin: () => ({ ok: true })
  })

  return { domain, session, opened, loads, clipboardWrites, recognitionCalls }
}

function commandsSince(session, pinId, cursor) {
  return session.poll(pinId, cursor).commands
}

function ocrBlocksCommands(session, pinId) {
  return commandsSince(session, pinId, 0).filter((command) => command.type === 'ocr-blocks')
}

// Source OCR blocks and paragraphs in the shape buildParagraphs() produces for
// a translationResult: textBlocks carry lineId/paragraphId and paragraph.quad
// is the union quad of the source lines.
function translationResult(firstTranslation, secondTranslation) {
  return {
    text: [firstTranslation || 'hello world', secondTranslation || 'plain'].join('\n\n'),
    sourceText: 'hello world\n\nplain',
    imageWidth: 200,
    imageHeight: 100,
    textBlocks: [
      { text: 'hello', text_score: 0.9, box_points: box(20, 10, 100, 16), lineId: 'l1', paragraphId: 'p1', readingIndex: 0 },
      { text: 'world', text_score: 0.8, box_points: box(20, 30, 100, 16), lineId: 'l2', paragraphId: 'p1', readingIndex: 1 },
      { text: 'plain', text_score: 0.7, box_points: box(20, 50, 100, 16), lineId: 'l3', paragraphId: 'p2', readingIndex: 2 }
    ],
    paragraphs: [
      {
        id: 'p1', index: 0, readingIndex: 0, kind: 'body', orientation: 'horizontal',
        lines: [
          { lineId: 'l1', sourceIndex: 0, text: 'hello', sourceQuad: box(20, 10, 100, 16) },
          { lineId: 'l2', sourceIndex: 1, text: 'world', sourceQuad: box(20, 30, 100, 16) }
        ],
        quad: { points: box(20, 10, 100, 36) },
        sourceText: 'hello world',
        status: firstTranslation ? 'done' : 'pending',
        ...(firstTranslation ? { translation: firstTranslation } : {})
      },
      {
        id: 'p2', index: 1, readingIndex: 1, kind: 'body', orientation: 'horizontal',
        lines: [{ lineId: 'l3', sourceIndex: 2, text: 'plain', sourceQuad: box(20, 50, 100, 16) }],
        quad: { points: box(20, 50, 100, 16) },
        sourceText: 'plain',
        status: secondTranslation ? 'done' : 'failed',
        ...(secondTranslation ? { translation: secondTranslation } : {})
      }
    ]
  }
}

test('the capture translate action opens the native pin and runs after its ready gate', async () => {
  let finish
  const harness = createHarness({
    recognizePin: () => new Promise((resolve) => { finish = resolve })
  })
  const { pinWindow } = harness.domain.pinFromCapture({ sender: {} }, IMAGE, {}, 'translate')
  const pinId = harness.opened[0].payload.pinId
  assert.equal(harness.opened.length, 1, 'translate uses the native pin')
  assert.equal(harness.loads.length, 0, 'no pin.html for the native translate path')
  assert.equal(pinWindow._pendingRecognition, 'translate')
  assert.equal(harness.recognitionCalls.length, 0, 'recognition waits for the ready gate')

  assert.equal((await harness.session.act(pinId, 'ready', {})).ok, true)
  await waitFor(() => harness.recognitionCalls.length === 1)
  assert.equal(harness.recognitionCalls[0].action, 'translate')
  assert.equal(pinWindow._pendingRecognition, '', 'the pending action is consumed once')
  await waitFor(() => commandsSince(harness.session, pinId, 0).some((command) =>
    command.type === 'ocr-status' && command.phase === 'recognizing'))

  finish({ phase: 'result', result: translationResult('你好世界', '朴素') })
  await waitFor(() => ocrBlocksCommands(harness.session, pinId).length === 1)
  assert.equal(pinWindow._pinOcrText, '你好世界\n\n朴素')
  assert.equal(pinWindow._pinOcrVisible, true)
})

test('a translate result publishes translated paragraph blocks, falling back to source lines', async () => {
  const harness = createHarness({
    recognizePin: async () => ({ phase: 'result', result: translationResult('你好世界', null) })
  })
  const { pinWindow } = harness.domain.pinFromCapture({ sender: {} }, IMAGE, {}, 'translate')
  const pinId = harness.opened[0].payload.pinId
  await harness.session.act(pinId, 'ready', {})
  await waitFor(() => ocrBlocksCommands(harness.session, pinId).length === 1)
  const command = ocrBlocksCommands(harness.session, pinId)[0]
  // 200x100 result space -> the 100x50 pin source: x*0.5, y*0.5.
  assert.deepEqual(command.blocks, [
    { text: '你好世界', text_score: 1, box_points: box(10, 5, 50, 18) },
    { text: 'plain', text_score: 0.7, box_points: box(10, 25, 50, 8) }
  ])
  assert.deepEqual(pinWindow._pinOcrBlocks, command.blocks, 'the export mirror follows the native layer')
  assert.equal(pinWindow._pinOcrText, '你好世界\n\nplain')

  assert.equal((await harness.session.act(pinId, 'copy-ocr-text', {})).ok, true)
  assert.deepEqual(harness.clipboardWrites, ['你好世界\n\nplain'], 'copy-ocr-text copies the translation')

  const plan = planNativePinView({
    pixelWidth: 100, pixelHeight: 50, zoom: 1, rotation: 0,
    viewport: { width: 100, height: 50 }, scaleFactor: 1, pan: { x: 0, y: 0 },
    ocrBlocks: pinWindow._pinOcrBlocks
  })
  assert.equal(plan.ocrOverlay, true)
  assert.deepEqual(plan.ocrBlocks.map((block) => block.text), ['你好世界', 'plain'],
    'the exported view uses the same translated layer')
})

test('translation progress replaces the layer while the status says translating', async () => {
  let finish
  const harness = createHarness({
    recognizePin: (_action, _payload, control) => new Promise((resolve) => {
      control.onTranslating()
      control.onParagraphProgress(translationResult('你好世界', null), { done: 1, total: 2 })
      finish = resolve
    })
  })
  const { pinWindow } = harness.domain.pinFromCapture({ sender: {} }, IMAGE, {}, 'translate')
  const pinId = harness.opened[0].payload.pinId
  await harness.session.act(pinId, 'ready', {})
  await waitFor(() => typeof finish === 'function')
  await waitFor(() => ocrBlocksCommands(harness.session, pinId).length === 1)
  const partial = ocrBlocksCommands(harness.session, pinId)[0]
  assert.deepEqual(partial.blocks.map((block) => block.text), ['你好世界', 'plain'],
    'partial text shows the finished paragraph and the source fallback')
  assert.ok(commandsSince(harness.session, pinId, 0).some((command) =>
    command.type === 'ocr-status' && command.phase === 'translating'))
  assert.ok(!pinWindow._pinOcrText, 'the final translation text is not claimed early')

  finish({ phase: 'result', result: translationResult('你好世界', '朴素') })
  await waitFor(() => ocrBlocksCommands(harness.session, pinId).length === 2)
  assert.deepEqual(ocrBlocksCommands(harness.session, pinId)[1].blocks.map((block) => block.text),
    ['你好世界', '朴素'])
  assert.equal(pinWindow._pinOcrText, '你好世界\n\n朴素')
})

test('a failed translation keeps the source OCR layer and reports translation-failed', async () => {
  const source = {
    text: 'hello world',
    imageWidth: 200, imageHeight: 100,
    textBlocks: [
      { text: 'hello', text_score: 0.9, box_points: box(20, 20, 100, 20) },
      { text: 'world', text_score: 0.8, box_points: box(20, 60, 100, 20) }
    ]
  }
  const harness = createHarness({
    recognizePin: async (_action, _payload, control) => {
      control.onTranslating()
      return { phase: 'translation-failed', result: source }
    }
  })
  const { pinWindow } = harness.domain.pinFromCapture({ sender: {} }, IMAGE, {}, 'translate')
  const pinId = harness.opened[0].payload.pinId
  await harness.session.act(pinId, 'ready', {})
  await waitFor(() => commandsSince(harness.session, pinId, 0).some((command) =>
    command.type === 'ocr-status' && command.phase === 'translation-failed'))
  const blocks = ocrBlocksCommands(harness.session, pinId).at(-1)
  assert.deepEqual(blocks.blocks.map((block) => block.text), ['hello', 'world'])
  assert.equal(pinWindow._pinOcrText, 'hello world')
  assert.ok(commandsSince(harness.session, pinId, 0).some((command) =>
    command.type === 'ocr-status' && command.phase === 'translating'),
  'translating was reported before the failure')
})

test('an empty translate result reports the empty status without blocks', async () => {
  const harness = createHarness({ recognizePin: async () => ({ phase: 'empty' }) })
  const { pinWindow } = harness.domain.pinFromCapture({ sender: {} }, IMAGE, {}, 'translate')
  const pinId = harness.opened[0].payload.pinId
  await harness.session.act(pinId, 'ready', {})
  await waitFor(() => commandsSince(harness.session, pinId, 0).some((command) =>
    command.type === 'ocr-status' && command.phase === 'empty'))
  assert.equal(ocrBlocksCommands(harness.session, pinId).length, 0)
  assert.ok(!pinWindow._pinOcrText)
})

test('the native translate action runs the same recognition and respects the OCR switch', async () => {
  let finish
  const harness = createHarness({ recognizePin: () => new Promise((resolve) => { finish = resolve }) })
  const win = harness.domain.createPinWindow(IMAGE, { source: 'capture' })
  const pinId = harness.opened[0].payload.pinId
  await harness.session.act(pinId, 'ready', {})
  assert.equal((await harness.session.act(pinId, 'translate', {})).ok, true)
  await waitFor(() => harness.recognitionCalls.length === 1)
  assert.equal(harness.recognitionCalls[0].action, 'translate')
  finish({ phase: 'result', result: translationResult('你好世界', '朴素') })
  await waitFor(() => ocrBlocksCommands(harness.session, pinId).length === 1)
  assert.equal(win._pinOcrBlocks.length, 2)

  const disabled = createHarness({ ocrEnabled: false })
  const off = disabled.domain.createPinWindow(IMAGE, { source: 'capture' })
  await disabled.session.act(disabled.opened[0].payload.pinId, 'ready', {})
  assert.equal((await disabled.session.act(disabled.opened[0].payload.pinId, 'translate', {})).ok, false)
  assert.equal(disabled.recognitionCalls.length, 0)
  assert.equal(off._pinOcrBlocks.length, 0)
})

test('replacing the picture clears the native translated layer and copied text', async () => {
  const harness = createHarness({
    recognizePin: async () => ({ phase: 'result', result: translationResult('你好世界', '朴素') })
  })
  const win = harness.domain.createPinWindow(IMAGE, { source: 'capture' })
  const pinId = harness.opened[0].payload.pinId
  await harness.session.act(pinId, 'translate', {})
  await waitFor(() => ocrBlocksCommands(harness.session, pinId).length === 1)
  const cursor = harness.session.poll(pinId, 0).cursor

  harness.domain.updatePinWindow(win, OTHER_IMAGE, { source: 'pin-reannotate' })
  const cleared = commandsSince(harness.session, pinId, cursor)
    .filter((command) => command.type === 'ocr-blocks')
  assert.equal(cleared.length, 1)
  assert.deepEqual(cleared[0].blocks, [])
  assert.equal(win._pinOcrText, '')
  assert.equal((await harness.session.act(pinId, 'copy-ocr-text', {})).ok, false)
})

test('the native translate action is routed through the Rust pin action bridge', () => {
  const auxPin = readSource('native/gui/src/aux_pin.rs')
  assert.match(auxPin, /TranslateText/)
  assert.match(auxPin, /pick\(lang, "翻译文字", "Translate text"\)/)
  const auxiliary = readSource('native/gui/src/auxiliary.rs')
  const arm = auxiliary.slice(auxiliary.indexOf('PinAction::TranslateText =>'))
  assert.ok(arm.length > 0, 'auxiliary.rs handles PinAction::TranslateText')
  assert.match(arm.slice(0, 400), /"action": "translate"/)
})
