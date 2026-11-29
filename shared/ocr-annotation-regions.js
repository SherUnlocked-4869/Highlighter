'use strict'

;(function (root, create) {
  const api = create()
  if (typeof module === 'object' && module.exports) module.exports = api
  else root.ocrAnnotationRegions = api
})(globalThis, function () {
  const LIMIT = 500

  function sourceBox(points) {
    return {
      left: Math.min(...points.map(({ x }) => x)), right: Math.max(...points.map(({ x }) => x)),
      top: Math.min(...points.map(({ y }) => y)), bottom: Math.max(...points.map(({ y }) => y))
    }
  }

  function sanitize(blocks, width, height) {
    const output = []
    for (const block of (Array.isArray(blocks) ? blocks : []).slice(0, LIMIT)) {
      if (typeof block?.text !== 'string' || !block.text.trim() || !Array.isArray(block.box_points) || block.box_points.length !== 4) continue
      const text = block.text.trim().slice(0, 1000)
      const points = block.box_points.map((point) => ({ x: Number(point?.x), y: Number(point?.y) }))
      if (points.some(({ x, y }) => !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > width || y < 0 || y > height)) continue
      const box = sourceBox(points)
      if (box.right <= box.left || box.bottom <= box.top) continue
      const lineId = 'scan-' + [box.left, box.top, box.right, box.bottom].map(Math.round).join('-')
      const score = Number(block.text_score)
      output.push({ lineId, text, text_score: Number.isFinite(score) ? Math.max(0, Math.min(1, score)) : 1, box_points: points })
    }
    return output
  }

  function place(result, crop, width, height) {
    if (!Array.isArray(result?.textBlocks)) return []
    const sx = crop.width / (Number(result.imageWidth) || crop.width)
    const sy = crop.height / (Number(result.imageHeight) || crop.height)
    return sanitize(result.textBlocks.slice(0, LIMIT).map((block) => ({ ...block,
      box_points: Array.isArray(block?.box_points) ? block.box_points.slice(0, 4).map((point) => ({
        x: crop.left + Math.max(0, Math.min(crop.width, Number(point?.x) * sx)),
        y: crop.top + Math.max(0, Math.min(crop.height, Number(point?.y) * sy))
      })) : []
    })), width, height)
  }

  function merge(originals, added) {
    if (!added.length) return originals
    const ordered = originals.map((block, index) => ({
      block: { ...block, lineId: block.lineId || String(index) },
      box: Array.isArray(block.box_points) && block.box_points.length === 4 && block.box_points.every(Boolean) ? sourceBox(block.box_points) : null
    }))
    for (const block of added) {
      const box = sourceBox(block.box_points)
      const overlap = (other) => {
        if (!other || Math.min(box.right, other.right) <= Math.max(box.left, other.left) ||
            Math.min(box.bottom, other.bottom) <= Math.max(box.top, other.top)) return 0
        const area = (Math.min(box.right, other.right) - Math.max(box.left, other.left)) *
          (Math.min(box.bottom, other.bottom) - Math.max(box.top, other.top))
        return area / Math.min((box.right - box.left) * (box.bottom - box.top), (other.right - other.left) * (other.bottom - other.top))
      }
      if (ordered.some((entry) => entry.block.lineId === block.lineId || entry.block.text === block.text && overlap(entry.box) >= .65)) continue
      const next = ordered.findIndex((entry) => entry.box && (entry.box.top > box.top + (box.bottom - box.top) / 2 ||
        Math.abs(entry.box.top - box.top) <= (box.bottom - box.top) / 2 && entry.box.left > box.left))
      ordered.splice(next === -1 ? ordered.length : next, 0, { block, box })
    }
    return ordered.map(({ block }) => block)
  }

  return { LIMIT, sanitize, place, merge }
})
