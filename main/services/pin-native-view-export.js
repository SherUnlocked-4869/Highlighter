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
// Read-only OCR box layer (aux_pin::ocr_overlay). The host sends at most 200
// blocks with 400 characters each; the export caps them the same way.
const MAX_OCR_BLOCKS = 200
const MAX_OCR_TEXT = 400
// Thresholds mirror aux_pin (egui points): after clipping, a block narrower
// than one point is dropped and text is only drawn when the box is at least
// 10 x 10 points. The font is 62% of the box height clamped to 8..22 points.
const OCR_MIN_BOX_POINTS = 1
const OCR_MIN_TEXT_POINTS = 10
const OCR_FONT_RATIO = 0.62
const OCR_FONT_MIN = 8
const OCR_FONT_MAX = 22
const OCR_RADIUS_POINTS = 2
const OCR_STROKE_POINTS = 1
const OCR_TEXT_INSET_X_POINTS = 2
const OCR_TEXT_INSET_Y_POINTS = 1
const OCR_LINE_HEIGHT = 1.2
const OCR_TEXT_FAMILY = 'Segoe UI, Arial, sans-serif'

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

// One OCR block -> four finite corners plus its bounded text, or null when the
// entry cannot be painted. Matches the host's sanitizer: 4 box_points, non-empty
// text, bounded count and length.
function ocrBlockCorners(block) {
  if (!block || typeof block !== 'object') return null
  const text = typeof block.text === 'string' ? block.text.slice(0, MAX_OCR_TEXT) : ''
  if (!text.trim()) return null
  const points = Array.isArray(block.box_points) ? block.box_points.slice(0, 4) : []
  if (points.length !== 4) return null
  const corners = []
  for (const point of points) {
    const x = Number(point?.x)
    const y = Number(point?.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    corners.push({ x, y })
  }
  return { text, textScore: finite(block.text_score, 0), corners }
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
  // OCR boxes use the very same transform as aux_pin::source_to_view: source
  // pixels scaled by zoom, rotated clockwise about the centre, then panned.
  // Mapping through the resized picture box (baseWidth/pixelWidth) also folds
  // in the integer rounding of baseWidth/baseHeight.
  const scaleX = baseWidth / pixelWidth
  const scaleY = baseHeight / pixelHeight
  const mapOcrPoint = (point) => {
    if (rotation === 90) return { x: left + (pixelHeight - point.y) * scaleY, y: top + point.x * scaleX }
    if (rotation === 180) return { x: left + (pixelWidth - point.x) * scaleX, y: top + (pixelHeight - point.y) * scaleY }
    if (rotation === 270) return { x: left + point.y * scaleY, y: top + (pixelWidth - point.x) * scaleX }
    return { x: left + point.x * scaleX, y: top + point.y * scaleY }
  }
  const ocrBlocks = []
  if (source.ocrVisible !== false && Array.isArray(source.ocrBlocks)) {
    for (const raw of source.ocrBlocks) {
      if (ocrBlocks.length >= MAX_OCR_BLOCKS) break
      const candidate = ocrBlockCorners(raw)
      if (!candidate) continue
      const mapped = candidate.corners.map(mapOcrPoint)
      const minX = Math.min(...mapped.map((point) => point.x))
      const maxX = Math.max(...mapped.map((point) => point.x))
      const minY = Math.min(...mapped.map((point) => point.y))
      const maxY = Math.max(...mapped.map((point) => point.y))
      const blockLeft = Math.max(0, minX)
      const blockTop = Math.max(0, minY)
      const blockRight = Math.min(width, maxX)
      const blockBottom = Math.min(height, maxY)
      const blockWidth = blockRight - blockLeft
      const blockHeight = blockBottom - blockTop
      // aux_pin clips to the viewport first and skips sub-one-point boxes.
      if (blockWidth < OCR_MIN_BOX_POINTS * scaleFactor || blockHeight < OCR_MIN_BOX_POINTS * scaleFactor) continue
      const pointWidth = blockWidth / scaleFactor
      const pointHeight = blockHeight / scaleFactor
      ocrBlocks.push({
        text: candidate.text,
        text_score: candidate.textScore,
        x: blockLeft,
        y: blockTop,
        width: blockWidth,
        height: blockHeight,
        fontSize: clamp(pointHeight * OCR_FONT_RATIO, OCR_FONT_MIN, OCR_FONT_MAX) * scaleFactor,
        showText: pointWidth >= OCR_MIN_TEXT_POINTS && pointHeight >= OCR_MIN_TEXT_POINTS,
        radius: Math.min(OCR_RADIUS_POINTS * scaleFactor, blockWidth / 2, blockHeight / 2),
        strokeWidth: OCR_STROKE_POINTS * scaleFactor
      })
    }
  }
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
    ocrBlocks,
    ocrOverlay: ocrBlocks.length > 0,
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
//
// The read-only OCR box layer is painted on top as an SVG overlay (boxes with
// the same translucent fill/stroke as aux_pin::ocr_overlay, wrapped text clipped
// to each box). Geometry comes entirely from planNativePinView, so the export
// follows zoom, pan, rotation and the current window viewport.
const OCR_WIDE_GLYPH = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/

function ocrGlyphWidth(char, fontSize) {
  if (char === ' ') return fontSize * 0.33
  if (OCR_WIDE_GLYPH.test(char) || char.codePointAt(0) > 0xffff) return fontSize
  return fontSize * 0.58
}

// Greedy wrap with a deterministic width estimate. aux_pin lays out the text
// with the egui font at the same point size and clips it to the box; wrapping
// here keeps the same text readable inside narrow OCR boxes.
function wrapOcrText(text, fontSize, maxWidth, maxLines) {
  const lines = []
  const paragraphs = String(text).replace(/\r\n?/g, '\n').split('\n')
  for (const paragraph of paragraphs) {
    if (lines.length >= maxLines) break
    if (!paragraph) { lines.push(''); continue }
    let line = ''
    let width = 0
    for (const char of Array.from(paragraph)) {
      const glyphWidth = ocrGlyphWidth(char, fontSize)
      if (line && width + glyphWidth > maxWidth) {
        lines.push(line)
        line = ''
        width = 0
        if (lines.length >= maxLines) break
      }
      line += char
      width += glyphWidth
    }
    if (line && lines.length < maxLines) lines.push(line)
  }
  return lines.slice(0, maxLines)
}

function svgNumber(value) {
  return String(Math.round(value * 100) / 100)
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
}

function buildOcrOverlaySvg(plan) {
  const width = plan.width
  const height = plan.height
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
  ]
  plan.ocrBlocks.forEach((block, index) => {
    const clip = `ocr-box-${index}`
    const x = svgNumber(block.x)
    const y = svgNumber(block.y)
    const w = svgNumber(block.width)
    const h = svgNumber(block.height)
    const r = svgNumber(block.radius)
    parts.push(`<clipPath id="${clip}"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}"/></clipPath>`)
    parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="#e9f3ff" fill-opacity="0.921569" stroke="#1686e5" stroke-width="${svgNumber(block.strokeWidth)}"/>`)
    if (!block.showText) return
    const insetX = OCR_TEXT_INSET_X_POINTS * plan.scaleFactor
    const insetY = OCR_TEXT_INSET_Y_POINTS * plan.scaleFactor
    const lineHeight = block.fontSize * OCR_LINE_HEIGHT
    const maxLines = Math.max(1, Math.ceil(block.height / lineHeight) + 1)
    const lines = wrapOcrText(block.text, block.fontSize, Math.max(1, block.width - insetX * 2), maxLines)
    parts.push(`<g clip-path="url(#${clip})" font-family="${OCR_TEXT_FAMILY}" font-size="${svgNumber(block.fontSize)}" fill="#143658">`)
    lines.forEach((line, lineIndex) => {
      if (!line) return
      const baseline = block.y + insetY + block.fontSize * 0.82 + lineIndex * lineHeight
      parts.push(`<text x="${svgNumber(block.x + insetX)}" y="${svgNumber(baseline)}">${escapeXml(line)}</text>`)
    })
    parts.push('</g>')
  })
  parts.push('</svg>')
  return Buffer.from(parts.join('\n'), 'utf8')
}

async function renderOcrOverlay(plan, sharp) {
  try {
    return await sharp(buildOcrOverlaySvg(plan)).png().toBuffer()
  } catch (error) {
    throw viewExportError('render-failed', error.message)
  }
}

async function composeNativePinView(input) {
  const source = input && typeof input === 'object' ? input : {}
  if (!Buffer.isBuffer(source.image) || !source.image.length) throw viewExportError('empty', 'missing image bytes')
  const plan = planNativePinView(source)
  if (plan.tooLarge) throw viewExportError('too-large', 'current view exceeds the export pixel budget')
  const sharp = typeof source.sharp === 'function' ? source.sharp : loadSharp()
  const createCanvas = () => sharp({
    create: { width: plan.width, height: plan.height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
  })
  const hasOcr = plan.ocrBlocks.length > 0
  const overlay = hasOcr ? await renderOcrOverlay(plan, sharp) : null
  if (plan.place.width <= 0 || plan.place.height <= 0) {
    const emptyCanvas = createCanvas()
    const bytes = overlay
      ? await emptyCanvas.composite([{ input: overlay, left: 0, top: 0 }]).png().toBuffer()
      : await emptyCanvas.png().toBuffer()
    return { bytes, width: plan.width, height: plan.height, ocrBlocks: plan.ocrBlocks.length, ocrOverlay: hasOcr }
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
  const layers = [{ input: cropped, left: plan.place.left, top: plan.place.top }]
  if (overlay) layers.push({ input: overlay, left: 0, top: 0 })
  const bytes = await createCanvas().composite(layers).png().toBuffer()
  return { bytes, width: plan.width, height: plan.height, ocrBlocks: plan.ocrBlocks.length, ocrOverlay: hasOcr }
}

module.exports = {
  MAX_VIEW_EXPORT_DIMENSION,
  MAX_VIEW_EXPORT_PIXELS,
  MAX_OCR_BLOCKS,
  planNativePinView,
  composeNativePinView
}
