'use strict'

// Feature 4 (spec section 4, plan section 3.3): pure model tests.
//
// The contract under test: grapheme-aligned half-open ranges, one undo step per
// style application (100 deep), split/merge rules, per-layer storage, bounded
// relocation after a re-OCR, plus the decoration/export projection seams.
const test = require('node:test')
const assert = require('node:assert/strict')

const textAnnotation = require('../shared/text-annotation')
const annotationRegions = require('../shared/ocr-annotation-regions')
const viewExport = require('../pin/pin-view-export')

const TA = textAnnotation

function createState(blocks, imageVersion = 'image-v1') {
  return TA.createState({ imageVersion, blocks })
}

function sourceBlock(id, text) {
  return { id, layer: 'source', text }
}

function transitionSelection(blockId, start, end) {
  return { blockId, start, end }
}

test('region OCR uses source coordinates and inserts new text without renumbering existing marks', () => {
  const box = (x, y) => [{ x, y }, { x: x + 20, y }, { x: x + 20, y: y + 10 }, { x, y: y + 10 }]
  const crop = { left: 100, top: 20, width: 120, height: 80 }
  const scanned = annotationRegions.place({ imageWidth: 60, imageHeight: 40, textBlocks: [
    { text: 'Missing line', box_points: box(2, 10) }
  ] }, crop, 300, 180)
  assert.deepEqual(scanned[0].box_points[0], { x: 104, y: 40 })
  const base = [{ text: 'First', box_points: box(104, 10) }, { text: 'Last', box_points: box(104, 100) }]
  const merged = annotationRegions.merge(base, [...scanned, ...scanned])
  assert.deepEqual(merged.map(({ text, lineId }) => [text, lineId]), [
    ['First', '0'], ['Missing line', 'scan-104-40-144-60'], ['Last', '1']
  ])
})

function styleAt(state, blockId, offset) {
  const range = state.ranges.find((entry) => entry.blockId === blockId && entry.start <= offset && entry.end > offset)
  return range ? { highlight: range.highlight, line: range.line, lineWidth: range.lineWidth } : null
}

// ---------------------------------------------------------------------------
// Limits + graphemes.
// ---------------------------------------------------------------------------

test('limits: palette, opacity, line widths and history are frozen contract values', () => {
  assert.ok(Object.isFrozen(TA.LIMITS))
  assert.deepEqual([...TA.LIMITS.colors], ['#FFD54F', '#64B5F6', '#81C784'])
  assert.deepEqual(TA.LIMITS.highlightOpacity, { default: 0.35, min: 0.2, max: 0.55 })
  assert.deepEqual([...TA.LIMITS.lineWidth.options], [1, 2, 3])
  assert.equal(TA.LIMITS.lineWidth.default, 2)
  assert.deepEqual([...TA.LIMITS.layers], ['source', 'translation'])
  assert.deepEqual([...TA.LIMITS.lineTypes], ['none', 'underline', 'strikethrough'])
  assert.equal(TA.LIMITS.history, 100)
  assert.equal(TA.LIMITS.maxRanges, 2000)
  assert.equal(TA.LIMITS.maxBlocks, 5000)
})

test('graphemes: ZWJ emoji, flags, combining marks and CRLF stay one cluster', () => {
  const clusters = TA.segmentGraphemes('a👩‍💻🇨🇳e\u0301\r\n')
  assert.deepEqual(clusters.map((cluster) => cluster.text), ['a', '👩‍💻', '🇨🇳', 'e\u0301', '\r\n'])
  assert.equal(clusters[1].start, 1)
  assert.equal(clusters[1].end, 6)
  assert.equal(TA.graphemeCount('👩‍💻'), 1)
  assert.equal(TA.graphemeCount(''), 0)
  assert.deepEqual(TA.segmentGraphemes(''), [])
})

test('snapOffset floors a start and ceils an end onto the containing cluster', () => {
  const text = 'abc👩‍💻def'
  // 👩‍💻 occupies UTF-16 units [3, 8).
  assert.equal(TA.snapOffset(text, 4, 'start'), 3)
  assert.equal(TA.snapOffset(text, 4, 'end'), 8)
  assert.equal(TA.snapOffset(text, 3, 'end'), 3)
  assert.equal(TA.snapOffset(text, 8, 'start'), 8)
  assert.equal(TA.snapOffset(text, 0, 'start'), 0)
  assert.equal(TA.snapOffset(text, 999, 'end'), text.length)
  assert.equal(TA.snapOffset(text, 'bad', 'start'), 0)
})

// ---------------------------------------------------------------------------
// State + selection.
// ---------------------------------------------------------------------------

test('createState normalizes blocks: layer fallback, generated ids, dedupe, index', () => {
  const state = TA.createState({
    imageVersion: 7,
    blocks: [
      null,
      { id: 'a', layer: 'source', text: 'one', index: 4 },
      { id: 'a', layer: 'source', text: 'duplicate id' },
      { id: 'b', layer: 'bogus', text: 'two' },
      { id: 'c', layer: 'translation', text: '' }
    ]
  })
  assert.equal(state.schema, 1)
  assert.equal(state.imageVersion, '7')
  assert.equal(state.highlightOpacity, 0.35)
  assert.deepEqual(state.blocks.map((block) => [block.id, block.layer, block.text]),
    [['a', 'source', 'one'], ['a#2', 'source', 'duplicate id'], ['b', 'source', 'two']])
  assert.equal(state.blocks[0].index, 4)
  assert.deepEqual(state.ranges, [])
  assert.equal(TA.canUndo(state), false)
  assert.equal(TA.canRedo(state), false)
})

test('createState is bounded by maxBlocks', () => {
  const blocks = []
  for (let index = 0; index < TA.LIMITS.maxBlocks + 2; index += 1) blocks.push(sourceBlock('source:' + index, 'x' + index))
  const state = TA.createState({ blocks })
  assert.equal(state.blocks.length, TA.LIMITS.maxBlocks)
})

test('createSelection validates the half-open descriptor', () => {
  assert.deepEqual(TA.createSelection({ blockId: 'b', start: 2, end: 5 }), { blockId: 'b', start: 2, end: 5 })
  assert.deepEqual(TA.createSelection({ blockId: 'b', start: 2, end: 5, layer: 'translation' }),
    { blockId: 'b', start: 2, end: 5, layer: 'translation' })
  assert.equal(TA.createSelection({ blockId: 'b', start: 5, end: 5 }), null)
  assert.equal(TA.createSelection({ blockId: 'b', start: 6, end: 2 }), null)
  assert.equal(TA.createSelection({ blockId: '', start: 0, end: 1 }), null)
  assert.equal(TA.createSelection(null), null)
})

test('normalizeSelection snaps to grapheme boundaries and resolves the layer', () => {
  const state = createState([{ id: 's0', layer: 'source', text: 'abc👩‍💻def' }])
  const normalized = TA.normalizeSelection(state, { blockId: 's0', start: 4, end: 6 })
  assert.deepEqual(normalized, { blockId: 's0', layer: 'source', start: 3, end: 8 })
  assert.equal(TA.normalizeSelection(state, { blockId: 'missing', start: 0, end: 2 }), null)
  assert.equal(TA.normalizeSelection(state, { blockId: 's0', start: 3, end: 3 }), null)
})

test('mergeRanges unions overlapping selections and splitRanges explodes clusters', () => {
  const state = createState([sourceBlock('s0', 'abcdef')])
  const merged = TA.mergeRanges(state, [
    transitionSelection('s0', 0, 3), transitionSelection('s0', 2, 4), transitionSelection('s0', 5, 6)
  ])
  assert.deepEqual(merged, [
    { blockId: 's0', layer: 'source', start: 0, end: 4 },
    { blockId: 's0', layer: 'source', start: 5, end: 6 }
  ])
  const split = TA.splitRanges(state, [transitionSelection('s0', 1, 3)])
  assert.deepEqual(split.map((entry) => [entry.start, entry.end]), [[1, 2], [2, 3]])
  assert.equal(TA.selectionLength(state, merged), 5)
})

// ---------------------------------------------------------------------------
// Style commands.
// ---------------------------------------------------------------------------

test('applyStyle stores one wash and reports unchanged when repeated', () => {
  const state = createState([sourceBlock('s0', 'hello world')])
  const selection = transitionSelection('s0', 0, 5)
  const first = TA.applyStyle(state, [selection], { highlight: '#FFD54F' })
  assert.equal(first.changed, true)
  assert.deepEqual(first.state.ranges, [{
    blockId: 's0', layer: 'source', start: 0, end: 5, highlight: '#FFD54F', line: 'none', lineWidth: 2
  }])
  const second = TA.applyStyle(first.state, [selection], { highlight: '#FFD54F' })
  assert.equal(second.changed, false)
  assert.equal(second.state, first.state)
})

test('wash + one line type stack; changing the line type keeps the wash', () => {
  const state = createState([sourceBlock('s0', 'abcdefghij')])
  let current = TA.applyStyle(state, [transitionSelection('s0', 0, 10)], { highlight: '#FFD54F' }).state
  current = TA.applyStyle(current, [transitionSelection('s0', 0, 10)], { line: 'underline', lineWidth: 3 }).state
  assert.deepEqual(TA.rangesForBlock(current, 'source', 's0'), [{
    start: 0, end: 10, highlight: '#FFD54F', line: 'underline', lineWidth: 3
  }])
  // A partial line-type switch splits the run: wash everywhere, one line type each.
  current = TA.applyStyle(current, [transitionSelection('s0', 2, 4)], { line: 'strikethrough' }).state
  assert.deepEqual(TA.rangesForBlock(current, 'source', 's0'), [
    { start: 0, end: 2, highlight: '#FFD54F', line: 'underline', lineWidth: 3 },
    { start: 2, end: 4, highlight: '#FFD54F', line: 'strikethrough', lineWidth: 3 },
    { start: 4, end: 10, highlight: '#FFD54F', line: 'underline', lineWidth: 3 }
  ])
  assert.ok(current.ranges.every((range) => range.highlight === '#FFD54F'))
})

test('partial overlap splits ranges and adjacent equal styles merge', () => {
  const state = createState([sourceBlock('s0', '0123456789')])
  let current = TA.applyStyle(state, [transitionSelection('s0', 0, 10)], { highlight: '#64B5F6' }).state
  current = TA.applyStyle(current, [transitionSelection('s0', 3, 7)], { line: 'underline' }).state
  assert.deepEqual(TA.rangesForBlock(current, 'source', 's0').map((range) => [range.start, range.end, range.line]), [
    [0, 3, 'none'], [3, 7, 'underline'], [7, 10, 'none']
  ])
  // Two touches of the same wash over adjacent halves collapse back into one run.
  let merged = TA.applyStyle(state, [transitionSelection('s0', 0, 5)], { highlight: '#81C784' }).state
  merged = TA.applyStyle(merged, [transitionSelection('s0', 5, 10)], { highlight: '#81C784' }).state
  assert.equal(merged.ranges.length, 1)
  assert.deepEqual([merged.ranges[0].start, merged.ranges[0].end], [0, 10])
})

test('toggleStyle: same tool cancels, a different colour or line type replaces', () => {
  const state = createState([sourceBlock('s0', 'abcdef')])
  const all = [transitionSelection('s0', 0, 6)]
  let current = TA.toggleStyle(state, all, { highlight: '#FFD54F' }).state
  assert.equal(current.ranges[0].highlight, '#FFD54F')
  current = TA.toggleStyle(current, all, { highlight: '#FFD54F' }).state
  assert.equal(current.ranges.length, 0)
  current = TA.toggleStyle(TA.toggleStyle(state, all, { highlight: '#FFD54F' }).state, all, { highlight: '#64B5F6' }).state
  assert.equal(current.ranges[0].highlight, '#64B5F6')
  current = TA.toggleStyle(current, all, { line: 'underline' }).state
  assert.equal(current.ranges[0].line, 'underline')
  current = TA.toggleStyle(current, all, { line: 'strikethrough' }).state
  assert.equal(current.ranges[0].line, 'strikethrough')
  assert.equal(current.ranges[0].highlight, '#64B5F6')
  current = TA.toggleStyle(current, all, { line: 'strikethrough' }).state
  // Cancelling a line type leaves the wash in place; only the line goes away.
  assert.equal(current.ranges.length, 1)
  assert.equal(current.ranges[0].line, 'none')
  assert.equal(current.ranges[0].highlight, '#64B5F6')
  // A width button sets instead of toggling off.
  current = TA.applyStyle(state, all, { line: 'underline' }).state
  current = TA.toggleStyle(current, all, { lineWidth: 3 }).state
  assert.equal(current.ranges[0].lineWidth, 3)
})

test('clearSelectionStyle removes only the covered range; no-op clears do not commit', () => {
  const state = createState([sourceBlock('s0', 'abcdef')])
  let current = TA.applyStyle(state, [transitionSelection('s0', 0, 6)], { highlight: '#FFD54F', line: 'underline' }).state
  current = TA.clearSelectionStyle(current, [transitionSelection('s0', 2, 4)]).state
  assert.deepEqual(TA.rangesForBlock(current, 'source', 's0').map((range) => [range.start, range.end, range.highlight, range.line]), [
    [0, 2, '#FFD54F', 'underline'],
    [4, 6, '#FFD54F', 'underline']
  ])
  const untouched = TA.clearSelectionStyle(state, [transitionSelection('s0', 0, 6)])
  assert.equal(untouched.changed, false)
  assert.equal(untouched.state.ranges.length, 0)
})

test('clearAll and clearBlock are single undoable commands', () => {
  const state = createState([sourceBlock('s0', 'abcd'), { id: 's1', layer: 'source', text: 'efgh' }])
  const before = {
    ...TA.applyStyle(state, [transitionSelection('s0', 0, 4), transitionSelection('s1', 0, 4)], { highlight: '#FFD54F' }).state
  }
  const cleared = TA.clearAll(before)
  assert.equal(cleared.changed, true)
  assert.equal(cleared.state.ranges.length, 0)
  assert.deepEqual(cleared.state.history.past.length, 2)
  const undone = TA.undo(cleared.state)
  assert.deepEqual(undone.state.ranges, before.ranges)
  const blockCleared = TA.clearBlock(before, 's0')
  assert.deepEqual(blockCleared.state.ranges.map((range) => range.blockId), ['s1'])
  assert.equal(TA.undo(blockCleared.state).state.ranges.length, 2)
})

test('one command per apply, 100-deep history, redo branch discarded', () => {
  const blocks = []
  for (let index = 0; index < TA.LIMITS.history + 10; index += 1) blocks.push(sourceBlock('b' + index, 'text' + index))
  let current = createState(blocks)
  for (let index = 0; index < blocks.length; index += 1) {
    const next = TA.applyStyle(current, [transitionSelection('b' + index, 0, 4)], { highlight: '#FFD54F' })
    assert.equal(next.changed, true)
    current = next.state
  }
  assert.equal(current.history.past.length, TA.LIMITS.history)
  assert.equal(current.ranges.length, TA.LIMITS.history + 10)
  const undoAll = TA.undo(current)
  assert.equal(undoAll.changed, true)
  assert.equal(TA.canRedo(undoAll.state), true)
  const redone = TA.redo(undoAll.state)
  assert.deepEqual(redone.state.ranges, current.ranges)
  const branched = TA.applyStyle(redone.state, [transitionSelection('b0', 0, 1)], { line: 'underline' }).state
  assert.equal(TA.canRedo(branched), false)
})

test('undo/redo walk clear-all step by step and stay identical', () => {
  const state = createState([sourceBlock('s0', 'hello world')])
  const highlighted = TA.applyStyle(state, [transitionSelection('s0', 0, 5)], { highlight: '#FFD54F' }).state
  const underlined = TA.applyStyle(highlighted, [transitionSelection('s0', 6, 11)], { line: 'underline' }).state
  const snapshot = JSON.parse(JSON.stringify(underlined.ranges))
  const cleared = TA.clearAll(underlined).state
  const undone = TA.undo(cleared).state
  assert.deepEqual(undone.ranges, snapshot)
  const redone = TA.redo(undone).state
  assert.deepEqual(redone.ranges, [])
})

test('rangesForBlock returns exactly the public range shape', () => {
  const state = TA.applyStyle(createState([sourceBlock('s0', 'abcdef')]),
    [transitionSelection('s0', 1, 4)], { highlight: '#81C784', line: 'strikethrough', lineWidth: 1 }).state
  assert.deepEqual(TA.rangesForBlock(state, 'source', 's0'), [{
    start: 1, end: 4, highlight: '#81C784', line: 'strikethrough', lineWidth: 1
  }])
  assert.deepEqual(TA.rangesForBlock(state, 'translation', 's0'), [])
  assert.deepEqual(TA.rangesForBlock(state, 'source', 'missing'), [])
  assert.deepEqual(TA.rangesForLayer(state, 'source').length, 1)
  assert.deepEqual(TA.rangesForLayer(state, 'translation'), [])
})

test('summarizeSelectionStyle drives the quickbar pressed state', () => {
  const state = createState([sourceBlock('s0', 'abcdefgh')])
  const all = [transitionSelection('s0', 0, 6)]
  let current = TA.applyStyle(state, all, { highlight: '#FFD54F', line: 'underline', lineWidth: 3 }).state
  const full = TA.summarizeSelectionStyle(current, all)
  assert.equal(full.full, true)
  assert.equal(full.highlight, '#FFD54F')
  assert.equal(full.line, 'underline')
  assert.equal(full.lineWidth, 3)
  const partial = TA.summarizeSelectionStyle(current, [transitionSelection('s0', 3, 8)])
  assert.equal(partial.full, false)
  assert.equal(partial.highlight, null)
})

test('setHighlightOpacity clamps to the contract range without touching history', () => {
  const state = createState([sourceBlock('s0', 'abc')])
  assert.equal(TA.setHighlightOpacity(state, 0.1).value, 0.2)
  assert.equal(TA.setHighlightOpacity(state, 0.9).value, 0.55)
  const changed = TA.setHighlightOpacity(state, 0.4)
  assert.equal(changed.value, 0.4)
  assert.equal(changed.state.highlightOpacity, 0.4)
  assert.equal(changed.state.history.past.length, 0)
})

test('layer isolation: the same range offsets on source and translation stay separate', () => {
  const state = createState([
    { id: 's0', layer: 'source', text: 'hello' },
    { id: 't0', layer: 'translation', text: '你好世界' }
  ])
  let current = TA.applyStyle(state, [transitionSelection('s0', 0, 5)], { highlight: '#FFD54F' }).state
  current = TA.applyStyle(current, [transitionSelection('t0', 0, 2)], { line: 'underline' }).state
  assert.equal(TA.rangesForBlock(current, 'source', 's0')[0].highlight, '#FFD54F')
  assert.equal(TA.rangesForBlock(current, 'translation', 't0')[0].line, 'underline')
  assert.equal(TA.rangesForBlock(current, 'source', 't0').length, 0)
})

// ---------------------------------------------------------------------------
// Serialization + relocation.
// ---------------------------------------------------------------------------

test('serialize/deserialize round-trips both layers and every range', () => {
  const state = createState([
    { id: 's0', layer: 'source', text: 'hello' },
    { id: 't0', layer: 'translation', text: 'bonjour' }
  ])
  let current = TA.applyStyle(state, [transitionSelection('s0', 0, 5)], { highlight: '#FFD54F' }).state
  current = TA.applyStyle(current, [transitionSelection('t0', 0, 3)], { line: 'strikethrough', lineWidth: 3 }).state
  const serialized = TA.serialize(current)
  assert.equal(serialized.schema, 1)
  assert.equal(serialized.imageVersion, 'image-v1')
  assert.equal(serialized.layers.length, 2)
  assert.equal(serialized.layers[1].id, 'translation')
  assert.equal(serialized.ranges.length, 2)
  const restored = TA.deserialize(serialized, { imageVersion: 'image-v1' })
  assert.equal(restored.ok, true)
  assert.deepEqual(restored.state.ranges, current.ranges)
  assert.deepEqual(restored.needsRelocation, [])
})

test('deserialize relocates by unique content after a re-layout/re-OCR', () => {
  const state = createState([sourceBlock('s0', 'alpha'), { id: 's1', layer: 'source', text: 'beta' }])
  const marked = TA.applyStyle(state, [transitionSelection('s0', 1, 3), transitionSelection('s1', 0, 2)], { highlight: '#FFD54F' }).state
  const serialized = TA.serialize(marked)
  // New OCR run: new ids, reversed order, same text.
  const restored = TA.deserialize(serialized, {
    imageVersion: 'image-v2',
    blocks: [{ id: 'n1', layer: 'source', text: 'beta' }, { id: 'n0', layer: 'source', text: 'alpha' }]
  })
  assert.equal(restored.ok, true)
  assert.equal(restored.relocated, 2)
  assert.deepEqual(restored.needsRelocation, [])
  // Ranges are re-sorted by the CURRENT reading order (n1 is now the first block).
  assert.deepEqual(restored.state.ranges.map((range) => [range.blockId, range.layer, range.start, range.end]), [
    ['n1', 'source', 0, 2],
    ['n0', 'source', 1, 3]
  ])
})

test('deserialize reports ambiguous and missing blocks instead of attaching them', () => {
  const state = createState([sourceBlock('s0', 'same')])
  const marked = TA.applyStyle(state, [transitionSelection('s0', 0, 4)], { highlight: '#FFD54F' }).state
  const serialized = TA.serialize(marked)
  const ambiguous = TA.deserialize(serialized, {
    imageVersion: 'image-v2',
    blocks: [{ id: 'a', layer: 'source', text: 'same' }, { id: 'b', layer: 'source', text: 'same' }]
  })
  assert.equal(ambiguous.state.ranges.length, 0)
  assert.deepEqual(ambiguous.needsRelocation.map((entry) => entry.reason), ['ambiguous'])
  const missing = TA.deserialize(serialized, {
    imageVersion: 'image-v2',
    blocks: [sourceBlock('x', 'different')]
  })
  assert.deepEqual(missing.needsRelocation.map((entry) => entry.reason), ['missing'])
})

test('deserialize tolerates corrupt/unknown payloads with an empty state', () => {
  for (const raw of [null, {}, { schema: 2, ranges: [], layers: [] }, { schema: 1, ranges: 'nope' }]) {
    const result = TA.deserialize(raw, { imageVersion: 'v', blocks: [sourceBlock('s0', 'text')] })
    assert.equal(result.ok, false)
    assert.equal(result.state.ranges.length, 0)
    assert.deepEqual(result.needsRelocation, [])
  }
})

test('remap re-attaches a state to the current OCR blocks', () => {
  const state = createState([sourceBlock('s0', 'gamma')])
  const marked = TA.applyStyle(state, [transitionSelection('s0', 0, 5)], { highlight: '#81C784' }).state
  const remapped = TA.remap(marked, { imageVersion: 'v9', blocks: [sourceBlock('fresh', 'gamma')] })
  assert.equal(remapped.relocated, 1)
  assert.deepEqual(remapped.state.ranges.map((range) => [range.blockId, range.start, range.end]), [['fresh', 0, 5]])
})

// ---------------------------------------------------------------------------
// Decoration + export projection.
// ---------------------------------------------------------------------------

test('projectDecorations projects wash and line fragments through the resolver', () => {
  const state = createState([sourceBlock('s0', 'abcdef')])
  let current = TA.applyStyle(state, [transitionSelection('s0', 0, 6)], { highlight: '#FFD54F' }).state
  current = TA.applyStyle(current, [transitionSelection('s0', 0, 6)], { line: 'underline', lineWidth: 3 }).state
  const calls = []
  const decorations = TA.projectDecorations(current, {
    blocks: [{ id: 's0' }],
    rectOfBlock: (blockId, start, end) => {
      calls.push([blockId, start, end])
      return [{ x: start * 10, y: 0, width: (end - start) * 10, height: 12 }]
    },
    layers: ['source']
  })
  assert.deepEqual(calls, [['s0', 0, 6], ['s0', 0, 6]])
  assert.equal(decorations.length, 2)
  assert.deepEqual(decorations[0], {
    blockId: 's0', layer: 'source', kind: 'highlight', start: 0, end: 6,
    color: '#FFD54F', opacity: 0.35, rect: { x: 0, y: 0, width: 60, height: 12 }
  })
  assert.deepEqual(decorations[1], {
    blockId: 's0', layer: 'source', kind: 'line', line: 'underline', start: 0, end: 6,
    color: TA.LIMITS.lineColor, width: 3, rect: { x: 0, y: 0, width: 60, height: 12 }
  })
  // Multiple measured fragments (a wrapped line) become multiple decorations.
  const wrapped = TA.projectDecorations(current, {
    blocks: [{ id: 's0' }],
    rectOfBlock: () => [{ x: 0, y: 0, width: 10, height: 5 }, { x: 0, y: 20, width: 20, height: 5 }]
  })
  assert.equal(wrapped.length, 4)
  assert.deepEqual(TA.projectDecorations(current, { blocks: [{ id: 's0' }] }), [])
})

test('mapDecorationRects maps surface-local rects into output pixels (DPR + quarter turn)', () => {
  const decorations = [{ kind: 'highlight', color: '#FFD54F', rect: { x: 10, y: 20, width: 30, height: 4 } }]
  const upright = TA.mapDecorationRects(decorations, {
    pictureRect: { x: 0, y: 0, width: 100, height: 200 },
    viewport: { width: 100, height: 200 },
    rotation: 0,
    scale: 1
  })
  assert.deepEqual(upright[0].rect, { x: 10, y: 20, width: 30, height: 4 })
  const hiDpi = TA.mapDecorationRects(decorations, {
    pictureRect: { x: 0, y: 0, width: 100, height: 200 },
    viewport: { width: 100, height: 200 },
    rotation: 0,
    scale: 2
  })
  assert.deepEqual(hiDpi[0].rect, { x: 20, y: 40, width: 60, height: 8 })
  // Quarter turn: independent rotation of the rect centre, width/height swapped.
  const quarter = TA.mapDecorationRects(decorations, {
    pictureRect: { x: 50, y: -50, width: 100, height: 200 },
    viewport: { width: 200, height: 100 },
    rotation: 90,
    scale: 1
  })
  const center = { x: 100, y: 50 }
  const pre = { x: 50 + 25, y: -50 + 22 }
  const radians = Math.PI / 2
  const placed = {
    x: center.x + (pre.x - center.x) * Math.cos(radians) - (pre.y - center.y) * Math.sin(radians),
    y: center.y + (pre.x - center.x) * Math.sin(radians) + (pre.y - center.y) * Math.cos(radians)
  }
  assert.ok(Math.abs(quarter[0].rect.x - (placed.x - 2)) < 1e-6)
  assert.ok(Math.abs(quarter[0].rect.y - (placed.y - 15)) < 1e-6)
  assert.equal(quarter[0].rect.width, 4)
  assert.equal(quarter[0].rect.height, 30)
  assert.equal(quarter[0].angle, 90)
  // A long-capture decoration outside the visible strip is dropped.
  const visibleBand = [{ kind: 'line', color: '#E53935', rect: { x: 10, y: 620, width: 30, height: 4 } }]
  const clipped = TA.mapDecorationRects(visibleBand, {
    pictureRect: { x: 0, y: -600, width: 100, height: 4000 },
    viewport: { width: 100, height: 200 },
    rotation: 0,
    scale: 1,
    clipHeight: 200
  })
  assert.equal(clipped.length, 1)
  assert.equal(clipped[0].rect.y, 20)
  const offscreen = TA.mapDecorationRects(visibleBand, {
    pictureRect: { x: 0, y: -1000, width: 100, height: 4000 },
    viewport: { width: 100, height: 200 },
    rotation: 0,
    scale: 1,
    clipHeight: 200
  })
  assert.equal(offscreen.length, 0)
})

test('mapDecorationsToPlan consumes the real pinViewExport plan', () => {
  const plan = viewExport.planViewExport({
    viewport: { width: 100, height: 200, devicePixelRatio: 2 },
    surface: { width: 100, height: 200 }
  })
  assert.equal(plan.ok, true)
  const decoration = { kind: 'line', color: '#E53935', rect: { x: 10, y: 20, width: 30, height: 4 } }
  const mapped = TA.mapDecorationsToPlan([decoration], plan)
  assert.deepEqual(mapped[0].rect, { x: 20, y: 40, width: 60, height: 8 })
  const rotated = viewExport.planViewExport({
    viewport: { width: 800, height: 600, devicePixelRatio: 1 },
    surface: { width: 600, height: 800 },
    rotation: 90
  })
  const turned = TA.mapDecorationsToPlan([decoration], rotated)
  assert.equal(turned.length, 1)
  assert.equal(turned[0].rect.width, 4)
  assert.equal(turned[0].rect.height, 30)
  assert.equal(turned[0].angle, 90)
})

test('paintDecorations fills the wash at its opacity and the line solid', () => {
  const ops = []
  const state = { fillStyle: '', globalAlpha: 1 }
  const context = {
    ops,
    get fillStyle() { return state.fillStyle },
    set fillStyle(value) { state.fillStyle = value },
    get globalAlpha() { return state.globalAlpha },
    set globalAlpha(value) { state.globalAlpha = value },
    save: () => ops.push({ op: 'save' }),
    restore: () => ops.push({ op: 'restore' }),
    fillRect: (x, y, width, height) => ops.push({ op: 'fillRect', x, y, width, height, color: state.fillStyle, alpha: state.globalAlpha })
  }
  const painted = TA.paintDecorations(context, [
    { kind: 'highlight', color: '#FFD54F', opacity: 0.35, rect: { x: 1, y: 2, width: 3, height: 4 } },
    { kind: 'line', color: '#E53935', width: 2, rect: { x: 1, y: 8, width: 30, height: 2 } }
  ])
  assert.equal(painted, 2)
  const fills = ops.filter((op) => op.op === 'fillRect')
  assert.deepEqual(fills[0], { op: 'fillRect', x: 1, y: 2, width: 3, height: 4, color: '#FFD54F', alpha: 0.35 })
  assert.deepEqual(fills[1], { op: 'fillRect', x: 1, y: 8, width: 30, height: 2, color: '#E53935', alpha: 1 })
  assert.equal(TA.paintDecorations(null, []), 0)
})

// ---------------------------------------------------------------------------
// Copy text.
// ---------------------------------------------------------------------------

test('textForSelections copies in reading order with newlines between blocks', () => {
  const state = createState([
    sourceBlock('s0', 'hello'),
    sourceBlock('s1', 'world'),
    { id: 't0', layer: 'translation', text: 'ignored' }
  ])
  const selections = [
    transitionSelection('s1', 1, 3),
    transitionSelection('s0', 0, 2),
    transitionSelection('s0', 4, 5)
  ]
  assert.equal(TA.textForSelections(state, selections), 'heo\nor')
  assert.equal(TA.textForSelections(state, [transitionSelection('s0', 0, 5)]), 'hello')
  assert.equal(TA.textForSelections(state, []), '')
  assert.equal(TA.textForLayer(state, 'source'), 'hello\nworld')
  assert.equal(TA.textForLayer(state, 'translation'), 'ignored')
  assert.equal(TA.textForLayer(state, 'bogus'), '')
})

test('emoji copy keeps whole graphemes across a multi-block selection', () => {
  const state = createState([sourceBlock('s0', 'Hi 👩‍💻 there'), sourceBlock('s1', '🇨🇳!')])
  const emojiStart = state.blocks[0].text.indexOf('👩')
  const selections = [
    transitionSelection('s0', emojiStart, emojiStart + '👩‍💻'.length),
    transitionSelection('s1', 0, 4)
  ]
  assert.equal(TA.textForSelections(state, TA.mergeRanges(state, selections)), '👩‍💻\n🇨🇳')
})

// ---------------------------------------------------------------------------
// Bounded work (acceptance: 500 blocks, selection-end -> quickbar budget).
// ---------------------------------------------------------------------------

test('500 blocks: one command and the pure decoration projection stay inside the budget', () => {
  const blocks = []
  const selections = []
  for (let index = 0; index < 500; index += 1) {
    blocks.push(sourceBlock('source:' + index, 'word' + index))
    selections.push(transitionSelection('source:' + index, 0, 4))
  }
  const started = performance.now()
  const applied = TA.applyStyle(createState(blocks), selections, { highlight: '#FFD54F' })
  assert.equal(applied.changed, true)
  assert.equal(applied.state.ranges.length, 500)
  const serialized = TA.serialize(applied.state)
  const restored = TA.deserialize(serialized, { imageVersion: 'image-v1', blocks })
  assert.equal(restored.state.ranges.length, 500)
  const decorations = TA.projectDecorations(restored.state, {
    blocks,
    rectOfBlock: () => ({ x: 0, y: 0, width: 40, height: 12 })
  })
  assert.equal(decorations.length, 500)
  const elapsed = performance.now() - started
  // Pure-model part only; the renderer's one-frame schedule + quickbar layout is
  // asserted in test/u02-pin-view-export.test.js (pin/pin-text-annotation.js).
  assert.ok(elapsed < 250, `500-block model work stays bounded (${elapsed.toFixed(1)} ms)`)
})
