'use strict'

// Feature 4 (docs/plans/2026-11-29-screenshot-and-pin-feature-spec.md section 4):
// character-range text annotations on a pinned image.
//
// This module is the pure model: grapheme-aligned, half-open ranges over stable
// block ids, a style command pipeline (one command = one undo step, 100 steps),
// serialization, content-based relocation after a re-OCR, and a decoration
// projection seam for the on-screen painter and the offscreen view export. It
// never touches the DOM; pin/pin-text-annotation.js owns selection, measurement
// and rendering.
//
// UMD: pin.html loads this as a classic script (globalThis.textAnnotation) while
// node:test requires it directly. No DOM/Electron global is read at require time.
;(function exposeTextAnnotation(root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  else if (root) root.textAnnotation = api
})(typeof globalThis === 'object' ? globalThis : (typeof window !== 'undefined' ? window : null), () => {
  const SCHEMA_VERSION = 1
  // One grapheme cluster can be a long ZWJ sequence; chunk a pathological run at a
  // code-point boundary so a serialized cluster stays bounded (matches the overlay
  // measurement's MAX_GRAPHEME_UNITS in shared/ocr-text-overlay.js).
  const MAX_GRAPHEME_UNITS = 32
  const DEFAULT_LINE_WIDTH = 2
  const LINE_TYPES = Object.freeze(['none', 'underline', 'strikethrough'])

  const LIMITS = Object.freeze({
    maxRanges: 2000,
    maxBlocks: 5000,
    history: 100,
    highlightOpacity: Object.freeze({ default: 0.35, min: 0.2, max: 0.55 }),
    lineWidth: Object.freeze({ default: 2, options: Object.freeze([1, 2, 3]) }),
    colors: Object.freeze(['#FFD54F', '#64B5F6', '#81C784']),
    layers: Object.freeze(['source', 'translation']),
    lineTypes: LINE_TYPES,
    // Lines carry no per-range colour in the contract: the UI owns three line TYPES
    // and the colour palette is for the wash. One fixed accent keeps exported PNGs
    // deterministic and is overridable by the renderer's stylesheet.
    lineColor: '#E53935'
  })

  // ---------------------------------------------------------------------------
  // Grapheme helpers (UAX #29 via Intl.Segmenter, bounded deterministic fallback).
  // ---------------------------------------------------------------------------
  let cachedSegmenter
  let segmenterResolved = false

  function graphemeSegmenter() {
    if (segmenterResolved) return cachedSegmenter
    segmenterResolved = true
    cachedSegmenter = null
    try {
      if (typeof Intl === 'object' && Intl && typeof Intl.Segmenter === 'function') {
        cachedSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
      }
    } catch (_error) {
      cachedSegmenter = null
    }
    return cachedSegmenter
  }

  function isClusterExtension(code) {
    return (code >= 0x0300 && code <= 0x036f) ||
      (code >= 0x1ab0 && code <= 0x1aff) ||
      (code >= 0x1dc0 && code <= 0x1dff) ||
      (code >= 0x20d0 && code <= 0x20ff) ||
      (code >= 0xfe20 && code <= 0xfe2f) ||
      (code >= 0xfe00 && code <= 0xfe0f) ||
      (code >= 0xe0100 && code <= 0xe01ef) ||
      (code >= 0x1f3fb && code <= 0x1f3ff) ||
      (code >= 0xe0020 && code <= 0xe007f) ||
      code === 0x20e3
  }

  function nextFallbackCluster(text, index) {
    let end = index
    const first = text.codePointAt(end)
    const firstSize = first > 0xffff ? 2 : 1
    end += firstSize
    if (first === 0x0d && text.charCodeAt(end) === 0x0a) return { end: end + 1 }
    if (first >= 0x1f1e6 && first <= 0x1f1ff) {
      const next = text.codePointAt(end)
      if (next >= 0x1f1e6 && next <= 0x1f1ff) end += next > 0xffff ? 2 : 1
    }
    while (end < text.length && end - index < MAX_GRAPHEME_UNITS) {
      const code = text.codePointAt(end)
      const unitSize = code > 0xffff ? 2 : 1
      if (code === 0x200d) {
        end += unitSize
        if (end < text.length) {
          const joined = text.codePointAt(end)
          end += joined > 0xffff ? 2 : 1
        }
        continue
      }
      if (!isClusterExtension(code)) break
      end += unitSize
    }
    if (end - index > MAX_GRAPHEME_UNITS) {
      end = index + MAX_GRAPHEME_UNITS
      const last = text.charCodeAt(end - 1)
      if (last >= 0xd800 && last <= 0xdbff) end -= 1
    }
    return { end }
  }

  function* boundedCluster(text, rawStart, rawEnd) {
    let start = rawStart
    let end = rawEnd
    while (end - start > MAX_GRAPHEME_UNITS) {
      let cut = start + MAX_GRAPHEME_UNITS
      const last = text.charCodeAt(cut - 1)
      if (last >= 0xd800 && last <= 0xdbff) cut -= 1
      if (cut <= start) break
      yield { start, end: cut }
      start = cut
    }
    if (end > start) yield { start, end }
  }

  // Returns [{ text, start, end }] in UTF-16 offsets. Offsets index the SAME text
  // node the DOM selection uses, so a selection boundary can be snapped with
  // snapOffset() and measured with a DOM Range over the same cluster.
  function segmentGraphemes(text) {
    const source = typeof text === 'string' ? text : ''
    const clusters = []
    if (!source) return clusters
    const segmenter = graphemeSegmenter()
    if (segmenter) {
      try {
        for (const part of segmenter.segment(source)) {
          for (const chunk of boundedCluster(source, part.index, part.index + part.segment.length)) {
            clusters.push({ text: source.slice(chunk.start, chunk.end), start: chunk.start, end: chunk.end })
          }
          if (clusters.length >= source.length + 1) break
        }
        return clusters
      } catch (_error) {
        clusters.length = 0
      }
    }
    let index = 0
    while (index < source.length) {
      const cluster = nextFallbackCluster(source, index)
      if (!(cluster.end > index)) break
      clusters.push({ text: source.slice(index, cluster.end), start: index, end: cluster.end })
      index = cluster.end
    }
    return clusters
  }

  function graphemeCount(text) {
    return segmentGraphemes(text).length
  }

  // Snap an arbitrary UTF-16 offset to a cluster boundary. 'start' floors, 'end'
  // ceils; an offset that is already a boundary is returned unchanged.
  function snapOffset(text, offset, edge = 'start') {
    const source = typeof text === 'string' ? text : ''
    const value = Math.max(0, Math.min(source.length, Math.round(Number(offset) || 0)))
    if (value <= 0) return 0
    if (value >= source.length) return source.length
    for (const cluster of segmentGraphemes(source)) {
      if (value === cluster.start) return value
      if (value === cluster.end) return value
      if (value > cluster.start && value < cluster.end) return edge === 'end' ? cluster.end : cluster.start
      if (value < cluster.start) return value
    }
    return value
  }

  // ---------------------------------------------------------------------------
  // Small normalizers.
  // ---------------------------------------------------------------------------
  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value)
  }

  function toInteger(value) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? Math.round(parsed) : Number.NaN
  }

  function normalizeImageVersion(value) {
    if (typeof value === 'string') return value.slice(0, 256)
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    return ''
  }

  function clampOpacity(value) {
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) return LIMITS.highlightOpacity.default
    return Math.max(LIMITS.highlightOpacity.min, Math.min(LIMITS.highlightOpacity.max, parsed))
  }

  function canonicalColor(value) {
    if (typeof value !== 'string') return null
    const normalized = value.trim().toUpperCase()
    return LIMITS.colors.includes(normalized) ? normalized : null
  }

  function canonicalLine(value) {
    return typeof value === 'string' && LINE_TYPES.includes(value) ? value : null
  }

  function canonicalLineWidth(value) {
    const parsed = Number(value)
    return LIMITS.lineWidth.options.includes(parsed) ? parsed : null
  }

  function defaultStyle() {
    return { highlight: null, line: 'none', lineWidth: DEFAULT_LINE_WIDTH }
  }

  function normalizeStyle(raw) {
    const source = isPlainObject(raw) ? raw : {}
    const style = defaultStyle()
    const color = canonicalColor(source.highlight)
    if (color) style.highlight = color
    const line = canonicalLine(source.line)
    if (line) style.line = line
    const width = canonicalLineWidth(source.lineWidth)
    if (width) style.lineWidth = width
    if (style.line === 'none') style.lineWidth = DEFAULT_LINE_WIDTH
    return style
  }

  function styleKey(style) {
    return `${style.highlight || ''}|${style.line}|${style.line === 'none' ? 0 : style.lineWidth}`
  }

  // A segment with neither a wash nor a line is not a mark: the pipeline drops it
  // instead of storing a no-op range, which is what "clear the selection" means.
  function isEmptyStyle(style) {
    return !style.highlight && style.line === 'none'
  }

  function sameStyle(left, right) {
    return left.highlight === right.highlight && left.line === right.line && left.lineWidth === right.lineWidth
  }

  function cloneRange(range) {
    return {
      blockId: range.blockId,
      layer: range.layer,
      start: range.start,
      end: range.end,
      highlight: range.highlight,
      line: range.line,
      lineWidth: range.lineWidth
    }
  }

  function cloneRanges(ranges) {
    return (Array.isArray(ranges) ? ranges : []).map(cloneRange)
  }

  // ---------------------------------------------------------------------------
  // Blocks + state.
  // ---------------------------------------------------------------------------
  function normalizeBlocks(rawBlocks) {
    const blocks = []
    const seen = new Set()
    const source = Array.isArray(rawBlocks) ? rawBlocks : []
    let dropped = 0
    for (let index = 0; index < source.length; index += 1) {
      if (blocks.length >= LIMITS.maxBlocks) {
        dropped = source.length - index
        break
      }
      const raw = source[index]
      if (!isPlainObject(raw)) {
        dropped += 1
        continue
      }
      const layer = LIMITS.layers.includes(raw.layer) ? raw.layer : 'source'
      const text = typeof raw.text === 'string' ? raw.text : ''
      if (!text) {
        dropped += 1
        continue
      }
      let id = raw.id === undefined || raw.id === null ? '' : String(raw.id).slice(0, 128)
      if (!id) id = `${layer}:${index}`
      if (seen.has(id)) id = `${id}#${index}`
      seen.add(id)
      blocks.push({
        id,
        layer,
        text,
        index: Number.isInteger(raw.index) && raw.index >= -1 ? raw.index : index
      })
    }
    return { blocks, dropped }
  }

  function blockMapOf(state) {
    const map = new Map()
    for (const block of state.blocks) map.set(block.id, block)
    return map
  }

  function blockOrderOf(state) {
    const order = new Map()
    state.blocks.forEach((block, index) => order.set(block.id, index))
    return order
  }

  function emptyHistory() {
    return { past: [], future: [] }
  }

  function createState(input = {}) {
    const source = isPlainObject(input) ? input : {}
    const normalized = normalizeBlocks(source.blocks)
    return {
      schema: SCHEMA_VERSION,
      imageVersion: normalizeImageVersion(source.imageVersion),
      blocks: normalized.blocks,
      ranges: [],
      highlightOpacity: clampOpacity(source.highlightOpacity),
      history: emptyHistory()
    }
  }

  function cloneState(state) {
    return {
      schema: state.schema,
      imageVersion: state.imageVersion,
      blocks: state.blocks,
      ranges: cloneRanges(state.ranges),
      highlightOpacity: state.highlightOpacity,
      history: {
        past: state.history.past.map(cloneRanges),
        future: state.history.future.map(cloneRanges)
      }
    }
  }

  function sortRanges(state, ranges) {
    const order = blockOrderOf(state)
    return ranges.slice().sort((left, right) => {
      const leftBlock = order.has(left.blockId) ? order.get(left.blockId) : Number.MAX_SAFE_INTEGER
      const rightBlock = order.has(right.blockId) ? order.get(right.blockId) : Number.MAX_SAFE_INTEGER
      if (leftBlock !== rightBlock) return leftBlock - rightBlock
      if (left.layoutIndex !== right.layoutIndex) return (left.layoutIndex || 0) - (right.layoutIndex || 0)
      return left.start - right.start
    })
  }

  // ---------------------------------------------------------------------------
  // Selection normalization.
  // ---------------------------------------------------------------------------
  function normalizeSelections(state, rawSelections) {
    const blocks = blockMapOf(state)
    const list = Array.isArray(rawSelections) ? rawSelections : [rawSelections]
    const perBlock = new Map()
    for (const raw of list) {
      if (!isPlainObject(raw)) continue
      const block = blocks.get(String(raw.blockId))
      if (!block) continue
      let start = toInteger(raw.start)
      let end = toInteger(raw.end)
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue
      if (start > end) {
        const swap = start
        start = end
        end = swap
      }
      start = snapOffset(block.text, start, 'start')
      end = snapOffset(block.text, end, 'end')
      if (end <= start) continue
      if (!perBlock.has(block.id)) perBlock.set(block.id, { block, pieces: [] })
      perBlock.get(block.id).pieces.push({ start, end })
    }
    const out = []
    for (const entry of perBlock.values()) {
      entry.pieces.sort((left, right) => left.start - right.start)
      let current = null
      for (const piece of entry.pieces) {
        if (!current) {
          current = { start: piece.start, end: piece.end }
          continue
        }
        if (piece.start <= current.end) {
          current.end = Math.max(current.end, piece.end)
        } else {
          out.push({ blockId: entry.block.id, layer: entry.block.layer, start: current.start, end: current.end })
          current = { start: piece.start, end: piece.end }
        }
      }
      if (current) out.push({ blockId: entry.block.id, layer: entry.block.layer, start: current.start, end: current.end })
    }
    return out
  }

  function createSelection(input = {}) {
    if (!isPlainObject(input)) return null
    const blockId = input.blockId === undefined || input.blockId === null ? '' : String(input.blockId)
    if (!blockId) return null
    const start = toInteger(input.start)
    const end = toInteger(input.end)
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0) return null
    if (end <= start) return null
    const selection = { blockId, start, end }
    if (LIMITS.layers.includes(input.layer)) selection.layer = input.layer
    return selection
  }

  function normalizeSelection(state, selection) {
    const normalized = normalizeSelections(state, selection)
    return normalized.length ? normalized[0] : null
  }

  // Union/sort a selection list; exported because the contract names it and the
  // renderer uses it before applying a command.
  function mergeRanges(state, ranges) {
    return normalizeSelections(state, ranges)
  }

  // Splits every selection into one-cluster selections (bounded by maxRanges).
  function splitRanges(state, ranges) {
    const blocks = blockMapOf(state)
    const out = []
    for (const selection of normalizeSelections(state, ranges)) {
      const block = blocks.get(selection.blockId)
      if (!block) continue
      for (const cluster of segmentGraphemes(block.text)) {
        if (cluster.end <= selection.start || cluster.start >= selection.end) continue
        out.push({
          blockId: block.id,
          layer: block.layer,
          start: Math.max(cluster.start, selection.start),
          end: Math.min(cluster.end, selection.end)
        })
        if (out.length >= LIMITS.maxRanges) return out
      }
    }
    return out
  }

  function selectionLength(state, selections) {
    const blocks = blockMapOf(state)
    let total = 0
    for (const selection of selections) {
      const block = blocks.get(selection.blockId)
      if (block) total += selection.end - selection.start
    }
    return total
  }

  // ---------------------------------------------------------------------------
  // Style command pipeline.
  // ---------------------------------------------------------------------------
  function normalizePatch(rawPatch) {
    if (!isPlainObject(rawPatch)) return { ok: false, code: 'INVALID_PATCH' }
    const patch = {}
    if (Object.hasOwn(rawPatch, 'highlight')) {
      if (rawPatch.highlight === null) patch.highlight = null
      else {
        const color = canonicalColor(rawPatch.highlight)
        if (!color) return { ok: false, code: 'INVALID_COLOR' }
        patch.highlight = color
      }
    }
    if (Object.hasOwn(rawPatch, 'line')) {
      const line = canonicalLine(rawPatch.line)
      if (!line) return { ok: false, code: 'INVALID_LINE' }
      patch.line = line
    }
    if (Object.hasOwn(rawPatch, 'lineWidth')) {
      const width = canonicalLineWidth(rawPatch.lineWidth)
      if (width === null) return { ok: false, code: 'INVALID_LINE_WIDTH' }
      patch.lineWidth = width
    }
    if (!Object.keys(patch).length) return { ok: false, code: 'EMPTY_PATCH' }
    return { ok: true, patch }
  }

  function applyPatchToStyle(existing, patch) {
    const next = normalizeStyle(existing || defaultStyle())
    if (patch.highlight !== undefined) next.highlight = patch.highlight
    if (patch.line !== undefined) {
      const changed = patch.line !== 'none' && next.line !== patch.line
      const previousWidth = next.lineWidth
      next.line = patch.line
      if (next.line === 'none') next.lineWidth = DEFAULT_LINE_WIDTH
      // A line type change keeps the current width (the width buttons are a
      // separate control); only an explicit width in the patch overrides it.
      else if (changed && patch.lineWidth === undefined) next.lineWidth = previousWidth
    }
    if (patch.lineWidth !== undefined && next.line !== 'none') next.lineWidth = patch.lineWidth
    return next
  }

  function segmentsForBlock(state, block) {
    return state.ranges.filter((range) => range.blockId === block.id && range.layer === block.layer)
  }

  // Applies a full-style transform over the selection, splitting cells at every
  // existing boundary (partial overlap) and merging adjacent equal styles.
  // Returns { ranges, changed } without touching history.
  function restyleRanges(state, selections, transform) {
    const blocks = blockMapOf(state)
    const byBlock = new Map()
    for (const selection of selections) {
      if (!byBlock.has(selection.blockId)) byBlock.set(selection.blockId, [])
      byBlock.get(selection.blockId).push(selection)
    }
    const replaced = new Map()
    let changed = false
    for (const [blockId, pieces] of byBlock.entries()) {
      const block = blocks.get(blockId)
      if (!block) continue
      const existing = segmentsForBlock(state, block)
      const boundaries = new Set()
      for (const range of existing) {
        boundaries.add(range.start)
        boundaries.add(range.end)
      }
      for (const piece of pieces) {
        boundaries.add(piece.start)
        boundaries.add(piece.end)
      }
      const sorted = [...boundaries].filter((value) => value >= 0 && value <= block.text.length).sort((left, right) => left - right)
      const next = []
      for (let index = 0; index + 1 < sorted.length; index += 1) {
        const start = sorted[index]
        const end = sorted[index + 1]
        if (end <= start) continue
        const covered = pieces.some((piece) => piece.start <= start && piece.end >= end)
        const previous = existing.find((range) => range.start <= start && range.end >= end)
        const base = previous ? normalizeStyle(previous) : defaultStyle()
        const style = covered ? transform(base) : base
        if (!style || isEmptyStyle(style)) continue
        const tail = next[next.length - 1]
        if (tail && tail.end === start && sameStyle(tail, style)) {
          tail.end = end
        } else {
          next.push({
            blockId: block.id,
            layer: block.layer,
            start,
            end,
            highlight: style.highlight,
            line: style.line,
            lineWidth: style.lineWidth
          })
        }
      }
      const before = JSON.stringify(existing.map((range) => [range.start, range.end, range.highlight, range.line, range.lineWidth]))
      const after = JSON.stringify(next.map((range) => [range.start, range.end, range.highlight, range.line, range.lineWidth]))
      if (before !== after) changed = true
      replaced.set(block.id, next)
    }
    if (!changed) return { ranges: cloneRanges(state.ranges), changed: false }
    const ranges = []
    for (const block of state.blocks) {
      if (replaced.has(block.id)) ranges.push(...replaced.get(block.id))
      else ranges.push(...segmentsForBlock(state, block).map(cloneRange))
    }
    if (ranges.length > LIMITS.maxRanges) ranges.length = LIMITS.maxRanges
    return { ranges, changed: true }
  }

  function commit(state, ranges) {
    const past = state.history.past.concat([cloneRanges(state.ranges)])
    while (past.length > LIMITS.history) past.shift()
    return {
      schema: state.schema,
      imageVersion: state.imageVersion,
      blocks: state.blocks,
      ranges,
      highlightOpacity: state.highlightOpacity,
      history: { past, future: [] }
    }
  }

  function applyStyle(state, rawSelections, rawPatch) {
    const normalizedPatch = normalizePatch(rawPatch)
    if (!normalizedPatch.ok) return { state, changed: false, code: normalizedPatch.code }
    const selections = normalizeSelections(state, rawSelections)
    if (!selections.length) return { state, changed: false, code: 'EMPTY_SELECTION' }
    const result = restyleRanges(state, selections, (style) => applyPatchToStyle(style, normalizedPatch.patch))
    if (!result.changed) return { state, changed: false }
    return { state: commit(state, result.ranges), changed: true }
  }

  // Summarises what the selection currently has: used by the quickbar's pressed
  // state and by toggleStyle's "click the same tool again cancels" rule.
  function summarizeSelectionStyle(state, rawSelections) {
    const selections = normalizeSelections(state, rawSelections)
    const blocks = blockMapOf(state)
    const summary = {
      total: 0,
      covered: 0,
      full: false,
      highlights: new Map(),
      lines: new Map(),
      lineWidths: new Map()
    }
    for (const selection of selections) {
      const block = blocks.get(selection.blockId)
      if (!block) continue
      const length = selection.end - selection.start
      summary.total += length
      const existing = segmentsForBlock(state, block)
      for (const range of existing) {
        const start = Math.max(range.start, selection.start)
        const end = Math.min(range.end, selection.end)
        if (end <= start) continue
        const covered = end - start
        summary.covered += covered
        const style = normalizeStyle(range)
        if (style.highlight) summary.highlights.set(style.highlight, (summary.highlights.get(style.highlight) || 0) + covered)
        if (style.line !== 'none') {
          summary.lines.set(style.line, (summary.lines.get(style.line) || 0) + covered)
          summary.lineWidths.set(style.lineWidth, (summary.lineWidths.get(style.lineWidth) || 0) + covered)
        }
      }
    }
    summary.full = summary.total > 0 && summary.covered === summary.total
    const dominant = (map) => {
      if (!summary.full || map.size !== 1) return null
      const [value, count] = [...map.entries()][0]
      return count === summary.total ? value : null
    }
    summary.highlight = dominant(summary.highlights)
    summary.line = dominant(summary.lines)
    summary.lineWidth = summary.line !== null ? dominant(summary.lineWidths) : null
    return summary
  }

  function toggleStyle(state, rawSelections, rawPatch) {
    const normalizedPatch = normalizePatch(rawPatch)
    if (!normalizedPatch.ok) return { state, changed: false, code: normalizedPatch.code }
    const patch = normalizedPatch.patch
    const hasHighlight = Object.hasOwn(patch, 'highlight')
    const hasLine = Object.hasOwn(patch, 'line')
    const hasWidth = Object.hasOwn(patch, 'lineWidth')
    if ((hasHighlight && (hasLine || hasWidth)) || (hasLine && (hasHighlight || hasWidth))) {
      // More than one field is an explicit set, not a toggle.
      return applyStyle(state, rawSelections, patch)
    }
    const summary = summarizeSelectionStyle(state, rawSelections)
    if (hasHighlight) {
      const already = summary.full && summary.highlight === patch.highlight
      return applyStyle(state, rawSelections, already ? { highlight: null } : { highlight: patch.highlight })
    }
    if (hasLine) {
      const already = summary.full && summary.line === patch.line
      const next = patch.lineWidth === undefined
        ? { line: patch.line }
        : { line: patch.line, lineWidth: patch.lineWidth }
      return applyStyle(state, rawSelections, already ? { line: 'none' } : next)
    }
    // A width button is a set, not a toggle.
    return applyStyle(state, rawSelections, patch)
  }

  function clearSelectionStyle(state, rawSelections) {
    return applyStyle(state, rawSelections, { highlight: null, line: 'none' })
  }

  function clearAll(state) {
    if (!state.ranges.length) return { state, changed: false }
    return { state: commit(state, []), changed: true }
  }

  function clearBlock(state, blockId) {
    const id = blockId === undefined || blockId === null ? '' : String(blockId)
    const ranges = state.ranges.filter((range) => range.blockId !== id)
    if (ranges.length === state.ranges.length) return { state, changed: false }
    return { state: commit(state, cloneRanges(ranges)), changed: true }
  }

  function setHighlightOpacity(state, value) {
    const opacity = clampOpacity(value)
    if (opacity === state.highlightOpacity) return { state, value: opacity, changed: false }
    return {
      state: {
        schema: state.schema,
        imageVersion: state.imageVersion,
        blocks: state.blocks,
        ranges: state.ranges,
        highlightOpacity: opacity,
        history: state.history
      },
      value: opacity,
      changed: true
    }
  }

  function canUndo(state) {
    return state.history.past.length > 0
  }

  function canRedo(state) {
    return state.history.future.length > 0
  }

  function undo(state) {
    if (!canUndo(state)) return { state, changed: false }
    const past = state.history.past.slice()
    const previous = past.pop()
    const future = [cloneRanges(state.ranges), ...state.history.future.map(cloneRanges)]
    while (future.length > LIMITS.history) future.pop()
    return {
      state: {
        schema: state.schema,
        imageVersion: state.imageVersion,
        blocks: state.blocks,
        ranges: cloneRanges(previous),
        highlightOpacity: state.highlightOpacity,
        history: { past, future }
      },
      changed: true
    }
  }

  function redo(state) {
    if (!canRedo(state)) return { state, changed: false }
    const future = state.history.future.slice()
    const next = future.shift()
    const past = state.history.past.concat([cloneRanges(state.ranges)])
    while (past.length > LIMITS.history) past.shift()
    return {
      state: {
        schema: state.schema,
        imageVersion: state.imageVersion,
        blocks: state.blocks,
        ranges: cloneRanges(next),
        highlightOpacity: state.highlightOpacity,
        history: { past, future }
      },
      changed: true
    }
  }

  // ---------------------------------------------------------------------------
  // Queries.
  // ---------------------------------------------------------------------------
  function rangesForBlock(state, layer, blockId) {
    const id = blockId === undefined || blockId === null ? '' : String(blockId)
    const block = state.blocks.find((entry) => entry.id === id)
    if (!block) return []
    if (layer !== undefined && layer !== null && layer !== block.layer) return []
    return state.ranges
      .filter((range) => range.blockId === block.id && range.layer === block.layer)
      .sort((left, right) => left.start - right.start)
      .map((range) => ({
        start: range.start,
        end: range.end,
        highlight: range.highlight,
        line: range.line,
        lineWidth: range.lineWidth
      }))
  }

  function rangesForLayer(state, layer) {
    if (!LIMITS.layers.includes(layer)) return []
    return state.ranges.filter((range) => range.layer === layer).map(cloneRange)
  }

  // Concatenates the selected text in reading order. Blocks are joined with a
  // newline (the same separator the pin's existing "copy all" uses), so a
  // cross-block copy never glues two lines together.
  function textForSelections(state, rawSelections) {
    const selections = normalizeSelections(state, rawSelections)
    const byBlock = new Map()
    for (const selection of selections) {
      if (!byBlock.has(selection.blockId)) byBlock.set(selection.blockId, [])
      byBlock.get(selection.blockId).push(selection)
    }
    const parts = []
    for (const block of state.blocks) {
      const pieces = byBlock.get(block.id)
      if (!pieces || !pieces.length) continue
      pieces.sort((left, right) => left.start - right.start)
      let text = ''
      let previousEnd = 0
      for (const piece of pieces) {
        text += block.text.slice(Math.max(piece.start, previousEnd), piece.end)
        previousEnd = Math.max(previousEnd, piece.end)
      }
      parts.push(text)
    }
    return parts.join('\n')
  }

  function textForLayer(state, layer) {
    if (!LIMITS.layers.includes(layer)) return ''
    return state.blocks
      .filter((block) => block.layer === layer)
      .map((block) => block.text)
      .join('\n')
  }

  // ---------------------------------------------------------------------------
  // Serialization + relocation.
  // ---------------------------------------------------------------------------
  function serialize(state) {
    const layers = LIMITS.layers.map((layer) => ({
      id: layer,
      blocks: state.blocks
        .filter((block) => block.layer === layer)
        .map((block) => ({ id: block.id, index: block.index, text: block.text }))
    })).filter((layer) => layer.blocks.length > 0)
    return {
      schema: SCHEMA_VERSION,
      imageVersion: state.imageVersion,
      highlightOpacity: state.highlightOpacity,
      layers,
      ranges: cloneRanges(state.ranges)
    }
  }

  function rawBlocksFromLayers(layers) {
    const blocks = []
    for (const layer of Array.isArray(layers) ? layers : []) {
      if (!isPlainObject(layer) || !LIMITS.layers.includes(layer.id)) continue
      for (const block of Array.isArray(layer.blocks) ? layer.blocks : []) {
        if (!isPlainObject(block)) continue
        blocks.push({ id: block.id, layer: layer.id, text: block.text, index: block.index })
      }
    }
    return blocks
  }

  function buildRelocationIndex(rawLayers) {
    const byId = new Map()
    const byText = new Map()
    for (const layer of Array.isArray(rawLayers) ? rawLayers : []) {
      if (!isPlainObject(layer) || !LIMITS.layers.includes(layer.id)) continue
      for (const block of Array.isArray(layer.blocks) ? layer.blocks : []) {
        if (!isPlainObject(block)) continue
        const id = block.id === undefined || block.id === null ? '' : String(block.id)
        const text = typeof block.text === 'string' ? block.text : ''
        if (!id || !text) continue
        byId.set(`${layer.id}\u0000${id}`, { id, layer: layer.id, text })
        if (!byText.has(`${layer.id}\u0000${text}`)) byText.set(`${layer.id}\u0000${text}`, [])
        byText.get(`${layer.id}\u0000${text}`).push({ id, layer: layer.id, text })
      }
    }
    return { byId, byText }
  }

  // Reattaches serialized ranges onto the CURRENT blocks. A range is kept when its
  // block id still exists with the same text; otherwise a unique same-layer text
  // match relocates it (re-OCR reordering). Everything else is reported in
  // needsRelocation instead of being silently attached to a different word.
  function deserialize(raw, options = {}) {
    const source = isPlainObject(options) ? options : {}
    const targetBlocks = normalizeBlocks(Array.isArray(source.blocks)
      ? source.blocks
      : rawBlocksFromLayers(raw && raw.layers)).blocks
    const imageVersion = normalizeImageVersion(source.imageVersion !== undefined ? source.imageVersion : raw && raw.imageVersion)
    const state = {
      schema: SCHEMA_VERSION,
      imageVersion,
      blocks: targetBlocks,
      ranges: [],
      highlightOpacity: clampOpacity(source.highlightOpacity !== undefined
        ? source.highlightOpacity
        : raw && raw.highlightOpacity),
      history: emptyHistory()
    }
    const needsRelocation = []
    if (!isPlainObject(raw) || raw.schema !== SCHEMA_VERSION || !Array.isArray(raw.ranges)) {
      return { state, needsRelocation, relocated: 0, dropped: 0, ok: false }
    }
    const index = buildRelocationIndex(raw.layers)
    const targetById = new Map(targetBlocks.map((block) => [block.id, block]))
    const usedTargets = new Set()
    const attached = []
    let relocated = 0
    let dropped = 0
    for (const rawRange of raw.ranges) {
      if (!isPlainObject(rawRange)) {
        dropped += 1
        continue
      }
      const blockId = rawRange.blockId === undefined || rawRange.blockId === null ? '' : String(rawRange.blockId)
      const layer = LIMITS.layers.includes(rawRange.layer) ? rawRange.layer : ''
      if (!blockId || !layer) {
        dropped += 1
        continue
      }
      const meta = index.byId.get(`${layer}\u0000${blockId}`)
      if (!meta) {
        dropped += 1
        continue
      }
      let target = targetById.get(blockId)
      let remapped = false
      if (!target || target.layer !== layer || target.text !== meta.text) {
        const candidates = targetBlocks.filter((block) =>
          block.layer === layer && block.text === meta.text && !usedTargets.has(block.id))
        if (candidates.length !== 1) {
          needsRelocation.push({
            blockId,
            layer,
            start: Number(rawRange.start) || 0,
            end: Number(rawRange.end) || 0,
            reason: candidates.length ? 'ambiguous' : 'missing'
          })
          continue
        }
        target = candidates[0]
        remapped = true
      }
      const style = normalizeStyle(rawRange)
      let start = toInteger(rawRange.start)
      let end = toInteger(rawRange.end)
      if (!Number.isFinite(start) || !Number.isFinite(end)) {
        dropped += 1
        continue
      }
      start = snapOffset(target.text, Math.max(0, start), 'start')
      end = snapOffset(target.text, Math.max(0, end), 'end')
      if (end <= start) {
        dropped += 1
        continue
      }
      usedTargets.add(target.id)
      if (remapped) relocated += 1
      attached.push({
        blockId: target.id,
        layer: target.layer,
        start,
        end,
        highlight: style.highlight,
        line: style.line,
        lineWidth: style.lineWidth
      })
    }
    state.ranges = normalizeStoredRanges(state, attached)
    return { state, needsRelocation, relocated, dropped, ok: true }
  }

  // normalizeRanges for already-validated segments: keeps only known blocks, snaps
  // boundaries and enforces the maxRanges budget. Overlaps are merged by the same
  // cell sweep the commands use (later input wins).
  function normalizeStoredRanges(state, rawRanges) {
    const blocks = blockMapOf(state)
    const byBlock = new Map()
    for (const raw of Array.isArray(rawRanges) ? rawRanges : []) {
      if (!isPlainObject(raw)) continue
      const block = blocks.get(String(raw.blockId))
      if (!block) continue
      const start = toInteger(raw.start)
      const end = toInteger(raw.end)
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
      if (!byBlock.has(block.id)) byBlock.set(block.id, [])
      byBlock.get(block.id).push({ block, start: Math.max(0, start), end: Math.min(block.text.length, end), style: normalizeStyle(raw) })
    }
    const out = []
    for (const block of state.blocks) {
      const entries = byBlock.get(block.id)
      if (!entries) continue
      const boundaries = new Set()
      for (const entry of entries) {
        boundaries.add(entry.start)
        boundaries.add(entry.end)
      }
      const sorted = [...boundaries].sort((left, right) => left - right)
      const segments = []
      for (let index = 0; index + 1 < sorted.length; index += 1) {
        const start = sorted[index]
        const end = sorted[index + 1]
        if (end <= start) continue
        let style = null
        for (const entry of entries) {
          if (entry.start <= start && entry.end >= end) style = entry.style
        }
        if (!style || isEmptyStyle(style)) continue
        const tail = segments[segments.length - 1]
        if (tail && tail.end === start && sameStyle(tail, style)) {
          tail.end = end
        } else {
          segments.push({ blockId: block.id, layer: block.layer, start, end, highlight: style.highlight, line: style.line, lineWidth: style.lineWidth })
        }
      }
      out.push(...segments)
      if (out.length >= LIMITS.maxRanges) {
        out.length = LIMITS.maxRanges
        break
      }
    }
    return out
  }

  function remap(state, options = {}) {
    return deserialize(serialize(state), options)
  }

  // ---------------------------------------------------------------------------
  // Decoration projection (renderer/export seam).
  // ---------------------------------------------------------------------------
  function normalizeRect(raw) {
    if (!isPlainObject(raw)) return null
    const x = Number(raw.x)
    const y = Number(raw.y)
    const width = Number(raw.width !== undefined ? raw.width : raw.w)
    const height = Number(raw.height !== undefined ? raw.height : raw.h)
    if (![x, y, width, height].every((value) => Number.isFinite(value))) return null
    if (!(width > 0) || !(height > 0)) return null
    return { x, y, width, height }
  }

  function rectsFromResolver(rectOfBlock, blockId, start, end) {
    let value
    try {
      value = rectOfBlock(blockId, start, end)
    } catch (_error) {
      return []
    }
    const list = Array.isArray(value) ? value : value ? [value] : []
    const rects = []
    for (const raw of list) {
      const rect = normalizeRect(raw)
      if (rect) rects.push(rect)
    }
    return rects
  }

  // One entry per visible fragment. The resolver owns line layout (the renderer
  // measures the real DOM Range); the model only decides WHICH ranges exist and
  // what they mean. Lines carry the fixed accent colour and their stored width.
  function projectDecorations(state, options = {}) {
    const source = isPlainObject(options) ? options : {}
    const rectOfBlock = source.rectOfBlock
    if (typeof rectOfBlock !== 'function') return []
    const layers = Array.isArray(source.layers)
      ? source.layers.filter((layer) => LIMITS.layers.includes(layer))
      : LIMITS.layers
    const blocks = Array.isArray(source.blocks) ? source.blocks : state.blocks
    const blockMap = new Map(state.blocks.map((block) => [block.id, block]))
    const decorations = []
    for (const declared of blocks) {
      const block = blockMap.get(String(declared && declared.id))
      if (!block || !layers.includes(block.layer)) continue
      for (const range of rangesForLayer(state, block.layer)) {
        if (range.blockId !== block.id) continue
        if (range.highlight) {
          for (const rect of rectsFromResolver(rectOfBlock, block.id, range.start, range.end)) {
            decorations.push({
              blockId: block.id,
              layer: block.layer,
              kind: 'highlight',
              start: range.start,
              end: range.end,
              color: range.highlight,
              opacity: state.highlightOpacity,
              rect
            })
          }
        }
        if (range.line !== 'none') {
          for (const rect of rectsFromResolver(rectOfBlock, block.id, range.start, range.end)) {
            decorations.push({
              blockId: block.id,
              layer: block.layer,
              kind: 'line',
              line: range.line,
              start: range.start,
              end: range.end,
              color: LIMITS.lineColor,
              width: range.lineWidth,
              rect
            })
          }
        }
        if (decorations.length >= LIMITS.maxRanges * 2) return decorations
      }
    }
    return decorations
  }

  function normalizeViewTransform(options) {
    const source = isPlainObject(options) ? options : {}
    const pictureRect = normalizeRect(source.pictureRect)
    const viewport = isPlainObject(source.viewport) ? source.viewport : {}
    const width = Number(viewport.width)
    const height = Number(viewport.height)
    const rotationRaw = Number(source.rotation)
    const rotation = Number.isFinite(rotationRaw) ? ((Math.round(rotationRaw / 90) * 90) % 360 + 360) % 360 : 0
    const scaleRaw = Number(source.scale)
    const scale = Number.isFinite(scaleRaw) && scaleRaw > 0 ? scaleRaw : 1
    if (!pictureRect || !(width > 0) || !(height > 0)) return null
    return { pictureRect, viewport: { width, height }, rotation, scale, clipHeight: Number(source.clipHeight) || 0 }
  }

  function rotatePoint(point, center, degrees) {
    if (!degrees) return { x: point.x, y: point.y }
    const radians = degrees * Math.PI / 180
    const cos = Math.cos(radians)
    const sin = Math.sin(radians)
    const dx = point.x - center.x
    const dy = point.y - center.y
    return { x: center.x + dx * cos - dy * sin, y: center.y + dx * sin + dy * cos }
  }

  // Surface-local CSS px -> export output px. Rect centres take the same transform
  // as the picture (translate by the picture rect, rotate about the window centre,
  // multiply by the export scale); quarter turns swap width/height exactly, so no
  // rotated-corner bounding box can drift by more than the float rounding.
  function mapDecorationRects(decorations, options = {}) {
    const transform = normalizeViewTransform(options)
    if (!transform) return []
    const list = Array.isArray(decorations) ? decorations : []
    const center = {
      x: transform.viewport.width / 2 * transform.scale,
      y: transform.viewport.height / 2 * transform.scale
    }
    const quarter = transform.rotation === 90 || transform.rotation === 270
    const output = []
    for (const decoration of list) {
      if (!isPlainObject(decoration)) continue
      const rect = normalizeRect(decoration.rect)
      if (!rect) continue
      const pre = {
        x: transform.pictureRect.x * transform.scale + (rect.x + rect.width / 2) * transform.scale,
        y: transform.pictureRect.y * transform.scale + (rect.y + rect.height / 2) * transform.scale
      }
      const placed = rotatePoint(pre, center, transform.rotation)
      const width = (quarter ? rect.height : rect.width) * transform.scale
      const height = (quarter ? rect.width : rect.height) * transform.scale
      const mapped = {
        ...decoration,
        angle: transform.rotation,
        rect: { x: placed.x - width / 2, y: placed.y - height / 2, width, height }
      }
      if (transform.clipHeight > 0 && (mapped.rect.y >= transform.clipHeight || mapped.rect.y + mapped.rect.height <= 0)) continue
      output.push(mapped)
    }
    return output
  }

  // Convenience for the view export: read the transform back out of an existing
  // pinViewExport plan (the plan is the single source of geometry truth).
  function mapDecorationsToPlan(decorations, plan) {
    if (!isPlainObject(plan) || plan.ok !== true || !isPlainObject(plan.picture)) return []
    const scale = Number.isFinite(Number(plan.scale)) && Number(plan.scale) > 0 ? Number(plan.scale) : 1
    const viewport = {
      width: (Number(plan.width) || 0) / scale,
      height: (Number(plan.height) || 0) / scale
    }
    const picture = plan.picture
    return mapDecorationRects(decorations, {
      pictureRect: {
        x: (Number(picture.dest && picture.dest.x) || 0) / scale,
        y: (Number(picture.dest && picture.dest.y) || 0) / scale,
        width: (Number(picture.dest && picture.dest.width) || 0) / scale,
        height: (Number(picture.dest && picture.dest.height) || 0) / scale
      },
      viewport,
      rotation: plan.rotation,
      scale,
      clipHeight: plan.longCapture === true ? Number(plan.height) || 0 : 0
    })
  }

  function paintDecorations(context, decorations) {
    if (!context || typeof context.fillRect !== 'function') return 0
    let painted = 0
    for (const decoration of Array.isArray(decorations) ? decorations : []) {
      const rect = normalizeRect(decoration && decoration.rect)
      if (!rect) continue
      if (decoration.kind === 'highlight') {
        const alpha = clampOpacity(decoration.opacity)
        context.save()
        context.globalAlpha = alpha
        context.fillStyle = decoration.color
        context.fillRect(rect.x, rect.y, rect.width, rect.height)
        context.restore()
        painted += 1
        continue
      }
      context.save()
      context.globalAlpha = 1
      context.fillStyle = decoration.color || LIMITS.lineColor
      context.fillRect(rect.x, rect.y, rect.width, rect.height)
      context.restore()
      painted += 1
    }
    return painted
  }

  return {
    SCHEMA_VERSION,
    LIMITS,
    segmentGraphemes,
    graphemeCount,
    snapOffset,
    createState,
    createSelection,
    normalizeSelection,
    normalizeSelections,
    mergeRanges,
    splitRanges,
    selectionLength,
    applyStyle,
    toggleStyle,
    clearSelectionStyle,
    clearAll,
    clearBlock,
    setHighlightOpacity,
    undo,
    redo,
    canUndo,
    canRedo,
    rangesForBlock,
    rangesForLayer,
    summarizeSelectionStyle,
    textForSelections,
    textForLayer,
    serialize,
    deserialize,
    remap,
    projectDecorations,
    mapDecorationRects,
    mapDecorationsToPlan,
    paintDecorations
  }
})
