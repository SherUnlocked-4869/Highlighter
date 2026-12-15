'use strict'

// Native pin "export the current view" compositor.
//
// The WebView pin composes its current view in the renderer (pin/pin-view-export.js):
// an offscreen canvas the size of the window content box (CSS px times
// devicePixelRatio) draws the picture at its zoomed/rotated/panned position and
// clips to the viewport. The native pin (aux_pin.rs) has no renderer, so its main
// process reproduces the very same composition with sharp from the view state the
// native host mirrors back (zoom, rotation, pan) plus the window content bounds.
// The bytes then flow through the same preview / save / PDF path as the WebView
// composition and must pass the same bounded PNG validation in the pin domain.
//
// Geometry mirrors aux_pin::render exactly: coordinates are egui points, the
// display scaleFactor turns them into physical pixels, the picture is drawn at
// pixelWidth*zoom x pixelHeight*zoom PHYSICAL pixels (pixelWidth*zoom/scaleFactor
// points) centred on the viewport centre plus the clamped pan, rotated clockwise
// about its centre, then clipped to the viewport. Layout is kept pure
// (planNativePinView) so the arithmetic can be unit-tested without decoding pixels.

const VALID_ROTATIONS = [0, 90, 180, 270]
// Same constant as aux_pin::MIN_VISIBLE_IMAGE (points): while the picture is
// larger than the viewport the pan may leave at most this much of it on screen.
const MIN_VISIBLE_IMAGE = 24
const MAX_VIEW_EXPORT_DIMENSION = 16384
const MAX_VIEW_EXPORT_PIXELS = 24000000
const MIN_SCALE_FACTOR = 0.5
const MAX_SCALE_FACTOR = 4
const MIN_ZOOM = 0.1
const MAX_ZOOM = 8
const MAX_INPUT_PIXELS = 64000000

function finite(value, fallback = 0) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function positive(value, fallback) {
  const parsed = finite(value, NaN)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value))
}

function normalizeRotation(value) {
  const rounded = Math.round(finite(value, 0) / 90) * 90
  const snapped = ((rounded % 360) + 360) % 360
  return VALID_ROTATIONS.includes(snapped) ? snapped : 0
}

function clampPanAxis(offset, image, viewport, minVisible) {
  const limit = image <= viewport
    ? Math.max(0, (viewport - image) / 2)
    : Math.max(0, image / 2 + viewport / 2 - minVisible)
  return clamp(offset, -limit, limit)
}

// Pure layout for the native current-view export. Every rectangle below is in
// output (physical) pixels; `extract` is the source rectangle of the rotated
// picture that remains visible and `place` is where it lands in the output.
function planNativePinView(input = {}) {
  const source = input && typeof input === 'object' ? input : {}
  const viewport = source.viewport && typeof source.viewport === 'object' ? source.viewport : {}
  const pan = source.pan && typeof source.pan === 'object' ? source.pan : {}
  const scaleFactor = clamp(positive(source.scaleFactor, 1), MIN_SCALE_FACTOR, MAX_SCALE_FACTOR)
  const zoom = clamp(positive(source.zoom, 1), MIN_ZOOM, MAX_ZOOM)
  const rotation = normalizeRotation(source.rotation)
  const pixelWidth = Math.max(1, Math.round(positive(source.pixelWidth, 1)))
  const pixelHeight = Math.max(1, Math.round(positive(source.pixelHeight, 1)))
  const viewportWidth = Math.max(1, Math.round(positive(viewport.width, 1)))
  const viewportHeight = Math.max(1, Math.round(positive(viewport.height, 1)))
  const width = Math.max(1, Math.round(viewportWidth * scaleFactor))
  const height = Math.max(1, Math.round(viewportHeight * scaleFactor))
  // zoom is the pin domain zoom: 1.0 is 100% = one source pixel per PHYSICAL
  // pixel (aux_pin divides the point size by the display scale factor). The
  // viewport is in DIP, so scaleFactor converts only the viewport and the pan.
  const baseWidth = Math.max(1, Math.round(pixelWidth * zoom))
  const baseHeight = Math.max(1, Math.round(pixelHeight * zoom))
  const sideways = rotation === 90 || rotation === 270
  const rotatedWidth = sideways ? baseHeight : baseWidth
  const rotatedHeight = sideways ? baseWidth : baseHeight
  const panX = clampPanAxis(finite(pan.x, 0) * scaleFactor, rotatedWidth, width, MIN_VISIBLE_IMAGE * scaleFactor)
  const panY = clampPanAxis(finite(pan.y, 0) * scaleFactor, rotatedHeight, height, MIN_VISIBLE_IMAGE * scaleFactor)
  const centerX = width / 2 + panX
  const centerY = height / 2 + panY
  const left = Math.round(centerX - rotatedWidth / 2)
  const top = Math.round(centerY - rotatedHeight / 2)
  const visibleLeft = Math.max(0, left)
  const visibleTop = Math.max(0, top)
  const visibleRight = Math.min(width, left + rotatedWidth)
  const visibleBottom = Math.min(height, top + rotatedHeight)
  const visibleWidth = Math.max(0, visibleRight - visibleLeft)
  const visibleHeight = Math.max(0, visibleBottom - visibleTop)
  return {
    width,
    height,
    scaleFactor,
    zoom,
    rotation,
    pixelWidth,
    pixelHeight,
    baseWidth,
    baseHeight,
    rotatedWidth,
    rotatedHeight,
    pan: { x: panX, y: panY },
    left,
    top,
    extract: { left: visibleLeft - left, top: visibleTop - top, width: visibleWidth, height: visibleHeight },
    place: { left: visibleLeft, top: visibleTop, width: visibleWidth, height: visibleHeight },
    tooLarge: width > MAX_VIEW_EXPORT_DIMENSION || height > MAX_VIEW_EXPORT_DIMENSION ||
      width * height > MAX_VIEW_EXPORT_PIXELS
  }
}

function loadSharp() {
  // Lazy: a pin domain that never exports a native view pays no sharp startup cost.
  return require('sharp')
}

function viewExportError(code, message) {
  const error = new Error(message || code)
  error.code = code
  return error
}

// Compose the native pin's current view from the original picture bytes.
// Resolves { bytes, width, height } with a PNG at the output's physical size.
async function composeNativePinView(input) {
  const source = input && typeof input === 'object' ? input : {}
  if (!Buffer.isBuffer(source.image) || !source.image.length) throw viewExportError('empty', 'missing image bytes')
  const plan = planNativePinView(source)
  if (plan.tooLarge) throw viewExportError('too-large', 'current view exceeds the export pixel budget')
  const sharp = typeof source.sharp === 'function' ? source.sharp : loadSharp()
  const createCanvas = () => sharp({
    create: { width: plan.width, height: plan.height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
  })
  if (plan.place.width <= 0 || plan.place.height <= 0) {
    const bytes = await createCanvas().png().toBuffer()
    return { bytes, width: plan.width, height: plan.height }
  }
  let pipeline = sharp(source.image, { limitInputPixels: MAX_INPUT_PIXELS }).ensureAlpha()
  if (plan.baseWidth !== plan.pixelWidth || plan.baseHeight !== plan.pixelHeight) {
    pipeline = pipeline.resize(plan.baseWidth, plan.baseHeight, { fit: 'fill' })
  }
  if (plan.rotation !== 0) {
    pipeline = pipeline.rotate(plan.rotation, { background: { r: 0, g: 0, b: 0, alpha: 0 } })
  }
  let rotated
  try {
    rotated = await pipeline.png().toBuffer({ resolveWithObject: true })
  } catch (error) {
    throw viewExportError('render-failed', error.message)
  }
  if (rotated.info.width !== plan.rotatedWidth || rotated.info.height !== plan.rotatedHeight) {
    throw viewExportError('render-failed', `rotated picture ${rotated.info.width}x${rotated.info.height} does not match the plan`)
  }
  let crop = sharp(rotated.data)
  if (plan.extract.left !== 0 || plan.extract.top !== 0 ||
      plan.extract.width !== plan.rotatedWidth || plan.extract.height !== plan.rotatedHeight) {
    crop = crop.extract(plan.extract)
  }
  const cropped = await crop.png().toBuffer()
  const bytes = await createCanvas()
    .composite([{ input: cropped, left: plan.place.left, top: plan.place.top }])
    .png()
    .toBuffer()
  return { bytes, width: plan.width, height: plan.height }
}

module.exports = {
  MAX_VIEW_EXPORT_DIMENSION,
  MAX_VIEW_EXPORT_PIXELS,
  planNativePinView,
  composeNativePinView
}
