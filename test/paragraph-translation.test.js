'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { buildParagraphs } = require('../shared/ocr-paragraphs')
const { createParagraphTranslation } = require('../main/services/paragraph-translation')

const block = (text, x, y, width = 100, height = 20) => ({
  text, text_score: .9,
  box_points: [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }]
})

test('paragraphs keep columns, list items, and vertical reading direction separate', () => {
  const data = buildParagraphs({ textBlocks: [
    block('right b', 180, 62), block('• second', 10, 156), block('left b', 10, 62),
    block('Title', 10, 0, 100, 28), block('left a', 10, 38), block('right a', 180, 38),
    block('另一栏', 410, 10, 20, 120), block('右侧竖排', 440, 10, 20, 180),
    block('• first', 10, 129), block('left second paragraph', 10, 104),
    block('right second paragraph', 180, 104)
  ] })
  assert.deepEqual(data.paragraphs.map(({ sourceText }) => sourceText), [
    'Title', 'left a left b', 'left second paragraph', '• first', '• second',
    'right a right b', 'right second paragraph', '右侧竖排', '另一栏'
  ])
  assert.deepEqual(data.paragraphs.slice(7).map(({ orientation }) => orientation), ['vertical', 'vertical'])
})

test('an over-budget sentence stays intact and only failed paragraphs are retried', async () => {
  const requests = []
  const service = createParagraphTranslation({
    maxSegmentChars: 25,
    translateTexts: async (texts) => {
      requests.push(texts)
      return requests.length === 1 ? ['第一句', undefined, '第三段'] : ['第一句', '第二句']
    }
  })
  const data = await service.translate({ textBlocks: [
    block('First sentence. Second sentence.', 0, 0),
    block('This sentence is above the model budget and has no sentence boundary', 0, 52),
    block('Third source', 0, 104)
  ] })
  assert.equal(data.status, 'partial')
  assert.deepEqual(data.failedParagraphIds, ['p1', 'p2'])
  assert.equal(data.paragraphs[1].error, 'sentence-over-budget')
  assert.deepEqual(requests[0], ['First sentence.', 'Second sentence.', 'Third source'])
  const retry = await service.retry(data.paragraphs, data.failedParagraphIds)
  assert.deepEqual(requests[1], ['First sentence.', 'Second sentence.'])
  assert.equal(retry.paragraphs[0].translation, '第一句 第二句')
  assert.equal(retry.paragraphs[2].translation, '第三段')
})

test('a late provider response is ignored after cancellation', async () => {
  const cancel = new AbortController()
  const service = createParagraphTranslation({
    translateTexts: async () => {
      cancel.abort()
      return ['late']
    }
  })
  const response = await service.translate({ textBlocks: [block('source', 0, 0)] }, { signal: cancel.signal })
  assert.equal(response.status, 'cancelled')
  assert.equal(response.paragraphs[0].status, 'cancelled')
  assert.equal(response.paragraphs[0].translation, undefined)
})

test('completed paragraphs arrive before an unrelated provider entry settles', async () => {
  const reports = []
  let finish
  const held = new Promise((resolve) => { finish = resolve })
  const service = createParagraphTranslation({
    async translateTexts(_texts, { onEntries }) {
      onEntries([[1, '第二段译文']])
      await held
      return [undefined, '第二段译文']
    }
  })
  const result = service.translate({ textBlocks: [block('First block', 0, 0), block('Second block', 0, 72)] }, {
    onProgress: (step, counts) => reports.push({ states: step.paragraphs.map(({ status }) => status), counts })
  })
  assert.deepEqual(reports, [
    { states: ['pending', 'pending'], counts: { done: 0, total: 2 } },
    { states: ['pending', 'done'], counts: { done: 1, total: 2 } }
  ])
  finish()
  assert.deepEqual((await result).paragraphs.map(({ status }) => status), ['failed', 'done'])
})
