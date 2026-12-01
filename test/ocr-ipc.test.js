const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { createOcrIpcController } = require('../main/ipc/ocr-ipc')

function createHarness(overrides = {}) {
  const calls = { recognize: [], translateOcrTextBlocks: [] }
  const settings = {
    plugins: { ocr: true },
    ocr: { detectAngle: true, minConfidence: 0.4 },
    ai: { targetLanguage: '中文' }
  }
  const controller = createOcrIpcController({
    getSettings: () => settings,
    getOcrService: () => ({ getStatus: () => ({ running: true }) }),
    imageDataToBuffer: (value) => Buffer.from(String(value ?? '')),
    recognizeWithPerformance: (...args) => {
      calls.recognize.push(args)
      return overrides.recognize ? overrides.recognize(...args) : Promise.resolve({ text: 'hello', textBlocks: [] })
    },
    aiClient: {
      translateOcrTextBlocks: (...args) => {
        calls.translateOcrTextBlocks.push(args)
        if (overrides.translate) return overrides.translate(...args)
        return Promise.resolve(args[1].map((_, index) => (index === 0 ? '你好' : '世界')))
      }
    },
    resolveAiAssignment: (currentSettings, feature) => ({ feature, settings: currentSettings })
  })
  return { controller, calls, settings }
}

test('ocr status reports the shared OCR service state', () => {
  const { controller } = createHarness()
  assert.deepEqual(controller.ocrStatus(), { running: true })
})

test('ocr requires the plugin flag and a non-empty image buffer', async () => {
  const { controller, settings } = createHarness()
  settings.plugins.ocr = false
  await assert.rejects(() => controller.ocr(null, 'data'), /请先在插件页面启用文本识别/)

  settings.plugins.ocr = true
  await assert.rejects(() => controller.ocr(null, ''), /OCR 图片数据为空/)
})

test('ocr forwards the request scale factor and OCR settings under the capture source', async () => {
  const { controller, calls } = createHarness()
  await controller.ocr(null, { imageBuffer: 'bytes', scaleFactor: 2 })
  assert.equal(calls.recognize.length, 1)
  assert.deepEqual(calls.recognize[0][1], { scaleFactor: 2, detectAngle: true, minConfidence: 0.4 })
  assert.equal(calls.recognize[0][2], 'capture')
})

test('ocr accepts a bare string payload', async () => {
  const { controller, calls } = createHarness()
  await controller.ocr(null, 'raw-bytes')
  assert.equal(calls.recognize[0][0].toString(), 'raw-bytes')
})

test('history indexing identifies background OCR without changing the screenshot IPC options', async () => {
  const { controller, calls } = createHarness()
  const signal = new AbortController().signal
  const image = Buffer.from('history bytes')
  await controller.indexHistory(image, { scaleFactor: 1, maxSide: 2048, signal })
  await controller.ocr(null, { imageBuffer: 'foreground', maxSide: 3000, background: true })
  assert.deepEqual(calls.recognize[0], [image, {
    scaleFactor: 1, maxSide: 2048, signal, background: true, detectAngle: true, minConfidence: 0.4
  }, 'history'])
  assert.deepEqual(calls.recognize[1][1], { scaleFactor: undefined, detectAngle: true, minConfidence: 0.4 })
})

test('translate rejects results with no text or no locatable blocks', async () => {
  const empty = createHarness({ recognize: () => Promise.resolve({ text: '   ', textBlocks: [] }) })
  await assert.rejects(() => empty.controller.translate(null, 'bytes'), /未识别到可翻译的文本/)

  const unlocatable = createHarness({ recognize: () => Promise.resolve({ text: 'ok', textBlocks: [{ text: '  ' }] }) })
  await assert.rejects(() => unlocatable.controller.translate(null, 'bytes'), /未识别到可定位的翻译文本/)
})

test('both screenshot translation routes send one paragraph and preserve reversed input line geometry', async () => {
  const original = [
    { text: 'needs more power.', box_points: box(10, 148, 120, 20) },
    { text: 'It releases it when the grid', box_points: box(10, 124, 190, 20) },
    { text: 'The battery stores energy.', box_points: box(10, 100, 190, 20) }
  ]
  const { controller, calls } = createHarness({
    recognize: () => Promise.resolve({
      text: original.map(({ text }) => text).join('\n'),
      textBlocks: original
    })
  })
  const payload = { dataUrl: 'bytes', scaleFactor: 1 }
  const result = await controller.translate(null, payload)
  const pin = await controller.recognizePin('translate', payload, { signal: new AbortController().signal, onTranslating() {} })

  const sourceText = 'The battery stores energy. It releases it when the grid needs more power.'
  assert.deepEqual(calls.translateOcrTextBlocks.map((entry) => entry[1]), [[sourceText], [sourceText]])
  assert.equal(calls.translateOcrTextBlocks[0][2], 'auto')
  assert.equal(calls.translateOcrTextBlocks[0][3], '中文')
  assert.equal(result.translation, '你好')
  assert.deepEqual(pin.result, result.translationResult)
  assert.equal(pin.result.paragraphs.length, 1)
  assert.equal(pin.result.paragraphs[0].sourceText, sourceText)
  assert.deepEqual(pin.result.textBlocks.map(({ text, box_points }) => ({ text, box_points })), original.slice().reverse())
  assert.deepEqual(pin.result.paragraphs[0].lines.map(({ lineId, sourceQuad }) => [lineId, sourceQuad.points[0].y]),
    [['l3', 100], ['l2', 124], ['l1', 148]])
})

function box(x, y, width, height) {
  return [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }]
}

test('closing the re-edit window cancels its in-flight translation', async () => {
  const sender = new EventEmitter()
  const ocrResult = { text: 'source', textBlocks: [{ text: 'source', box_points: box(0, 0, 100, 20) }] }
  const { controller } = createHarness({
    recognize: async () => ocrResult,
    translate: async (_provider, _texts, _source, _target, { signal }) => {
      sender.emit('destroyed')
      assert.ok(signal.aborted)
      return ['late']
    }
  })
  await assert.rejects(controller.translate({ sender }, 'bytes'), { name: 'AbortError' })
  assert.equal(sender.listenerCount('destroyed'), 0)
})

test('pin translation returns positioned source text when the provider fails', async () => {
  const ocrResult = { text: 'hello', textBlocks: [{ text: 'hello', box: [0, 0, 1, 1] }] }
  const { controller } = createHarness({
    recognize: async () => ocrResult,
    translate: async () => { throw new Error('offline') }
  })
  const { signal } = new AbortController()
  let translating = false
  const response = await controller.recognizePin('translate', { dataUrl: 'bytes' }, {
    signal, onTranslating: () => { translating = true }
  })
  assert.equal(translating, true)
  assert.equal(response.phase, 'translation-failed')
  assert.equal(response.result.textBlocks[0].text, 'hello')
  assert.deepEqual(response.result.textBlocks[0].box, ocrResult.textBlocks[0].box)
  assert.equal(response.result.paragraphs[0].status, 'failed')
})
