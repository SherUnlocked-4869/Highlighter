'use strict'

const { applyParagraphTranslations, buildParagraphs, LIMITS, segmentTextForBudget } = require('../../shared/ocr-paragraphs')

function createParagraphTranslation({ translateTexts, maxSegmentChars = LIMITS.maxSegmentChars }) {
  const budget = Math.min(LIMITS.maxSegmentChars, Math.max(1, maxSegmentChars))

  async function translateSegments(paragraphs, segments, { signal, requestId, onProgress } = {}) {
    const bounded = segments.filter(({ text }) => text.length <= budget)
    const byIndex = new Map(segments.filter(({ text }) => text.length > budget).map(({ index }) => [index, '']))
    const byParagraph = new Map()
    for (const segment of segments) {
      if (!byParagraph.has(segment.paragraphId)) byParagraph.set(segment.paragraphId, [])
      byParagraph.get(segment.paragraphId).push(segment)
    }
    let publishedCount = -1
    function snapshot() {
      const changes = Object.create(null)
      for (const [id, entries] of byParagraph) {
        if (signal?.aborted) changes[id] = { status: 'cancelled' }
        else if (entries.every(({ index }) => byIndex.has(index))) {
          const translations = entries.map(({ index }) => byIndex.get(index))
          changes[id] = translations.every(Boolean)
            ? { status: 'done', translation: translations.join(' '), error: null }
            : { status: 'failed', error: entries.some(({ text }) => text.length > budget)
              ? 'sentence-over-budget' : 'translation-unavailable' }
        }
      }
      const next = applyParagraphTranslations(paragraphs, changes)
      const failedParagraphIds = next.filter(({ status }) => status === 'failed').map(({ id }) => id)
      let status = 'ok'
      if (signal?.aborted) status = 'cancelled'
      else if (!next.length) status = 'empty'
      else if (next.some(({ status }) => status === 'pending')) status = 'pending'
      else if (failedParagraphIds.length) status = failedParagraphIds.length === next.length ? 'failed' : 'partial'
      return { requestId, status, paragraphs: next, failedParagraphIds }
    }
    function emitProgress() {
      if (!onProgress || signal?.aborted) return
      const data = snapshot()
      const done = data.paragraphs.filter(({ status }) => status !== 'pending').length
      if (done !== publishedCount) {
        publishedCount = done
        onProgress(data, { done, total: paragraphs.length })
      }
    }
    emitProgress()
    let values = []
    if (!signal?.aborted && bounded.length) {
      try {
        values = await translateTexts(bounded.map(({ text }) => text), {
          signal,
          onEntries: onProgress ? (entries) => {
            for (const [offset, value] of entries) {
              if (bounded[offset]) byIndex.set(bounded[offset].index, String(value || '').trim())
            }
            emitProgress()
          } : undefined
        })
      } catch {}
    }
    bounded.forEach(({ index }, offset) => {
      if (!byIndex.has(index)) byIndex.set(index, String(values?.[offset] || '').trim())
    })
    return snapshot()
  }

  return {
    async translate(ocrResult, options) {
      const built = buildParagraphs(ocrResult, { maxSegmentChars: budget })
      const onProgress = options?.onProgress && ((step, counts) => options.onProgress({ ...built, ...step }, counts))
      return { ...built, ...await translateSegments(built.paragraphs, built.segments, { ...options, onProgress }) }
    },
    async retry(paragraphs, paragraphIds, options) {
      const retryIds = new Set(paragraphIds)
      const segments = paragraphs.filter(({ id, status }) => retryIds.has(id) && status === 'failed')
        .flatMap((paragraph) => segmentTextForBudget(paragraph, { maxSegmentChars: budget }))
        .map((segment, index) => ({ ...segment, index }))
      return translateSegments(paragraphs, segments, options)
    }
  }
}

module.exports = { createParagraphTranslation }
