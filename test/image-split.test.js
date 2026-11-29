'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const imageSplit = require('../shared/image-split')

const ROOT = path.resolve(__dirname, '..')

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8').replace(/\r\n/g, '\n')
}

function table(width, height, options = {}) {
  return imageSplit.createState({ width, height, ...options })
}

// The 900x2400 acceptance article: three paragraphs with 100px paragraph bands
// between them, 24px text lines, 12px line gaps. The cuts at Y=800 and Y=1600
// land inside body text, so smart mode has to move them to the nearby bands.
function articleFixture() {
  const height = 2400
  const values = new Array(height).fill(0)
  const boxes = []
  const paragraphs = [
    [120, 760],
    [860, 1560],
    [1660, 2320]
  ]
  for (const [start, end] of paragraphs) {
    for (let line = 0; start + line * 36 + 24 <= end; line++) {
      const lineStart = start + line * 36
      const lineEnd = lineStart + 24
      for (let y = lineStart; y < lineEnd; y++) values[y] = 150
      boxes.push({ x0: 80, y0: lineStart, x1: 820, y1: lineEnd })
    }
  }
  return { values, boxes }
}

function protectedByBox(position, boxes, axis = 'horizontal', guard = 2) {
  for (const box of boxes) {
    const start = (axis === 'vertical' ? box.x0 : box.y0) - guard
    const end = (axis === 'vertical' ? box.x1 : box.y1) + guard
    if (position >= start && position <= end) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Equal
// ---------------------------------------------------------------------------

test('equal split gives the remainder to the first blocks', () => {
  assert.deepEqual(imageSplit.computeEqualCuts(1001, 3), [
    { position: 334, remainder: 1 },
    { position: 668, remainder: 1 }
  ])
  assert.deepEqual(imageSplit.computeEqualCuts(601, 2), [{ position: 301, remainder: 1 }])
  assert.deepEqual(imageSplit.computeEqualCuts(10, 3), [
    { position: 4, remainder: 1 },
    { position: 7, remainder: 0 }
  ])
  assert.deepEqual(imageSplit.computeEqualCuts(900, 4), [
    { position: 225, remainder: 0 },
    { position: 450, remainder: 0 },
    { position: 675, remainder: 0 }
  ])
  assert.throws(() => imageSplit.computeEqualCuts(5, 6), RangeError)
  assert.throws(() => imageSplit.computeEqualCuts(5, 0), RangeError)
})

test('1001x601 in a 3x2 grid gives 334/334/333 columns and 301/300 rows', () => {
  const state = table(1001, 601, {
    mode: 'equal',
    axis: 'grid',
    params: { vertical: { count: 3 }, horizontal: { count: 2 } }
  })
  const blocks = imageSplit.blocks(state)
  assert.equal(blocks.length, 6)
  assert.deepEqual(blocks.filter((block) => block.row === 0).map((block) => block.width), [334, 334, 333])
  assert.deepEqual([blocks[0].height, blocks[3].height], [301, 300])
  assert.equal(imageSplit.validate(state).ok, true)
})

test('grid blocks are row-major, half-open and tile the image exactly', () => {
  const state = table(1001, 601, {
    mode: 'equal',
    axis: 'grid',
    params: { vertical: { count: 3 }, horizontal: { count: 2 } }
  })
  const blocks = imageSplit.blocks(state)
  // Row-major: the first three share row 0, the last three row 1.
  assert.deepEqual(blocks.map((block) => block.row), [0, 0, 0, 1, 1, 1])
  for (let row = 0; row < 2; row++) {
    const rowBlocks = blocks.filter((block) => block.row === row)
    assert.equal(rowBlocks[0].x0, 0)
    assert.equal(rowBlocks[rowBlocks.length - 1].x1, 1001)
    for (let index = 1; index < rowBlocks.length; index++) {
      assert.equal(rowBlocks[index].x0, rowBlocks[index - 1].x1)
    }
  }
  assert.deepEqual(blocks.map((block) => block.width).filter((value, index) => index < 3).reduce((sum, value) => sum + value, 0), 1001)
  assert.equal(blocks[0].height + blocks[3].height, 601)
  // Half-open intervals: every pixel belongs to exactly one block.
  for (let x = 0; x < 1001; x += 97) {
    for (let y = 0; y < 601; y += 61) {
      const covering = blocks.filter((block) => x >= block.x0 && x < block.x1 && y >= block.y0 && y < block.y1)
      assert.equal(covering.length, 1)
    }
  }
})

test('a hand-adjusted equal line is restored by resetCuts', () => {
  const state = table(1000, 200, { mode: 'equal', axis: 'vertical', params: { vertical: { count: 4 } } })
  assert.deepEqual(state.cuts.vertical.map((cut) => cut.position), [250, 500, 750])
  const moved = imageSplit.setCut(state, 'vertical', 1, 260)
  assert.deepEqual(moved.errors, [])
  assert.equal(state.manual.vertical[1], true)
  assert.equal(imageSplit.hasManualCuts(state), true)
  assert.deepEqual(imageSplit.blocks(state).map((block) => block.width), [250, 10, 490, 250])
  imageSplit.resetCuts(state)
  assert.deepEqual(state.cuts.vertical.map((cut) => cut.position), [250, 500, 750])
  assert.deepEqual(imageSplit.blocks(state).map((block) => block.width), [250, 250, 250, 250])
  assert.equal(imageSplit.hasManualCuts(state), false)
})

// ---------------------------------------------------------------------------
// Precise
// ---------------------------------------------------------------------------

test('precise percent steps are converted one by one: 25% of 1001 is 250/501/751', () => {
  assert.deepEqual(
    imageSplit.computePreciseCuts(1001, { unit: 'percent', step: 25 }).map((cut) => cut.position),
    [250, 501, 751]
  )
  const state = table(1001, 10, {
    mode: 'precise',
    axis: 'vertical',
    params: { vertical: { unit: 'percent', step: 25 } }
  })
  assert.deepEqual(state.cuts.vertical.map((cut) => cut.position), [250, 501, 751])
  // Percent of a 1000px axis at 50% is exactly 500 (round half up).
  assert.deepEqual(
    imageSplit.computePreciseCuts(1000, { unit: 'percent', step: 50 }).map((cut) => cut.position),
    [500]
  )
})

test('precise pixel steps keep the final partial block', () => {
  assert.deepEqual(
    imageSplit.computePreciseCuts(1000, { unit: 'pixels', step: 300 }).map((cut) => cut.position),
    [300, 600, 900]
  )
  const state = table(1000, 120, {
    mode: 'precise',
    axis: 'vertical',
    params: { vertical: { unit: 'pixels', step: 300 } }
  })
  assert.deepEqual(imageSplit.blocks(state).map((block) => block.width), [300, 300, 300, 100])
  assert.throws(() => imageSplit.computePreciseCuts(1000, { unit: 'pixels', step: 0 }), RangeError)
})

test('a cut moved in a 50% preview is stored in source pixels', () => {
  const state = table(1000, 200, {
    mode: 'precise',
    axis: 'vertical',
    params: { vertical: { unit: 'pixels', step: 300 } }
  })
  assert.deepEqual(state.cuts.vertical.map((cut) => cut.position), [300, 600, 900])
  // The renderer hands over a CSS-pixel delta plus the current scale: 300.5 CSS px
  // at 50% is source pixel 601, NOT 600.5.
  const moved = imageSplit.setCut(state, 'vertical', 1, 300.5, { unit: 'pixels', scale: 0.5 })
  assert.deepEqual(moved.errors, [])
  assert.equal(state.cuts.vertical[1].position, 601)
  assert.deepEqual(imageSplit.blocks(state).map((block) => block.width), [300, 301, 299, 100])
  // Absolute percent input is converted against the axis length.
  imageSplit.setCut(state, 'vertical', 0, 10, { unit: 'percent' })
  assert.equal(state.cuts.vertical[0].position, 100)
})

test('X=1001 is rejected in place and the previous layout can be restored', () => {
  const state = table(1000, 200, {
    mode: 'precise',
    axis: 'vertical',
    params: { vertical: { unit: 'pixels', step: 300 } }
  })
  const before = JSON.parse(JSON.stringify(state.cuts.vertical))
  const rejected = imageSplit.setCut(state, 'vertical', 1, 1001)
  assert.equal(rejected.errors[0].code, 'out-of-range')
  assert.deepEqual(state.cuts.vertical, before)
  imageSplit.setCut(state, 'vertical', 1, 601)
  assert.deepEqual(imageSplit.blocks(state).map((block) => block.width), [300, 301, 299, 100])
  imageSplit.resetCuts(state)
  assert.deepEqual(imageSplit.blocks(state).map((block) => block.width), [300, 300, 300, 100])
  // A cut can never cross its neighbours either (that would create zero area).
  const crossing = imageSplit.setCut(state, 'vertical', 1, 250)
  assert.equal(crossing.errors[0].code, 'crosses-neighbor')
})

test('zero step, coincident rounding and the 100-block ceiling are in-place errors', () => {
  const state = table(1000, 200, {
    mode: 'precise',
    axis: 'vertical',
    params: { vertical: { unit: 'pixels', step: 300 } }
  })
  const before = JSON.parse(JSON.stringify(state.cuts.vertical))
  const zeroStep = imageSplit.setParams(state, { axis: 'vertical', step: 0 })
  assert.ok(zeroStep.errors.some((error) => error.code === 'zero-step'))
  assert.deepEqual(state.cuts.vertical, before)
  assert.equal(state.params.vertical.unit, 'pixels')

  const tiny = table(2, 2, { mode: 'precise', axis: 'vertical', params: { vertical: { unit: 'pixels', step: 300 } } })
  const coincident = imageSplit.setParams(tiny, { axis: 'vertical', unit: 'percent', step: 25 })
  assert.ok(coincident.errors.some((error) => error.code === 'coincident-cuts'))

  const equal = table(1000, 1000, { mode: 'equal', axis: 'grid', params: { vertical: { count: 10 }, horizontal: { count: 10 } } })
  assert.equal(imageSplit.blocks(equal).length, 100)
  const tooMany = imageSplit.setParams(equal, { count: 11 })
  assert.ok(tooMany.errors.some((error) => error.code === 'too-many-blocks'))
  assert.equal(imageSplit.blocks(equal).length, 100)
  const exceedsPixels = imageSplit.setParams(equal, { count: 2000 })
  assert.ok(exceedsPixels.errors.some((error) => error.code === 'count-exceeds-pixels'))
})

// ---------------------------------------------------------------------------
// Smart
// ---------------------------------------------------------------------------

test('smart split moves Y=800/Y=1600 into the paragraph bands and avoids every protected box', () => {
  const fixture = articleFixture()
  const state = table(900, 2400, {
    mode: 'smart',
    axis: 'horizontal',
    params: { horizontal: { count: 3 } },
    profiles: { horizontal: { values: fixture.values, length: 2400 } },
    ocrBoxes: fixture.boxes
  })
  const cuts = state.cuts.horizontal
  assert.equal(cuts.length, 2)
  assert.deepEqual(cuts.map((cut) => cut.kind), ['paragraph', 'paragraph'])
  assert.ok(cuts[0].position >= 760 && cuts[0].position <= 860, 'first cut stays in its paragraph band')
  assert.ok(cuts[1].position >= 1560 && cuts[1].position <= 1760, 'second cut stays in its band/window')
  for (const cut of cuts) {
    assert.equal(protectedByBox(cut.position, fixture.boxes), false, 'cut ' + cut.position + ' must not cross a protected box')
  }
  assert.ok(Math.abs(cuts[0].position - 800) <= 160)
  assert.ok(Math.abs(cuts[1].position - 1600) <= 160)
  assert.deepEqual(state.warnings.horizontal, [])
  assert.equal(imageSplit.validate(state).ok, true)
  assert.deepEqual(imageSplit.blocks(state).map((block) => block.height).reduce((sum, value) => sum + value, 0), 2400)
})

test('smart prefers a paragraph band over a line gap in the same search window', () => {
  const values = new Array(900).fill(150)
  for (let y = 400; y < 408; y++) values[y] = 0
  for (let y = 480; y < 540; y++) values[y] = 0
  const state = table(100, 900, {
    mode: 'smart',
    axis: 'horizontal',
    params: { horizontal: { count: 2 } },
    profiles: { horizontal: { values, length: 900 } }
  })
  const cut = state.cuts.horizontal[0]
  assert.equal(cut.kind, 'paragraph')
  assert.ok(cut.position >= 481 && cut.position <= 539)
})

test('smart keeps the nearest cut when two bands have the same rank', () => {
  const values = new Array(900).fill(150)
  for (let y = 420; y < 426; y++) values[y] = 0
  for (let y = 480; y < 486; y++) values[y] = 0
  const state = table(100, 900, {
    mode: 'smart',
    axis: 'horizontal',
    params: { horizontal: { count: 2 } },
    profiles: { horizontal: { values, length: 900 } }
  })
  const cut = state.cuts.horizontal[0]
  assert.ok(cut.position >= 421 && cut.position <= 425, 'picked ' + cut.position)
})

test('smart reports an unsafe line instead of cutting through protected OCR boxes', () => {
  const values = new Array(400).fill(120)
  const state = table(20, 400, {
    mode: 'smart',
    axis: 'horizontal',
    params: { horizontal: { count: 2 } },
    profiles: { horizontal: { values, length: 400 } },
    ocrBoxes: [{ x0: 0, y0: 0, x1: 20, y1: 400 }]
  })
  const cut = state.cuts.horizontal[0]
  assert.equal(cut.kind, 'unsafe')
  assert.equal(cut.warning, 'text-overlap')
  assert.equal(cut.confirmed, false)
  assert.equal(state.warnings.horizontal[0].code, 'no-safe-cut')
  const validation = imageSplit.validate(state)
  assert.equal(validation.ok, false)
  assert.ok(validation.errors.some((error) => error.code === 'unsafe-cut'))
})

test('smart with no pixel profile falls back to nominal cuts, and unsafe cuts gate export', () => {
  const fallback = table(900, 2400, { mode: 'smart', axis: 'horizontal', params: { horizontal: { count: 3 } } })
  assert.deepEqual(fallback.cuts.horizontal.map((cut) => cut.position), [800, 1600])
  assert.deepEqual(fallback.cuts.horizontal.map((cut) => cut.kind), ['nominal', 'nominal'])
  assert.equal(imageSplit.validate(fallback).ok, true)

  const dense = new Array(900).fill(140)
  const state = table(100, 900, {
    mode: 'smart',
    axis: 'horizontal',
    params: { horizontal: { count: 3 } },
    profiles: { horizontal: { values: dense, length: 900 } }
  })
  imageSplit.selectAll(state, true)
  assert.equal(imageSplit.blocks(state).length, 3)
  assert.deepEqual(state.cuts.horizontal.map((cut) => cut.warning), ['no-blank-gap', 'no-blank-gap'])
  assert.equal(imageSplit.exportPlan(state).length, 0, 'an unconfirmed unsafe line blocks its two blocks')
  assert.equal(imageSplit.pendingBlockCount(state), 3)
  imageSplit.confirmCut(state, 'horizontal', 0)
  assert.equal(imageSplit.exportPlan(state).length, 1)
  assert.equal(imageSplit.confirmPendingCuts(state), 1)
  assert.equal(imageSplit.confirmPendingCuts(state), 0)
  assert.equal(imageSplit.exportPlan(state).length, 3)
  assert.equal(imageSplit.validate(state).ok, true)
})

// ---------------------------------------------------------------------------
// Validation / mode switching
// ---------------------------------------------------------------------------

test('validate reports out-of-range, duplicate, block-limit and selection errors', () => {
  const state = table(100, 100, { mode: 'equal', axis: 'vertical', params: { vertical: { count: 2 } } })
  state.cuts.vertical[0] = { position: 0, kind: 'manual', confirmed: true }
  assert.equal(imageSplit.validate(state).errors[0].code, 'out-of-range')
  state.cuts.vertical = [{ position: 50, kind: 'manual', confirmed: true }, { position: 50, kind: 'manual', confirmed: true }]
  assert.ok(imageSplit.validate(state).errors.some((error) => error.code === 'duplicate-cut'))
  state.selected = [99]
  assert.ok(imageSplit.validate(state).errors.some((error) => error.code === 'invalid-selection'))

  const grid = table(1000, 1000, { mode: 'equal', axis: 'grid', params: { vertical: { count: 11 }, horizontal: { count: 10 } } })
  assert.ok(imageSplit.validate(grid).errors.some((error) => error.code === 'too-many-blocks'))
})

test('switching mode with hand-adjusted lines asks first, then keeps or recomputes', () => {
  const state = table(1000, 200, {
    mode: 'precise',
    axis: 'vertical',
    params: { vertical: { unit: 'pixels', step: 300 } }
  })
  imageSplit.setCut(state, 'vertical', 1, 610)
  const asked = imageSplit.setMode(state, 'equal')
  assert.equal(asked.needsConfirm, true)
  assert.equal(state.mode, 'precise')
  assert.deepEqual(state.cuts.vertical.map((cut) => cut.position), [300, 610, 900])
  const keep = imageSplit.setMode(state, 'equal', { keepManual: true })
  assert.deepEqual(keep.errors, [])
  assert.equal(state.mode, 'equal')
  assert.deepEqual(state.cuts.vertical.map((cut) => cut.position), [300, 610, 900])

  const fresh = table(1000, 200, {
    mode: 'precise',
    axis: 'vertical',
    params: { vertical: { unit: 'pixels', step: 300 } }
  })
  imageSplit.setCut(fresh, 'vertical', 0, 111)
  const forced = imageSplit.setMode(fresh, 'equal', { force: true })
  assert.deepEqual(forced.errors, [])
  assert.equal(fresh.mode, 'equal')
  assert.deepEqual(fresh.cuts.vertical.map((cut) => cut.position), [500], 'equal mode recomputed from its own count')
})

test('vertical cuts the width and horizontal cuts the height', () => {
  const vertical = table(900, 2400, { mode: 'equal', axis: 'vertical', params: { vertical: { count: 3 } } })
  assert.deepEqual(vertical.cuts.vertical.map((cut) => cut.position), [300, 600])
  assert.deepEqual(vertical.cuts.horizontal, [])
  const horizontal = table(900, 2400, { mode: 'equal', axis: 'horizontal', params: { horizontal: { count: 3 } } })
  assert.deepEqual(horizontal.cuts.horizontal.map((cut) => cut.position), [800, 1600])
  assert.deepEqual(imageSplit.blocks(horizontal).map((block) => block.height), [800, 800, 800])
})

test('selection helpers and exportPlan expose only checked blocks', () => {
  const state = table(1001, 601, {
    mode: 'equal',
    axis: 'grid',
    params: { vertical: { count: 3 }, horizontal: { count: 2 } }
  })
  imageSplit.selectAll(state, false)
  imageSplit.toggleBlock(state, 1)
  imageSplit.toggleBlock(state, 4)
  assert.deepEqual(imageSplit.selectedIndices(state), [1, 4])
  const plan = imageSplit.exportPlan(state)
  assert.deepEqual(plan.map((entry) => entry.index), [1, 4])
  assert.deepEqual(plan[0], { index: 1, x0: 334, y0: 0, width: 334, height: 301 })
  imageSplit.toggleBlock(state, 1)
  assert.deepEqual(imageSplit.selectedIndices(state), [4])
  imageSplit.selectAll(state, true)
  assert.equal(imageSplit.exportPlan(state).length, 6)
})

test('LIMITS match the implementation contract', () => {
  assert.deepEqual(imageSplit.LIMITS, {
    maxBlocks: 100,
    maxEdge: 65535,
    maxPixels: 80000000,
    previewEdge: 2048,
    smartSearchRatio: 0.2,
    ocrGuardPx: 2
  })
  assert.deepEqual(imageSplit.MODES, ['smart', 'equal', 'precise'])
  assert.deepEqual(imageSplit.AXES, ['vertical', 'horizontal', 'grid'])
})

// ---------------------------------------------------------------------------
// Editor window source contracts (no DOM test environment in this repo)
// ---------------------------------------------------------------------------

test('editor html loads the locale tables, the shared geometry and the renderer in order', () => {
  const html = read('image-split/image-split.html')
  const indexOf = (needle) => {
    const index = html.indexOf(needle)
    assert.ok(index >= 0, 'missing ' + needle)
    return index
  }
  assert.match(html, /Content-Security-Policy[^>]*script-src 'self'/)
  assert.match(html, /Content-Security-Policy[^>]*connect-src 'none'/)
  assert.ok(indexOf('../shared/locales/image-split.js') < indexOf('../shared/i18n.js'))
  assert.ok(indexOf('../shared/locales/zh-CN.js') < indexOf('../shared/i18n.js'))
  assert.ok(indexOf('../shared/i18n.js') < indexOf('src="image-split.js"'))
  assert.ok(indexOf('../shared/image-split.js') < indexOf('src="image-split.js"'))
  assert.match(html, /<link rel="stylesheet" href="..\/shared\/tokens.css">/)
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/)
  assert.match(html, /data-mode="smart"/)
  assert.match(html, /data-mode="equal"/)
  assert.match(html, /data-mode="precise"/)
  assert.match(html, /data-axis="grid"/)
  assert.match(html, /id="rulerTop"/)
  assert.match(html, /id="rulerLeft"/)
  assert.match(html, /id="progressBar"/)
  assert.match(html, /id="modeConfirm"/)
})

test('the editor locale table is complete and every marked key exists in all three languages', () => {
  const localeFile = path.join(ROOT, 'shared', 'locales', 'image-split.js')
  delete require.cache[require.resolve(localeFile)]
  const previous = globalThis.__LOCALES
  globalThis.__LOCALES = {}
  try {
    require(localeFile)
    const tables = globalThis.__LOCALES
    const languages = ['zh-CN', 'en-US', 'zh-TW']
    for (const language of languages) assert.equal(typeof tables[language], 'object')
    const reference = Object.keys(tables['zh-CN']).sort()
    assert.ok(reference.length >= 90, 'locale table has ' + reference.length + ' keys')
    assert.deepEqual(Object.keys(tables['en-US']).sort(), reference)
    assert.deepEqual(Object.keys(tables['zh-TW']).sort(), reference)
    for (const key of reference) assert.match(key, /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/)

    const html = read('image-split/image-split.html')
    const used = new Set()
    for (const match of html.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)) used.add(match[1])
    const renderer = read('image-split/image-split.js')
    for (const match of renderer.matchAll(/\bt\('([^']+)'/g)) used.add(match[1])
    assert.ok(used.size >= 50, 'used key count ' + used.size)
    for (const key of used) {
      for (const language of languages) {
        assert.equal(Object.hasOwn(tables[language], key), true, language + ' is missing ' + key)
      }
    }
  } finally {
    globalThis.__LOCALES = previous || {}
  }
})

test('renderer wires rulers, cut dragging in source pixels, keyboard history and export', () => {
  const source = read('image-split/image-split.js')
  assert.match(source, /const HIT_PX = 10/)
  assert.match(source, /imageSplit\.createState\(/)
  assert.match(source, /imageSplit\.blocks\(/)
  assert.match(source, /imageSplit\.exportPlan\(/)
  assert.match(source, /imageSplit\.setCut\(state, axis, index, position\)/)
  assert.match(source, /imageSplit\.addCut\(state, axis, position\)/)
  assert.match(source, /canvas\.addEventListener\('lostpointercapture', finishDrag\)/)
  assert.match(source, /imageSplit\.confirmPendingCuts\(state\)/)
  assert.match(source, /imageSplit\.removeCut\(/)
  assert.match(source, /imageSplit\.resetCuts\(/)
  assert.match(source, /imageSplit\.confirmCut\(/)
  assert.match(source, /imageSplit\.selectAll\(/)
  assert.match(source, /imageSplit\.toggleBlock\(/)
  assert.match(source, /key === 'Delete'/)
  assert.match(source, /key\.indexOf\('Arrow'\) === 0/)
  assert.match(source, /function undo\(\)/)
  assert.match(source, /function redo\(\)/)
  assert.match(source, /fitToWindow\(\)/)
  assert.match(source, /setZoom\(1\)/)
  assert.match(source, /splitApi\.exportBlocks\(\{ plan, retry: !!retryPlan\?\.length \}\)/)
  assert.match(source, /splitApi\.onProgress\(/)
  assert.match(source, /splitApi\.cancel\(\)/)
  assert.match(source, /new ResizeObserver/)
  assert.match(source, /applyTranslations\(\)/)
  assert.match(source, /splitApi\.ready\(\)/)
})

test('the stylesheet pins the 240px rail and collapses it under 860px', () => {
  const css = read('image-split/image-split.css')
  assert.match(css, /grid-template-columns: minmax\(0, 1fr\) 240px/)
  assert.match(css, /@media \(max-width: 860px\)/)
  assert.match(css, /grid-template-columns: 22px minmax\(0, 1fr\)/)
  assert.match(css, /\.ruler-top/)
  assert.match(css, /--split-warn/)
})

test('preload exposes exactly the documented split channels and no filesystem access', () => {
  const preload = read('preload-image-split.js')
  assert.match(preload, /exposeInMainWorld\('imageSplitAPI'/)
  for (const channel of [
    'image-split:ready',
    'image-split:preview',
    'image-split:profiles',
    'image-split:ocr-boxes',
    'image-split:open',
    'image-split:save-dialog',
    'image-split:export',
    'image-split:cancel',
    'image-split:close'
  ]) {
    assert.match(preload, new RegExp(channel.replace(/:/g, '\\:')), 'missing ' + channel)
  }
  assert.match(preload, /onInterfaceLanguage/)
  assert.match(preload, /onProgress/)
  assert.doesNotMatch(preload, /require\('node:fs'\)/)
  assert.doesNotMatch(preload, /require\('fs'\)/)
  assert.doesNotMatch(preload, /ipcRenderer\.sendSync/)
})

// ---------------------------------------------------------------------------
// Domain / IPC wiring contracts
// ---------------------------------------------------------------------------

test('long-capture domain owns the split window and all three entry points', () => {
  const source = read('main/domains/long-capture/index.js')
  assert.match(source, /let currentImageSplit = null/)
  assert.match(source, /function openImageSplitEditor\(/)
  assert.match(source, /function openImageSplitEditorFromFile\(/)
  assert.match(source, /function openImageSplitEditorFromCapture\(/)
  assert.match(source, /function getImageSplitState\(/)
  assert.match(source, /function ownsImageSplitWindow\(/)
  assert.match(source, /function closeImageSplit\(/)
  assert.match(source, /role: 'image-split'/)
  assert.match(source, /image-split', 'image-split\.html'/)
  assert.match(source, /preload-image-split\.js/)
  assert.match(source, /closeImageSplit\(\)\n    const longCapture = currentLongCapture/)
  const { createLongCaptureDomain } = require('../main/domains/long-capture')
  assert.equal(typeof createLongCaptureDomain, 'function')
})

test('capture IPC exposes the split entry and the image-split IPC module registers its channels', () => {
  const captureIpc = read('main/ipc/capture-ipc.js')
  assert.match(captureIpc, /ipcMain\.handle\('capture:start-split', controller\.startSplit\)/)
  const ipc = read('main/ipc/image-split-ipc.js')
  for (const handler of [
    'image-split:preview',
    'image-split:profiles',
    'image-split:ocr-boxes',
    'image-split:open',
    'image-split:save-dialog',
    'image-split:export'
  ]) {
    assert.match(ipc, new RegExp("handle\\('" + handler.replace(/:/g, '\\:') + "'"), 'missing handle ' + handler)
  }
  for (const listener of ['image-split:ready', 'image-split:cancel', 'image-split:close']) {
    assert.match(ipc, new RegExp("on\\('" + listener.replace(/:/g, '\\:') + "'"), 'missing listener ' + listener)
  }
  const moduleApi = require('../main/ipc/image-split-ipc')
  assert.equal(typeof moduleApi.registerImageSplitIpc, 'function')
  assert.equal(typeof moduleApi.createImageSplitIpcController, 'function')
  const entry = moduleApi.createImageSplitCaptureEntry({ getDomain: () => ({ openImageSplitEditorFromCapture: () => 'opened' }) })
  assert.equal(entry.startSplit({}, {}), 'opened')
  assert.deepEqual(
    moduleApi.sanitizePlan([{ index: 0, x0: 1.4, y0: 2, width: 10, height: 10 }, { index: -1 }], 100),
    [{ index: 0, x0: 1, y0: 2, width: 10, height: 10 }]
  )
})

test('the service streams block exports instead of composing one canvas', () => {
  const source = read('main/services/image-split-service.js')
  assert.match(source, /limitInputPixels: false/)
  assert.match(source, /\.extract\(\{ left: block\.x0, top: block\.y0, width: block\.width, height: block\.height \}\)/)
  assert.match(source, /function publishExclusive/)
  assert.match(source, /COPYFILE_EXCL/)
  assert.match(source, /'too-many-blocks'/)
  assert.match(source, /'not-attempted'/)
  assert.match(source, /function previewTile/)
  assert.match(source, /function profiles/)
  assert.match(source, /Math\.round\(sum \/ perpendicular\)/)
})
