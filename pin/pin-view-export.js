'use strict'

// U02 / DEV-02 (docs/plans/2026-11-28-review-optimization-follow-up-tasks.md):
// offscreen "export the current view" for a pinned image.
//
// The old path injected a hide-the-chrome style sheet into the live pin window and then
// asked the main process to capturePage() it. That round trip is the source of two
// observable defects: transient controls could be painted into the shot when the
// prepare step failed, and the style/restore pair could make the on-screen pin flicker.
//
// The replacement is a pure plan + a small painter:
//   * the RENDERER measures the live view and draws the same picture into an offscreen
//     2D canvas (this file), never touching the visible page;
//   * the MAIN process receives the bounded PNG, previews it, and saves exactly those
//     bytes (see main/domains/pin/index.js::exportPinView).
//
// Coordinate model
// ----------------
//   * `viewport`  - the window content box in CSS px (`innerWidth/innerHeight`) plus
//                   `devicePixelRatio`. The export is that box at physical pixels, which
//                   is what capturePage used to return.
//   * the picture - pin.css lays the image out at `width:100%; height:auto` inside
//                   #rotor. #rotor is the whole window for 0/180 degrees; for 90/270 it
//                   is the centred, axis-swapped frame described by ROTATED_ROTOR.
//   * rotation    - a CSS transform about #rotor's centre (which is the window centre).
//                   The plan keeps the pre-transform rectangle and the angle instead of
//                   re-deriving corners, so the painter and the tests matrix-transform
//                   the same numbers the browser does.
//   * long capture- body.long-capture scrolls; the visible strip is the scroll offset,
//                   so the picture is drawn at -scrollTop and the canvas clips it.
//   * OCR overlay - #pinOcrOverlay is `position:absolute; inset:0` inside #rotor and its
//                   blocks are laid out in the surface's display pixels. The plan
//                   reproduces the block rectangles (geometry parity with the live DOM)
//                   and the painter draws rounded-ish text chips. Text ANTIALIASING and
//                   per-glyph hinting differ from DOM text rendering by nature; that
//                   difference is documented and excluded from "pixel parity".
//
// Everything here is UMD: the pin window loads it as a classic script, node:test can
// require() it, and the main process never needs it (it only validates the PNG).
// No DOM/Electron globals are touched at require time.

;(function exposePinViewExport(root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  else if (root) root.pinViewExport = api
})(typeof globalThis === 'object' ? globalThis : typeof window === 'object' ? window : this, () => {
  // Bounded output. MAX_EXPORT_PIXELS is deliberately a little below 32 Mpx: a canvas
  // costs 4 bytes per pixel and 32 Mpx would already be a 128 MiB backing store. 24 Mpx
  // still covers a 4K pin at 200% on a 55%-of-work-area window.
  const MAX_EXPORT_DIMENSION = 16384
  const MAX_EXPORT_PIXELS = 24000000
  const MAX_EXPORT_PNG_BYTES = 32 * 1024 * 1024
  const MAX_OCR_BLOCKS = 200
  const MAX_OCR_TEXT_LENGTH = 512
  // P2-04: the measured overlay layout is a bounded copy of the rendered DOM. The glyph
  // budget is the hard cap on how many per-glyph boxes an export may carry, lines per
  // block and blocks are capped by the same limits as the live overlay.
  const MAX_OCR_GLYPHS = 4096
  const MAX_OCR_LINES = 512
  // P2-06: one measured glyph is a whole grapheme cluster. The overlay measurement chunks a
  // pathological cluster at 32 UTF-16 units, so this bound never truncates a real ZWJ emoji
  // (at most 15 units) while arbitrary plan input stays bounded.
  const MAX_OCR_GLYPH_TEXT = 32
  const DEFAULT_OCR_FONT = 'system-ui, sans-serif'
  // What the composition must never contain. The first two are absent by construction
  // (we draw the pinned picture, not the screen); the rest are the transient window
  // chrome that the old capturePage path had to hide with a style sheet.
  const VIEW_EXPORT_EXCLUSIONS = Object.freeze([
    'desktop',
    'other-windows',
    'badges',
    'recognition-status',
    'controls',
    'window-border'
  ])
  const VALID_ROTATIONS = Object.freeze([0, 90, 180, 270])
  // Feature 4: the text-annotation layer is planned with the same picture matrix as the
  // OCR chips. MAX_ANNOTATION_RECTS is the same bounded payload the renderer caps.
  const MAX_ANNOTATION_RECTS = 4000

  function textAnnotationApi() {
    if (typeof require === 'function') {
      try {
        return require('../shared/text-annotation.js')
      } catch {}
    }
    const globalRoot = typeof globalThis === 'object' ? globalThis : (typeof window === 'object' ? window : null)
    return globalRoot && globalRoot.textAnnotation ? globalRoot.textAnnotation : null
  }

  function planAnnotationRects(annotations, pictureRect, viewport, rotation, scale, longCapture) {
    const api = textAnnotationApi()
    if (!api || !Array.isArray(annotations) || !annotations.length) return []
    const marks = annotations
      .filter((mark) => mark && (mark.kind === 'highlight' || mark.kind === 'line'))
      .slice(0, MAX_ANNOTATION_RECTS)
    return api.mapDecorationRects(marks, {
      pictureRect,
      viewport,
      rotation,
      scale,
      clipHeight: longCapture ? viewport.height * scale : 0
    }).slice(0, MAX_ANNOTATION_RECTS)
  }

  function finiteOr(value, fallback) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') return fallback
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : fallback
  }

  function positiveOr(value, fallback) {
    const parsed = finiteOr(value, Number.NaN)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
  }

  function normalizeRotation(value) {
    const raw = finiteOr(value, 0)
    const snapped = ((Math.round(raw / 90) * 90) % 360 + 360) % 360
    return VALID_ROTATIONS.includes(snapped) ? snapped : 0
  }

  function clamp(value, minimum, maximum) {
    return Math.max(minimum, Math.min(maximum, value))
  }

  // Bounded but complete: a hard UTF-16 cut may never split a surrogate pair in half.
  function boundedText(value, limit) {
    if (typeof value !== 'string' || !value) return ''
    if (value.length <= limit) return value
    let end = limit
    const last = value.charCodeAt(end - 1)
    if (last >= 0xd800 && last <= 0xdbff) end -= 1
    return value.slice(0, end)
  }

  function normalizeViewport(value) {
    const source = value && typeof value === 'object' ? value : {}
    return {
      width: Math.max(1, Math.round(positiveOr(source.width, 0))),
      height: Math.max(1, Math.round(positiveOr(source.height, 0))),
      // A sane DPR guard: a bogus 0 would produce a 1 px export, a bogus 16 a 16x one.
      devicePixelRatio: clamp(positiveOr(source.devicePixelRatio, 1), 0.5, 4)
    }
  }

  // P2-02: the picture's ACTUALLY visible rectangle in window CSS px, as measured from the
  // live surface (getBoundingClientRect). For a long capture its negative top is the real
  // scroll offset: pin.css scrolls BODY, so document.scrollingElement (the HTML element)
  // never moves and must not be consulted.
  function normalizeVisibleRect(value) {
    if (!value || typeof value !== 'object') return null
    const rect = {
      x: finiteOr(value.x, Number.NaN),
      y: finiteOr(value.y, Number.NaN),
      width: finiteOr(value.width, Number.NaN),
      height: finiteOr(value.height, Number.NaN)
    }
    if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) return null
    if (!(rect.width > 0) || !(rect.height > 0)) return null
    return rect
  }

  // The pinned picture's intrinsic size. The painter receives the live element; only its
  // natural width/height matter to the plan.
  function normalizeSurface(value) {
    const source = value && typeof value === 'object' ? value : {}
    return {
      width: Math.max(0, Math.round(finiteOr(source.width ?? source.naturalWidth, 0))),
      height: Math.max(0, Math.round(finiteOr(source.height ?? source.naturalHeight, 0)))
    }
  }

  // Visible OCR/translation blocks, exactly the set renderRecognition() shows: the
  // translated result while translating, the source text when "show source" is on. `layout`
  // is the optional measurement of the rendered overlay (see planOcrBlocks).
  function resolveVisibleOcr(input) {
    const source = input && typeof input === 'object' ? input : {}
    const blocks = Array.isArray(source.blocks) ? source.blocks : []
    return {
      visible: source.visible === true && blocks.length > 0,
      translated: source.translated === true,
      imageWidth: positiveOr(source.imageWidth, 0),
      imageHeight: positiveOr(source.imageHeight, 0),
      blocks,
      layout: Array.isArray(source.layout) ? source.layout : []
    }
  }

  function mapOcrBlockPoints(block, scaleX, scaleY) {
    if (!Array.isArray(block?.box_points) || block.box_points.length < 4) return null
    const points = []
    for (const point of block.box_points) {
      const x = finiteOr(point?.x, Number.NaN) * scaleX
      const y = finiteOr(point?.y, Number.NaN) * scaleY
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null
      points.push({ x, y })
    }
    const edgeX = points[1].x - points[0].x
    const edgeY = points[1].y - points[0].y
    const blockWidth = Math.hypot(edgeX, edgeY)
    const blockHeight = Math.hypot(points[3].x - points[0].x, points[3].y - points[0].y)
    if (blockWidth < 2 || blockHeight < 2) return null
    return {
      centerX: points.reduce((sum, point) => sum + point.x, 0) / points.length,
      centerY: points.reduce((sum, point) => sum + point.y, 0) / points.length,
      width: blockWidth,
      height: blockHeight,
      angle: Math.abs(Math.atan2(edgeY, edgeX) * 180 / Math.PI) < 3 ? 0 : Math.atan2(edgeY, edgeX) * 180 / Math.PI,
      vertical: blockHeight > blockWidth * 1.5
    }
  }

  function rotatePoint(point, center, angleDegrees) {
    if (!angleDegrees) return { x: point.x, y: point.y }
    const radians = angleDegrees * Math.PI / 180
    const cos = Math.cos(radians)
    const sin = Math.sin(radians)
    const dx = point.x - center.x
    const dy = point.y - center.y
    return { x: center.x + dx * cos - dy * sin, y: center.y + dx * sin + dy * cos }
  }

  // Source pixels -> plan output pixels for the actual drawImage call, INCLUDING the
  // long-capture scroll offset (the picture is painted at -scrollTop and clipped).
  // P2-02: when the caller measured the surface's live rectangle, that rectangle is the
  // single source of truth for the long-capture strip (its top is the real scroll offset
  // and its width excludes the body scrollbar); scrollTop stays the deterministic fallback
  // for plan-only callers (tests, a host without getBoundingClientRect).
  function resolvePictureRect(viewport, surface, rotation, longCapture, scrollTop, visibleRect) {
    const displayWidth = viewport.width
    if (longCapture) {
      const width = visibleRect ? visibleRect.width : displayWidth
      const displayHeight = width * surface.height / surface.width
      return {
        x: visibleRect ? visibleRect.x : 0,
        y: visibleRect ? visibleRect.y : -scrollTop,
        width,
        height: displayHeight
      }
    }
    const displayHeight = displayWidth * surface.height / surface.width
    if (rotation === 90 || rotation === 270) {
      // pin.css: body:not(.long-capture)[data-rotation="90"] #rotor is a centred frame with
      // width:100vh, height:100vw. The picture is `width:100%;height:auto` inside it, so it
      // is as wide as the frame's PRE-transform width (the window height).
      const rotorWidth = viewport.height
      const rotorHeight = viewport.width
      return {
        x: (viewport.width - rotorWidth) / 2,
        y: (viewport.height - rotorHeight) / 2,
        width: rotorWidth,
        height: rotorWidth * surface.height / surface.width
      }
    }
    // 0/180: #rotor covers the window; the picture spans the content width.
    return { x: 0, y: 0, width: displayWidth, height: displayHeight }
  }

  // P2-04: map ONE measured overlay block onto the export. The entry was measured from the
  // rendered overlay DOM (`shared/ocr-text-overlay.js::measureLayout`): chip centre/size in
  // surface-local CSS px plus per-glyph boxes relative to the chip centre. Nothing is
  // re-derived from the OCR box points here, so wrapped translations and vertical-rl
  // columns keep the browser's own wrap points and reading direction.
  function mapMeasuredOcrBlock(entry, block, pictureRect, viewport, rotation, scale, longCapture, glyphBudget, translated) {
    const width = positiveOr(entry.width, 0)
    const height = positiveOr(entry.height, 0)
    const fontSize = positiveOr(entry.fontSize, 0)
    const centerX = finiteOr(entry.centerX, Number.NaN)
    const centerY = finiteOr(entry.centerY, Number.NaN)
    if (!width || !height || !fontSize || !Number.isFinite(centerX) || !Number.isFinite(centerY)) return null
    const lines = []
    let glyphCount = 0
    for (const line of Array.isArray(entry.lines) ? entry.lines : []) {
      if (lines.length >= MAX_OCR_LINES || glyphCount >= glyphBudget) break
      if (!line || typeof line !== 'object') continue
      const glyphs = []
      for (const glyph of Array.isArray(line.glyphs) ? line.glyphs : []) {
        if (glyphCount >= glyphBudget) break
        // P2-06: a ZWJ emoji is a 5+ UTF-16-unit grapheme; a 4-unit slice cut it in half.
        const text = boundedText(glyph?.text, MAX_OCR_GLYPH_TEXT)
        const x = finiteOr(glyph?.x, Number.NaN)
        const y = finiteOr(glyph?.y, Number.NaN)
        if (!text || !Number.isFinite(x) || !Number.isFinite(y)) continue
        glyphs.push({
          text,
          x: x * scale,
          y: y * scale,
          width: positiveOr(glyph.width, 0) * scale,
          height: positiveOr(glyph.height, 0) * scale,
          // P2-02 re-review: the browser sets characters of horizontal-only scripts sideways in
          // vertical-rl; the measured painter must preserve that per-grapheme orientation.
          // Missing (older/legacy measurement) stays upright, the pre-fix behaviour.
          sideways: glyph?.sideways === true,
          // P2-04: transformed-upright (UAX #50 Tu) punctuation carries the Unicode vertical
          // presentation form the browser's `vert` substitution renders. Missing/legacy
          // measurements paint the base glyph (the pre-fix behaviour, the box geometry stands).
          verticalForm: boundedText(glyph?.verticalForm, MAX_OCR_GLYPH_TEXT)
        })
        glyphCount += 1
      }
      const lineText = typeof line.text === 'string'
        ? boundedText(line.text, MAX_OCR_TEXT_LENGTH)
        : boundedText(glyphs.map((glyph) => glyph.text).join(''), MAX_OCR_TEXT_LENGTH)
      if (!lineText && glyphs.length === 0) continue
      lines.push({
        text: lineText,
        x: finiteOr(line.x, 0) * scale,
        y: finiteOr(line.y, 0) * scale,
        width: positiveOr(line.width, 0) * scale,
        height: positiveOr(line.height, 0) * scale,
        glyphs
      })
    }
    // A structurally valid measurement with no visible glyphs is still authoritative: the
    // live chip's overflow clipped every glyph away, so the export must paint the chip and
    // no text (the legacy centred-line fallback would invent pixels the user cannot see).
    // Only malformed measurements fall back to the box-point geometry.
    // Pre-transform chip centre in the picture's pre-transform frame, then the same rotation
    // the whole picture gets; chip-local glyph boxes stay in the chip frame.
    const pre = { x: pictureRect.x + centerX, y: pictureRect.y + centerY }
    const placed = rotatePoint(pre, { x: viewport.width / 2, y: viewport.height / 2 }, rotation)
    const outCenter = { x: placed.x * scale, y: placed.y * scale }
    const outWidth = width * scale
    const outHeight = height * scale
    if (longCapture && (outCenter.y + outHeight / 2 < 0 || outCenter.y - outHeight / 2 > viewport.height * scale)) return null
    return {
      block: {
        text: typeof block?.text === 'string' ? block.text.slice(0, MAX_OCR_TEXT_LENGTH) : '',
        centerX: outCenter.x,
        centerY: outCenter.y,
        width: outWidth,
        height: outHeight,
        angle: finiteOr(entry.angle, 0) + rotation,
        rotated: rotation !== 0,
        vertical: entry.vertical === true,
        translated: translated === true,
        fontSize: fontSize * scale,
        fontFamily: typeof entry.fontFamily === 'string' && entry.fontFamily
          ? entry.fontFamily.slice(0, 128)
          : DEFAULT_OCR_FONT,
        measured: true,
        lines
      },
      glyphCount
    }
  }

  function planOcrBlocks(ocr, surface, pictureRect, viewport, rotation, scale, longCapture) {
    const blocks = []
    if (!ocr.visible) return blocks
    const imageWidth = positiveOr(ocr.imageWidth, surface.width)
    const imageHeight = positiveOr(ocr.imageHeight, surface.height)
    if (!imageWidth || !imageHeight) return blocks
    // renderBlocks() maps OCR image pixels onto the surface's DISPLAY size.
    const scaleX = pictureRect.width / imageWidth
    const scaleY = pictureRect.height / imageHeight
    const center = { x: viewport.width / 2, y: viewport.height / 2 }
    // P2-04: the renderer hands over the layout measured from the rendered overlay. The
    // block indexes are positions in the same `textBlocks` array the plan iterates, so a
    // filtered/hidden block simply falls back to the deterministic box-point geometry.
    const measuredByIndex = new Map()
    for (const entry of Array.isArray(ocr.layout) ? ocr.layout : []) {
      const index = Number(entry?.blockIndex)
      if (!Number.isInteger(index) || index < 0 || measuredByIndex.has(index)) continue
      measuredByIndex.set(index, entry)
    }
    let glyphBudget = MAX_OCR_GLYPHS
    for (let blockIndex = 0; blockIndex < ocr.blocks.length; blockIndex += 1) {
      if (blocks.length >= MAX_OCR_BLOCKS) break
      const block = ocr.blocks[blockIndex]
      if (block?.imageOnly) continue
      if (typeof block?.text !== 'string' || !block.text) continue
      if (Number(block.text_score) < 0) continue
      const translated = typeof block.overlayTranslated === 'boolean' ? block.overlayTranslated : ocr.translated === true
      if (glyphBudget > 0) {
        const measured = measuredByIndex.get(blockIndex)
        const mapped = measured
          ? mapMeasuredOcrBlock(measured, block, pictureRect, viewport, rotation, scale, longCapture, glyphBudget, translated)
          : null
        if (mapped) {
          glyphBudget -= mapped.glyphCount
          blocks.push(mapped.block)
          continue
        }
      }
      const geometry = mapOcrBlockPoints(block, scaleX, scaleY)
      if (!geometry) continue
      // Pre-transform position inside #rotor, which starts at the picture's pre-transform
      // origin (pictureRect is that origin for every rotation case).
      const pre = {
        x: pictureRect.x + geometry.centerX,
        y: pictureRect.y + geometry.centerY
      }
      const placed = rotatePoint(pre, center, rotation)
      // `pre` is already a viewport coordinate: for a long capture pictureRect.y carries the
      // negative scroll offset, so no second subtraction happens here.
      const outCenter = { x: placed.x * scale, y: placed.y * scale }
      const width = geometry.width * scale
      const height = geometry.height * scale
      // Long captures scroll: a block entirely outside the visible strip is not exported.
      if (longCapture && (outCenter.y + height / 2 < 0 || outCenter.y - height / 2 > viewport.height * scale)) continue
      const fontSize = Math.max(9, Math.min(36, (geometry.vertical ? geometry.width : geometry.height) * 0.72)) * scale
      blocks.push({
        text: block.text.slice(0, MAX_OCR_TEXT_LENGTH),
        centerX: outCenter.x,
        centerY: outCenter.y,
        width,
        height,
        angle: geometry.angle + rotation,
        rotated: rotation !== 0,
        vertical: geometry.vertical,
        translated,
        fontSize
      })
    }
    return blocks
  }

  // The one function the renderer calls to decide what to paint. Returns a serialisable
  // plan (also used verbatim by the tests) or a bounded failure code:
  //   empty-image    - the pin has no decoded pixels yet
  //   too-large      - the physical view exceeds MAX_EXPORT_PIXELS / MAX_EXPORT_DIMENSION
  function planViewExport(input = {}) {
    const source = input && typeof input === 'object' ? input : {}
    const viewport = normalizeViewport(source.viewport)
    const surface = normalizeSurface(source.surface)
    const rotation = normalizeRotation(source.rotation)
    const full = source.full === true
    const longCapture = !full && source.longCapture === true
    const ocr = resolveVisibleOcr(source.ocr)
    if (!surface.width || !surface.height) return { ok: false, code: 'empty-image' }
    const sideways = rotation === 90 || rotation === 270
    const naturalWidth = sideways ? surface.height : surface.width
    const naturalHeight = sideways ? surface.width : surface.height
    const scale = full ? naturalWidth / positiveOr(source.viewport?.width, naturalWidth) : viewport.devicePixelRatio
    if (full) {
      viewport.width = naturalWidth / scale
      viewport.height = naturalHeight / scale
    }
    const width = full ? naturalWidth : Math.max(1, Math.round(viewport.width * scale))
    const height = full ? naturalHeight : Math.max(1, Math.round(viewport.height * scale))
    if (width > MAX_EXPORT_DIMENSION || height > MAX_EXPORT_DIMENSION) {
      return { ok: false, code: 'too-large', width, height }
    }
    if (width * height > MAX_EXPORT_PIXELS) return { ok: false, code: 'too-large', width, height }
    // P2-02: a measured visible rectangle wins for a long capture; the explicit offset is
    // the deterministic fallback for plan-only callers. Rotation/zoom semantics are
    // untouched: the CSS-managed frame still supplies the non-scrolling geometry.
    const visibleRect = normalizeVisibleRect(source.visibleRect)
    const effectiveRect = longCapture ? visibleRect : null
    const scrollTop = longCapture
      ? (effectiveRect ? Math.max(0, -effectiveRect.y) : Math.max(0, finiteOr(source.scrollTop, 0)))
      : 0
    const pictureRect = resolvePictureRect(viewport, surface, rotation, longCapture, scrollTop, effectiveRect)
    const center = { x: viewport.width / 2, y: viewport.height / 2 }
    const picture = {
      // Whole intrinsic picture: the rotation transform below supplies orientation.
      source: { x: 0, y: 0, width: surface.width, height: surface.height },
      dest: {
        x: pictureRect.x * scale,
        y: pictureRect.y * scale,
        width: pictureRect.width * scale,
        height: pictureRect.height * scale
      },
      rotation,
      center: { x: center.x * scale, y: center.y * scale }
    }
    const ocrBlocks = planOcrBlocks(ocr, surface, pictureRect, viewport, rotation, scale, longCapture)
    const annotationRects = planAnnotationRects(source.annotations, pictureRect, viewport, rotation, scale, longCapture)
    return {
      ok: true,
      width,
      height,
      scale,
      rotation,
      quarterTurn: rotation === 90 || rotation === 270,
      longCapture,
      scrollTop,
      visibleRect,
      picture,
      ocrBlocks,
      annotationRects,
      ocrOverlay: ocrBlocks.length > 0,
      exclusions: [...VIEW_EXPORT_EXCLUSIONS]
    }
  }

  // Paints a plan into an offscreen 2D context. `sources.picture` is the live
  // Image/Canvas element (or any CanvasImageSource). Only the plan decides geometry.
  function drawViewExport(context, plan, sources = {}) {
    if (!context || !plan || plan.ok !== true) return false
    const picture = sources.picture
    if (!picture) return false
    context.save()
    if (plan.picture.rotation) {
      const center = plan.picture.center
      context.translate(center.x, center.y)
      context.rotate(plan.picture.rotation * Math.PI / 180)
      context.translate(-center.x, -center.y)
    }
    context.imageSmoothingEnabled = true
    const source = plan.picture.source
    const dest = plan.picture.dest
    context.drawImage(picture, source.x, source.y, source.width, source.height,
      dest.x, dest.y, dest.width, dest.height)
    context.restore()
    // Feature 4: wash BELOW the text chips, lines ABOVE them - the same z-order the live
    // pin uses (#pinTextAnnotationWash / #pinTextAnnotationLines).
    for (const mark of plan.annotationRects || []) {
      if (mark.kind !== 'highlight') continue
      context.save()
      context.globalAlpha = Math.max(0, Math.min(1, Number(mark.opacity) || 0.35))
      context.fillStyle = mark.color
      context.fillRect(mark.rect.x, mark.rect.y, mark.rect.width, mark.rect.height)
      context.restore()
    }
    for (const block of plan.ocrBlocks) drawOcrBlock(context, block)
    for (const mark of plan.annotationRects || []) {
      if (mark.kind !== 'line') continue
      context.save()
      context.globalAlpha = 1
      context.fillStyle = mark.color
      context.fillRect(mark.rect.x, mark.rect.y, mark.rect.width, mark.rect.height)
      context.restore()
    }
    return true
  }

  // P2-02: in a vertical-rl column Chromium cannot join a ZWJ emoji sequence vertically, so it
  // lays the sequence out UPRIGHT but stacked (its measured advance is ~2-3 em). The canvas
  // painter draws one run, which would collapse the stack into a single small glyph. When the
  // measured advance proves the browser split an upright ZWJ sequence into several vertical
  // slots, paint the parts into those same slots in order. Non-ZWJ clusters and every horizontal
  // block keep the single shaped draw.
  function verticalUprightParts(glyph, fontSize) {
    const text = typeof glyph?.text === 'string' ? glyph.text : ''
    if (!text || text.indexOf('\u200d') === -1) return null
    const size = Number(fontSize) > 0 ? Number(fontSize) : 0
    const height = Number(glyph?.height) > 0 ? Number(glyph.height) : 0
    if (!size || !(height > size * 1.5)) return null
    const parts = text.split('\u200d').filter((part) => part.length > 0)
    return parts.length > 1 ? parts : null
  }

  // T-011: a static vertical form that the LIVE font does not contain.
  //
  // The 2026-12-06 T-008 capture study (the authoritative input for T-011; see the T-008
  // report, test/u02-pin-renderer-runtime.test.js and
  // docs/plans/2026-11-28-review-optimization-follow-up-tasks.md) found a font-dependent
  // parity failure that the old had-form/fell-back-on-zero-width check cannot see: MS Gothic's
  // `vert` substitution turns U+3002/U+3001 into gids 21156/21155, but the font's cmap has no
  // U+FE12/U+FE11 entry. Canvas 2D has no vertical layout or OpenType feature switch, so
  // `fillText('\uFE12')` falls through the same font stack to Microsoft YaHei UI: a different
  // outline at a different height (T-008 measured IoU 0.000, centroids 8.07/9.41 CSS px apart
  // at DPR 1.25). The `width > 0` check passed because the fallback font has a positive
  // advance too.
  //
  // The preview cannot be changed, and neither font is re-selected. Instead, for a font
  // and characters whose vertical form placement was verified against the real font file,
  // the painter draws that font's own BASE glyph and puts the glyph's measured ink centre
  // where the `vert` glyph's ink centre sits in the browser's 1em vertical cell. Offsets
  // are in em units, measured from the cell centre (x right, y down), derived from
  // msgothic.ttc (SHA-256 4bde3e63..., glyph bounds + vmtx) and cross-checked against the
  // T-008 DPR-1.25 preview masks: translating the base ink centre to these points gives
  // IoU 0.80 (U+3002) and 0.83 (U+3001), with a residual <= 0.8 CSS px. No rotation or
  // synthetic scale is applied; the outlines are already the font's own base punctuation.
  //
  // Only the pair with real-capture evidence is listed. Every other vertical-form glyph,
  // every other font, and every unverified/inconclusive probe keeps the existing U+FE12
  // painter (the pre-fix behaviour), so this cannot broaden the risk.
  const VERIFIED_VERTICAL_FORM_INK = Object.freeze({
    'ms gothic': Object.freeze({
      '\u3001': Object.freeze({ x: 0.318359375, y: -0.32421875 }),
      '\u3002': Object.freeze({ x: 0.3125, y: -0.31640625 })
    })
  })
  // T-011 review: the shipped pin font is `system-ui, sans-serif`, so the real font is chosen
  // by the platform and cannot be read from the CSS name. These normalized base-glyph
  // fingerprints identify the live font from Canvas TextMetrics instead. Values are font units
  // from msgothic.ttc (UPM 256) projected to TextMetrics signs
  // (left=-xMin, right=xMax, ascent=yMax, descent=-yMin):
  //   U+3002 gid 2059 [25,-22,95,48] -> [-25,95,48,22]
  //   U+3001 gid 2058 [25,-24,93,40] -> [-25,93,40,24]
  //   U+4E2D gid 2928 [32,-21,224,203] -> [-32,224,203,21]
  //   U+3042 gid 2102 [35,-23,237,207] -> [-35,237,207,23]
  // The review's approximate U+4E2D box [0,230,210,0] is not the real glyph and would make
  // every real MS Gothic match fail; the exact font-table projection above is used in
  // production and in the fake context fixtures. U+3042 is the CJK kana sentinel: MS UI
  // Gothic / MS PGothic share MS Gothic's byte-identical punctuation and U+4E2D outlines but
  // their kana box is smaller (0.77-0.87 em wide vs MS Gothic's 0.93 em), so an unverified
  // face cannot get MS Gothic's vertical offsets.
  const VERIFIED_VERTICAL_FORM_FINGERPRINTS = Object.freeze({
    'ms gothic': Object.freeze({
      em: 256,
      lacksStaticVerticalForms: true,
      glyphs: Object.freeze({
        '\u3001': Object.freeze([-25, 93, 40, 24]),
        '\u3002': Object.freeze([-25, 95, 48, 22]),
        '\u4e2d': Object.freeze([-32, 224, 203, 21]),
        '\u3042': Object.freeze([-35, 237, 207, 23])
      })
    })
  })
  const VERTICAL_FORM_FINGERPRINT_SENTINEL = '\u4e2d'
  const VERTICAL_FORM_FINGERPRINT_KANA_SENTINEL = '\u3042'
  // 0.02 em is about 0.57 px at the T-008 28.7 px sample: wide enough for hinting/AA
  // quantization, narrow enough that Microsoft YaHei UI's U+3002/U+3001 boxes (0.03-0.06 em
  // away) and SimSun/Yu Gothic's U+4E2D boxes (>=0.027 em away on at least one side) do not match.
  const VERTICAL_FORM_FINGERPRINT_EPSILON = 0.02
  // CSS generic families do not name the actual font. A generic-first stack is resolved by
  // the platform, so it is identified from its base-glyph fingerprint instead of its CSS name.
  const GENERIC_FONT_FAMILIES = new Set([
    'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
    'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', 'math', 'emoji', 'fangsong'
  ])
  // A family no installed font can match: it falls back exactly like a missing first family
  // in the real stack, which is what makes the metrics comparison below meaningful.
  const MISSING_FONT_PROBE_FAMILY = '__highlighter_missing_vertical_form_font__'
  const FONT_PROBE_EPSILON = 0.01
  // Per-export-context cache of the coverage decision. A WeakMap keeps a reused context's
  // fonts stable and lets tests use independent fake contexts without poisoning each other.
  const verticalFormProbeCache = new WeakMap()

  function parseFontFamilyList(value) {
    const families = []
    if (typeof value !== 'string' || !value) return families
    let current = ''
    let quote = ''
    for (let index = 0; index < value.length && index < 256; index += 1) {
      const character = value[index]
      if (quote) {
        if (character === '\\' && index + 1 < value.length) {
          current += value[index + 1]
          index += 1
        } else if (character === quote) {
          quote = ''
        } else {
          current += character
        }
        continue
      }
      if (character === '"' || character === "'") {
        quote = character
      } else if (character === ',') {
        const family = current.trim()
        if (family) families.push(family)
        current = ''
      } else {
        current += character
      }
    }
    const last = current.trim()
    if (last) families.push(last)
    return families.slice(0, 16)
  }

  function cssFontFamilyStack(families) {
    return families.map((family) => {
      const name = family.trim()
      return GENERIC_FONT_FAMILIES.has(name.toLowerCase())
        ? name
        : `"${name.replace(/["\\]/g, '')}"`
    }).join(', ')
  }

  // TextMetrics relative to the ALPHABETIC baseline: the `middle` baseline is derived from
  // the stack's PRIMARY font, which differs between the with/without-family probes even
  // when both render the same fallback glyph. The alphabetic baseline is font-independent.
  function canvasTextMetricSignature(context, font, text) {
    if (!context || typeof context.measureText !== 'function') return null
    const previousBaseline = context.textBaseline
    context.textBaseline = 'alphabetic'
    context.font = font
    let metrics = null
    try {
      metrics = context.measureText(text)
    } finally {
      context.textBaseline = previousBaseline
    }
    if (!metrics) return null
    const values = [
      metrics.width,
      metrics.actualBoundingBoxLeft,
      metrics.actualBoundingBoxRight,
      metrics.actualBoundingBoxAscent,
      metrics.actualBoundingBoxDescent
    ]
    return values.every((value) => typeof value === 'number' && Number.isFinite(value)) ? values : null
  }

  function sameMetricSignature(a, b) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
      a.every((value, index) => Math.abs(value - b[index]) <= FONT_PROBE_EPSILON)
  }

  function normalizeFamilyName(value) {
    return String(value || '').trim().replace(/^["']|["']$/g, '')
      .replace(/\s+/g, ' ').toLowerCase()
  }

  // A base glyph's TextMetrics box in em units (left/right/ascent/descent). Dividing by the
  // probe px size cancels DPR/font-size scaling; TextMetrics is already relative to the
  // alphabetic baseline, so the result is a font signature independent of the canvas state.
  function normalizedBaseGlyphFingerprint(context, font, text, fontSize) {
    const signature = canvasTextMetricSignature(context, font, text)
    if (!signature || !(fontSize > 0)) return null
    return [
      signature[1] / fontSize,
      signature[2] / fontSize,
      signature[3] / fontSize,
      signature[4] / fontSize
    ]
  }

  // Identify the actual font behind a generic-first stack. Both punctuation glyphs, an
  // unrelated CJK sentinel (U+4E2D) and a kana sentinel (U+3042) must match, so a single
  // coincidental box cannot turn on the fallback and MS UI Gothic / MS PGothic (same CJK
  // punctuation outlines as MS Gothic, different kana) stay on the pre-fix path. The probe
  // uses one stable size (64 px minimum) to keep hinting/quantization small relative to the
  // 0.02 em tolerance; family choice does not depend on font size.
  function identifyVerifiedGenericFormFont(context, fontFamily, fontSize) {
    const probeSize = Math.max(64, Number(fontSize) || 0)
    const font = `${probeSize}px ${fontFamily || DEFAULT_OCR_FONT}`
    for (const [name, verified] of Object.entries(VERIFIED_VERTICAL_FORM_FINGERPRINTS)) {
      if (verified.lacksStaticVerticalForms !== true) continue
      let matches = true
      for (const text of [
        '\u3002', '\u3001', VERTICAL_FORM_FINGERPRINT_SENTINEL,
        VERTICAL_FORM_FINGERPRINT_KANA_SENTINEL
      ]) {
        const expected = verified.glyphs[text]
        const actual = expected
          ? normalizedBaseGlyphFingerprint(context, font, text, probeSize)
          : null
        if (!actual) {
          matches = false
          break
        }
        for (let index = 0; index < actual.length; index += 1) {
          if (Math.abs(actual[index] - expected[index] / verified.em) >
              VERTICAL_FORM_FINGERPRINT_EPSILON) {
            matches = false
            break
          }
        }
        if (!matches) break
      }
      if (matches) return name
    }
    return null
  }

  // Returns the verified ink offset when, and only when, the actual browser evidence proves
  // that the live font draws the base glyph but NOT its static vertical form.
  //   * concrete-first: the live font is the first concrete family whose base-glyph rendering
  //     differs from the same stack without that family. If the form also differs, the font
  //     HAS it and the existing U+FE12 painter is already correct.
  //   * generic-first (the shipped pin font): the platform resolved the family, so both
  //     punctuation glyphs, an unrelated CJK sentinel and a kana sentinel must match a
  //     verified base-glyph fingerprint, and the table must mark that font as lacking the
  //     static forms.
  // Missing/inconclusive metrics, a generic-first stack with no fingerprint match, and an
  // unlisted font all return null (the pre-fix U+FE12 painter).
  function verifiedVerticalFormFallback(context, block, glyph, fontSize) {
    const blockFont = `${fontSize}px ${block.fontFamily || DEFAULT_OCR_FONT}`
    if (!glyph || !glyph.verticalForm || typeof glyph.text !== 'string' || !glyph.text) return null
    let cache = verticalFormProbeCache.get(context)
    if (!cache) {
      cache = new Map()
      verticalFormProbeCache.set(context, cache)
    }
    const key = `${fontSize}\u0000${block.fontFamily}\u0000${glyph.text}\u0000${glyph.verticalForm}`
    if (cache.has(key)) return cache.get(key)
    let fallback = null
    try {
      const families = parseFontFamilyList(block.fontFamily || DEFAULT_OCR_FONT)
      if (families.length && GENERIC_FONT_FAMILIES.has(families[0].toLowerCase())) {
        // T-011 review: the shipped `system-ui, sans-serif` stack has no concrete family to
        // compare, so identify the actual platform font from its base-glyph fingerprint. The
        // font table marks MS Gothic as lacking the static forms; a fingerprint match is the
        // only way a generic-first stack can use the verified placement.
        const probeSize = Math.max(64, Number(fontSize) || 0)
        const fontKey = `font\u0000${probeSize}\u0000${block.fontFamily || DEFAULT_OCR_FONT}`
        let verifiedName = cache.get(fontKey)
        if (verifiedName === undefined) {
          verifiedName = identifyVerifiedGenericFormFont(context, block.fontFamily, fontSize)
          if (cache.size < 64) cache.set(fontKey, verifiedName)
        }
        if (verifiedName) {
          const verifiedOffsets = VERIFIED_VERTICAL_FORM_INK[verifiedName]
          if (verifiedOffsets && Object.hasOwn(verifiedOffsets, glyph.text)) {
            fallback = verifiedOffsets[glyph.text]
          }
        }
      } else {
        for (let index = 0; index < families.length; index += 1) {
          const family = families[index]
          const previous = families.slice(0, index)
          const baseWith = canvasTextMetricSignature(
            context, `${fontSize}px ${cssFontFamilyStack(families.slice(0, index + 1))}`, glyph.text
          )
          const baseWithout = canvasTextMetricSignature(
            context,
            `${fontSize}px ${cssFontFamilyStack(previous.length ? previous : [MISSING_FONT_PROBE_FAMILY])}`,
            glyph.text
          )
          // Equal metrics: this family did not render the base glyph (missing, or no glyph);
          // try the next concrete family. An earlier concrete provider would already have
          // returned here, so the first differing family is the live font.
          if (!baseWith || !baseWithout || sameMetricSignature(baseWith, baseWithout)) continue
          const later = families.slice(index + 1)
          const formWith = canvasTextMetricSignature(
            context, `${fontSize}px ${cssFontFamilyStack([family, ...later])}`, glyph.verticalForm
          )
          const formWithout = canvasTextMetricSignature(
            context,
            `${fontSize}px ${cssFontFamilyStack(later.length ? later : [MISSING_FONT_PROBE_FAMILY])}`,
            glyph.verticalForm
          )
          if (formWith && formWithout && sameMetricSignature(formWith, formWithout)) {
            const verified = VERIFIED_VERTICAL_FORM_INK[normalizeFamilyName(family)]
            if (verified && Object.hasOwn(verified, glyph.text)) fallback = verified[glyph.text]
          }
          break
        }
      }
    } finally {
      // The probe changed `font` and temporarily `textBaseline`; restore the painter state.
      context.font = blockFont
    }
    if (cache.size < 64) cache.set(key, fallback)
    return fallback
  }

  // Draw the base glyph so its measured INK centre lands on the verified vertical-form
  // centre. Using textAlign:left + textBaseline:alphabetic keeps the TextMetrics formula
  // unambiguous, then the painter's centre/middle state is restored for the next glyph.
  function drawVerifiedVerticalFormFallback(context, glyph, fontSize, fallback) {
    const targetX = glyph.x + fallback.x * fontSize
    const targetY = glyph.y + fallback.y * fontSize
    const previousAlign = context.textAlign
    const previousBaseline = context.textBaseline
    context.textAlign = 'left'
    context.textBaseline = 'alphabetic'
    let metrics = null
    if (typeof context.measureText === 'function') metrics = context.measureText(glyph.text)
    const width = Number(metrics?.width)
    const left = Number(metrics?.actualBoundingBoxLeft)
    const right = Number(metrics?.actualBoundingBoxRight)
    const ascent = Number(metrics?.actualBoundingBoxAscent)
    const descent = Number(metrics?.actualBoundingBoxDescent)
    if (width > 0 && [left, right, ascent, descent].every(Number.isFinite)) {
      context.fillText(glyph.text, targetX - (right - left) / 2, targetY - (descent - ascent) / 2)
    } else {
      // A context without ink metrics keeps the deterministic centred base draw.
      context.textAlign = 'center'
      context.textBaseline = 'middle'
      context.fillText(glyph.text, targetX, targetY)
    }
    context.textAlign = previousAlign || 'center'
    context.textBaseline = previousBaseline || 'middle'
  }

  function drawOcrBlock(context, block) {
    const radians = (block.angle || 0) * Math.PI / 180
    context.save()
    context.translate(block.centerX, block.centerY)
    context.rotate(radians)
    const left = -block.width / 2
    const top = -block.height / 2
    // Chip colours mirror pin.css (#e9f3ff/#143658 and the translated rgba white/#101a25).
    context.fillStyle = block.translated ? 'rgba(255,255,255,0.94)' : '#e9f3ff'
    context.fillRect(left, top, block.width, block.height)
    context.beginPath()
    context.rect(left, top, block.width, block.height)
    context.clip()
    context.fillStyle = block.translated ? '#101a25' : '#143658'
    context.textAlign = 'center'
    context.textBaseline = 'middle'
    // P2-04: a measured block is painted exactly where the rendered overlay put every
    // glyph (wrapped lines, vertical-rl columns right-to-left, one font size for the whole
    // block). Nothing is re-wrapped, re-centred or shrunk here. An authoritative
    // measurement with no visible glyphs paints the chip background only.
    if (block.measured === true) {
      const measuredFont = Math.max(1, block.fontSize)
      context.font = `${measuredFont}px ${block.fontFamily || DEFAULT_OCR_FONT}`
      const lines = Array.isArray(block.lines) ? block.lines : []
      if (block.vertical === true) {
        // P2-06: vertical-rl keeps the browser's columns (right to left in plan order) and
        // paints every measured grapheme cluster at its own box, so clusters stay whole.
        // P2-02: a grapheme the browser set sideways (a horizontal-script letter/digit in the
        // vertical column) is painted rotated 90° clockwise around its measured centre, exactly
        // the orientation the live overlay shows; upright scripts keep the plain draw. The
        // measured box is the ROTATED glyph's physical box, so the rotation swaps its axes back
        // and the ink lands on the same pixels as the screen.
        for (const line of lines) {
          if (!Array.isArray(line.glyphs)) continue
          for (const glyph of line.glyphs) {
            if (glyph.sideways === true) {
              // P2-04: a horizontal-script grapheme in a vertical-rl column keeps the browser's
              // SHARED alphabetic baseline. The measured glyph box is the browser's font box
              // (the Range rect spans exactly fontBoundingBoxAscent+Descent across the column), so
              // placing the alphabetic baseline at (ascent-descent)/2 from the box centre in the
              // rotated frame reproduces the browser's baseline for EVERY glyph of the run. The old
              // per-glyph ink centring moved a descender like `g` 6.4 CSS px off that shared line
              // (the review's sideways sample).
              context.save()
              context.translate(glyph.x, glyph.y)
              context.rotate(Math.PI / 2)
              context.textBaseline = 'alphabetic'
              let baselineOffset = 0
              if (typeof context.measureText === 'function') {
                const metrics = context.measureText(glyph.text)
                const ascent = Number(metrics?.fontBoundingBoxAscent)
                const descent = Number(metrics?.fontBoundingBoxDescent)
                if (Number.isFinite(ascent) && Number.isFinite(descent)) baselineOffset = (ascent - descent) / 2
              }
              context.fillText(glyph.text, 0, baselineOffset)
              context.restore()
            } else if (glyph.verticalForm) {
              // T-011: if the live font lacks the static form, the probe returns the verified
              // base-glyph ink placement; otherwise the pre-existing U+FE12 path runs.
              const verifiedFallback = verifiedVerticalFormFallback(context, block, glyph, measuredFont)
              if (verifiedFallback) {
                drawVerifiedVerticalFormFallback(context, glyph, measuredFont, verifiedFallback)
                continue
              }
              // P2-04: transformed-upright punctuation. The browser keeps a Tu character upright
              // but substitutes the font's vertical presentation form (`vert`), which moves the
              // ink inside the em cell (the CJK full stop/comma move to the right, brackets turn).
              // Canvas has no vertical layout, so draw the Unicode vertical form code point and
              // centre that form's ink in the measured em cell: the middle baseline sits at the
              // cell centre and the measured ink offset (descent-ascent)/2 is cancelled. The live
              // overlay keeps the same ink centred in its em box. Legacy measurements without the
              // form keep the base glyph (pre-fix behaviour).
              let form = glyph.verticalForm
              let formOffset = 0
              if (typeof context.measureText === 'function') {
                const metrics = context.measureText(form)
                const width = Number(metrics?.width)
                const ascent = Number(metrics?.actualBoundingBoxAscent)
                const descent = Number(metrics?.actualBoundingBoxDescent)
                // An unavailable form glyph (zero advance) must not replace the readable base
                // character: keep the deterministic pre-fix draw in that case.
                if (!(width > 0)) form = glyph.text
                else if (Number.isFinite(ascent) && Number.isFinite(descent)) formOffset = (ascent - descent) / 2
              }
              context.fillText(form, glyph.x, glyph.y + formOffset)
            } else {
              const parts = verticalUprightParts(glyph, block.fontSize)
              if (parts) {
                const top = glyph.y - glyph.height / 2
                const slot = glyph.height / parts.length
                for (let index = 0; index < parts.length; index += 1) {
                  // Centre each part's INK in its measured slot (the canvas `middle` baseline
                  // anchors the em square, which sits a couple of pixels above the colour-emoji
                  // ink); the browser's vertical fallback centres each stacked glyph in its slot.
                  let partOffset = 0
                  if (typeof context.measureText === 'function') {
                    const metrics = context.measureText(parts[index])
                    const ascent = Number(metrics?.actualBoundingBoxAscent)
                    const descent = Number(metrics?.actualBoundingBoxDescent)
                    if (Number.isFinite(ascent) && Number.isFinite(descent)) partOffset = (descent - ascent) / 2
                  }
                  context.fillText(parts[index], glyph.x, top + slot * (index + 0.5) - partOffset)
                }
              } else {
                context.fillText(glyph.text, glyph.x, glyph.y)
              }
            }
          }
        }
      } else {
        // P2-06: a horizontal line was shaped by the browser as ONE run. One fillText keeps
        // joining scripts (Arabic) and combined glyphs (ZWJ emoji) intact; the per-cluster
        // boxes only supply the line box the run is centred on.
        for (const line of lines) {
          const glyphs = Array.isArray(line.glyphs) ? line.glyphs : []
          const text = boundedText(line.text, MAX_OCR_TEXT_LENGTH) ||
            boundedText(glyphs.map((glyph) => glyph.text).join(''), MAX_OCR_TEXT_LENGTH)
          if (!text) continue
          context.fillText(text, finiteOr(line.x, 0), finiteOr(line.y, 0))
        }
      }
      context.restore()
      return
    }
    // Legacy path for callers without a measured layout: one bounded centred fillText,
    // shrunk to the chip width (deterministic, never larger than the plan).
    let fontSize = Math.max(1, block.fontSize)
    context.font = `${fontSize}px ${DEFAULT_OCR_FONT}`
    const measured = typeof context.measureText === 'function' ? context.measureText(block.text) : null
    const available = Math.max(1, block.width - 4)
    if (measured && measured.width > available && measured.width > 0) {
      fontSize = Math.max(1, Math.floor(fontSize * available / measured.width))
      context.font = `${fontSize}px ${DEFAULT_OCR_FONT}`
    }
    context.fillText(block.text, 0, 0)
    context.restore()
  }

  return {
    MAX_EXPORT_DIMENSION,
    MAX_EXPORT_PIXELS,
    MAX_EXPORT_PNG_BYTES,
    MAX_OCR_BLOCKS,
    MAX_OCR_TEXT_LENGTH,
    MAX_OCR_GLYPHS,
    MAX_OCR_LINES,
    MAX_OCR_GLYPH_TEXT,
    DEFAULT_OCR_FONT,
    VIEW_EXPORT_EXCLUSIONS,
    VALID_ROTATIONS,
    normalizeRotation,
    normalizeViewport,
    normalizeSurface,
    normalizeVisibleRect,
    resolveVisibleOcr,
    resolvePictureRect,
    planViewExport,
    drawViewExport
  }
})
