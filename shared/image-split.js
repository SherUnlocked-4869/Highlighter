'use strict'

// Pure split geometry shared by the split-image editor (renderer, classic script)
// and the main-process tests. UMD: 'module.exports' under node, 'globalThis.imageSplit'
// in a window. No DOM, no Electron, no sharp - only integers and arrays.
//
// Conventions (the whole feature depends on these):
//   * Blocks use SOURCE-IMAGE HALF-OPEN intervals [x0, x1) x [y0, y1).
//   * A cut is a boundary at 'position' p: pixels p-1 and p end up in different
//     blocks. Internal cut positions are therefore always 1 .. length-1.
//   * axis 'vertical' means the cut LINES are vertical, so their positions are X
//     coordinates and the blocks sit side by side (columns); axis 'horizontal'
//     means horizontal cut lines (Y coordinates, rows). 'grid' checks both.
//   * Preview, hit-testing and export all share the one ordered cut list in
//     state.cuts, so the editor can never export something it did not show.

;(function exposeImageSplit(root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  else if (root) root.imageSplit = api
})(typeof globalThis === 'object' ? globalThis : (typeof window !== 'undefined' ? window : null), () => {
  const MODES = Object.freeze(['smart', 'equal', 'precise'])
  const AXES = Object.freeze(['vertical', 'horizontal', 'grid'])
  // Contract 3.5. maxEdge/maxPixels mirror shared/long-capture-limits.js: an image
  // the long-capture path may keep but not copy is still editable here as a file,
  // because the editor never builds one RGBA canvas for the whole image.
  const LIMITS = Object.freeze({
    maxBlocks: 100,
    maxEdge: 65535,
    maxPixels: 80000000,
    previewEdge: 2048,
    smartSearchRatio: 0.2,
    ocrGuardPx: 2
  })
  const DEFAULT_PARAMS = Object.freeze({
    vertical: Object.freeze({ count: 2, step: 300, unit: 'pixels' }),
    horizontal: Object.freeze({ count: 3, step: 300, unit: 'pixels' })
  })
  const CUT_AXES = Object.freeze(['vertical', 'horizontal'])

  function isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value)
  }

  function toInteger(value, fallback = 0) {
    const number = Number(value)
    return Number.isFinite(number) ? Math.round(number) : fallback
  }

  function clamp(value, min, max) {
    return value < min ? min : value > max ? max : value
  }

  function cloneCuts(cuts) {
    return cuts.map((cut) => ({ ...cut }))
  }

  function cloneParams(params) {
    return { vertical: { ...params.vertical }, horizontal: { ...params.horizontal } }
  }

  function failure(code, path, message, params) {
    return { code, path, message, ...(params ? { params } : {}) }
  }

  function effectiveLength(state, axis) {
    return axis === 'vertical' ? state.width : state.height
  }

  function axesInUse(state) {
    return state.axis === 'grid' ? ['vertical', 'horizontal'] : [state.axis]
  }

  function normalizeAxisParams(axis, raw) {
    const fallback = DEFAULT_PARAMS[axis]
    const source = isObject(raw) ? raw : {}
    return {
      count: Math.max(1, toInteger(source.count, fallback.count)),
      step: Number.isFinite(Number(source.step)) && Number(source.step) > 0 ? Number(source.step) : fallback.step,
      unit: ['pixels', 'percent'].includes(source.unit) ? source.unit : fallback.unit
    }
  }

  function normalizeBox(raw) {
    if (!isObject(raw)) return null
    const x0 = toInteger(raw.x0 ?? raw.left, NaN)
    const y0 = toInteger(raw.y0 ?? raw.top, NaN)
    const x1 = toInteger(raw.x1 ?? raw.right, NaN)
    const y1 = toInteger(raw.y1 ?? raw.bottom, NaN)
    if (![x0, y0, x1, y1].every(Number.isFinite)) return null
    const box = { x0: Math.min(x0, x1), y0: Math.min(y0, y1), x1: Math.max(x0, x1), y1: Math.max(y0, y1) }
    if (box.x1 <= box.x0 || box.y1 <= box.y0) return null
    return box
  }

  function normalizeBoxes(list) {
    if (!Array.isArray(list)) return []
    return list.map(normalizeBox).filter(Boolean)
  }

  // A profile is { values: number[], length }: one 0..255 ink projection sample
  // per pixel along the cut axis (0 = completely blank band, 255 = solid ink).
  function normalizeProfiles(raw, length) {
    if (!raw) return null
    const values = Array.isArray(raw) ? raw : raw.values
    if (!Array.isArray(values)) return null
    const size = length !== undefined ? Math.max(0, toInteger(length, 0)) : values.length
    const normalized = new Array(size)
    for (let index = 0; index < size; index++) {
      const value = Number(values[index])
      normalized[index] = Number.isFinite(value) ? clamp(Math.round(value), 0, 255) : 0
    }
    return { values: normalized, length: size }
  }

  // ---------------------------------------------------------------------------
  // Candidate math
  // ---------------------------------------------------------------------------

  // Equal split: integer sizes, remainder handed out in order to the FIRST blocks
  // (900/4 -> 225/225/225/225; 10/3 -> 4/3/3). Returns only the internal cuts so
  // callers cannot forget the outer edges are implicit.
  function computeEqualCuts(length, count) {
    const total = toInteger(length, 0)
    const blocks = toInteger(count, 0)
    if (total < 2) throw new RangeError('computeEqualCuts: length must be >= 2 (got ' + length + ')')
    if (blocks < 1) throw new RangeError('computeEqualCuts: count must be >= 1 (got ' + count + ')')
    if (blocks > total) throw new RangeError('computeEqualCuts: count ' + blocks + ' exceeds ' + total + ' pixels')
    const base = Math.floor(total / blocks)
    const remainder = total % blocks
    const cuts = []
    let position = 0
    for (let block = 0; block < blocks - 1; block++) {
      const size = base + (block < remainder ? 1 : 0)
      position += size
      cuts.push({ position, remainder: block < remainder ? 1 : 0 })
    }
    return cuts
  }

  // Precise split: a constant step in source pixels or in percent of the axis.
  // Percent steps are converted ONE BY ONE against the original length and rounded
  // half up (Math.round for positive values), so 1001 px at 25% gives 250/501/751
  // rather than 250/500/750 (the off-by-one drift a single scaled step would give).
  // A final partial block is always kept; only internal cuts are returned.
  function computePreciseCuts(length, options = {}) {
    const total = toInteger(length, 0)
    if (total < 2) throw new RangeError('computePreciseCuts: length must be >= 2 (got ' + length + ')')
    const unit = options.unit === 'percent' ? 'percent' : 'pixels'
    const rawStep = Number(options.step)
    if (!Number.isFinite(rawStep) || rawStep <= 0) throw new RangeError('computePreciseCuts: step must be > 0 (got ' + options.step + ')')
    const cuts = []
    if (unit === 'percent') {
      if (rawStep > 100) throw new RangeError('computePreciseCuts: percent step must be <= 100 (got ' + rawStep + ')')
      for (let ordinal = 1; ordinal * rawStep < 100; ordinal++) {
        const position = Math.round((total * ordinal * rawStep) / 100)
        if (position < 1) continue
        if (position >= total) break
        cuts.push({ position, kind: 'precise', unit, step: rawStep, ordinal })
      }
      return cuts
    }
    const step = Math.max(1, toInteger(rawStep, 1))
    for (let position = step; position < total; position += step) {
      cuts.push({ position, kind: 'precise', unit, step, ordinal: Math.round(position / step) })
    }
    return cuts
  }

  function nominalPositions(length, count) {
    const total = toInteger(length, 0)
    const blocks = toInteger(count, 1)
    const positions = []
    for (let index = 1; index < blocks; index++) positions.push(Math.round((total * index) / blocks))
    return positions
  }

  // Maximal runs of "no ink" samples. A cut at p sits between samples p-1 and p,
  // so it is inside the run only when start < p < end (both neighbours blank).
  function blankRuns(values, threshold) {
    const runs = []
    let start = -1
    for (let index = 0; index < values.length; index++) {
      if (values[index] <= threshold) {
        if (start < 0) start = index
        continue
      }
      if (start >= 0) {
        runs.push({ start, end: index, width: index - start })
        start = -1
      }
    }
    if (start >= 0) runs.push({ start, end: values.length, width: values.length - start })
    return runs
  }

  function runAt(runs, position) {
    for (const run of runs) if (run.start < position && position < run.end) return run
    return null
  }

  function projectBox(box, axis, guard) {
    const start = axis === 'vertical' ? box.x0 : box.y0
    const end = axis === 'vertical' ? box.x1 : box.y1
    return { start: start - guard, end: end + guard }
  }

  function positionProtected(position, ranges) {
    for (const range of ranges) if (position >= range.start && position <= range.end) return true
    return false
  }

  function crossesText(position, boxes, axis) {
    return boxes.some((box) => axis === 'vertical'
      ? position > box.x0 && position < box.x1
      : position > box.y0 && position < box.y1)
  }

  function median(values) {
    if (!values.length) return 0
    const sorted = values.slice().sort((left, right) => left - right)
    const middle = Math.floor(sorted.length / 2)
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
  }

  // "Paragraph gap" vs "line gap": text lines are tall-ish boxes, so a paragraph
  // break is larger than the median OCR line box. Without OCR data fall back to a
  // small fraction of the expected block length; the caller still prefers whatever
  // blank band it finds, this only decides paragraph-vs-line ordering.
  function paragraphGapMinimum(lineLengths, expectedBlockLength) {
    if (lineLengths.length) return Math.max(6, Math.round(median(lineLengths) * 1.2))
    return Math.max(8, Math.round(expectedBlockLength * 0.02))
  }

  function nonIncreasing(cuts) {
    for (let index = 1; index < cuts.length; index++) {
      if (cuts[index].position <= cuts[index - 1].position) return true
    }
    return false
  }

  // Smart split: for every nominal boundary search +-ratio*expectedBlock for the
  // safest place. Candidate ranking is paragraph blank band > line blank band >
  // ink ("unsafe"), and within one rank the position closest to nominal wins.
  // Candidate lines never intersect an OCR row box grown by ocrGuardPx.
  function computeSmartCuts(input = {}, options = {}) {
    const total = Math.max(2, toInteger(input.length, 0))
    const expectedBlocks = clamp(toInteger(input.expectedBlocks, 1), 1, LIMITS.maxBlocks)
    const axis = options.axis === 'vertical' ? 'vertical' : 'horizontal'
    const ratio = Number(options.searchRatio)
    const searchRatio = Number.isFinite(ratio) && ratio > 0 ? ratio : LIMITS.smartSearchRatio
    const guardValue = Number(options.ocrGuardPx)
    const guard = Number.isFinite(guardValue) ? Math.max(0, toInteger(guardValue, LIMITS.ocrGuardPx)) : LIMITS.ocrGuardPx
    const thresholdValue = Number(options.blankThreshold)
    const threshold = Number.isFinite(thresholdValue) ? Math.max(0, toInteger(thresholdValue, 2)) : 2
    const profiles = normalizeProfiles(input.profiles, total)
    const boxes = normalizeBoxes(input.ocrBoxes)
    if (!profiles) {
      // No pixel projection yet (the editor fetches it after first paint): keep the
      // nominal split, editable and exportable, instead of marking every line unsafe.
      return { cuts: nominalPositions(total, expectedBlocks).map((position) => ({ position, kind: 'nominal', confirmed: true })), warnings: [] }
    }
    const ranges = boxes.map((box) => projectBox(box, axis, guard))
    const boxLengths = boxes
      .map((box) => (axis === 'vertical' ? box.x1 - box.x0 : box.y1 - box.y0))
      .filter((value) => value > 0)
    const runs = profiles ? blankRuns(profiles.values, threshold) : []
    const expectedBlockLength = total / expectedBlocks
    const paragraphMinimum = paragraphGapMinimum(boxLengths, expectedBlockLength)
    const searchWindow = Math.max(1, Math.round(expectedBlockLength * searchRatio))
    const nominal = nominalPositions(total, expectedBlocks)
    const cuts = []
    const warnings = []
    for (let index = 0; index < nominal.length; index++) {
      const target = nominal[index]
      const low = clamp(target - searchWindow, 1, total - 1)
      const high = clamp(target + searchWindow, 1, total - 1)
      const candidates = []
      for (let position = low; position <= high; position++) {
        if (positionProtected(position, ranges)) continue
        const run = runAt(runs, position)
        const rank = !run ? 2 : run.width >= paragraphMinimum ? 0 : 1
        candidates.push({ position, rank, distance: Math.abs(position - target), gapWidth: run ? run.width : 0 })
      }
      candidates.sort((left, right) => left.rank - right.rank || left.distance - right.distance || left.position - right.position)
      const pick = candidates[0]
      if (!pick) {
        // Every position in the window intersects a protected OCR box: keep the
        // nominal line pending instead of pretending there is a safe cut.
        const warning = crossesText(target, boxes, axis) ? 'text-overlap' : 'no-blank-gap'
        cuts.push({ position: target, kind: 'unsafe', warning, confirmed: false })
        warnings.push({ axis, index, code: 'no-safe-cut', position: target })
        continue
      }
      if (pick.rank === 2) {
        cuts.push({ position: pick.position, kind: 'unsafe', warning: 'no-blank-gap', confirmed: false })
        warnings.push({ axis, index, code: 'no-blank-gap', position: pick.position })
        continue
      }
      cuts.push({
        position: pick.position,
        kind: pick.rank === 0 ? 'paragraph' : 'line',
        warning: '',
        confirmed: true,
        gapWidth: pick.gapWidth
      })
    }
    if (cuts.length > 1 && nonIncreasing(cuts)) {
      // Expected-block count too high for the image (search windows overlap):
      // report it instead of exporting zero-area blocks. setParams turns this into
      // an in-place error and keeps the previous layout.
      warnings.push({ axis, index: -1, code: 'coincident-cuts', position: 0 })
    }
    return { cuts, warnings }
  }

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  function createState(input = {}) {
    const width = Math.max(1, toInteger(input.width, 0))
    const height = Math.max(1, toInteger(input.height, 0))
    const mode = MODES.includes(input.mode) ? input.mode : 'smart'
    const axis = AXES.includes(input.axis) ? input.axis : height > width * 1.2 ? 'horizontal' : 'vertical'
    const params = {
      vertical: normalizeAxisParams('vertical', input.params && input.params.vertical),
      horizontal: normalizeAxisParams('horizontal', input.params && input.params.horizontal)
    }
    const state = {
      width,
      height,
      mode,
      axis,
      params,
      cuts: { vertical: [], horizontal: [] },
      manual: { vertical: [], horizontal: [] },
      ocrBoxes: normalizeBoxes(input.ocrBoxes),
      profiles: { vertical: null, horizontal: null },
      selected: [],
      errors: [],
      warnings: { vertical: [], horizontal: [] }
    }
    // profiles may arrive as one projection for the active axis or already split
    // per axis; both shapes are accepted because the editor and the tests build
    // the state at different points in the load sequence.
    if (input.profiles) {
      if (Array.isArray(input.profiles) || Array.isArray(input.profiles.values)) {
        const target = axis === 'grid' ? 'horizontal' : axis
        state.profiles[target] = normalizeProfiles(input.profiles, effectiveLength(state, target))
      } else if (isObject(input.profiles)) {
        for (const side of CUT_AXES) {
          if (input.profiles[side]) state.profiles[side] = normalizeProfiles(input.profiles[side], effectiveLength(state, side))
        }
      }
    }
    return refresh(state)
  }

  function applyComputedCuts(state, axis, cuts) {
    state.cuts[axis] = cuts.map((cut) => {
      const entry = {
        position: cut.position,
        kind: cut.kind || (state.mode === 'equal' ? 'equal' : state.mode === 'precise' ? 'precise' : 'nominal'),
        warning: cut.warning || '',
        confirmed: cut.kind === 'unsafe' ? cut.confirmed === true : true
      }
      if (cut.remainder !== undefined) entry.remainder = cut.remainder
      if (cut.gapWidth !== undefined) entry.gapWidth = cut.gapWidth
      return entry
    })
    state.manual[axis] = state.cuts[axis].map(() => false)
  }

  // Recompute every axis the current axis setting needs from params/profiles; the
  // other axis is cleared so a stale cross grid can never leak into export.
  function refresh(state) {
    state.errors = []
    state.warnings = { vertical: [], horizontal: [] }
    const used = axesInUse(state)
    for (const axis of CUT_AXES) {
      if (!used.includes(axis)) {
        state.cuts[axis] = []
        state.manual[axis] = []
        continue
      }
      const length = effectiveLength(state, axis)
      const params = state.params[axis]
      if (state.mode === 'equal') {
        const cuts = computeEqualCuts(length, clamp(params.count, 1, length))
        applyComputedCuts(state, axis, cuts)
      } else if (state.mode === 'precise') {
        let cuts = []
        try {
          cuts = computePreciseCuts(length, params)
        } catch (error) {
          state.errors.push(failure('zero-step', 'params.' + axis + '.step', error.message))
          cuts = []
        }
        applyComputedCuts(state, axis, cuts)
      } else {
        const result = computeSmartCuts({
          length,
          expectedBlocks: params.count,
          profiles: state.profiles[axis],
          ocrBoxes: state.ocrBoxes
        }, { axis, searchRatio: LIMITS.smartSearchRatio, ocrGuardPx: LIMITS.ocrGuardPx })
        applyComputedCuts(state, axis, result.cuts)
        state.warnings[axis] = result.warnings
      }
    }
    return state
  }

  function setProfiles(state, profiles) {
    if (isObject(profiles)) {
      let matched = false
      for (const axis of CUT_AXES) {
        if (profiles[axis] !== undefined) {
          state.profiles[axis] = normalizeProfiles(profiles[axis], effectiveLength(state, axis))
          matched = true
        }
      }
      if (!matched) {
        const target = state.axis === 'grid' ? 'horizontal' : state.axis
        state.profiles[target] = normalizeProfiles(profiles, effectiveLength(state, target))
      }
    }
    if (state.mode === 'smart') refresh(state)
    return { state, errors: state.errors.slice() }
  }

  function setOcrBoxes(state, boxes) {
    state.ocrBoxes = normalizeBoxes(boxes)
    if (state.mode === 'smart') refresh(state)
    return { state, errors: state.errors.slice() }
  }

  function hasManualCuts(state) {
    for (const axis of CUT_AXES) {
      if (state.manual[axis].some(Boolean)) return true
    }
    return false
  }

  function countManualCuts(state) {
    let total = 0
    for (const axis of CUT_AXES) total += state.manual[axis].filter(Boolean).length
    return total
  }

  function setMode(state, mode, options = {}) {
    if (!MODES.includes(mode)) {
      return { state, errors: [failure('invalid-mode', 'mode', 'Unknown split mode: ' + mode)] }
    }
    if (mode === state.mode && !options.force) return { state, errors: [] }
    // Switching away from a hand-adjusted layout would silently throw the user's
    // lines away; the editor asks first and re-calls with keepManual or force.
    if (hasManualCuts(state) && !options.keepManual && !options.force) {
      return { state, errors: [], needsConfirm: true, pendingMode: mode }
    }
    state.mode = mode
    if (options.keepManual) {
      // Keep the user's lines and label the mode: the layout stays exportable but
      // is no longer what the new mode would generate (the editor shows "manual").
      return { state, errors: [] }
    }
    state.selected = []
    refresh(state)
    return { state, errors: state.errors.slice() }
  }

  function resolvePosition(position, length, options, errors) {
    const unit = options.unit === 'percent' ? 'percent' : 'pixels'
    const raw = Number(position)
    if (!Number.isFinite(raw)) {
      errors.push(failure('invalid-position', 'position', 'Position must be a finite number'))
      return null
    }
    if (unit === 'percent') {
      if (raw < 0 || raw > 100) {
        errors.push(failure('out-of-range', 'position', 'Percent position must be within 0..100'))
        return null
      }
      return Math.round((length * raw) / 100)
    }
    if (options.scale !== undefined && options.scale !== null) {
      const scale = Number(options.scale)
      if (!Number.isFinite(scale) || scale <= 0) {
        errors.push(failure('invalid-scale', 'scale', 'Preview scale must be > 0'))
        return null
      }
      // A zoomed preview hands over a CSS-pixel position; convert it back to
      // source pixels so the stored cut never depends on the current zoom.
      return Math.round(raw / scale)
    }
    return Math.round(raw)
  }

  function validateAxisCut(state, axis, index, errors) {
    const length = effectiveLength(state, axis)
    const cut = state.cuts[axis][index]
    const path = 'cuts.' + axis + '.' + index
    if (!Number.isInteger(cut.position) || cut.position < 1 || cut.position > length - 1) {
      errors.push(failure('out-of-range', path, 'Cut ' + cut.position + ' is outside 1..' + (length - 1)))
      return
    }
    if (index > 0 && state.cuts[axis][index - 1].position >= cut.position) {
      errors.push(failure('duplicate-cut', path, 'Cut ' + cut.position + ' does not increase'))
    }
    if (cut.kind === 'unsafe' && cut.confirmed !== true) {
      errors.push(failure('unsafe-cut', path, 'Cut at ' + cut.position + ' has no safe blank band', { position: cut.position }))
    }
  }

  function validate(state) {
    const errors = []
    if (!Number.isInteger(state.width) || state.width < 1 || !Number.isInteger(state.height) || state.height < 1) {
      return { ok: false, errors: [failure('invalid-size', 'size', 'Image dimensions are invalid')] }
    }
    // Only geometry is validated here. The decode budget (a much larger streaming
    // budget than the copy/pin ceiling kept in LIMITS) is enforced by the split
    // service when the file is opened, because this module sees no pixels at all.
    for (const axis of CUT_AXES) {
      const cuts = state.cuts[axis]
      for (let index = 0; index < cuts.length; index++) validateAxisCut(state, axis, index, errors)
    }
    const verticalBlocks = state.cuts.vertical.length + 1
    const horizontalBlocks = state.cuts.horizontal.length + 1
    const totalBlocks = verticalBlocks * horizontalBlocks
    if (totalBlocks > LIMITS.maxBlocks) {
      errors.push(failure('too-many-blocks', 'blocks', totalBlocks + ' blocks exceeds ' + LIMITS.maxBlocks, { count: totalBlocks, max: LIMITS.maxBlocks }))
    }
    for (const index of state.selected) {
      if (!Number.isInteger(index) || index < 0 || index >= totalBlocks) {
        errors.push(failure('invalid-selection', 'selected', 'Selected block ' + index + ' does not exist'))
      }
    }
    return { ok: errors.length === 0, errors }
  }

  function setParams(state, patch = {}) {
    const errors = []
    const nextAxis = patch.axis !== undefined ? patch.axis : state.axis
    if (!AXES.includes(nextAxis)) errors.push(failure('invalid-axis', 'axis', 'Unknown split axis: ' + patch.axis))
    const nextParams = cloneParams(state.params)
    const usePatchForAxis = (axis) => {
      if (isObject(patch[axis])) return patch[axis]
      if (patch.count !== undefined || patch.step !== undefined || patch.unit !== undefined) {
        // Shorthand: the editor edits the active axis (both axes of a grid).
        if (nextAxis === 'grid' || nextAxis === axis) return patch
      }
      return null
    }
    for (const axis of CUT_AXES) {
      const raw = usePatchForAxis(axis)
      if (!raw) continue
      const merged = nextParams[axis]
      if (raw.count !== undefined) merged.count = toInteger(raw.count, merged.count)
      if (raw.step !== undefined) merged.step = Number(raw.step)
      if (raw.unit !== undefined) merged.unit = raw.unit
    }
    const trialAxes = nextAxis === 'grid' ? ['vertical', 'horizontal'] : [nextAxis]
    for (const axis of trialAxes) {
      const params = nextParams[axis]
      const length = effectiveLength(state, axis)
      if (state.mode === 'equal' || state.mode === 'smart') {
        if (!Number.isInteger(params.count) || params.count < 1) {
          errors.push(failure('invalid-count', 'params.' + axis + '.count', 'Block count must be an integer >= 1'))
        } else if (params.count > length) {
          errors.push(failure('count-exceeds-pixels', 'params.' + axis + '.count', 'Block count ' + params.count + ' exceeds ' + length + ' pixels'))
        }
      }
      if (state.mode === 'precise') {
        if (!['pixels', 'percent'].includes(params.unit)) {
          errors.push(failure('invalid-unit', 'params.' + axis + '.unit', 'Step unit must be pixels or percent'))
        }
        if (!Number.isFinite(params.step) || params.step <= 0) {
          errors.push(failure('zero-step', 'params.' + axis + '.step', 'Step must be > 0'))
        } else {
          let trial = []
          try {
            trial = computePreciseCuts(length, params)
          } catch (error) {
            errors.push(failure('zero-step', 'params.' + axis + '.step', error.message))
          }
          if (trial.length > 1 && nonIncreasing(trial)) {
            errors.push(failure('coincident-cuts', 'params.' + axis + '.step', 'Rounding makes two cuts coincide'))
          }
        }
      }
      if (state.mode === 'smart') {
        const trial = computeSmartCuts({
          length,
          expectedBlocks: params.count,
          profiles: state.profiles[axis],
          ocrBoxes: state.ocrBoxes
        }, { axis })
        if (trial.cuts.length > 1 && nonIncreasing(trial.cuts)) {
          errors.push(failure('coincident-cuts', 'params.' + axis + '.count', 'Expected block count is too high for this image'))
        }
      }
    }
    let trialBlocks = 1
    for (const axis of trialAxes) {
      const params = nextParams[axis]
      if (state.mode === 'equal' || state.mode === 'smart') trialBlocks *= Math.max(1, clamp(params.count, 1, LIMITS.maxBlocks + 1))
    }
    if (trialBlocks > LIMITS.maxBlocks) {
      errors.push(failure('too-many-blocks', 'params', trialBlocks + ' blocks exceeds ' + LIMITS.maxBlocks, { count: trialBlocks, max: LIMITS.maxBlocks }))
    }
    if (errors.length) return { state, errors }
    state.axis = nextAxis
    state.params = cloneParams(nextParams)
    state.params.vertical.count = Math.max(1, toInteger(nextParams.vertical.count, 1))
    state.params.horizontal.count = Math.max(1, toInteger(nextParams.horizontal.count, 1))
    state.selected = []
    refresh(state)
    return { state, errors: state.errors.slice() }
  }

  function resetCuts(state) {
    state.manual = { vertical: [], horizontal: [] }
    state.selected = []
    refresh(state)
    return { state, errors: state.errors.slice() }
  }

  function setCut(state, axis, index, position, options = {}) {
    const errors = []
    if (!CUT_AXES.includes(axis)) return { state, errors: [failure('invalid-axis', 'axis', 'Unknown cut axis: ' + axis)] }
    const cuts = state.cuts[axis]
    const length = effectiveLength(state, axis)
    if (!Number.isInteger(index) || index < 0 || index >= cuts.length) {
      return { state, errors: [failure('invalid-index', 'cuts.' + axis, 'Cut index ' + index + ' does not exist')] }
    }
    const source = resolvePosition(position, length, options, errors)
    if (errors.length) return { state, errors }
    if (source < 1 || source > length - 1) {
      return { state, errors: [failure('out-of-range', 'cuts.' + axis + '.' + index, 'Cut ' + source + ' is outside 1..' + (length - 1))] }
    }
    for (let other = 0; other < cuts.length; other++) {
      if (other !== index && cuts[other].position === source) {
        return { state, errors: [failure('duplicate-cut', 'cuts.' + axis + '.' + index, 'Cut ' + source + ' already exists')] }
      }
    }
    const previous = index > 0 ? cuts[index - 1].position : 0
    const next = index < cuts.length - 1 ? cuts[index + 1].position : length
    if (source <= previous || source >= next) {
      return { state, errors: [failure('crosses-neighbor', 'cuts.' + axis + '.' + index, 'Cut ' + source + ' must stay between ' + previous + ' and ' + next)] }
    }
    cuts[index] = { position: source, kind: 'manual', warning: '', confirmed: true }
    state.manual[axis][index] = true
    state.selected = []
    return { state, errors: [] }
  }

  function addCut(state, axis, position, options = {}) {
    const errors = []
    if (!CUT_AXES.includes(axis)) return { state, errors: [failure('invalid-axis', 'axis', 'Unknown cut axis: ' + axis)], index: -1 }
    const length = effectiveLength(state, axis)
    const source = resolvePosition(position, length, options, errors)
    if (errors.length) return { state, errors, index: -1 }
    if (source < 1 || source > length - 1) {
      return { state, errors: [failure('out-of-range', 'position', 'Cut ' + source + ' is outside 1..' + (length - 1))], index: -1 }
    }
    const cuts = state.cuts[axis]
    const existing = cuts.findIndex((cut) => cut.position === source)
    if (existing >= 0) return { state, errors: [], index: existing }
    let insertAt = cuts.findIndex((cut) => cut.position > source)
    if (insertAt < 0) insertAt = cuts.length
    cuts.splice(insertAt, 0, { position: source, kind: 'manual', warning: '', confirmed: true })
    state.manual[axis].splice(insertAt, 0, true)
    state.selected = []
    return { state, errors: [], index: insertAt }
  }

  function removeCut(state, axis, index) {
    if (!CUT_AXES.includes(axis) || !Number.isInteger(index) || index < 0 || index >= state.cuts[axis].length) {
      return { state, errors: [failure('invalid-index', 'cuts.' + axis, 'Cut does not exist')] }
    }
    state.cuts[axis].splice(index, 1)
    state.manual[axis].splice(index, 1)
    state.selected = []
    return { state, errors: [] }
  }

  function confirmCut(state, axis, index) {
    if (!CUT_AXES.includes(axis) || !Number.isInteger(index) || index < 0 || index >= state.cuts[axis].length) {
      return { state, errors: [failure('invalid-index', 'cuts.' + axis, 'Cut does not exist')] }
    }
    state.cuts[axis][index] = { ...state.cuts[axis][index], confirmed: true }
    return { state, errors: [] }
  }

  function confirmPendingCuts(state) {
    let count = 0
    for (const axis of axesInUse(state)) {
      for (const cut of state.cuts[axis]) {
        if (cutIsConfirmed(cut)) continue
        cut.confirmed = true
        count++
      }
    }
    return count
  }

  // ---------------------------------------------------------------------------
  // Blocks / selection / export plan
  // ---------------------------------------------------------------------------

  function blocks(state) {
    const xs = [0, ...state.cuts.vertical.map((cut) => cut.position), state.width]
    const ys = [0, ...state.cuts.horizontal.map((cut) => cut.position), state.height]
    // Row-major, left-to-right - the order the spec exports and numbers in.
    const result = []
    let index = 0
    for (let row = 0; row < ys.length - 1; row++) {
      for (let column = 0; column < xs.length - 1; column++) {
        const x0 = xs[column]
        const y0 = ys[row]
        const x1 = xs[column + 1]
        const y1 = ys[row + 1]
        result.push({
          index,
          row,
          column,
          x0,
          y0,
          x1,
          y1,
          width: x1 - x0,
          height: y1 - y0,
          selected: state.selected.includes(index)
        })
        index++
      }
    }
    return result
  }

  function toggleBlock(state, index, value) {
    const total = blocks(state).length
    if (!Number.isInteger(index) || index < 0 || index >= total) {
      return { state, errors: [failure('invalid-block', 'blocks', 'Block does not exist')] }
    }
    const selected = new Set(state.selected)
    const next = value === undefined ? !selected.has(index) : value === true
    if (next) selected.add(index)
    else selected.delete(index)
    state.selected = [...selected].sort((left, right) => left - right)
    return { state, errors: [] }
  }

  function selectAll(state, selected = true) {
    state.selected = selected === false ? [] : blocks(state).map((block) => block.index)
    return state
  }

  function selectedIndices(state) {
    return state.selected.slice().sort((left, right) => left - right)
  }

  function cutIsConfirmed(cut) {
    return cut.kind !== 'unsafe' || cut.confirmed === true
  }

  // Which blocks the export gate will actually write. A block that touches an
  // unconfirmed unsafe line is skipped, so an unsafe smart suggestion can never
  // silently cut through text: the user moves it, reduces the block count or
  // explicitly adopts it first.
  function exportPlan(state) {
    const unsafeVertical = state.cuts.vertical.filter((cut) => !cutIsConfirmed(cut)).map((cut) => cut.position)
    const unsafeHorizontal = state.cuts.horizontal.filter((cut) => !cutIsConfirmed(cut)).map((cut) => cut.position)
    return blocks(state)
      .filter((block) => block.selected)
      .filter((block) => !unsafeVertical.includes(block.x0) && !unsafeVertical.includes(block.x1))
      .filter((block) => !unsafeHorizontal.includes(block.y0) && !unsafeHorizontal.includes(block.y1))
      .map((block) => ({ index: block.index, x0: block.x0, y0: block.y0, width: block.width, height: block.height }))
  }

  function pendingBlockCount(state) {
    const total = blocks(state).filter((block) => block.selected).length
    return total - exportPlan(state).length
  }

  return {
    MODES,
    AXES,
    LIMITS,
    createState,
    refresh,
    setMode,
    setParams,
    setProfiles,
    setOcrBoxes,
    computeEqualCuts,
    computePreciseCuts,
    computeSmartCuts,
    nominalPositions,
    blankRuns,
    setCut,
    addCut,
    removeCut,
    resetCuts,
    confirmCut,
    confirmPendingCuts,
    hasManualCuts,
    countManualCuts,
    blocks,
    toggleBlock,
    selectAll,
    selectedIndices,
    exportPlan,
    pendingBlockCount,
    validate,
    effectiveLength,
    axesInUse,
    normalizeProfiles,
    normalizeBoxes
  }
})
