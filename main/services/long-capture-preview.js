'use strict'

// Main-process preview for the native long-capture engine. The hidden WebView
// controller used to draw its preview canvas into a PNG and report it through
// `long-capture:state`; in native-engine mode the page is passive, so the main
// process composes the same thumbnail straight from the session strips.
//
// Geometry mirrors the renderer's report (long-capture.js buildPreviewReport):
// the trimmed extent is scaled so its longer edge is PREVIEW_MAX_EDGE; a PNG
// whose base64 exceeds PREVIEW_MAX_BASE64 is retried at 60% and then dropped.

const PREVIEW_MAX_EDGE = 360
const PREVIEW_MAX_BASE64 = 320 * 1024
const PREVIEW_MIN_INTERVAL_MS = 400
const PREVIEW_RETRY_SHRINK = 0.6

function previewScaleFor(width, height, maxEdge = PREVIEW_MAX_EDGE) {
  const edge = Math.max(1, maxEdge)
  return Math.min(1, edge / Math.max(1, width, height))
}

// Plan the downscaled composite without touching pixels. Each visible strip
// (after trim) becomes one segment with an extract rect in the strip and a
// target rect in the thumbnail. Rounding boundaries only depends on the
// accumulated visible length, so neighbouring segments tile without gaps.
function planLongCapturePreview(session, scale) {
  if (!session || !Array.isArray(session.strips) || !session.strips.length) return null
  if (typeof session.getSize !== 'function') return null
  const size = session.getSize()
  const width = Math.max(0, Math.round(Number(size?.width) || 0))
  const height = Math.max(0, Math.round(Number(size?.height) || 0))
  if (width < 1 || height < 1) return null
  const vertical = session.axis !== 'horizontal'
  const factor = Math.max(0, Number(scale) || 0)
  if (!factor) return null
  const outWidth = Math.max(1, Math.round(width * factor))
  const outHeight = Math.max(1, Math.round(height * factor))
  const alongLimit = vertical ? outHeight : outWidth
  const along = vertical ? height : width
  const trimStart = Math.max(0, Math.round(Number(size.trimStart ?? session.trimStart) || 0))
  const visibleEnd = trimStart + along
  const segments = []
  let offset = 0
  let covered = 0
  let boundary = 0
  for (let index = 0; index < session.strips.length; index += 1) {
    const strip = session.strips[index]
    const stripLength = Math.max(0, Math.round(Number(vertical ? strip.height : strip.width) || 0))
    const stripStart = offset
    offset += stripLength
    const start = Math.max(stripStart, trimStart)
    const end = Math.min(stripStart + stripLength, visibleEnd)
    if (end <= start) continue
    covered += end - start
    let to = Math.min(alongLimit, Math.round(covered * factor))
    if (to <= boundary) to = Math.min(alongLimit, boundary + 1)
    if (to <= boundary) continue
    const length = to - boundary
    const sourceOffset = start - stripStart
    if (vertical) {
      segments.push({
        strip,
        extract: { left: 0, top: sourceOffset, width: strip.width, height: end - start },
        left: 0, top: boundary, width: outWidth, height: length
      })
    } else {
      segments.push({
        strip,
        extract: { left: sourceOffset, top: 0, width: end - start, height: strip.height },
        left: boundary, top: 0, width: length, height: outHeight
      })
    }
    boundary = to
  }
  if (!segments.length) return null
  return { width: outWidth, height: outHeight, vertical, segments }
}

async function renderLongCapturePreview(plan, sharpImpl) {
  const inputs = []
  for (const segment of plan.segments) {
    const filePath = segment.strip?.filePath
    if (!filePath) throw new Error('long-capture preview strip has no file path')
    let pipeline = sharpImpl(filePath, { limitInputPixels: false }).extract(segment.extract)
    if (segment.width !== segment.extract.width || segment.height !== segment.extract.height) {
      pipeline = pipeline.resize(segment.width, segment.height, { fit: 'fill' })
    }
    const raw = await pipeline.ensureAlpha().raw().toBuffer()
    if (raw.length !== segment.width * segment.height * 4) {
      throw new Error('long-capture preview segment has an unexpected pixel layout')
    }
    inputs.push({
      input: raw,
      raw: { width: segment.width, height: segment.height, channels: 4 },
      left: segment.left,
      top: segment.top
    })
  }
  return sharpImpl({
    create: { width: plan.width, height: plan.height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    limitInputPixels: false
  }).composite(inputs).png({ compressionLevel: 6 }).toBuffer()
}

async function buildLongCapturePreview(session, options = {}) {
  if (!session || !Array.isArray(session.strips) || !session.strips.length) return null
  if (typeof session.getSize !== 'function') return null
  const size = session.getSize()
  const width = Math.max(0, Math.round(Number(size?.width) || 0))
  const height = Math.max(0, Math.round(Number(size?.height) || 0))
  if (width < 1 || height < 1) return null
  const sharpImpl = options.sharp || require('sharp')
  const maxEdge = Number(options.maxEdge) > 0 ? Number(options.maxEdge) : PREVIEW_MAX_EDGE
  const maxBase64 = Number(options.maxBase64) > 0 ? Number(options.maxBase64) : PREVIEW_MAX_BASE64
  const baseScale = previewScaleFor(width, height, maxEdge)
  for (const shrink of [1, PREVIEW_RETRY_SHRINK]) {
    const plan = planLongCapturePreview(session, baseScale * shrink)
    if (!plan) continue
    const png = await renderLongCapturePreview(plan, sharpImpl)
    const base64 = png.toString('base64')
    if (base64.length <= maxBase64) return { base64, width: plan.width, height: plan.height }
  }
  return null
}

// Coalescing throttle for the preview rebuild. Changes arriving during a build
// (or inside the 400ms window) collapse into one follow-up build; the last
// preview delivered is always the latest session state.
class LongCapturePreviewReporter {
  constructor(options = {}) {
    const { session, onPreview, onError, sharp } = options
    if (!session) throw new Error('long-capture preview reporter requires a session')
    this.session = session
    this.onPreview = typeof onPreview === 'function' ? onPreview : () => {}
    this.onError = typeof onError === 'function' ? onError : () => {}
    this.sharp = sharp || null
    this.build = typeof options.build === 'function' ? options.build : null
    this.maxEdge = Number(options.maxEdge) > 0 ? Number(options.maxEdge) : PREVIEW_MAX_EDGE
    this.maxBase64 = Number(options.maxBase64) > 0 ? Number(options.maxBase64) : PREVIEW_MAX_BASE64
    this.minIntervalMs = Number.isFinite(options.minIntervalMs) ? Math.max(0, options.minIntervalMs) : PREVIEW_MIN_INTERVAL_MS
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.setTimeout = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout
    this.clearTimeout = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout
    this._timer = null
    this._running = false
    this._pending = false
    this._disposed = false
    this._generation = 0
    this._lastBuildAt = -Infinity
  }

  invalidate() {
    if (this._disposed) return
    this._pending = true
    this._schedule()
  }

  _schedule() {
    if (this._disposed || this._running || this._timer !== null || !this._pending) return
    const wait = Math.max(0, this.minIntervalMs - (this.now() - this._lastBuildAt))
    if (wait > 0) {
      this._timer = this.setTimeout(() => {
        this._timer = null
        this._run()
      }, wait)
      return
    }
    this._run()
  }

  _run() {
    if (this._disposed || this._running || !this._pending) return
    this._pending = false
    this._running = true
    this._lastBuildAt = this.now()
    const generation = this._generation
    Promise.resolve()
      .then(() => (this.build
        ? this.build(this.session)
        : buildLongCapturePreview(this.session, {
          sharp: this.sharp || undefined,
          maxEdge: this.maxEdge,
          maxBase64: this.maxBase64
        })))
      .then((preview) => {
        if (this._disposed || generation !== this._generation) return
        try { this.onPreview(preview) } catch {}
      })
      .catch((error) => {
        if (this._disposed || generation !== this._generation) return
        try { this.onError(error) } catch {}
      })
      .finally(() => {
        this._running = false
        if (!this._disposed && this._pending) this._schedule()
      })
  }

  get busy() {
    return this._running || this._timer !== null || this._pending
  }

  dispose() {
    if (this._disposed) return
    this._disposed = true
    this._generation += 1
    this._pending = false
    if (this._timer !== null) {
      try { this.clearTimeout(this._timer) } catch {}
      this._timer = null
    }
    this.onPreview = null
    this.onError = null
  }
}

module.exports = {
  LongCapturePreviewReporter,
  buildLongCapturePreview,
  planLongCapturePreview,
  previewScaleFor,
  PREVIEW_MAX_EDGE,
  PREVIEW_MAX_BASE64,
  PREVIEW_MIN_INTERVAL_MS,
  PREVIEW_RETRY_SHRINK
}
