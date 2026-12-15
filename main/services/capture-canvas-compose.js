'use strict'

// Native capture-canvas export compositor.
//
// The WebView capture page composes its exported PNG itself (`exportSelectionCanvas` in
// capture/capture.js): it crops the screenshot with `getSourcePixelRect(selection)` and
// then calls `drawAnnotation` for every annotation in viewport CSS space. With the opt-in
// native capture canvas (round 31) the annotations live only in the capture domain state
// (`win._captureCanvasState`) in SOURCE pixels; the WebView page never sees them, so its
// copy/save/pin buffer is just the bare screenshot crop. This module reproduces that
// export in the main process with sharp + an SVG overlay, from the original screenshot
// buffer, the selection and the native annotations.
//
// Coordinate basis (aux_capture_canvas.rs CanvasGeometry):
//   * the selection is screen DIP, clamped to captureBounds;
//   * annotation points are source-image pixels with the origin at the top-left of the
//     WHOLE screenshot (not the selection); stroke widths and the text size are source
//     pixels too (source_len_to_view scales them by 1 / scaleFactor on screen).
// The crop is the WebView's `getSourcePixelRect` formula with displayBounds equal to the
// capture window: round(selection edge * image size / capture DIP size), clamped to the
// image. The capture window is exactly captureBounds in DIP, so innerWidth/Height agrees
// with that formula for every capture the native canvas takeover is eligible for.
//
// Painting mirrors aux_capture_canvas.rs paint_annotation in source pixels: an inside
// rectangle stroke with the 2px view-equivalent corner radius, ellipse stroke, line +
// filled arrow head, round-capped pen polyline, the 28% translucent highlight rectangle
// and top-left text. `HIGHLIGHT_ALPHA` is the WebView's shipped FILL_ALPHA (0.28); the
// native HIGHLIGHT_FILL_ALPHA byte is 71/255 = 0.278.

// Same ceiling the rest of the capture pipeline uses for finished captures (shared/
// capture-output-style.js MAX_OUTPUT_PIXELS / region presets): an 8K screen still fits.
const MAX_COMPOSE_PIXELS = 80000000
const MAX_INPUT_PIXELS = 80000000
const HIGHLIGHT_ALPHA = 0.28
const TEXT_LINE_HEIGHT_RATIO = 1.2
const TEXT_FONT_FAMILY = "'Microsoft YaHei', 'Segoe UI', Arial, sans-serif"

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value))
}

function dimension(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 0
}

function annotationPoint(point) {
  const x = Array.isArray(point) ? Number(point[0]) : Number(point?.x)
  const y = Array.isArray(point) ? Number(point[1]) : Number(point?.y)
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null
}

function annotationPoints(annotation) {
  if (!annotation || !Array.isArray(annotation.points)) return []
  const points = []
  for (const point of annotation.points) {
    const parsed = annotationPoint(point)
    if (!parsed) return []
    points.push(parsed)
  }
  return points
}

// getSourcePixelRect(selection, displayBounds, imageSize) from capture/selection-utils.js,
// with the selection translated from screen DIP into capture-local DIP first. Returns the
// crop rectangle in source-image pixels.
function captureSourcePixelRect(selection, captureBounds, imageSize) {
  const imageWidth = Math.max(1, Math.round(Number(imageSize?.width) || 1))
  const imageHeight = Math.max(1, Math.round(Number(imageSize?.height) || 1))
  const displayWidth = Math.max(1, Number(captureBounds?.width) || 1)
  const displayHeight = Math.max(1, Number(captureBounds?.height) || 1)
  const originX = Number(captureBounds?.x) || 0
  const originY = Number(captureBounds?.y) || 0
  const scaleX = imageWidth / displayWidth
  const scaleY = imageHeight / displayHeight
  const left = clamp(Math.round(((Number(selection?.x) || 0) - originX) * scaleX), 0, imageWidth - 1)
  const top = clamp(Math.round(((Number(selection?.y) || 0) - originY) * scaleY), 0, imageHeight - 1)
  const right = clamp(Math.round(((Number(selection?.x) || 0) + (Number(selection?.width) || 0) - originX) * scaleX), left + 1, imageWidth)
  const bottom = clamp(Math.round(((Number(selection?.y) || 0) + (Number(selection?.height) || 0) - originY) * scaleY), top + 1, imageHeight)
  return { left, top, width: right - left, height: bottom - top }
}

// Plan the export without touching pixels: the crop rectangle in source pixels, the
// source-pixel scale (image px per capture DIP) and every annotation translated into
// output (crop) coordinates. `selection` may use width/height or w/h.
function planCaptureCanvasExport(options = {}) {
  const imageWidth = dimension(options.imageWidth)
  const imageHeight = dimension(options.imageHeight)
  if (!imageWidth || !imageHeight) return null
  const selection = options.selection && typeof options.selection === 'object' ? options.selection : null
  if (!selection) return null
  const width = Number(selection.width ?? selection.w)
  const height = Number(selection.height ?? selection.h)
  if (![Number(selection.x), Number(selection.y), width, height].every(Number.isFinite)) return null
  if (!(width > 0) || !(height > 0)) return null
  const normalizedSelection = { x: Number(selection.x), y: Number(selection.y), width, height }
  const bounds = options.captureBounds
  const captureBounds = bounds && typeof bounds === 'object' &&
    Number(bounds.width) > 0 && Number(bounds.height) > 0
    ? bounds
    : { x: 0, y: 0, width: imageWidth, height: imageHeight }
  const crop = captureSourcePixelRect(normalizedSelection, captureBounds, { width: imageWidth, height: imageHeight })
  if (!(crop.width > 0) || !(crop.height > 0)) return null
  if (crop.width * crop.height > MAX_COMPOSE_PIXELS) {
    const error = new Error('capture canvas export exceeds the pixel budget')
    error.code = 'too-large'
    throw error
  }
  const sourceScale = imageWidth / Math.max(1, Number(captureBounds.width) || imageWidth)
  const annotations = []
  for (const annotation of Array.isArray(options.annotations) ? options.annotations : []) {
    const points = annotationPoints(annotation)
    if (!points.length) continue
    annotations.push({
      kind: String(annotation.kind || '').toLowerCase(),
      color: annotation.color,
      width: Number(annotation.width) || 1,
      text: annotation.text,
      points: points.map(([x, y]) => [x - crop.left, y - crop.top])
    })
  }
  return { width: crop.width, height: crop.height, crop, sourceScale, annotations }
}

function svgNumber(value) {
  const rounded = Math.round(Number(value) * 1000) / 1000
  return Object.is(rounded, -0) ? '0' : String(rounded)
}

function svgPoints(points) {
  return points.map(([x, y]) => svgNumber(x) + ',' + svgNumber(y)).join(' ')
}

function escapeXmlText(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function textLinesOf(text) {
  return String(text ?? '').split(/\r\n|\r|\n/)
}

function rectPair(points) {
  if (points.length < 2) return null
  const [ax, ay] = points[0]
  const [bx, by] = points[1]
  const left = Math.min(ax, bx)
  const top = Math.min(ay, by)
  const right = Math.max(ax, bx)
  const bottom = Math.max(ay, by)
  return { left, top, right, bottom, width: right - left, height: bottom - top }
}

function arrowFragment(points, width, color, sourceScale) {
  if (points.length < 2) return ''
  const [sx, sy] = points[0]
  const [ex, ey] = points[1]
  const dx = ex - sx
  const dy = ey - sy
  const length = Math.hypot(dx, dy)
  if (length < 0.5) return ''
  const ux = dx / length
  const uy = dy / length
  const nx = -uy
  const ny = ux
  // aux_capture_canvas::paint_arrow: head = clamp(stroke * 4, 8, length * 0.5), all in
  // view points. Source pixels multiply both clamps by sourceScale.
  const head = Math.min(Math.max(width * 4, 8 * sourceScale), length * 0.5)
  const baseX = ex - ux * head
  const baseY = ey - uy * head
  const half = head * 0.5
  const polygon = [
    [ex, ey],
    [baseX + nx * half, baseY + ny * half],
    [baseX - nx * half, baseY - ny * half]
  ]
  return [
    '<line x1="' + svgNumber(sx) + '" y1="' + svgNumber(sy) + '" x2="' + svgNumber(ex) + '" y2="' + svgNumber(ey) +
      '" stroke="' + color + '" stroke-width="' + svgNumber(width) + '" stroke-linecap="round" />',
    '<polygon points="' + svgPoints(polygon) + '" fill="' + color + '" />'
  ].join('')
}

function annotationFragment(annotation, sourceScale) {
  const points = annotation.points
  const color = annotation.color
  if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) return ''
  const width = Math.max(0.01, Number(annotation.width) || 1)
  const strokeWidth = Math.max(width, sourceScale)
  switch (annotation.kind) {
    case 'rect': {
      const box = rectPair(points)
      if (!box) return ''
      // egui rect_stroke(..., CornerRadius::same(2), Inside): the stroke sits inside
      // the rectangle. An SVG stroke is centred, so inset the path by half the stroke.
      const inset = Math.min(strokeWidth / 2, box.width / 2, box.height / 2)
      const x = box.left + inset
      const y = box.top + inset
      const w = Math.max(0, box.width - strokeWidth)
      const h = Math.max(0, box.height - strokeWidth)
      const radius = Math.max(0, Math.min(2 * sourceScale - inset, w / 2, h / 2))
      return '<rect x="' + svgNumber(x) + '" y="' + svgNumber(y) + '" width="' + svgNumber(w) +
        '" height="' + svgNumber(h) + '" rx="' + svgNumber(radius) + '" fill="none" stroke="' + color +
        '" stroke-width="' + svgNumber(strokeWidth) + '" stroke-linejoin="round" />'
    }
    case 'ellipse': {
      const box = rectPair(points)
      if (!box) return ''
      return '<ellipse cx="' + svgNumber((box.left + box.right) / 2) + '" cy="' + svgNumber((box.top + box.bottom) / 2) +
        '" rx="' + svgNumber(box.width / 2) + '" ry="' + svgNumber(box.height / 2) + '" fill="none" stroke="' +
        color + '" stroke-width="' + svgNumber(strokeWidth) + '" />'
    }
    case 'arrow':
      return arrowFragment(points, strokeWidth, color, sourceScale)
    case 'line': {
      if (points.length < 2) return ''
      return '<line x1="' + svgNumber(points[0][0]) + '" y1="' + svgNumber(points[0][1]) + '" x2="' +
        svgNumber(points[1][0]) + '" y2="' + svgNumber(points[1][1]) + '" stroke="' + color +
        '" stroke-width="' + svgNumber(strokeWidth) + '" stroke-linecap="round" />'
    }
    case 'pen': {
      if (!points.length) return ''
      if (points.length === 1) {
        return '<circle cx="' + svgNumber(points[0][0]) + '" cy="' + svgNumber(points[0][1]) +
          '" r="' + svgNumber(strokeWidth / 2) + '" fill="' + color + '" />'
      }
      return '<polyline points="' + svgPoints(points) + '" fill="none" stroke="' + color + '" stroke-width="' +
        svgNumber(strokeWidth) + '" stroke-linecap="round" stroke-linejoin="round" />'
    }
    case 'highlight': {
      const box = rectPair(points)
      if (!box) return ''
      const radius = Math.min(2 * sourceScale, box.width / 2, box.height / 2)
      return '<rect x="' + svgNumber(box.left) + '" y="' + svgNumber(box.top) + '" width="' +
        svgNumber(box.width) + '" height="' + svgNumber(box.height) + '" rx="' + svgNumber(radius) +
        '" fill="' + color + '" fill-opacity="' + HIGHLIGHT_ALPHA + '" />'
    }
    case 'text': {
      if (!points.length) return ''
      const text = typeof annotation.text === 'string' ? annotation.text : ''
      if (!text) return ''
      const fontSize = Math.max(width, 12 * sourceScale)
      const step = fontSize * TEXT_LINE_HEIGHT_RATIO
      return textLinesOf(text).map((line, index) => {
        if (!line) return ''
        return '<text x="' + svgNumber(points[0][0]) + '" y="' + svgNumber(points[0][1] + index * step) +
          '" font-size="' + svgNumber(fontSize) + '" font-family="' + TEXT_FONT_FAMILY +
          '" fill="' + color + '" dominant-baseline="hanging" xml:space="preserve">' + escapeXmlText(line) + '</text>'
      }).join('')
    }
    default:
      return ''
  }
}

// The SVG overlay for one planned export: viewport == the output PNG size, so anything
// outside the selection is clipped exactly like the WebView export canvas clips it.
function buildCaptureCanvasOverlaySvg(plan) {
  if (!plan || !(plan.width > 0) || !(plan.height > 0)) return ''
  const shapes = plan.annotations.map((annotation) => annotationFragment(annotation, plan.sourceScale))
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + plan.width + '" height="' + plan.height +
      '" viewBox="0 0 ' + plan.width + ' ' + plan.height + '">',
    shapes.join(''),
    '</svg>'
  ].join('')
}

// Compose the native-canvas export: extract the selection crop from the screenshot and
// draw every annotation on top in source pixels. Resolves `{ bytes, width, height, crop,
// annotationCount }`; the PNG has exactly the WebView export dimensions.
async function composeCaptureCanvasExport(imageBuffer, options = {}) {
  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    const error = new Error('capture screenshot buffer is empty')
    error.code = 'empty'
    throw error
  }
  const sharpImpl = typeof options.sharp === 'function' ? options.sharp : require('sharp')
  let metadata
  try {
    metadata = await sharpImpl(imageBuffer, { limitInputPixels: MAX_INPUT_PIXELS }).metadata()
  } catch (error) {
    const wrapped = new Error('capture screenshot could not be decoded: ' + (error?.message || error))
    wrapped.code = 'decode-failed'
    throw wrapped
  }
  const plan = planCaptureCanvasExport({
    ...options,
    imageWidth: metadata?.width,
    imageHeight: metadata?.height
  })
  if (!plan) {
    const error = new Error('capture canvas export has no valid selection')
    error.code = 'invalid-selection'
    throw error
  }
  let pipeline = sharpImpl(imageBuffer, { limitInputPixels: MAX_INPUT_PIXELS }).extract({
    left: plan.crop.left,
    top: plan.crop.top,
    width: plan.width,
    height: plan.height
  })
  if (plan.annotations.length) {
    const svg = buildCaptureCanvasOverlaySvg(plan)
    pipeline = pipeline.composite([{ input: Buffer.from(svg) }])
  }
  const bytes = await pipeline.png().toBuffer()
  return {
    bytes,
    width: plan.width,
    height: plan.height,
    crop: plan.crop,
    annotationCount: plan.annotations.length
  }
}

module.exports = {
  MAX_COMPOSE_PIXELS,
  HIGHLIGHT_ALPHA,
  captureSourcePixelRect,
  planCaptureCanvasExport,
  buildCaptureCanvasOverlaySvg,
  composeCaptureCanvasExport
}
