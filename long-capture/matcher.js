(function (root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  else root.LongCaptureMatcher = api
})(typeof self !== 'undefined' ? self : globalThis, function () {
  // P1 §6.4 (2026-11-26 review): the old matcher scored every candidate shift with the full
  // sampled 2-D metric, which made a 4K match tens of millions of byte loads per frame and turned
  // the "coarse + fine" block into dead code (the coarse pass already used step 1).
  //
  // Stage 1 now compares a 1-D row/column mean profile instead: it costs O(N) to build and ~720
  // samples per candidate shift, and an exactly aligned frame scores zero on it, so the true
  // shift always ranks among the best coarse candidates. Stage 2 runs the original full 2-D
  // score only inside a narrow window around those peaks, which keeps the decision quality while
  // cutting the sampled work by roughly an order of magnitude.
  //
  // 2026-12-08: both stages abandon a candidate as soon as a lower bound on its final mean
  // already rules it out. The score is `sum(abs(diff)) / sampleCount` over non-negative terms, so
  // the final mean is never below `partialSum / totalSamples`; once that bound passes the budget
  // the candidate cannot recover. Stage 1 keeps the exact best COARSE_KEEP candidates (a candidate
  // that aborts cannot enter that prefix, because it aborted against the worst score currently
  // kept and that cutoff only decreases). Stage 2 prunes against `bestScore + FINE_SLACK`: any
  // pruned shift ends with a margin above 8, and 8 is exactly where the confidence term
  // `min(1, margin / 8)` saturates, so the accept/reject decision and the confidence are
  // unchanged. `margin` itself is reported from the completed evaluations only.
  const COARSE_PROFILE_SAMPLES = 720
  const FINE_WINDOW = 4
  const MAX_REFINE_CANDIDATES = 8
  // Exactly this many best coarse candidates survive stage 1; the selection below can only reach
  // further down the sorted list when peaks within FINE_WINDOW of each other collapse together.
  const COARSE_KEEP = 32
  // Re-check the lower bound after this many samples. The first check dominates the cost, so it
  // is deliberately short: a wrong shift differs on its very first sampled row.
  const COARSE_EARLY_CHECK = 8
  const FINE_EARLY_CHECK = 48
  // A pruned stage-2 shift is one whose running mean already exceeds bestScore + FINE_SLACK. The
  // acceptance test is `margin >= minimumMargin` (default 0.8) and the confidence term saturates
  // at 8, so 8 is the smallest slack that cannot change either.
  const FINE_SLACK = 8
  // U02 (docs/reviews/2026-11-26-code-review-and-optimization-report.md section 4.2): a scrolling
  // page usually pins a navigation bar and/or a footer on screen, so two frames of the same
  // page agree inside those bands while the content between them moved. Splicing the next
  // strip without removing the bands repeats the bar once per screen; the detector below
  // measures them so the strip cut can start/stop inside the scrolled content only.
  const STICKY_CROSS_SAMPLES = 48

  function toGrayscale(rgba) {
    const gray = new Uint8Array(Math.floor(rgba.length / 4))
    for (let source = 0, target = 0; source + 3 < rgba.length; source += 4, target++) {
      gray[target] = Math.round(rgba[source] * 0.299 + rgba[source + 1] * 0.587 + rgba[source + 2] * 0.114)
    }
    return gray
  }

  // Sample geometry for one candidate shift, shared by the sampled metric and its pruning
  // lower bound so the two can never disagree about how many samples a score has.
  function scoreShift(previous, current, width, height, axis, shift, limit) {
    const amount = Math.abs(shift)
    const horizontal = axis === 'horizontal'
    const axisLength = horizontal ? width : height
    if (!amount || amount >= axisLength) return Number.POSITIVE_INFINITY

    const crossStart = Math.floor((horizontal ? height : width) * 0.06)
    const crossEnd = (horizontal ? height : width) - crossStart
    const alongLength = axisLength - amount
    const alongStep = Math.max(1, Math.floor(alongLength / 180))
    const crossStep = Math.max(1, Math.floor((crossEnd - crossStart) / 48))
    const budget = Number.isFinite(limit) ? limit : Number.POSITIVE_INFINITY
    // Valid lower bound on the final mean: every remaining term is >= 0, so the final sum is at
    // least the partial sum and the final mean is at least partialSum / totalSamples.
    const totalSamples = Math.ceil(alongLength / alongStep) * Math.ceil((crossEnd - crossStart) / crossStep)
    let difference = 0
    let samples = 0
    let check = FINE_EARLY_CHECK

    if (horizontal) {
      const previousOffset = shift > 0 ? amount : 0
      const currentOffset = shift > 0 ? 0 : amount
      for (let cross = crossStart; cross < crossEnd; cross += crossStep) {
        let previousIndex = cross * width + previousOffset
        let currentIndex = cross * width + currentOffset
        for (let along = 0; along < alongLength; along += alongStep) {
          difference += Math.abs(previous[previousIndex] - current[currentIndex])
          previousIndex += alongStep
          currentIndex += alongStep
          samples++
          if (--check === 0) {
            if (difference > budget * totalSamples) return Number.POSITIVE_INFINITY
            check = FINE_EARLY_CHECK
          }
        }
      }
    } else {
      let previousRow = (shift > 0 ? amount : 0) * width
      let currentRow = (shift > 0 ? 0 : amount) * width
      const rowStep = alongStep * width
      for (let along = 0; along < alongLength; along += alongStep) {
        let previousIndex = previousRow + crossStart
        let currentIndex = currentRow + crossStart
        for (let cross = crossStart; cross < crossEnd; cross += crossStep) {
          difference += Math.abs(previous[previousIndex] - current[currentIndex])
          previousIndex += crossStep
          currentIndex += crossStep
          samples++
          if (--check === 0) {
            if (difference > budget * totalSamples) return Number.POSITIVE_INFINITY
            check = FINE_EARLY_CHECK
          }
        }
        previousRow += rowStep
        currentRow += rowStep
      }
    }
    return samples ? difference / samples : Number.POSITIVE_INFINITY
  }

  function scoreStill(previous, current) {
    const step = Math.max(1, Math.floor(previous.length / 12000))
    let difference = 0
    let samples = 0
    for (let index = 0; index < previous.length; index += step) {
      difference += Math.abs(previous[index] - current[index])
      samples++
    }
    return samples ? difference / samples : 0
  }

  // Mean gray value of every row (vertical scrolling) or column (horizontal scrolling).
  function axisProfile(gray, width, height, axis) {
    const horizontal = axis === 'horizontal'
    const length = horizontal ? width : height
    const cross = horizontal ? height : width
    const profile = new Float64Array(length)
    if (horizontal) {
      // Walk the frame row by row and accumulate into the column totals: the old loop re-walked
      // the whole frame once per column with a `width` stride, so every sample missed the cache.
      for (let row = 0; row < height; row++) {
        const start = row * width
        for (let column = 0; column < width; column++) profile[column] += gray[start + column]
      }
    } else {
      for (let row = 0; row < length; row++) {
        const start = row * width
        const end = start + width
        let sum = 0
        for (let index = start; index < end; index++) sum += gray[index]
        profile[row] = sum
      }
    }
    for (let line = 0; line < length; line++) profile[line] /= cross
    return profile
  }

  // The exhaustive scan used to explore positive amounts ascending, then negative amounts
  // ascending, and kept the first shift on a score tie. The enumeration below keeps that order,
  // and the bounded insertion is stable for equal scores, so repeated patterns resolve exactly
  // as before.
  //
  // Returns the exact best COARSE_KEEP candidates sorted by (score, order). An aborted candidate
  // provably cannot belong to that prefix: its partial sum already exceeds `cutoff * total`, and
  // the final mean is at least `partialSum / total`, so it can only finish above the cutoff. The
  // cutoff is the worst score currently kept, and a kept score can only fall.
  function coarseCandidates(previousProfile, currentProfile, axisLength, minimumShift, maximumShift) {
    const keptShifts = new Int32Array(COARSE_KEEP)
    const keptScores = new Float64Array(COARSE_KEEP)
    let kept = 0

    for (let pass = 0; pass < 2; pass++) {
      const sign = pass === 0 ? 1 : -1
      for (let amount = minimumShift; amount <= maximumShift; amount++) {
        const shift = amount * sign
        const alongLength = axisLength - amount
        const stride = Math.max(1, Math.floor(alongLength / COARSE_PROFILE_SAMPLES))
        const total = Math.ceil(alongLength / stride)
        const cutoff = kept < COARSE_KEEP ? Number.POSITIVE_INFINITY : keptScores[kept - 1]
        let previousIndex = shift > 0 ? amount : 0
        let currentIndex = shift > 0 ? 0 : amount
        let difference = 0
        let samples = 0
        let aborted = false
        // The body is unrolled by COARSE_EARLY_CHECK so the lower-bound test costs one
        // multiplication and one branch per block instead of per sample.
        while (samples + COARSE_EARLY_CHECK <= total) {
          for (let step = 0; step < COARSE_EARLY_CHECK; step++) {
            difference += Math.abs(previousProfile[previousIndex] - currentProfile[currentIndex])
            previousIndex += stride
            currentIndex += stride
          }
          samples += COARSE_EARLY_CHECK
          // The bound divides by the *total* sample count, not by the samples seen so far: a
          // large prefix does not mean a large final mean, but the final sum is at least the
          // partial sum and every remaining term is >= 0.
          if (difference > cutoff * total) {
            aborted = true
            break
          }
        }
        if (!aborted) {
          while (samples < total) {
            difference += Math.abs(previousProfile[previousIndex] - currentProfile[currentIndex])
            previousIndex += stride
            currentIndex += stride
            samples++
          }
        } else {
          continue
        }
        const score = difference / samples
        if (kept >= COARSE_KEEP && score >= keptScores[kept - 1]) continue
        let position = kept < COARSE_KEEP ? kept : COARSE_KEEP - 1
        while (position > 0 && keptScores[position - 1] > score) {
          keptScores[position] = keptScores[position - 1]
          keptShifts[position] = keptShifts[position - 1]
          position--
        }
        keptScores[position] = score
        keptShifts[position] = shift
        if (kept < COARSE_KEEP) kept++
      }
    }
    return { shifts: keptShifts, scores: keptScores, count: kept }
  }

  // Shared argument validation for the frame-pair entry points. Kept as one helper so the
  // detector and the matcher cannot drift (and so the diagnostic text exists once).
  function assertFramePair(previous, current, width, height, axis) {
    if (!(previous instanceof Uint8Array) || !(current instanceof Uint8Array)) throw new TypeError('帧数据必须是 Uint8Array')
    if (previous.length !== current.length || previous.length !== width * height) throw new RangeError('帧尺寸不一致')
    if (!['vertical', 'horizontal'].includes(axis)) throw new TypeError('不支持的拼接方向')
  }

  // One line is "stuck" when the two frames agree on it: a row for vertical scrolling, a
  // column for horizontal scrolling. The mean is taken over the middle 88% of the cross
  // axis because window edges and scrollbars stay noisy even when the band itself is static.
  function stickyLineMask(previous, current, width, height, axis, tolerance) {
    const horizontal = axis === 'horizontal'
    const lineCount = horizontal ? width : height
    const crossCount = horizontal ? height : width
    const crossStart = Math.floor(crossCount * 0.06)
    const crossEnd = crossCount - crossStart
    const crossStep = Math.max(1, Math.floor((crossEnd - crossStart) / STICKY_CROSS_SAMPLES))
    const lineSamples = Math.ceil((crossEnd - crossStart) / crossStep)
    const budget = tolerance * lineSamples
    const mask = new Uint8Array(lineCount)
    for (let line = 0; line < lineCount; line++) {
      let difference = 0
      let samples = 0
      let rejected = false
      for (let cross = crossStart; cross < crossEnd; cross += crossStep) {
        const index = horizontal ? cross * width + line : line * width + cross
        difference += Math.abs(previous[index] - current[index])
        samples++
        // Same non-negative-terms argument as the matcher: once the partial sum exceeds the
        // budget for the whole line, the line cannot average under `tolerance`, so it is not
        // stuck. Busy lines (the overwhelming majority) leave this loop after two samples.
        if (difference > budget) {
          rejected = true
          break
        }
      }
      mask[line] = !rejected && samples && difference / samples <= tolerance ? 1 : 0
    }
    return mask
  }

  // Fixed top/bottom (vertical) or left/right (horizontal) bands, as the number of lines at
  // each edge that did not move between the two frames. `start` is top/left, `end` is
  // bottom/right. Cheap: one sampled pass over both axes, no full frame comparison.
  //
  // Identical lines carry no visual difference wherever they come from, so treating a short
  // run of them at an edge as a sticky band can only skip rows that would look the same -
  // never unique page content. A still frame (every line identical) is reported as no bands
  // because the matcher classifies it before that question is meaningful.
  function detectStickyBands(previous, current, width, height, axis = 'vertical', options = {}) {
    assertFramePair(previous, current, width, height, axis)

    const lineCount = axis === 'horizontal' ? width : height
    const tolerance = Number.isFinite(Number(options.tolerance)) ? Math.max(0, Number(options.tolerance)) : 1.5
    const mask = stickyLineMask(previous, current, width, height, axis, tolerance)
    let start = 0
    while (start < lineCount && mask[start]) start++
    let end = 0
    while (end < lineCount && mask[lineCount - 1 - end]) end++
    if (start + end >= lineCount) return { start: 0, end: 0, axis, tolerance }

    const ratio = Number.isFinite(Number(options.maxBandRatio)) ? Number(options.maxBandRatio) : 0.4
    const maxBand = Math.max(1, Math.min(Math.floor(lineCount / 2) - 1, Math.floor(lineCount * ratio)))
    start = Math.min(start, maxBand)
    end = Math.min(end, maxBand)
    // The two runs meet in the middle: there is no measurable content band, so report nothing
    // rather than a pair that would swallow the frame.
    if (start + end > lineCount - 2) return { start: 0, end: 0, axis, tolerance }
    const minBand = Math.max(2, Math.round(Number(options.minBand) || lineCount * 0.004))
    if (start < minBand) start = 0
    if (end < minBand) end = 0
    return { start, end, axis, tolerance }
  }

  function findBestShift(previous, current, width, height, axis, options = {}) {
    assertFramePair(previous, current, width, height, axis)

    const stillScore = scoreStill(previous, current)
    const stillThreshold = Number(options.stillThreshold) || 2.8
    if (stillScore <= stillThreshold) return { status: 'still', shift: 0, score: stillScore, confidence: 1 }

    const axisLength = axis === 'horizontal' ? width : height
    const minimumShift = Math.max(2, Math.floor(axisLength * 0.004))
    const maximumShift = Math.max(minimumShift, Math.floor(axisLength * (Number(options.maxShiftRatio) || 0.82)))

    const previousProfile = axisProfile(previous, width, height, axis)
    const currentProfile = axisProfile(current, width, height, axis)
    const coarse = coarseCandidates(previousProfile, currentProfile, axisLength, minimumShift, maximumShift)
    if (!coarse.count) return { status: 'failed', shift: 0, score: Infinity, confidence: 0, evaluatedShifts: 0 }

    // Adjacent coarse peaks share most of their refinement window; one evaluation per shift is
    // enough and keeps `secondScore` honest (it must not see the same shift twice).
    const selected = []
    for (let index = 0; index < coarse.count && selected.length < MAX_REFINE_CANDIDATES; index++) {
      const shift = coarse.shifts[index]
      if (selected.some((entry) => Math.abs(entry - shift) <= FINE_WINDOW)) continue
      selected.push(shift)
    }

    const scored = new Set()
    const refined = []
    let evaluatedShifts = 0
    let bestShift = 0
    let bestScore = Number.POSITIVE_INFINITY
    for (const center of selected) {
      for (let shift = center - FINE_WINDOW; shift <= center + FINE_WINDOW; shift++) {
        const amount = Math.abs(shift)
        if (amount < minimumShift || amount > maximumShift || scored.has(shift)) continue
        scored.add(shift)
        evaluatedShifts++
        // A shift next to the running best is excluded from `secondScore` anyway, so it only has
        // to beat the best; every other shift has to beat `bestScore + FINE_SLACK` to matter.
        const nearBest = bestShift !== 0 && shift * bestShift >= 0 && Math.abs(shift - bestShift) <= 5
        const limit = nearBest || !Number.isFinite(bestScore) ? bestScore : bestScore + FINE_SLACK
        const score = scoreShift(previous, current, width, height, axis, shift, limit)
        if (!Number.isFinite(score)) continue
        refined.push({ shift, score })
        if (!bestShift || score < bestScore) {
          bestShift = shift
          bestScore = score
        }
      }
    }
    if (!bestShift || !Number.isFinite(bestScore)) {
      return { status: 'failed', shift: 0, score: Infinity, confidence: 0, evaluatedShifts }
    }

    let secondScore = Number.POSITIVE_INFINITY
    for (const entry of refined) {
      if (entry.shift * bestShift >= 0 && Math.abs(entry.shift - bestShift) <= 5) continue
      secondScore = Math.min(secondScore, entry.score)
    }
    const margin = Number.isFinite(secondScore) ? secondScore - bestScore : 255 - bestScore
    const matchThreshold = Number(options.matchThreshold) || 24
    const minimumMargin = Number(options.minimumMargin) || 0.8
    const accepted = bestScore <= matchThreshold && margin >= minimumMargin
    const confidence = Math.max(0, Math.min(1, ((matchThreshold - bestScore) / matchThreshold) * 0.75 + Math.min(1, margin / 8) * 0.25))

    const result = {
      status: accepted ? 'matched' : 'failed',
      shift: accepted ? bestShift : 0,
      score: bestScore,
      stillScore,
      margin,
      confidence,
      // Observable cost witness: the number of full 2-D score evaluations. The old exhaustive
      // scan evaluated every candidate, so tests can assert the refinement really is bounded.
      evaluatedShifts
    }
    // U02: only a genuine scroll can expose fixed bands; 'still' returned earlier and a failed
    // match has no strip to cut, so the sampled detector runs at most once per captured frame.
    if (accepted) result.sticky = detectStickyBands(previous, current, width, height, axis, options.sticky || {})
    return result
  }

  return { findBestShift, detectStickyBands, scoreShift, toGrayscale }
})

