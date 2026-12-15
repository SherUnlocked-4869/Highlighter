'use strict'

// Native (main-process) long-capture engine — first slice. It owns frame
// acquisition, the RGBA analysis scaling and the matcher hand-off that used to
// live in the hidden WebView controller page (`long-capture/long-capture.js` +
// `matcher-worker.js`). The strip store stays the LongCaptureSession in main.
//
// Rollout: the native engine is the default whenever the native controller is
// really active. HIGHLIGHTER_NATIVE_LONG_ENGINE=0 (or false/no/off) is the
// rollback switch back to the WebView engine.

const matcher = require('../../long-capture/matcher')

// Same constants as the WebView engine: analysis edge, frame cadence (12 fps
// stream cap, 1s ceiling) and the 1.25x cost headroom for the next capture.
const ANALYSIS_EDGE = 96
const MIN_FRAME_PERIOD_MS = Math.ceil(1000 / 12)
const MAX_FRAME_PERIOD_MS = 1000
const FRAME_COST_HEADROOM = 1.25
const FRAME_SIZE_CHANGED = 'long-capture frame size changed'

function nativeLongEngineEnabled(env = process.env) {
  const value = String(env?.HIGHLIGHTER_NATIVE_LONG_ENGINE ?? '').trim().toLowerCase()
  return !['0', 'false', 'no', 'off'].includes(value)
}

function normalizeStickyBand(value, length) {
  const amount = Math.max(0, Math.round(Number(value) || 0))
  return Math.min(amount, Math.max(0, length - 1))
}

// Pure port of the WebView `stripCutRect(shift, initialized, sticky)`. The
// matcher's extension is signed: negative means content was prepended.
function stripCutRect({ shift = 0, initialized = false, sticky = null, width, height, axis = 'vertical' } = {}) {
  if (initialized) return { x: 0, y: 0, width, height }
  const horizontal = axis === 'horizontal'
  const length = horizontal ? width : height
  const cross = horizontal ? height : width
  const wanted = Math.min(length - 1, Math.abs(Number(shift) || 0))
  if (!wanted) return { x: 0, y: 0, width, height }
  const start = normalizeStickyBand(sticky?.start, length)
  const end = normalizeStickyBand(sticky?.end, length)
  // Only subtract the bands when the remaining content range can still supply the
  // whole increment — a pathological band pair must never shorten the strip.
  const useSticky = start + end > 0 && length - 1 - start - end >= wanted
  const leading = Number(shift) < 0
  const sourceAlong = leading
    ? (useSticky ? start : 0)
    : (useSticky ? length - end - wanted : length - wanted)
  if (horizontal) return { x: sourceAlong, y: 0, width: wanted, height: cross }
  return { x: 0, y: sourceAlong, width: cross, height: wanted }
}

// WebView `getCropRect()`: selection bounds (screen DIP) scaled by the frame's
// ratio to the display bounds, then clamped to the actual frame.
function cropRectForSelection({ displayBounds, selectionBounds, frameWidth, frameHeight } = {}) {
  if (!displayBounds || !selectionBounds) throw new Error('long-capture bounds are missing')
  const scaleX = frameWidth / displayBounds.width
  const scaleY = frameHeight / displayBounds.height
  const crop = {
    x: Math.max(0, Math.round((selectionBounds.x - displayBounds.x) * scaleX)),
    y: Math.max(0, Math.round((selectionBounds.y - displayBounds.y) * scaleY)),
    width: Math.max(1, Math.round(selectionBounds.width * scaleX)),
    height: Math.max(1, Math.round(selectionBounds.height * scaleY))
  }
  crop.width = Math.min(crop.width, frameWidth - crop.x)
  crop.height = Math.min(crop.height, frameHeight - crop.y)
  return crop
}

// WebView `drawCurrentFrame()`: analysisWidth = min(96, cropW) for vertical,
// analysisHeight = min(96, cropH) for horizontal; the other axis is unscaled.
function analysisSize(cropWidth, cropHeight, axis = 'vertical') {
  return {
    width: axis === 'vertical' ? Math.min(ANALYSIS_EDGE, cropWidth) : cropWidth,
    height: axis === 'horizontal' ? Math.min(ANALYSIS_EDGE, cropHeight) : cropHeight
  }
}

// Pure port of the matcher worker's viewport bookkeeping: a reverse scroll first
// traverses existing pixels, only overflow becomes new content.
function extendExtent({ position = 0, maxPosition = 0, shift = 0 } = {}) {
  const candidate = position + shift
  return {
    extension: candidate < 0 ? candidate : Math.max(0, candidate - maxPosition),
    position: Math.max(0, candidate),
    maxPosition: Math.max(maxPosition, candidate) + Math.max(0, -candidate)
  }
}

function cropRgba(data, frameWidth, frameHeight, rect) {
  const x = Math.max(0, Math.round(Number(rect.x) || 0))
  const y = Math.max(0, Math.round(Number(rect.y) || 0))
  const width = Math.min(Math.round(Number(rect.width) || 0), frameWidth - x)
  const height = Math.min(Math.round(Number(rect.height) || 0), frameHeight - y)
  if (width <= 0 || height <= 0) throw new Error('long-capture crop is empty')
  if (x === 0 && width === frameWidth) {
    const start = y * frameWidth * 4
    return Buffer.from(data.subarray(start, start + height * frameWidth * 4))
  }
  const out = Buffer.allocUnsafe(width * height * 4)
  for (let row = 0; row < height; row += 1) {
    const from = ((y + row) * frameWidth + x) * 4
    data.copy(out, row * width * 4, from, from + width * 4)
  }
  return out
}

function confidencePercent(value) {
  const amount = Number(value)
  if (!Number.isFinite(amount)) return 0
  return Math.round(Math.max(0, Math.min(1, amount)) * 100)
}

class LongCaptureNativeEngine {
  constructor(options = {}) {
    const { session, captureFrame, displayBounds, selectionBounds, getSelectionBounds, getAxis, onState, log } = options
    if (!session || typeof session.addStrip !== 'function') throw new Error('long-capture native engine requires a session')
    if (typeof captureFrame !== 'function') throw new Error('long-capture native engine requires captureFrame')
    this.session = session
    this.captureFrame = captureFrame
    this.displayBounds = displayBounds || null
    this.selectionBounds = selectionBounds || null
    this.getSelectionBounds = typeof getSelectionBounds === 'function' ? getSelectionBounds : () => this.selectionBounds
    this.getAxis = typeof getAxis === 'function' ? getAxis : () => (this.session.axis === 'horizontal' ? 'horizontal' : 'vertical')
    this.onState = typeof onState === 'function' ? onState : null
    this.onStrip = typeof options.onStrip === 'function' ? options.onStrip : null
    this.log = typeof log === 'function' ? log : () => {}
    this.sharp = options.sharp || require('sharp')
    this.matcher = options.matcher || matcher
    this.setTimeout = options.setTimeout || setTimeout
    this.clearTimeout = options.clearTimeout || clearTimeout
    this.now = options.now || (() => Date.now())

    this.status = 'ready'
    this.confidence = 0
    this.error = ''
    this.capturing = false
    this.busy = false
    this._timer = null
    this._generation = 0
    this._averageFrameCost = 0
    this._previous = null
    this._frameWidth = 0
    this._frameHeight = 0
    this._axis = ''
    this._position = 0
    this._maxPosition = 0
    this._cropSize = null
  }

  getState() {
    return { status: this.status, confidence: this.confidence, capturing: this.capturing, error: this.error }
  }

  _emitState() {
    if (!this.onState) return
    try { this.onState(this.getState()) } catch (error) { this.log('Native long-capture state report failed:', error?.message || error) }
  }

  start() {
    if (this.capturing) return true
    this.capturing = true
    this.error = ''
    this.status = 'capturing'
    this._averageFrameCost = 0
    this._emitState()
    this._schedule(0)
    return true
  }

  pause() {
    if (this._timer !== null) {
      try { this.clearTimeout(this._timer) } catch {}
      this._timer = null
    }
    const wasCapturing = this.capturing
    this.capturing = false
    this._generation += 1
    if (wasCapturing) {
      this.status = 'paused'
      this._emitState()
    }
    return wasCapturing
  }

  toggle() {
    if (this.capturing) { this.pause(); return false }
    this.start()
    return true
  }

  reset() {
    // A frame already awaiting capture/decode is superseded by the reset: bumping the
    // generation makes it bail at its next checkpoint instead of seeding a strip against
    // the cleared reference state (the set-axis race).
    this._generation += 1
    if (this._timer !== null) {
      try { this.clearTimeout(this._timer) } catch {}
      this._timer = null
    }
    this._previous = null
    this._frameWidth = 0
    this._frameHeight = 0
    this._axis = ''
    this._position = 0
    this._maxPosition = 0
    this._cropSize = null
    this.confidence = 0
    this.error = ''
    this._emitState()
    // The superseded frame no longer reschedules (its generation is stale), so a
    // capture that is still running restarts here with the cleared reference state.
    if (this.capturing) this._schedule(0)
  }

  dispose() {
    this.pause()
    this.onState = null
  }

  _schedule(delay) {
    if (!this.capturing || this._timer !== null) return
    const generation = this._generation
    this._timer = this.setTimeout(() => {
      this._timer = null
      if (!this.capturing || generation !== this._generation) return undefined
      return this._loopFrame(generation)
    }, Math.max(0, delay))
  }

  async _loopFrame(generation) {
    if (!this.capturing || generation !== this._generation) return
    const started = this.now()
    try {
      await this.step()
    } catch {
      // step() recorded the failure and stopped the loop.
      return
    }
    const cost = Math.max(0, this.now() - started)
    this._averageFrameCost = this._averageFrameCost ? this._averageFrameCost * 0.75 + cost * 0.25 : cost
    const period = Math.min(MAX_FRAME_PERIOD_MS,
      Math.max(MIN_FRAME_PERIOD_MS, Math.max(cost, this._averageFrameCost) * FRAME_COST_HEADROOM))
    if (this.capturing && generation === this._generation) this._schedule(Math.max(0, period - cost))
  }

  // One frame: capture -> decode -> crop -> analysis scaling -> match -> strip ->
  // session.addStrip. Returns null when a pause/close superseded the frame.
  async step() {
    if (this.busy) return null
    const generation = this._generation
    this.busy = true
    try {
      return await this._captureOnce(generation)
    } catch (error) {
      this._fail(error, generation)
      throw error
    } finally {
      this.busy = false
    }
  }

  _fail(error, generation) {
    if (generation !== this._generation) return
    this.error = error?.message || String(error)
    this.capturing = false
    this.status = 'paused'
    this.confidence = 0
    if (this._timer !== null) {
      try { this.clearTimeout(this._timer) } catch {}
      this._timer = null
    }
    this._generation += 1
    this._emitState()
    this.log('Native long-capture frame failed:', this.error)
  }

  _commit({ gray, width, height, axis, position, maxPosition, cropSize }) {
    this._previous = gray
    this._frameWidth = width
    this._frameHeight = height
    this._axis = axis
    this._position = position
    this._maxPosition = maxPosition
    this._cropSize = cropSize
  }

  async _storeStrip(rgba, cropWidth, cropHeight, rect, position, axis, generation) {
    const slice = cropRgba(rgba, cropWidth, cropHeight, rect)
    const png = await this.sharp(slice, { raw: { width: rect.width, height: rect.height, channels: 4 } })
      .png().toBuffer()
    if (generation !== this._generation) return false
    this.session.addStrip(png, { width: rect.width, height: rect.height, position, axis })
    if (this.onStrip) {
      try { this.onStrip() } catch (error) { this.log('Native long-capture strip hook failed:', error?.message || error) }
    }
    return true
  }

  async _captureOnce(generation) {
    const raw = await this.captureFrame()
    if (generation !== this._generation) return null
    const buffer = Buffer.isBuffer(raw) ? raw : (raw && (raw.imageBuffer || raw.buffer))
    if (!buffer || !buffer.length) throw new Error('long-capture native capture returned no image')
    const decoded = await this.sharp(buffer).toColourspace('srgb').ensureAlpha()
      .raw().toBuffer({ resolveWithObject: true })
    if (generation !== this._generation) return null
    const { data, info } = decoded
    const frameWidth = info.width
    const frameHeight = info.height
    if (!frameWidth || !frameHeight || info.channels !== 4) {
      throw new Error('long-capture native capture has an unexpected pixel layout')
    }
    const selection = this.getSelectionBounds()
    if (!selection || !this.displayBounds) throw new Error('long-capture selection is unavailable')
    const crop = cropRectForSelection({ displayBounds: this.displayBounds, selectionBounds: selection, frameWidth, frameHeight })
    if (crop.width <= 0 || crop.height <= 0) throw new Error('long-capture selection is outside the captured frame')
    if (this._cropSize && this.session.strips && this.session.strips.length > 0 &&
      (crop.width !== this._cropSize.width || crop.height !== this._cropSize.height)) {
      throw new Error(FRAME_SIZE_CHANGED)
    }
    const rgba = cropRgba(data, frameWidth, frameHeight, crop)
    const axis = this.getAxis() === 'horizontal' ? 'horizontal' : 'vertical'
    // A direction change is only possible before content; drop the old reference.
    if (this._axis && this._axis !== axis) this.reset()
    const analysis = analysisSize(crop.width, crop.height, axis)
    let analysisRgba = rgba
    if (analysis.width !== crop.width || analysis.height !== crop.height) {
      analysisRgba = await this.sharp(rgba, { raw: { width: crop.width, height: crop.height, channels: 4 } })
        .resize(analysis.width, analysis.height, { fit: 'fill' }).raw().toBuffer()
      if (generation !== this._generation) return null
    }
    if (analysisRgba.length !== analysis.width * analysis.height * 4) {
      throw new Error('long-capture native analysis layout is invalid')
    }
    const gray = this.matcher.toGrayscale(analysisRgba)
    const cropSize = { width: crop.width, height: crop.height }
    if (!this._previous) {
      const rect = stripCutRect({ shift: 0, initialized: true, width: crop.width, height: crop.height, axis })
      const stored = await this._storeStrip(rgba, crop.width, crop.height, rect, 'append', axis, generation)
      if (!stored) return null
      this._commit({ gray, width: analysis.width, height: analysis.height, axis, position: 0, maxPosition: 0, cropSize })
      this.confidence = 100
      this._emitState()
      return { status: 'initialized', confidence: this.confidence, shift: 0, extension: 0, stored: true }
    }
    if (this._frameWidth !== analysis.width || this._frameHeight !== analysis.height) {
      throw new Error(FRAME_SIZE_CHANGED)
    }
    const result = this.matcher.findBestShift(this._previous, gray, analysis.width, analysis.height, axis)
    if (result.status === 'matched') {
      const next = extendExtent({ position: this._position, maxPosition: this._maxPosition, shift: result.shift })
      if (next.extension) {
        const rect = stripCutRect({ shift: next.extension, initialized: false, sticky: result.sticky, width: crop.width, height: crop.height, axis })
        const stored = await this._storeStrip(rgba, crop.width, crop.height, rect,
          next.extension > 0 ? 'append' : 'prepend', axis, generation)
        if (!stored) return null
      }
      this._commit({ gray, width: analysis.width, height: analysis.height, axis,
        position: next.position, maxPosition: next.maxPosition, cropSize })
      this.confidence = confidencePercent(result.confidence)
      this._emitState()
      return { status: 'matched', confidence: this.confidence, shift: result.shift, extension: next.extension, stored: !!next.extension }
    }
    if (result.status === 'still') {
      this.confidence = confidencePercent(result.confidence)
      this._emitState()
      return { status: 'still', confidence: this.confidence, shift: 0, extension: 0, stored: false }
    }
    this.confidence = confidencePercent(result.confidence)
    this._emitState()
    return { status: 'failed', confidence: this.confidence, shift: 0, extension: 0, stored: false }
  }
}

module.exports = {
  LongCaptureNativeEngine,
  nativeLongEngineEnabled,
  stripCutRect,
  cropRectForSelection,
  analysisSize,
  extendExtent,
  cropRgba,
  normalizeStickyBand,
  confidencePercent,
  MIN_FRAME_PERIOD_MS,
  MAX_FRAME_PERIOD_MS,
  FRAME_COST_HEADROOM,
  ANALYSIS_EDGE,
  FRAME_SIZE_CHANGED
}
