'use strict'

;(function expose(root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  else if (root) root.ocrParagraphs = api
})(globalThis, function createApi() {
  const LIMITS = Object.freeze({ maxSegmentChars: 1200, maxParagraphs: 500, maxBlocks: 2000 })
  const DEFAULT_OPTIONS = Object.freeze({
    maxSegmentChars: LIMITS.maxSegmentChars, lineGapRatio: 0.8, leftToleranceRatio: 0.5,
    headingHeightRatio: 1.25, columnGapRatio: 1, minConfidence: 0.3
  })
  const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
  const LIST = /^(?:[•●▪◦*–—-]\s+|\(?\d{1,4}[.)、]\s*|[一二三四五六七八九十][、．])/u
  const CAPTION = /^(?:(?:fig(?:ure)?\.?|table)\s+\d|[图表圖]\s*\d)/iu
  const sentenceSegmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' })

  function normalizeQuad(quad) {
    const points = Array.isArray(quad) ? quad : quad?.points
    if (!Array.isArray(points) || points.length !== 4 ||
        !points.every((point) => Number.isFinite(point?.x) && Number.isFinite(point?.y))) return null
    return { points: points.map(({ x, y }) => ({ x, y })) }
  }

  function rectOfQuad(quad) {
    const normalized = normalizeQuad(quad)
    if (!normalized) return null
    const xs = normalized.points.map(({ x }) => x)
    const ys = normalized.points.map(({ y }) => y)
    const left = Math.min(...xs)
    const top = Math.min(...ys)
    const right = Math.max(...xs)
    const bottom = Math.max(...ys)
    return left < right && top < bottom ? { left, top, right, bottom, width: right - left, height: bottom - top } : null
  }

  function quadUnion(quads) {
    const rects = quads.map(rectOfQuad).filter(Boolean)
    if (rects.length === 0) return null
    const x0 = Math.min(...rects.map(({ left }) => left))
    const y0 = Math.min(...rects.map(({ top }) => top))
    const x1 = Math.max(...rects.map(({ right }) => right))
    const y1 = Math.max(...rects.map(({ bottom }) => bottom))
    return { points: [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }] }
  }

  function quadIntersects(a, b) {
    const x = rectOfQuad(a)
    const y = rectOfQuad(b)
    return !!(x && y && x.left < y.right && x.right > y.left && x.top < y.bottom && x.bottom > y.top)
  }

  function composeLineText(lines) {
    return lines.reduce((text, line) => {
      const part = String(line?.text || '').trim()
      if (!text || !part) return text + part
      const cjkBreak = CJK.test(text.at(-1)) && CJK.test(part[0])
      return text + (cjkBreak || /[-‐‑]$/u.test(text) ? '' : ' ') + part
    }, '')
  }

  function segmentTextForBudget(paragraph, options = {}) {
    const budget = Math.min(LIMITS.maxSegmentChars, Math.max(1, options.maxSegmentChars || LIMITS.maxSegmentChars))
    const text = paragraph.sourceText
    if (!text) return []
    const lineIds = paragraph.lines.map(({ lineId }) => lineId)
    const parts = []
    let pending = ''
    for (const { segment } of sentenceSegmenter.segment(text)) {
      if (pending && (pending + segment).trim().length > budget) {
        parts.push(pending.trim())
        pending = ''
      }
      pending += segment
    }
    if (pending.trim()) parts.push(pending.trim())
    return parts.map((part, segmentIndex) => ({ paragraphId: paragraph.id, segmentIndex, text: part, lineIds }))
  }

  function median(values) {
    if (!values.length) return 0
    const sorted = values.slice().sort((a, b) => a - b)
    const middle = Math.floor(sorted.length / 2)
    return (sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2
  }

  function lineKind(line, typical, options) {
    if (CAPTION.test(line.text)) return 'caption'
    if (LIST.test(line.text)) return 'listitem'
    if (line.shortSide >= typical * options.headingHeightRatio) return 'heading'
    return 'body'
  }

  function findColumns(lines, typical, vertical, options) {
    const columns = []
    const sorted = lines.slice().sort((a, b) => vertical ? b.rect.right - a.rect.right : a.rect.left - b.rect.left)
    for (const line of sorted) {
      const { left, right, width, top, bottom } = line.rect
      const match = columns.find((column) => {
        const overlap = Math.min(right, column.right) - Math.max(left, column.left)
        if (vertical) return overlap >= Math.min(width, column.width) * 0.6
        // A line overlapping its neighbour on the reading axis cannot be a continuation.
        if (column.lines.some(({ rect }) => Math.min(bottom, rect.bottom) - Math.max(top, rect.top) > typical * .35)) return false
        const delta = left - column.left
        return overlap > Math.min(width, column.width) * 0.50 && delta <= typical * options.columnGapRatio * 1.5
      })
      if (match) match.lines.push(line)
      else columns.push({ left, right, width, lines: [line] })
    }
    return columns
  }

  function canContinue(group, next, typical, vertical, options) {
    const previous = group.lines.at(-1)
    if (next.kind !== 'body' || group.kind === 'caption' || group.kind === 'heading') return false
    const gap = next.rect.top - previous.rect.bottom
    if (gap < -typical * 0.18 || gap > typical * options.lineGapRatio) return false
    const leftDelta = Math.abs(next.rect.left - previous.rect.left)
    if (leftDelta <= typical * options.leftToleranceRatio) return true
    if (vertical || group.lines.length !== 1) return false
    const indent = previous.rect.left - next.rect.left
    return group.kind === 'listitem' ? indent < 0 && leftDelta <= typical * 1.25 : indent > 0 && indent <= typical * 1.5
  }

  function buildParagraphs(ocrResult, overrides = {}) {
    const options = { ...DEFAULT_OPTIONS, ...overrides }
    const original = Array.isArray(ocrResult?.textBlocks) ? ocrResult.textBlocks : []
    const blocks = original.slice(0, LIMITS.maxBlocks).map((block, index) => ({ ...block, lineId: `l${index + 1}` }))
    const horizontal = []
    const vertical = []
    const unknown = []
    blocks.forEach((block, sourceIndex) => {
      const text = String(block.text || '').trim()
      if (!text || Number(block.text_score) < options.minConfidence) return
      const sourceQuad = normalizeQuad(block.box_points ?? block.quad)
      const rect = rectOfQuad(sourceQuad)
      const line = { lineId: block.lineId, sourceIndex, text, sourceQuad, rect }
      if (!rect) unknown.push({ lines: [line], kind: 'body', orientation: 'horizontal' })
      else if (rect.height > rect.width * 1.5) vertical.push({ ...line, shortSide: rect.width })
      else horizontal.push({ ...line, shortSide: rect.height })
    })
    const groups = []
    let columnCount = 0
    for (const [lines, orientation] of [[horizontal, 'horizontal'], [vertical, 'vertical']]) {
      if (lines.length === 0) continue
      const typical = median(lines.map(({ shortSide }) => shortSide))
      const verticalLayout = orientation === 'vertical'
      const columns = findColumns(lines, typical, verticalLayout, options)
      columnCount += columns.length
      for (const column of columns) {
        let group = null
        for (const line of column.lines.slice().sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left)) {
          line.kind = lineKind(line, typical, options)
          if (!group || !canContinue(group, line, typical, verticalLayout, options)) {
            group = { lines: [], kind: line.kind, orientation }
            groups.push(group)
          }
          group.lines.push(line)
        }
      }
    }
    groups.push(...unknown)
    const segments = []
    let readingIndex = 0
    const paragraphs = groups.slice(0, LIMITS.maxParagraphs).map((group, index) => {
      const id = `p${index + 1}`
      const lines = group.lines.map(({ lineId, sourceIndex, text, sourceQuad }) => {
        Object.assign(blocks[sourceIndex], { paragraphId: id, readingIndex: readingIndex++ })
        return { lineId, sourceIndex, text, sourceQuad }
      })
      const paragraph = { id, index, readingIndex: index, kind: group.kind, orientation: group.orientation, lines,
        quad: quadUnion(lines.map(({ sourceQuad }) => sourceQuad)), sourceText: composeLineText(lines) }
      for (const segment of segmentTextForBudget(paragraph, options)) segments.push({ ...segment, index: segments.length })
      return paragraph
    })
    return { paragraphs, blocks, segments, stats: { blockCount: blocks.length, paragraphCount: paragraphs.length,
      segmentCount: segments.length, columnCount, lineHeightMedian: median(horizontal.map(({ shortSide }) => shortSide)) } }
  }

  function applyParagraphTranslations(paragraphs, results) {
    return paragraphs.map((paragraph) => ({ ...paragraph, ...(Object.hasOwn(results, paragraph.id)
      ? results[paragraph.id] : { status: paragraph.status || 'pending' }) }))
  }

  return { LIMITS, DEFAULT_OPTIONS, normalizeQuad, rectOfQuad, quadUnion, quadIntersects, composeLineText,
    segmentTextForBudget, buildParagraphs, applyParagraphTranslations }
})
