'use strict'

// Feature 4 (docs/plans/2026-11-29-screenshot-and-pin-feature-spec.md section 4):
// the pin renderer for character-range text annotations.
//
// The model (shared/text-annotation.js) owns ranges, styles, history and
// serialization. This file owns the parts that need a live DOM:
//   * converting the browser's native selection over #pinOcrOverlay into
//     grapheme-aligned block ranges (drag / word / line / Ctrl+A);
//   * measuring the REAL line fragments of a range (DOM Range per grapheme, the
//     same technique shared/ocr-text-overlay.js uses for the export) and drawing
//     them as a wash below the text and lines above it;
//   * the float-style quick bar (8 px from the selection, above by default,
//     flipped below when clipped, compacted when the pin is narrower);
//   * keyboard handling (Shift+arrows, Ctrl+A/C/Z/Shift+Z/Y, Esc precedence) and
//     the 300 ms debounced persistence callback.
//
// UMD: pin.html loads it as a classic script after shared/text-annotation.js
// (globalThis.pinTextAnnotation); node:test requires it directly for the pure
// geometry helpers. Nothing touches the DOM before create() is called.
;(function exposePinTextAnnotation(root, factory) {
  let textAnnotation = null
  if (typeof module === 'object' && module.exports && typeof require === 'function') {
    textAnnotation = require('../shared/text-annotation.js')
  } else if (root) {
    textAnnotation = root.textAnnotation || null
  }
  const api = factory(textAnnotation)
  if (typeof module === 'object' && module.exports) module.exports = api
  else if (root) root.pinTextAnnotation = api
})(typeof globalThis === 'object' ? globalThis : (typeof window === 'object' ? window : null), (textAnnotation) => {
  const UI_LIMITS = Object.freeze({
    quickbarGap: 8,
    quickbarMargin: 4,
    minHitSize: 28,
    focusRing: 2,
    quickbarHeight: 36,
    onChangeDebounceMs: 300,
    lineOffsetPx: 2,
    strikeOffsetRatio: 0.3,
    maxMeasuredBlocks: 500,
    maxMeasuredGraphemes: 4096
  })
  const SELECTION_ANGLE_PATTERN = /rotate\(\s*(-?\d+(?:\.\d+)?)deg\s*\)/

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value)
  }

  function finiteNumber(value, fallback) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : fallback
  }

  function normalizeRect(raw) {
    if (!isPlainObject(raw)) return null
    const x = Number(raw.x)
    const y = Number(raw.y)
    const width = finiteNumber(raw.width, Number.NaN)
    const height = finiteNumber(raw.height, Number.NaN)
    if (![x, y, width, height].every((value) => Number.isFinite(value))) return null
    if (!(width > 0) || !(height > 0)) return null
    return { x, y, width, height }
  }

  function normalizeSize(raw) {
    if (!isPlainObject(raw)) return null
    const width = finiteNumber(raw.width, Number.NaN)
    const height = finiteNumber(raw.height, Number.NaN)
    if (!(width > 0) || !(height > 0)) return null
    return { width, height }
  }

  // ---------------------------------------------------------------------------
  // Pure geometry helpers (node-testable, no DOM).
  // ---------------------------------------------------------------------------

  // Places the quick bar relative to a selection rectangle in viewport CSS px.
  // Preferred position is above the selection with an 8 px gap; when that does
  // not fit it flips below; both axes are clamped inside the pin window. A bar
  // wider than the window reports compact:true so the renderer can hide the
  // secondary actions instead of overflowing the picture.
  function computeQuickbarLayout(input = {}) {
    const source = isPlainObject(input) ? input : {}
    const selection = normalizeRect(source.selectionRect)
    const bar = normalizeSize(source.quickbarSize)
    const bounds = normalizeSize(source.bounds)
    if (!selection || !bar || !bounds) return null
    const gap = finiteNumber(source.gap, UI_LIMITS.quickbarGap)
    const margin = Math.max(0, finiteNumber(source.margin, UI_LIMITS.quickbarMargin))
    const width = bar.width
    const height = bar.height
    const compact = width > bounds.width - margin * 2
    let placement = 'above'
    let y = selection.y - gap - height
    if (y < margin) {
      placement = 'below'
      y = selection.y + selection.height + gap
      if (y + height > bounds.height - margin) {
        placement = 'clamped'
        // A pinned-visible fallback: honour the margin when the window allows it,
        // otherwise keep the bar fully on-screen (a too-short pin cannot fit both).
        y = Math.max(0, Math.min(Math.max(margin, y), Math.max(0, bounds.height - height - margin)))
      }
    }
    let x = selection.x + selection.width / 2 - width / 2
    if (compact) x = margin
    else x = Math.max(margin, Math.min(bounds.width - width - margin, x))
    return { x, y, width, height, placement, compact }
  }

  // Surface-local CSS px -> export output px, using the pinViewExport plan as the
  // single geometry source. Exposed so the view-export wiring can be unit-tested
  // without a DOM.
  function projectExportDecorations(decorations, plan) {
    if (!textAnnotation) return []
    return textAnnotation.mapDecorationsToPlan(decorations, plan)
  }

  function quickbarButtonLabels(translate) {
    const t = typeof translate === 'function' ? translate : (key) => key
    return {
      bar: t('pin.text-annotation.bar'),
      highlight: t('pin.text-annotation.highlight'),
      underline: t('pin.text-annotation.underline'),
      strikethrough: t('pin.text-annotation.strikethrough'),
      lineWidth: t('pin.text-annotation.line-width'),
      clearSelection: t('pin.text-annotation.clear-selection'),
      clearAll: t('pin.text-annotation.clear-all'),
      clearAllTitle: t('pin.text-annotation.clear-all-title', { count: '{count}' })
    }
  }

  // ---------------------------------------------------------------------------
  // DOM measurement helpers (same conventions as shared/ocr-text-overlay.js).
  // ---------------------------------------------------------------------------
  function firstTextNode(element) {
    for (let node = element.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === 3) return node
    }
    return null
  }

  function readAngle(element) {
    const match = SELECTION_ANGLE_PATTERN.exec(element && typeof element.style.transform === 'string' ? element.style.transform : '')
    if (!match) return 0
    const parsed = Number(match[1])
    return Number.isFinite(parsed) ? parsed : 0
  }

  function containerRotation(element) {
    let total = 0
    let node = element
    for (let depth = 0; node && node.nodeType === 1 && depth < 8; depth += 1) {
      const transform = typeof getComputedStyle === 'function' ? getComputedStyle(node).transform : ''
      if (transform && transform !== 'none') {
        const matrix = /^matrix\(([^)]+)\)$/.exec(transform)
        if (matrix) {
          const parts = matrix[1].split(',').map(Number)
          if (Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
            total += Math.atan2(parts[1], parts[0]) * 180 / Math.PI
          }
        }
      }
      node = node.parentElement
    }
    return ((Math.round(total) % 360) + 360) % 360
  }

  function unrotateOffset(x, y, degrees) {
    const normalized = ((degrees % 360) + 360) % 360
    if (normalized === 0) return { x, y }
    if (normalized === 90) return { x: y, y: -x }
    if (normalized === 180) return { x: -x, y: -y }
    if (normalized === 270) return { x: -y, y: x }
    const radians = -normalized * Math.PI / 180
    const cos = Math.cos(radians)
    const sin = Math.sin(radians)
    return { x: x * cos - y * sin, y: x * sin + y * cos }
  }

  function unionClientRects(boxes) {
    if (!boxes || typeof boxes.length !== 'number' || boxes.length === 0) return null
    let left = Infinity
    let top = Infinity
    let right = -Infinity
    let bottom = -Infinity
    for (let index = 0; index < boxes.length; index += 1) {
      const box = boxes[index]
      if (!box) continue
      const boxLeft = Number(box.left)
      const boxTop = Number(box.top)
      const boxRight = Number.isFinite(Number(box.right)) ? Number(box.right) : boxLeft + Number(box.width)
      const boxBottom = Number.isFinite(Number(box.bottom)) ? Number(box.bottom) : boxTop + Number(box.height)
      if (!Number.isFinite(boxLeft) || !Number.isFinite(boxTop) || !Number.isFinite(boxRight) || !Number.isFinite(boxBottom)) continue
      if (!(boxRight > boxLeft) || !(boxBottom > boxTop)) continue
      left = Math.min(left, boxLeft)
      top = Math.min(top, boxTop)
      right = Math.max(right, boxRight)
      bottom = Math.max(bottom, boxBottom)
    }
    if (!(right > left) || !(bottom > top)) return null
    return { left, top, width: right - left, height: bottom - top }
  }

  let metricsCanvas = null
  function fontMetrics(fontSize, fontFamily) {
    try {
      if (!metricsCanvas && typeof document !== 'undefined') {
        metricsCanvas = document.createElement('canvas')
        metricsCanvas.width = 1
        metricsCanvas.height = 1
      }
      if (!metricsCanvas) return null
      const context = metricsCanvas.getContext('2d')
      if (!context) return null
      context.font = `${fontSize}px ${fontFamily || 'system-ui, sans-serif'}`
      const measured = context.measureText('Hg')
      const ascent = Number(measured.fontBoundingBoxAscent)
      const descent = Number(measured.fontBoundingBoxDescent)
      if (Number.isFinite(ascent) && Number.isFinite(descent)) return { ascent, descent }
      const actualAscent = Number(measured.actualBoundingBoxAscent)
      const actualDescent = Number(measured.actualBoundingBoxDescent)
      if (Number.isFinite(actualAscent)) return { ascent: actualAscent, descent: Number.isFinite(actualDescent) ? actualDescent : 0 }
    } catch (_error) {
      return null
    }
    return null
  }

  function hexToRgba(color, alpha) {
    const match = /^#([0-9a-f]{6})$/i.exec(String(color || ''))
    const opacity = Math.max(0, Math.min(1, finiteNumber(alpha, 0.35)))
    if (!match) return `rgba(255,213,79,${opacity})`
    const value = Number.parseInt(match[1], 16)
    return `rgba(${(value >> 16) & 0xff},${(value >> 8) & 0xff},${value & 0xff},${opacity})`
  }

  function groupLineFragments(boxes, options) {
    const vertical = options.vertical === true
    const tolerance = Math.max(1, options.fontSize * 0.45)
    const fragments = []
    const remaining = boxes.slice()
    while (remaining.length) {
      const seed = remaining.shift()
      const group = [seed]
      for (let index = remaining.length - 1; index >= 0; index -= 1) {
        const candidate = remaining[index]
        const sameLine = vertical
          ? Math.abs(candidate.x - seed.x) <= Math.max(tolerance, candidate.width * 0.5)
          : Math.abs(candidate.y - seed.y) <= Math.max(tolerance, candidate.height * 0.5)
        if (sameLine) {
          group.push(candidate)
          remaining.splice(index, 1)
        }
      }
      let minX = Infinity
      let maxX = -Infinity
      let minY = Infinity
      let maxY = -Infinity
      for (const box of group) {
        minX = Math.min(minX, box.x - box.width / 2)
        maxX = Math.max(maxX, box.x + box.width / 2)
        minY = Math.min(minY, box.y - box.height / 2)
        maxY = Math.max(maxY, box.y + box.height / 2)
      }
      if (!(maxX > minX) || !(maxY > minY)) continue
      const rect = { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
      let baseline = rect.y + rect.height * 0.8
      const metrics = options.metrics
      if (metrics && !vertical) {
        const lineBox = Math.max(rect.height, metrics.ascent + metrics.descent)
        baseline = rect.y + (lineBox - (metrics.ascent + metrics.descent)) / 2 + metrics.ascent
      }
      fragments.push({
        rect,
        baseline,
        vertical,
        fontSize: options.fontSize,
        angle: options.angle
      })
    }
    return fragments
  }

  // Measures the REAL line fragments covered by one style segment: every grapheme
  // inside [start, end) is measured with a DOM Range and grouped by the browser's
  // line box, so wrapped translations and vertical-rl columns keep their own lines.
  function measureSegmentFragments(chip, text, segment, context) {
    const textNode = context.textNode
    const range = context.range
    const clusters = context.clusters
    const boxes = []
    let attempts = 0
    for (const cluster of clusters) {
      if (cluster.end <= segment.start || cluster.start >= segment.end) continue
      if (attempts >= context.remaining) break
      attempts += 1
      let measured = context.boxCache.get(cluster.start)
      if (measured === undefined) {
        measured = null
        try {
          range.setStart(textNode, cluster.start)
          range.setEnd(textNode, cluster.end)
          measured = unionClientRects(typeof range.getClientRects === 'function' ? range.getClientRects() : [])
        } catch (_error) {
          measured = null
        }
        context.boxCache.set(cluster.start, measured)
      }
      if (!measured) continue
      const dx = measured.left + measured.width / 2 - context.chipCenterClient.x
      const dy = measured.top + measured.height / 2 - context.chipCenterClient.y
      const local = unrotateOffset(dx, dy, context.rotation)
      const width = context.quarter ? measured.height : measured.width
      const height = context.quarter ? measured.width : measured.height
      // The chip's overflow:hidden clips anything outside its own box.
      const halfWidth = context.chipWidth / 2
      const halfHeight = context.chipHeight / 2
      if (local.x + width / 2 <= -halfWidth || local.x - width / 2 >= halfWidth) continue
      if (local.y + height / 2 <= -halfHeight || local.y - height / 2 >= halfHeight) continue
      boxes.push({
        x: context.chipCenterLocal.x + local.x,
        y: context.chipCenterLocal.y + local.y,
        width,
        height
      })
    }
    context.used += attempts
    return groupLineFragments(boxes, context)
  }

  function buildBlockDecorations(block, chip, ranges, options) {
    const remainingBudget = () => Math.max(0, Number(options.budget && options.budget.remaining) || 0)
    const textNode = firstTextNode(chip)
    if (!textNode || String(textNode.nodeValue || '') !== block.text) return null
    const savedTransform = chip.style.transform
    const angle = readAngle(chip)
    chip.style.transform = 'none'
    try {
      const rotation = containerRotation(chip)
      const chipBox = chip.getBoundingClientRect()
      const computed = typeof getComputedStyle === 'function' ? getComputedStyle(chip) : null
      const fontSize = Math.max(1, parseFloat(computed ? computed.fontSize : '') || 12)
      const fontFamily = computed && computed.fontFamily ? computed.fontFamily : 'system-ui, sans-serif'
      const metrics = fontMetrics(fontSize, fontFamily)
      const overlayOffsetX = finiteNumber(chip.parentElement && chip.parentElement.offsetLeft, 0)
      const overlayOffsetY = finiteNumber(chip.parentElement && chip.parentElement.offsetTop, 0)
      const context = {
        textNode,
        range: typeof document.createRange === 'function' ? document.createRange() : null,
        clusters: textAnnotation.segmentGraphemes(block.text),
        boxCache: new Map(),
        chipCenterClient: {
          x: chipBox.left + chipBox.width / 2,
          y: chipBox.top + chipBox.height / 2
        },
        chipCenterLocal: {
          x: overlayOffsetX + chip.offsetLeft + chip.offsetWidth / 2,
          y: overlayOffsetY + chip.offsetTop + chip.offsetHeight / 2
        },
        chipWidth: chip.offsetWidth,
        chipHeight: chip.offsetHeight,
        rotation,
        quarter: rotation === 90 || rotation === 270,
        vertical: chip.classList.contains('vertical'),
        fontSize,
        metrics,
        angle,
        remaining: remainingBudget(),
        used: 0
      }
      if (!context.range) return null
      const decorations = []
      const viewScale = Math.max(0.1, options.viewScale)
      for (const segment of ranges) {
        const fragments = measureSegmentFragments(chip, block.text, segment, context)
        if (options.budget) options.budget.remaining = Math.max(0, remainingBudget() - context.used)
        context.remaining = remainingBudget()
        context.used = 0
        for (const fragment of fragments) {
          const rect = fragment.rect
          if (segment.highlight) {
            decorations.push({
              blockId: block.id,
              layer: block.layer,
              kind: 'highlight',
              color: segment.highlight,
              opacity: options.highlightOpacity,
              rect: { x: rect.x - 1, y: rect.y, width: rect.width + 2, height: rect.height },
              angle,
              pivot: context.chipCenterLocal
            })
          }
          if (segment.line === 'none') continue
          const thickness = Math.max(1, segment.lineWidth * viewScale)
          const offset = UI_LIMITS.lineOffsetPx * viewScale
          if (fragment.vertical) {
            const x = segment.line === 'underline'
              ? rect.x + rect.width + offset
              : rect.x + rect.width / 2 - thickness / 2
            decorations.push({
              blockId: block.id,
              layer: block.layer,
              kind: 'line',
              color: textAnnotation.LIMITS.lineColor,
              width: segment.lineWidth,
              rect: { x, y: rect.y, width: thickness, height: rect.height },
              angle,
              pivot: context.chipCenterLocal
            })
            continue
          }
          const y = segment.line === 'underline'
            ? fragment.baseline + offset
            : fragment.baseline - fontSize * UI_LIMITS.strikeOffsetRatio - thickness / 2
          decorations.push({
            blockId: block.id,
            layer: block.layer,
            kind: 'line',
            color: textAnnotation.LIMITS.lineColor,
            width: segment.lineWidth,
            rect: { x: rect.x, y, width: rect.width, height: thickness },
            angle,
            pivot: context.chipCenterLocal
          })
        }
      }
      return decorations
    } finally {
      chip.style.transform = savedTransform
    }
  }

  // ---------------------------------------------------------------------------
  // Controller factory.
  // ---------------------------------------------------------------------------
  function create(options = {}) {
    if (!textAnnotation) throw new Error('pinTextAnnotation requires shared/text-annotation.js')
    const settings = isPlainObject(options) ? options : {}
    const overlay = settings.ocrOverlay
    if (!overlay || typeof overlay.appendChild !== 'function') throw new TypeError('pinTextAnnotation requires the OCR overlay element')
    const rotor = settings.rotor || overlay.parentElement || document.body
    const documentRef = overlay.ownerDocument || document
    const translate = typeof settings.t === 'function' ? settings.t : (key, params) => {
      const globalT = documentRef.defaultView && typeof documentRef.defaultView.t === 'function' ? documentRef.defaultView.t : null
      return globalT ? globalT(key, params) : key
    }

    const washLayer = documentRef.createElement('div')
    washLayer.id = 'pinTextAnnotationWash'
    washLayer.className = 'pt-annotation-layer'
    const lineLayer = documentRef.createElement('div')
    lineLayer.id = 'pinTextAnnotationLines'
    lineLayer.className = 'pt-annotation-layer'
    rotor.insertBefore(washLayer, overlay)
    if (overlay.nextSibling) rotor.insertBefore(lineLayer, overlay.nextSibling)
    else rotor.appendChild(lineLayer)

    const quickbar = documentRef.createElement('div')
    quickbar.id = 'pinTextAnnotationBar'
    quickbar.setAttribute('role', 'toolbar')
    quickbar.hidden = true
    documentRef.body.appendChild(quickbar)

    const stateBox = {
      enabled: false,
      recognition: null,
      translated: false,
      showSource: false,
      displayedLayer: 'source',
      imageDigest: '',
      imageVersion: '',
      state: null,
      pendingRaw: null,
      needsRelocation: [],
      rendered: new Map(),
      decorations: [],
      lastLayout: null,
      changeTimer: 0,
      quickbarFrame: 0,
      sourceBlocks: [],
      translationBlocks: []
    }

    function modelState() {
      return stateBox.state
    }

    function blockIndexMap() {
      const map = new Map()
      for (let index = 0; index < overlay.children.length; index += 1) {
        const element = overlay.children[index]
        const blockIndex = Number(element.dataset ? element.dataset.blockIndex : Number.NaN)
        if (Number.isInteger(blockIndex)) map.set(blockIndex, element)
      }
      return map
    }

    function syncMarksClass() {
      const body = documentRef.body
      if (!body) return
      body.classList.toggle('pin-text-annotation-has-marks', !!stateBox.state && stateBox.state.ranges.length > 0)
      body.classList.toggle('pin-text-annotation-active', stateBox.enabled)
    }

    function clearRendered() {
      for (const entry of stateBox.rendered.values()) removeEntryNodes(entry)
      stateBox.rendered.clear()
      washLayer.replaceChildren ? washLayer.replaceChildren() : (washLayer.textContent = '')
      lineLayer.replaceChildren ? lineLayer.replaceChildren() : (lineLayer.textContent = '')
      stateBox.decorations = []
    }

    function removeEntryNodes(entry) {
      for (const node of entry?.nodes || []) {
        if (node && node.parentNode) node.parentNode.removeChild(node)
      }
    }

    function decorateNode(decoration) {
      const node = documentRef.createElement('div')
      node.className = decoration.kind === 'highlight' ? 'pt-annotation-wash' : 'pt-annotation-line'
      const rect = decoration.rect
      node.style.left = `${rect.x}px`
      node.style.top = `${rect.y}px`
      node.style.width = `${rect.width}px`
      node.style.height = `${rect.height}px`
      node.style.backgroundColor = decoration.kind === 'highlight'
        ? hexToRgba(decoration.color, decoration.opacity)
        : decoration.color
      if (decoration.angle) {
        node.style.transform = `rotate(${decoration.angle}deg)`
        node.style.transformOrigin = `${decoration.pivot.x - rect.x}px ${decoration.pivot.y - rect.y}px`
      }
      node.dataset.blockId = decoration.blockId
      node.dataset.kind = decoration.kind
      return node
    }

    function render(force = false) {
      if (!stateBox.state || !stateBox.recognition) {
        clearRendered()
        syncMarksClass()
        return
      }
      const height = finiteNumber(overlay.offsetHeight, 0) || finiteNumber(rotor.offsetHeight, 0) || 0
      washLayer.style.height = `${height}px`
      lineLayer.style.height = `${height}px`
      const rotation = containerRotation(overlay)
      const width = finiteNumber(overlay.offsetWidth, 0) || finiteNumber(rotor.offsetWidth, 0) || 0
      const geometryKey = `${width}x${height}@${rotation}`
      const viewScale = Math.max(0.1, finiteNumber(typeof settings.getViewScale === 'function' ? settings.getViewScale() : 1, 1))
      const chips = blockIndexMap()
      const rendered = new Map()
      let graphemeBudget = UI_LIMITS.maxMeasuredGraphemes
      let measuredBlocks = 0
      for (const block of stateBox.state.blocks) {
        if (block.index < 0) continue
        const ranges = textAnnotation.rangesForBlock(stateBox.state, block.layer, block.id)
        if (!ranges.length) continue
        const chip = chips.get(block.index)
        if (!chip) continue
        const signature = `${JSON.stringify(ranges)}|${geometryKey}|${viewScale}`
        const cached = stateBox.rendered.get(block.id)
        if (!force && cached && cached.signature === signature) {
          rendered.set(block.id, cached)
          continue
        }
        if (measuredBlocks >= UI_LIMITS.maxMeasuredBlocks || graphemeBudget <= 0) {
          if (cached) rendered.set(block.id, cached)
          continue
        }
        measuredBlocks += 1
        const budget = { remaining: graphemeBudget }
        const decorations = buildBlockDecorations(block, chip, ranges, {
          budget,
          viewScale,
          highlightOpacity: stateBox.state.highlightOpacity
        })
        graphemeBudget = Math.max(0, budget.remaining)
        if (!decorations) {
          if (cached) rendered.set(block.id, cached)
          continue
        }
        removeEntryNodes(cached)
        const nodes = []
        for (const decoration of decorations) {
          const node = decorateNode(decoration)
          ;(decoration.kind === 'highlight' ? washLayer : lineLayer).appendChild(node)
          nodes.push(node)
        }
        rendered.set(block.id, { signature, nodes, decorations })
      }
      for (const [blockId, entry] of stateBox.rendered.entries()) {
        if (!rendered.has(blockId)) {
          removeEntryNodes(entry)
        }
      }
      stateBox.rendered = rendered
      const decorations = []
      for (const entry of rendered.values()) {
        if (entry.decorations && entry.decorations.length) decorations.push(...entry.decorations)
      }
      stateBox.decorations = decorations
      syncMarksClass()
    }

    // ----- persistence -------------------------------------------------------
    function currentPayload() {
      const state = stateBox.state
      if (!state || !state.ranges.length) return null
      const serialized = textAnnotation.serialize(state)
      return { imageDigest: stateBox.imageDigest, ...serialized }
    }

    function emitChange() {
      stateBox.changeTimer = 0
      if (typeof settings.onChange !== 'function') return
      try {
        settings.onChange(currentPayload())
      } catch (_error) {}
    }

    function scheduleChange() {
      if (stateBox.changeTimer) return
      const timerApi = typeof setTimeout === 'function' ? setTimeout : null
      if (!timerApi) return
      stateBox.changeTimer = timerApi(emitChange, UI_LIMITS.onChangeDebounceMs)
    }

    function flush() {
      if (!stateBox.changeTimer) return false
      if (typeof clearTimeout === 'function') clearTimeout(stateBox.changeTimer)
      emitChange()
      return true
    }

    // ----- selection ---------------------------------------------------------
    function displayedBlocks() {
      return [...stateBox.sourceBlocks, ...stateBox.translationBlocks].filter((block) => block.index >= 0)
    }

    function textNodeBlocks() {
      const blocks = displayedBlocks()
      const map = new Map()
      for (let index = 0; index < overlay.children.length; index += 1) {
        const chip = overlay.children[index]
        const blockIndex = Number(chip.dataset ? chip.dataset.blockIndex : Number.NaN)
        if (!Number.isInteger(blockIndex)) continue
        const block = blocks.find((entry) => entry.index === blockIndex)
        if (!block) continue
        const textNode = firstTextNode(chip)
        if (textNode) map.set(textNode, block)
      }
      return map
    }

    function currentSelections() {
      const state = stateBox.state
      if (!state) return []
      const selection = documentRef.getSelection ? documentRef.getSelection() : null
      if (!selection || selection.rangeCount === 0) return []
      const range = selection.getRangeAt(0)
      if (!range || range.collapsed) return []
      const blocksByNode = textNodeBlocks()
      const raw = []
      for (const [node, block] of blocksByNode.entries()) {
        let intersects = false
        try {
          intersects = typeof range.intersectsNode === 'function' ? range.intersectsNode(node) : false
        } catch (_error) {
          intersects = false
        }
        if (!intersects) continue
        const start = range.startContainer === node ? range.startOffset : 0
        const end = range.endContainer === node ? range.endOffset : node.length
        if (end <= start) continue
        raw.push({ blockId: block.id, start, end })
      }
      return textAnnotation.normalizeSelections(state, raw)
    }

    function selectionInsideOverlay() {
      const selection = documentRef.getSelection ? documentRef.getSelection() : null
      if (!selection || selection.rangeCount === 0) return false
      const range = selection.getRangeAt(0)
      return !!range && (overlay.contains(range.startContainer) || overlay.contains(range.endContainer))
    }

    function setNativeSelection(anchorNode, anchorOffset, focusNode, focusOffset) {
      const selection = documentRef.getSelection ? documentRef.getSelection() : null
      if (!selection) return false
      try {
        selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset)
        return true
      } catch (_error) {
        try {
          const range = documentRef.createRange()
          range.setStart(anchorNode, anchorOffset)
          range.setEnd(focusNode, focusOffset)
          selection.removeAllRanges()
          selection.addRange(range)
          return true
        } catch (_fallback) {
          return false
        }
      }
    }

    function clearNativeSelection() {
      const selection = documentRef.getSelection ? documentRef.getSelection() : null
      if (selection && typeof selection.removeAllRanges === 'function') selection.removeAllRanges()
    }

    function selectionBoundingRect() {
      const selection = documentRef.getSelection ? documentRef.getSelection() : null
      if (!selection || selection.rangeCount === 0) return null
      const range = selection.getRangeAt(0)
      if (!range) return null
      const rect = range.getBoundingClientRect()
      if (rect && rect.width > 0 && rect.height > 0) {
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
      }
      const boxes = range.getClientRects ? range.getClientRects() : []
      return unionClientRects(boxes)
    }

    function selectLayerAll() {
      const nodes = [...textNodeBlocks().keys()]
      if (!nodes.length) return false
      const first = nodes[0]
      const last = nodes[nodes.length - 1]
      return setNativeSelection(first, 0, last, last.length)
    }

    function caretAt(x, y) {
      if (typeof documentRef.caretRangeFromPoint === 'function') return documentRef.caretRangeFromPoint(x, y)
      if (typeof documentRef.caretPositionFromPoint === 'function') {
        const position = documentRef.caretPositionFromPoint(x, y)
        if (!position) return null
        const range = documentRef.createRange()
        range.setStart(position.offsetNode, position.offset)
        range.collapse(true)
        return range
      }
      return null
    }

    function blockAtNode(node) {
      const blocksByNode = textNodeBlocks()
      let current = node
      while (current) {
        if (blocksByNode.has(current)) return blocksByNode.get(current)
        current = current.parentNode
      }
      return null
    }

    function wordRangeAt(text, offset) {
      const source = String(text || '')
      if (!source) return null
      try {
        if (typeof Intl === 'object' && Intl && typeof Intl.Segmenter === 'function') {
          const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' })
          for (const part of segmenter.segment(source)) {
            if (offset < part.index || offset >= part.index + part.segment.length) continue
            if (part.isWordLike) return { start: part.index, end: part.index + part.segment.length }
            const cluster = textAnnotation.segmentGraphemes(part.segment)[0]
            if (cluster) return { start: part.index, end: part.index + cluster.end }
          }
        }
      } catch (_error) {}
      const clusters = textAnnotation.segmentGraphemes(source)
      for (const cluster of clusters) {
        if (offset >= cluster.start && offset < cluster.end) return { start: cluster.start, end: cluster.end }
      }
      return { start: offset, end: offset }
    }

    function selectWordAt(event) {
      const range = caretAt(event.clientX, event.clientY)
      if (!range) return false
      const block = blockAtNode(range.startContainer)
      if (!block) return false
      const target = [...textNodeBlocks().entries()].find(([, entry]) => entry.id === block.id)
      if (!target) return false
      const word = wordRangeAt(block.text, range.startOffset)
      if (!word || word.end <= word.start) return false
      return setNativeSelection(target[0], word.start, target[0], word.end)
    }

    function selectBlockAt(event) {
      const range = caretAt(event.clientX, event.clientY)
      if (!range) return false
      const block = blockAtNode(range.startContainer)
      if (!block) return false
      const target = [...textNodeBlocks().entries()].find(([, entry]) => entry.id === block.id)
      if (!target) return false
      return setNativeSelection(target[0], 0, target[0], target[0].length)
    }

    // ----- quick bar ---------------------------------------------------------
    function tKey(key, params) {
      try {
        return translate(key, params)
      } catch (_error) {
        return key
      }
    }

    function setPressed(node, pressed) {
      if (!node) return
      if (pressed) node.setAttribute('aria-pressed', 'true')
      else node.setAttribute('aria-pressed', 'false')
      node.classList.toggle('active', pressed)
    }

    function updateQuickbar() {
      const selections = currentSelections()
      if (!selections.length || !stateBox.state) {
        hideQuickbar()
        return
      }
      const summary = textAnnotation.summarizeSelectionStyle(stateBox.state, selections)
      for (const button of quickbar.querySelectorAll('[data-color]')) {
        setPressed(button, summary.highlight === button.dataset.color)
      }
      for (const button of quickbar.querySelectorAll('[data-line]')) {
        setPressed(button, summary.line === button.dataset.line)
      }
      for (const button of quickbar.querySelectorAll('[data-width]')) {
        setPressed(button, summary.line !== null && summary.lineWidth === Number(button.dataset.width))
      }
      const clearAll = quickbar.querySelector('[data-action="clear-all"]')
      if (clearAll) {
        const count = stateBox.state.ranges.length
        const title = tKey('pin.text-annotation.clear-all-title', { count })
        clearAll.title = title
        clearAll.setAttribute('aria-label', tKey('pin.text-annotation.clear-all'))
      }
      const rect = selectionBoundingRect()
      if (!rect) {
        hideQuickbar()
        return
      }
      quickbar.hidden = false
      quickbar.classList.remove('compact')
      const bounds = { width: window.innerWidth, height: window.innerHeight }
      const layout = computeQuickbarLayout({
        selectionRect: rect,
        quickbarSize: { width: quickbar.offsetWidth || 0, height: quickbar.offsetHeight || UI_LIMITS.quickbarHeight },
        bounds
      })
      if (!layout) {
        hideQuickbar()
        return
      }
      quickbar.classList.toggle('compact', layout.compact)
      quickbar.style.left = `${layout.x}px`
      quickbar.style.top = `${layout.y}px`
      stateBox.lastLayout = layout
    }

    function hideQuickbar() {
      quickbar.hidden = true
      stateBox.lastLayout = null
    }

    function scheduleQuickbarUpdate() {
      if (!stateBox.enabled) return
      if (stateBox.quickbarFrame) return
      const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null
      if (!raf) {
        updateQuickbar()
        return
      }
      stateBox.quickbarFrame = raf(() => {
        stateBox.quickbarFrame = 0
        if (stateBox.enabled) updateQuickbar()
      })
    }

    function buildQuickbar() {
      quickbar.replaceChildren ? quickbar.replaceChildren() : (quickbar.textContent = '')
      const labels = {
        bar: tKey('pin.text-annotation.bar'),
        highlight: tKey('pin.text-annotation.highlight'),
        underline: tKey('pin.text-annotation.underline'),
        strikethrough: tKey('pin.text-annotation.strikethrough'),
        lineWidth: tKey('pin.text-annotation.line-width'),
        clearSelection: tKey('pin.text-annotation.clear-selection'),
        clearAll: tKey('pin.text-annotation.clear-all')
      }
      quickbar.setAttribute('aria-label', labels.bar)
      const colorGroup = documentRef.createElement('div')
      colorGroup.className = 'pt-annotation-group'
      for (const color of textAnnotation.LIMITS.colors) {
        const button = documentRef.createElement('button')
        button.type = 'button'
        button.className = 'pt-annotation-color'
        button.dataset.color = color
        button.style.setProperty('--pt-annotation-color', color)
        button.setAttribute('aria-label', labels.highlight + ' ' + color)
        button.title = labels.highlight
        button.addEventListener('pointerdown', (event) => event.preventDefault())
        button.addEventListener('click', () => {
          runCommand(() => textAnnotation.toggleStyle(modelState(), currentSelections(), { highlight: color }))
        })
        colorGroup.appendChild(button)
      }
      quickbar.appendChild(colorGroup)
      const lineGroup = documentRef.createElement('div')
      lineGroup.className = 'pt-annotation-group'
      for (const [line, label] of [['underline', labels.underline], ['strikethrough', labels.strikethrough]]) {
        const button = documentRef.createElement('button')
        button.type = 'button'
        button.className = 'pt-annotation-line-button ' + line
        button.dataset.line = line
        button.setAttribute('aria-label', label)
        button.title = label
        button.addEventListener('pointerdown', (event) => event.preventDefault())
        button.addEventListener('click', () => {
          runCommand(() => textAnnotation.toggleStyle(modelState(), currentSelections(), { line }))
        })
        lineGroup.appendChild(button)
      }
      quickbar.appendChild(lineGroup)
      const widthGroup = documentRef.createElement('div')
      widthGroup.className = 'pt-annotation-group pt-annotation-optional'
      for (const width of textAnnotation.LIMITS.lineWidth.options) {
        const button = documentRef.createElement('button')
        button.type = 'button'
        button.className = 'pt-annotation-width-button'
        button.dataset.width = String(width)
        button.textContent = String(width)
        button.setAttribute('aria-label', labels.lineWidth + ' ' + width)
        button.title = labels.lineWidth
        button.addEventListener('pointerdown', (event) => event.preventDefault())
        button.addEventListener('click', () => {
          runCommand(() => textAnnotation.applyStyle(modelState(), currentSelections(), { lineWidth: width }))
        })
        widthGroup.appendChild(button)
      }
      quickbar.appendChild(widthGroup)
      const clearGroup = documentRef.createElement('div')
      clearGroup.className = 'pt-annotation-group'
      const clearSelection = documentRef.createElement('button')
      clearSelection.type = 'button'
      clearSelection.dataset.action = 'clear-selection'
      clearSelection.className = 'pt-annotation-clear'
      clearSelection.setAttribute('aria-label', labels.clearSelection)
      clearSelection.title = labels.clearSelection
      clearSelection.addEventListener('pointerdown', (event) => event.preventDefault())
      clearSelection.addEventListener('click', () => {
        runCommand(() => textAnnotation.clearSelectionStyle(modelState(), currentSelections()))
      })
      clearGroup.appendChild(clearSelection)
      const clearAll = documentRef.createElement('button')
      clearAll.type = 'button'
      clearAll.dataset.action = 'clear-all'
      clearAll.className = 'pt-annotation-clear pt-annotation-optional'
      clearAll.setAttribute('aria-label', labels.clearAll)
      clearAll.title = labels.clearAll
      clearAll.addEventListener('pointerdown', (event) => event.preventDefault())
      clearAll.addEventListener('click', () => {
        hideQuickbar()
        clearNativeSelection()
        runCommand(() => textAnnotation.clearAll(modelState()))
      })
      clearGroup.appendChild(clearAll)
      quickbar.appendChild(clearGroup)
    }

    // ----- commands ----------------------------------------------------------
    function runCommand(operation) {
      const state = modelState()
      if (!state) return { changed: false }
      const result = typeof operation === 'function' ? operation() : null
      if (!result || result.state === state) return result || { changed: false }
      stateBox.state = result.state
      if (result.state.ranges.length === 0) {
        hideQuickbar()
      }
      render()
      scheduleQuickbarUpdate()
      scheduleChange()
      if (typeof settings.onToast === 'function' && result.changed === false) {
        try {
          settings.onToast('pin.text-annotation.no-change')
        } catch (_error) {}
      }
      return result
    }

    function buildModelBlocks(recognition, visibleBlocks) {
      const sourceBlocks = []
      const translationBlocks = []
      const textBlocks = Array.isArray(recognition.textBlocks) ? recognition.textBlocks : []
      if (Array.isArray(recognition.paragraphs)) {
        const visible = Array.isArray(visibleBlocks) ? visibleBlocks : textBlocks
        const sourceId = (block) => 'source:' + block.lineId
        const translationId = (block) => 'translation:' + block.paragraphId
        const slots = new Map(visible.map((block, index) => [block.overlayTranslated ? translationId(block) : sourceId(block), index]))
        for (const block of textBlocks) {
          if (block?.lineId && block.text) sourceBlocks.push({ id: sourceId(block), layer: 'source', text: block.text,
            index: slots.get(sourceId(block)) ?? -1 })
        }
        for (const paragraph of recognition.paragraphs) {
          if (!paragraph.translation) continue
          const id = 'translation:' + paragraph.id
          translationBlocks.push({ id, layer: 'translation', text: paragraph.translation, index: slots.get(id) ?? -1 })
        }
        stateBox.sourceBlocks = sourceBlocks
        stateBox.translationBlocks = translationBlocks
        return [...sourceBlocks, ...translationBlocks]
      }
      for (let index = 0; index < textBlocks.length; index += 1) {
        const block = textBlocks[index]
        if (!block || typeof block.text !== 'string') continue
        if (stateBox.translated) {
          const sourceText = typeof block.sourceText === 'string' && block.sourceText ? block.sourceText : block.text
          sourceBlocks.push({ id: 'source:' + (block.lineId || index), layer: 'source', text: sourceText, index })
          translationBlocks.push({ id: 'translation:' + (block.paragraphId || index), layer: 'translation', text: block.text, index })
        } else {
          sourceBlocks.push({ id: 'source:' + (block.lineId || index), layer: 'source', text: block.text, index })
        }
      }
      stateBox.sourceBlocks = sourceBlocks
      stateBox.translationBlocks = translationBlocks
      return [...sourceBlocks, ...translationBlocks]
    }

    function hashText(value) {
      let hash = 2166136261
      for (let index = 0; index < String(value).length; index += 1) {
        hash ^= String(value).charCodeAt(index)
        hash = Math.imul(hash, 16777619)
      }
      return (hash >>> 0).toString(16)
    }

    function makeImageVersion(recognition, blocks) {
      const dimensions = `${finiteNumber(recognition && recognition.imageWidth, 0)}x${finiteNumber(recognition && recognition.imageHeight, 0)}`
      const text = blocks.map((block) => block.id + '\u0001' + block.text).join('\u0000')
      return `${stateBox.imageDigest}#${dimensions}#${hashText(text)}`
    }

    function setRecognition(recognition, meta = {}) {
      const source = recognition && typeof recognition === 'object' && Array.isArray(recognition.textBlocks) ? recognition : null
      stateBox.recognition = source
      if (!source) {
        stateBox.needsRelocation = []
        clearRendered()
        hideQuickbar()
        clearNativeSelection()
        syncMarksClass()
        return { ok: false, code: 'no-text' }
      }
      stateBox.translated = meta.translated === true
      stateBox.showSource = meta.showSource === true
      stateBox.displayedLayer = stateBox.translated && !stateBox.showSource ? 'translation' : 'source'
      const blocks = buildModelBlocks(source, meta.visibleBlocks)
      stateBox.imageVersion = makeImageVersion(source, blocks)
      let restored = null
      if (stateBox.pendingRaw) {
        restored = textAnnotation.deserialize(stateBox.pendingRaw, { imageVersion: stateBox.imageVersion, blocks })
        stateBox.pendingRaw = null
      } else if (stateBox.state && stateBox.state.imageVersion !== stateBox.imageVersion) {
        restored = textAnnotation.remap(stateBox.state, { imageVersion: stateBox.imageVersion, blocks })
        const previous = stateBox.state
        const current = new Map(restored.state.blocks.map((block) => [block.id, block]))
        if (previous.blocks.every(({ id, layer, text }) => current.get(id)?.layer === layer && current.get(id)?.text === text)) {
          restored.state.history = previous.history
        }
      }
      if (restored) {
        stateBox.state = restored.state
        stateBox.needsRelocation = restored.needsRelocation || []
      } else if (!stateBox.state) {
        stateBox.state = textAnnotation.createState({ imageVersion: stateBox.imageVersion, blocks })
        stateBox.needsRelocation = []
      } else {
        // Layout changes update the rendered slot while the edit and undo history stay image-relative.
        const positions = new Map(blocks.map((block) => [block.id, block.index]))
        for (const block of stateBox.state.blocks) block.index = positions.get(block.id) ?? -1
      }
      render(true)
      if (stateBox.enabled) scheduleQuickbarUpdate()
      return { ok: true, needsRelocation: stateBox.needsRelocation }
    }

    function setImage(imageDigest, rawAnnotations) {
      if (stateBox.imageDigest === imageDigest && stateBox.state) return
      disable()
      stateBox.imageDigest = typeof imageDigest === 'string' ? imageDigest : ''
      stateBox.pendingRaw = isPlainObject(rawAnnotations) ? rawAnnotations : null
      stateBox.state = null
      stateBox.recognition = null
      stateBox.needsRelocation = []
      clearRendered()
      hideQuickbar()
      clearNativeSelection()
      syncMarksClass()
    }

    function setLayer(layer) {
      if (!textAnnotation.LIMITS.layers.includes(layer)) return false
      stateBox.displayedLayer = layer
      render(true)
      if (stateBox.enabled) scheduleQuickbarUpdate()
      return true
    }

    function enable() {
      if (!stateBox.state || !stateBox.sourceBlocks.length) return { ok: false, code: 'no-text' }
      if (stateBox.enabled) return { ok: true }
      stateBox.enabled = true
      if (typeof overlay.setAttribute === 'function') {
        overlay.setAttribute('tabindex', '0')
      }
      syncMarksClass()
      render(true)
      try {
        overlay.focus({ preventScroll: true })
      } catch (_error) {}
      if (typeof settings.onModeChange === 'function') {
        try {
          settings.onModeChange(true)
        } catch (_error) {}
      }
      return { ok: true }
    }

    function disable() {
      if (!stateBox.enabled) return false
      stateBox.enabled = false
      hideQuickbar()
      clearNativeSelection()
      syncMarksClass()
      if (typeof settings.onModeChange === 'function') {
        try {
          settings.onModeChange(false)
        } catch (_error) {}
      }
      return true
    }

    // ----- listeners ---------------------------------------------------------
    function isEditableTarget(target) {
      if (!target || target.nodeType !== 1) return false
      const tag = String(target.tagName || '').toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return true
      return target.isContentEditable === true
    }

    function consume(event) {
      event.preventDefault()
      if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
      else event.stopPropagation()
    }

    function onKeyDown(event) {
      if (!stateBox.enabled) return
      if (isEditableTarget(event.target)) return
      const key = typeof event.key === 'string' ? event.key : ''
      const lower = key.toLowerCase()
      if (key === 'Escape' && !event.ctrlKey && !event.altKey && !event.metaKey) {
        if (!quickbar.hidden) {
          hideQuickbar()
          consume(event)
          return
        }
        if (currentSelections().length) {
          clearNativeSelection()
          consume(event)
          return
        }
        disable()
        consume(event)
        return
      }
      const inside = documentRef.activeElement === overlay || overlay.contains(documentRef.activeElement) || selectionInsideOverlay()
      if (!inside) return
      if (event.ctrlKey && !event.altKey && !event.metaKey && lower === 'a') {
        selectLayerAll()
        consume(event)
        return
      }
      if (event.ctrlKey && !event.altKey && lower === 'z') {
        runCommand(() => (event.shiftKey ? textAnnotation.redo(modelState()) : textAnnotation.undo(modelState())))
        consume(event)
        return
      }
      if (event.ctrlKey && !event.altKey && lower === 'y') {
        runCommand(() => textAnnotation.redo(modelState()))
        consume(event)
        return
      }
      if (event.ctrlKey && !event.shiftKey && !event.altKey && lower === 'c') {
        // Let the native copy run; our copy listener writes the model text and
        // hides the quick bar while keeping the selection.
        hideQuickbar()
        return
      }
      if (event.shiftKey && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) {
        const selection = documentRef.getSelection ? documentRef.getSelection() : null
        if (selection && typeof selection.modify === 'function') {
          const backwards = key === 'ArrowLeft' || key === 'ArrowUp'
          const granularity = key === 'ArrowUp' || key === 'ArrowDown' ? 'line' : 'character'
          selection.modify('extend', backwards ? 'backward' : 'forward', granularity)
          consume(event)
        }
      }
    }

    function onCopy(event) {
      if (!stateBox.enabled) return
      const selections = currentSelections()
      if (!selections.length) return
      const text = textAnnotation.textForSelections(modelState(), selections)
      const clipboard = event.clipboardData
      if (clipboard && typeof clipboard.setData === 'function') {
        event.preventDefault()
        clipboard.setData('text/plain', text)
      }
      hideQuickbar()
    }

    function onSelectionChange() {
      if (!stateBox.enabled) {
        hideQuickbar()
        return
      }
      scheduleQuickbarUpdate()
    }

    function onPointerDown(event) {
      if (!stateBox.enabled) return
      if (overlay.contains(event.target) || event.target === overlay) {
        try {
          overlay.focus({ preventScroll: true })
        } catch (_error) {}
      }
    }

    function onDoubleClick(event) {
      if (!stateBox.enabled) return
      if (!overlay.contains(event.target) && event.target !== overlay) return
      selectWordAt(event)
      consume(event)
      scheduleQuickbarUpdate()
    }

    // A real triple click arrives as click(detail=3); handling it in dblclick would
    // only ever see detail 2 and turn the line-selection gesture into a word.
    function onClick(event) {
      if (!stateBox.enabled) return
      if (event.detail < 3) return
      if (!overlay.contains(event.target) && event.target !== overlay) return
      selectBlockAt(event)
      consume(event)
      scheduleQuickbarUpdate()
    }

    function onPointerUp() {
      if (!stateBox.enabled) return
      scheduleQuickbarUpdate()
    }

    function onDocumentMouseUp() {
      onPointerUp()
    }

    function refresh(force = true) {
      if (!stateBox.state) return
      render(force === true)
      if (stateBox.enabled) scheduleQuickbarUpdate()
    }

    function refreshLanguage() {
      buildQuickbar()
      if (stateBox.enabled) scheduleQuickbarUpdate()
    }

    function getQuickbarLayout() {
      return stateBox.lastLayout
    }

    function exportDecorations() {
      return stateBox.decorations.slice()
    }

    function paintExportDecorations(context, plan) {
      const mapped = projectExportDecorations(stateBox.decorations, plan)
      return textAnnotation.paintDecorations(context, mapped)
    }

    function restore(rawAnnotations) {
      stateBox.pendingRaw = isPlainObject(rawAnnotations) ? rawAnnotations : null
      if (!stateBox.recognition) return { ok: false, code: 'no-text' }
      return setRecognition(stateBox.recognition, {
        translated: stateBox.translated,
        showSource: stateBox.showSource
      })
    }

    function destroy() {
      documentRef.removeEventListener('keydown', onKeyDown, true)
      documentRef.removeEventListener('selectionchange', onSelectionChange)
      documentRef.removeEventListener('copy', onCopy, true)
      documentRef.removeEventListener('pointerup', onDocumentMouseUp, true)
      overlay.removeEventListener('pointerdown', onPointerDown, true)
      overlay.removeEventListener('dblclick', onDoubleClick, true)
      overlay.removeEventListener('click', onClick, true)
      if (stateBox.quickbarFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(stateBox.quickbarFrame)
      stateBox.quickbarFrame = 0
      flush()
      clearRendered()
      hideQuickbar()
      quickbar.remove()
      washLayer.remove()
      lineLayer.remove()
    }

    buildQuickbar()
    documentRef.addEventListener('keydown', onKeyDown, true)
    documentRef.addEventListener('selectionchange', onSelectionChange)
    documentRef.addEventListener('copy', onCopy, true)
    documentRef.addEventListener('pointerup', onDocumentMouseUp, true)
    overlay.addEventListener('pointerdown', onPointerDown, true)
    overlay.addEventListener('dblclick', onDoubleClick, true)
    overlay.addEventListener('click', onClick, true)
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', () => flush())
      window.addEventListener('resize', () => refresh(false))
    }

    return {
      version: 1,
      enable,
      disable,
      isEnabled: () => stateBox.enabled,
      setImage,
      setRecognition,
      setOcrResult: setRecognition,
      restore,
      getPayload: currentPayload,
      flush,
      render,
      refresh,
      refreshLanguage,
      setLayer,
      getLayer: () => stateBox.displayedLayer,
      getState: () => stateBox.state,
      getSelection: currentSelections,
      getNeedsRelocation: () => stateBox.needsRelocation.slice(),
      getQuickbarLayout,
      exportDecorations,
      paintExportDecorations,
      undo: () => runCommand(() => textAnnotation.undo(modelState())),
      redo: () => runCommand(() => textAnnotation.redo(modelState())),
      canUndo: () => !!stateBox.state && textAnnotation.canUndo(stateBox.state),
      canRedo: () => !!stateBox.state && textAnnotation.canRedo(stateBox.state),
      clearAll: () => runCommand(() => textAnnotation.clearAll(modelState())),
      applyStyle: (patch) => runCommand(() => textAnnotation.applyStyle(modelState(), currentSelections(), patch)),
      toggleStyle: (patch) => runCommand(() => textAnnotation.toggleStyle(modelState(), currentSelections(), patch)),
      clearSelectionStyle: () => runCommand(() => textAnnotation.clearSelectionStyle(modelState(), currentSelections())),
      setHighlightOpacity: (value) => runCommand(() => textAnnotation.setHighlightOpacity(modelState(), value)),
      destroy
    }
  }

  return {
    MODEL_LIMITS: textAnnotation ? textAnnotation.LIMITS : null,
    UI_LIMITS,
    computeQuickbarLayout,
    projectExportDecorations,
    quickbarButtonLabels,
    create
  }
})
