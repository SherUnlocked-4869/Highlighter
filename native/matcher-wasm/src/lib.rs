//! Rust/WASM port of `long-capture/matcher.js` (the long-capture scroll matcher).
//!
//! The JS file is the exact behavioural contract: this crate reproduces its algorithm, its
//! iteration order and its `f64` evaluation order so that decisions are identical and the
//! reported scores are bit-identical. `test/f10-matcher-wasm.test.js` pins that over a
//! deterministic corpus. Do not "improve" the algorithm here: a tuning change must land in the
//! JS matcher first, then be mirrored here.
//!
//! ## ABI (all pointers are offsets into the wasm linear memory this module exports as `memory`)
//!
//! * `alloc(len) -> ptr` / `dealloc(ptr, len)` - a 1-byte-aligned allocator for the JS wrapper.
//! * `to_grayscale(rgba_ptr, rgba_len, out_ptr) -> status` - writes `floor(rgba_len / 4)` bytes.
//! * `find_best_shift(...) -> status` - see the function below; writes the outcome record.
//! * `detect_sticky_bands(...) -> status` - writes the sticky record.
//!
//! Status codes returned from the exported functions: `0` success, negative = rejected input
//! (the JS wrapper throws, and the worker falls back to the JS matcher). The module never
//! unwinds across the boundary: every input is range-checked before it is read.
//!
//! ## Outcome record (72 bytes, little endian; written with unaligned writes)
//!
//! ```text
//! offset size field
//!  0     4   status    0 still | 1 failed before refinement | 2 matched | 3 failed with score
//!  4     4   shift     i32 (0 unless status == 2)
//!  8     8   score     f64
//! 16     8   stillScore f64
//! 24     8   margin    f64
//! 32     8   confidence f64
//! 40     4   evaluatedShifts i32
//! 44     4   hasSticky i32
//! 48     4   stickyStart i32
//! 52     4   stickyEnd i32
//! 56     4   stickyAxis i32 (0 vertical, 1 horizontal)
//! 60     4   (reserved)
//! 64     8   stickyTolerance f64
//! ```
#![allow(clippy::missing_safety_doc)]

use std::alloc::{alloc as heap_alloc, dealloc as heap_dealloc, Layout};
use std::ptr;

/// Bytes the JS wrapper must allocate for `find_best_shift` / `detect_sticky_bands` output.
pub const OUT_BYTES: usize = 72;

const STATUS_STILL: i32 = 0;
const STATUS_FAILED_COARSE: i32 = 1;
const STATUS_MATCHED: i32 = 2;
const STATUS_FAILED_SCORED: i32 = 3;
const STATUS_INVALID: i32 = -1;

// Algorithm constants. These mirror long-capture/matcher.js exactly.
const COARSE_PROFILE_SAMPLES: i64 = 720;
const COARSE_KEEP: usize = 32;
const COARSE_EARLY_CHECK: i64 = 8;
const FINE_WINDOW: i32 = 4;
const MAX_REFINE_CANDIDATES: usize = 8;
const FINE_EARLY_CHECK: i64 = 48;
const FINE_SLACK: f64 = 8.0;
const STICKY_CROSS_SAMPLES: i64 = 48;

// Safety limits. The production analysis strip is at most a few thousand lines; anything larger
// is rejected here and the JS matcher (which has no such limit) takes over.
const MAX_DIMENSION: usize = 65536;
const MAX_FRAME_BYTES: usize = 1 << 26;
const MAX_SHIFT_LIMIT: i64 = 4_000_000;

#[cfg(target_arch = "wasm32")]
fn linear_memory_bytes() -> usize {
    // Reading the current memory size is always valid in wasm.
    core::arch::wasm32::memory_size(0) * 65536
}

#[cfg(not(target_arch = "wasm32"))]
fn linear_memory_bytes() -> usize {
    // Host builds (cargo check/test) never receive real wasm pointers; keep the range check sane.
    usize::MAX / 2
}

fn valid_range(pointer: usize, length: usize) -> bool {
    if length == 0 {
        return true;
    }
    if pointer == 0 {
        return false;
    }
    match pointer.checked_add(length) {
        Some(end) => end <= linear_memory_bytes(),
        None => false,
    }
}

fn valid_dimensions(width: usize, height: usize) -> bool {
    if width == 0 || height == 0 || width > MAX_DIMENSION || height > MAX_DIMENSION {
        return false;
    }
    match width.checked_mul(height) {
        Some(length) => length <= MAX_FRAME_BYTES,
        None => false,
    }
}

/// JS `Math.min` semantics: NaN propagates instead of being ignored like `f64::min`.
#[inline]
fn js_min(left: f64, right: f64) -> f64 {
    if left.is_nan() || right.is_nan() {
        return f64::NAN;
    }
    if right < left {
        right
    } else {
        left
    }
}

/// JS `Math.max` semantics: NaN propagates instead of being ignored like `f64::max`.
#[inline]
fn js_max(left: f64, right: f64) -> f64 {
    if left.is_nan() || right.is_nan() {
        return f64::NAN;
    }
    if right > left {
        right
    } else {
        left
    }
}

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return ptr::null_mut();
    }
    match Layout::from_size_align(len, 1) {
        Ok(layout) => unsafe { heap_alloc(layout) },
        Err(_) => ptr::null_mut(),
    }
}

#[no_mangle]
pub extern "C" fn dealloc(pointer: *mut u8, len: usize) {
    if pointer.is_null() || len == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len, 1) {
        // SAFETY: the pointer/length pair must come from `alloc`; the wrapper owns that contract.
        unsafe { heap_dealloc(pointer, layout) }
    }
}

#[inline]
unsafe fn write_i32(out: *mut u8, offset: usize, value: i32) {
    ptr::write_unaligned(out.add(offset).cast::<i32>(), value);
}

#[inline]
unsafe fn write_f64(out: *mut u8, offset: usize, value: f64) {
    ptr::write_unaligned(out.add(offset).cast::<f64>(), value);
}

/// `Math.round(r * 0.299 + g * 0.587 + b * 0.114)` for 8-bit channel values.
///
/// `r * 0.299 + g * 0.587 + b * 0.114` is in `[0, 255]`, so JS `Math.round` is exactly
/// `floor(value + 0.5)` there (the spec only differs from that for values where `x + 0.5`
/// is not representable, impossible in this range) and the addition cannot round.
#[no_mangle]
pub extern "C" fn to_grayscale(rgba_ptr: *const u8, rgba_len: usize, out_ptr: *mut u8) -> i32 {
    let out_len = rgba_len / 4;
    if !valid_range(rgba_ptr as usize, rgba_len) || !valid_range(out_ptr as usize, out_len) {
        return STATUS_INVALID;
    }
    if out_len == 0 {
        return 0;
    }
    // SAFETY: the two ranges were checked against the current linear memory and do not overlap
    // in the direction that matters (the wrapper always passes distinct buffers).
    unsafe {
        let rgba = std::slice::from_raw_parts(rgba_ptr, rgba_len);
        let gray = std::slice::from_raw_parts_mut(out_ptr, out_len);
        for index in 0..out_len {
            let red = rgba[index * 4] as f64;
            let green = rgba[index * 4 + 1] as f64;
            let blue = rgba[index * 4 + 2] as f64;
            let value = red * 0.299 + green * 0.587 + blue * 0.114;
            gray[index] = (value + 0.5).floor() as u8;
        }
    }
    0
}

fn score_still(previous: &[u8], current: &[u8]) -> f64 {
    let length = previous.len();
    let step = std::cmp::max(1, length / 12000);
    let mut difference = 0.0f64;
    let mut samples = 0usize;
    let mut index = 0usize;
    while index < length {
        difference += (previous[index] as f64 - current[index] as f64).abs();
        samples += 1;
        index += step;
    }
    if samples > 0 {
        difference / samples as f64
    } else {
        0.0
    }
}

/// Mean gray value of every row (vertical) or column (horizontal); mirrors `axisProfile`.
fn axis_profile(gray: &[u8], width: usize, height: usize, horizontal: bool) -> Vec<f64> {
    let length = if horizontal { width } else { height };
    let cross = if horizontal { height } else { width };
    let mut profile = vec![0.0f64; length];
    if horizontal {
        for row in 0..height {
            let start = row * width;
            for column in 0..width {
                profile[column] += gray[start + column] as f64;
            }
        }
    } else {
        for row in 0..length {
            let start = row * width;
            let end = start + width;
            let mut sum = 0.0f64;
            let mut index = start;
            while index < end {
                sum += gray[index] as f64;
                index += 1;
            }
            profile[row] = sum;
        }
    }
    for line in 0..length {
        profile[line] /= cross as f64;
    }
    profile
}

/// One candidate shift scored with the sampled 2-D metric, including the lower-bound early abort.
/// `limit` is the budget the caller needs the final mean to stay under; non-finite disables it.
fn score_shift(
    previous: &[u8],
    current: &[u8],
    width: usize,
    height: usize,
    horizontal: bool,
    shift: i64,
    limit: f64,
) -> f64 {
    let amount = shift.unsigned_abs() as usize;
    let axis_length = if horizontal { width } else { height };
    if amount == 0 || amount >= axis_length {
        return f64::INFINITY;
    }
    let cross_count = if horizontal { height } else { width };
    let cross_start = ((cross_count as f64) * 0.06).floor() as usize;
    let cross_end = cross_count - cross_start;
    let along_length = axis_length - amount;
    let along_step = std::cmp::max(1, along_length / 180);
    let cross_span = cross_end - cross_start;
    let cross_step = std::cmp::max(1, cross_span / 48);
    let budget = if limit.is_finite() { limit } else { f64::INFINITY };
    let total_samples = ((along_length + along_step - 1) / along_step)
        * ((cross_span + cross_step - 1) / cross_step);
    let mut difference = 0.0f64;
    let mut samples = 0usize;
    let mut check = FINE_EARLY_CHECK;

    if horizontal {
        let previous_offset = if shift > 0 { amount } else { 0 };
        let current_offset = if shift > 0 { 0 } else { amount };
        let mut cross = cross_start;
        while cross < cross_end {
            let mut previous_index = cross * width + previous_offset;
            let mut current_index = cross * width + current_offset;
            let mut along = 0usize;
            while along < along_length {
                difference += (previous[previous_index] as f64 - current[current_index] as f64).abs();
                previous_index += along_step;
                current_index += along_step;
                samples += 1;
                check -= 1;
                if check == 0 {
                    if difference > budget * total_samples as f64 {
                        return f64::INFINITY;
                    }
                    check = FINE_EARLY_CHECK;
                }
                along += along_step;
            }
            cross += cross_step;
        }
    } else {
        let mut previous_row = (if shift > 0 { amount } else { 0 }) * width;
        let mut current_row = (if shift > 0 { 0 } else { amount }) * width;
        let row_step = along_step * width;
        let mut along = 0usize;
        while along < along_length {
            let mut previous_index = previous_row + cross_start;
            let mut current_index = current_row + cross_start;
            let mut cross = cross_start;
            while cross < cross_end {
                difference += (previous[previous_index] as f64 - current[current_index] as f64).abs();
                previous_index += cross_step;
                current_index += cross_step;
                samples += 1;
                check -= 1;
                if check == 0 {
                    if difference > budget * total_samples as f64 {
                        return f64::INFINITY;
                    }
                    check = FINE_EARLY_CHECK;
                }
                cross += cross_step;
            }
            previous_row += row_step;
            current_row += row_step;
            along += along_step;
        }
    }
    if samples > 0 {
        difference / samples as f64
    } else {
        f64::INFINITY
    }
}

/// Exact best `COARSE_KEEP` candidates sorted by `(score, enumeration order)`.
///
/// Enumeration order is positive amounts ascending, then negative amounts ascending; the bounded
/// insertion keeps equal scores in that order, matching the original exhaustive scan. A candidate
/// that trips the lower bound cannot join the prefix (its final mean is at least its partial sum
/// over the total sample count, and the cutoff only decreases), so aborting it is exact.
fn coarse_candidates(
    previous_profile: &[f64],
    current_profile: &[f64],
    axis_length: usize,
    minimum_shift: i64,
    maximum_shift: i64,
) -> (usize, [i32; COARSE_KEEP]) {
    let mut kept_shifts = [0i32; COARSE_KEEP];
    let mut kept_scores = [0.0f64; COARSE_KEEP];
    let mut kept = 0usize;
    let axis_length = axis_length as i64;

    for pass in 0..2 {
        let sign = if pass == 0 { 1i64 } else { -1i64 };
        let mut amount = minimum_shift;
        while amount <= maximum_shift {
            let shift = amount * sign;
            let along_length = axis_length - amount;
            let (stride, total) = if along_length <= 0 {
                // JS: Math.max(1, Math.floor(negative / 720)) is 1 and Math.ceil(negative / 1) is
                // the negative length itself; both loops below then run zero times and the
                // `samples ? ... : Infinity` fallback yields Infinity.
                (1i64, along_length)
            } else {
                let stride = std::cmp::max(1, along_length / COARSE_PROFILE_SAMPLES);
                let total = (along_length + stride - 1) / stride;
                (stride, total)
            };
            let cutoff = if kept < COARSE_KEEP {
                f64::INFINITY
            } else {
                kept_scores[kept - 1]
            };
            let mut previous_index: i64 = if shift > 0 { amount } else { 0 };
            let mut current_index: i64 = if shift > 0 { 0 } else { amount };
            let mut difference = 0.0f64;
            let mut samples = 0i64;
            let mut aborted = false;

            while samples + COARSE_EARLY_CHECK <= total {
                let mut step = 0i64;
                while step < COARSE_EARLY_CHECK {
                    difference += (previous_profile[previous_index as usize]
                        - current_profile[current_index as usize])
                        .abs();
                    previous_index += stride;
                    current_index += stride;
                    step += 1;
                }
                samples += COARSE_EARLY_CHECK;
                if difference > cutoff * total as f64 {
                    aborted = true;
                    break;
                }
            }
            if aborted {
                amount += 1;
                continue;
            }
            while samples < total {
                difference += (previous_profile[previous_index as usize]
                    - current_profile[current_index as usize])
                    .abs();
                previous_index += stride;
                current_index += stride;
                samples += 1;
            }
            // JS computes difference / samples here: a candidate with no samples (only possible
            // when maximumShift >= axisLength, i.e. maxShiftRatio >= 1) scores 0 / 0 = NaN, and
            // the insertion below must see that NaN (all comparisons false) exactly as it does in
            // the JS matcher. Do not replace this with Infinity: that changes which candidates
            // survive the COARSE_KEEP prefix and therefore valuatedShifts.
            let score = difference / samples as f64;
            if kept >= COARSE_KEEP && score >= kept_scores[COARSE_KEEP - 1] {
                amount += 1;
                continue;
            }
            let mut position = if kept < COARSE_KEEP {
                kept
            } else {
                COARSE_KEEP - 1
            };
            while position > 0 && kept_scores[position - 1] > score {
                kept_scores[position] = kept_scores[position - 1];
                kept_shifts[position] = kept_shifts[position - 1];
                position -= 1;
            }
            kept_scores[position] = score;
            kept_shifts[position] = shift as i32;
            if kept < COARSE_KEEP {
                kept += 1;
            }
            amount += 1;
        }
    }
    (kept, kept_shifts)
}

struct StickyBands {
    start: i32,
    end: i32,
    axis: i32,
    tolerance: f64,
}

fn empty_sticky(axis: i32, tolerance: f64) -> StickyBands {
    StickyBands {
        start: 0,
        end: 0,
        axis,
        tolerance,
    }
}

/// Mirrors `stickyLineMask` + `detectStickyBands` from the JS matcher.
fn detect_sticky_bands_impl(
    previous: &[u8],
    current: &[u8],
    width: usize,
    height: usize,
    horizontal: bool,
    tolerance: f64,
    max_band_ratio: f64,
    min_band: f64,
) -> StickyBands {
    let axis = if horizontal { 1 } else { 0 };
    let line_count = if horizontal { width } else { height };
    let cross_count = if horizontal { height } else { width };
    let cross_start = ((cross_count as f64) * 0.06).floor() as usize;
    let cross_end = cross_count - cross_start;
    let cross_span = cross_end - cross_start;
    let cross_step = std::cmp::max(1, cross_span / STICKY_CROSS_SAMPLES as usize);
    let line_samples = (cross_span + cross_step - 1) / cross_step;
    let budget = tolerance * line_samples as f64;
    let mut mask = vec![0u8; line_count];
    for line in 0..line_count {
        let mut difference = 0.0f64;
        let mut samples = 0usize;
        let mut rejected = false;
        let mut cross = cross_start;
        while cross < cross_end {
            let index = if horizontal {
                cross * width + line
            } else {
                line * width + cross
            };
            difference += (previous[index] as f64 - current[index] as f64).abs();
            samples += 1;
            if difference > budget {
                rejected = true;
                break;
            }
            cross += cross_step;
        }
        mask[line] = if !rejected && samples > 0 && difference / samples as f64 <= tolerance {
            1
        } else {
            0
        };
    }

    let mut start = 0usize;
    while start < line_count && mask[start] == 1 {
        start += 1;
    }
    let mut end = 0usize;
    while end < line_count && mask[line_count - 1 - end] == 1 {
        end += 1;
    }
    if start + end >= line_count {
        return empty_sticky(axis, tolerance);
    }

    // Math.max(1, Math.min(Math.floor(lineCount / 2) - 1, Math.floor(lineCount * ratio)))
    let half_minus = ((line_count as f64) / 2.0).floor() - 1.0;
    let scaled = ((line_count as f64) * max_band_ratio).floor();
    let max_band_f = js_max(1.0, js_min(half_minus, scaled));
    let max_band: i64 = if max_band_f >= line_count as f64 {
        line_count as i64
    } else {
        max_band_f as i64
    };
    let mut start = start as i64;
    let mut end = end as i64;
    if start > max_band {
        start = max_band;
    }
    if end > max_band {
        end = max_band;
    }
    if start + end > line_count as i64 - 2 {
        return empty_sticky(axis, tolerance);
    }
    // minBand arrives pre-normalised from the wrapper because it depends on `lineCount`.
    if (start as f64) < min_band {
        start = 0;
    }
    if (end as f64) < min_band {
        end = 0;
    }
    StickyBands {
        start: start as i32,
        end: end as i32,
        axis,
        tolerance,
    }
}

struct MatchOutcome {
    status: i32,
    shift: i32,
    score: f64,
    still_score: f64,
    margin: f64,
    confidence: f64,
    evaluated_shifts: i32,
    sticky: Option<StickyBands>,
}

fn failed_outcome(status: i32, evaluated_shifts: i32) -> MatchOutcome {
    MatchOutcome {
        status,
        shift: 0,
        score: f64::INFINITY,
        still_score: 0.0,
        margin: 0.0,
        confidence: 0.0,
        evaluated_shifts,
        sticky: None,
    }
}

#[allow(clippy::too_many_arguments)]
fn find_best_shift_impl(
    previous: &[u8],
    current: &[u8],
    width: usize,
    height: usize,
    horizontal: bool,
    still_threshold: f64,
    max_shift_ratio: f64,
    match_threshold: f64,
    minimum_margin: f64,
    sticky_tolerance: f64,
    sticky_max_band_ratio: f64,
    sticky_min_band: f64,
) -> Result<MatchOutcome, i32> {
    let axis_length = if horizontal { width } else { height };
    let still_score = score_still(previous, current);
    if still_score <= still_threshold {
        return Ok(MatchOutcome {
            status: STATUS_STILL,
            shift: 0,
            score: still_score,
            still_score,
            margin: f64::NAN,
            confidence: 1.0,
            evaluated_shifts: 0,
            sticky: None,
        });
    }

    let minimum_shift_f = js_max(2.0, ((axis_length as f64) * 0.004).floor());
    let minimum_shift = minimum_shift_f as i64;
    let maximum_shift_f = js_max(
        minimum_shift_f,
        ((axis_length as f64) * max_shift_ratio).floor(),
    );
    if !maximum_shift_f.is_finite() || maximum_shift_f > MAX_SHIFT_LIMIT as f64 {
        return Err(STATUS_INVALID);
    }
    let maximum_shift = maximum_shift_f as i64;

    let previous_profile = axis_profile(previous, width, height, horizontal);
    let current_profile = axis_profile(current, width, height, horizontal);
    let (count, shifts) = coarse_candidates(
        &previous_profile,
        &current_profile,
        axis_length,
        minimum_shift,
        maximum_shift,
    );
    if count == 0 {
        return Ok(failed_outcome(STATUS_FAILED_COARSE, 0));
    }

    let mut selected = [0i32; MAX_REFINE_CANDIDATES];
    let mut selected_len = 0usize;
    let mut index = 0usize;
    while index < count && selected_len < MAX_REFINE_CANDIDATES {
        let shift = shifts[index];
        let mut duplicate = false;
        let mut entry = 0usize;
        while entry < selected_len {
            if (selected[entry] - shift).abs() <= FINE_WINDOW {
                duplicate = true;
                break;
            }
            entry += 1;
        }
        if !duplicate {
            selected[selected_len] = shift;
            selected_len += 1;
        }
        index += 1;
    }

    // At most 8 windows of 9 shifts, and selection keeps centres more than 4 apart, so this is
    // bounded by 8 * 9 = 72 distinct candidates.
    const MAX_EVALUATED: usize = MAX_REFINE_CANDIDATES * 9;
    let mut scored = [0i32; MAX_EVALUATED];
    let mut scored_len = 0usize;
    let mut refined_shifts = [0i32; MAX_EVALUATED];
    let mut refined_scores = [0.0f64; MAX_EVALUATED];
    let mut refined_len = 0usize;
    let mut evaluated_shifts = 0i32;
    let mut best_shift = 0i32;
    let mut best_score = f64::INFINITY;

    for center_index in 0..selected_len {
        let center = selected[center_index];
        let mut shift = center - FINE_WINDOW;
        while shift <= center + FINE_WINDOW {
            let amount = shift.unsigned_abs() as i64;
            let already_scored = {
                let mut found = false;
                let mut entry = 0usize;
                while entry < scored_len {
                    if scored[entry] == shift {
                        found = true;
                        break;
                    }
                    entry += 1;
                }
                found
            };
            if amount < minimum_shift || amount > maximum_shift || already_scored {
                shift += 1;
                continue;
            }
            scored[scored_len] = shift;
            scored_len += 1;
            evaluated_shifts += 1;
            // A shift next to the running best is excluded from `secondScore` anyway, so it only
            // has to beat the best; every other shift has to beat `bestScore + FINE_SLACK`.
            let near_best = best_shift != 0
                && (shift > 0) == (best_shift > 0)
                && (shift - best_shift).abs() <= 5;
            let limit = if near_best || !best_score.is_finite() {
                best_score
            } else {
                best_score + FINE_SLACK
            };
            let score = score_shift(
                previous,
                current,
                width,
                height,
                horizontal,
                shift as i64,
                limit,
            );
            if !score.is_finite() {
                shift += 1;
                continue;
            }
            refined_shifts[refined_len] = shift;
            refined_scores[refined_len] = score;
            refined_len += 1;
            if best_shift == 0 || score < best_score {
                best_shift = shift;
                best_score = score;
            }
            shift += 1;
        }
    }

    if best_shift == 0 || !best_score.is_finite() {
        return Ok(failed_outcome(STATUS_FAILED_SCORED, evaluated_shifts));
    }

    let mut second_score = f64::INFINITY;
    for entry in 0..refined_len {
        let shift = refined_shifts[entry];
        if (shift > 0) == (best_shift > 0) && (shift - best_shift).abs() <= 5 {
            continue;
        }
        second_score = js_min(second_score, refined_scores[entry]);
    }
    let margin = if second_score.is_finite() {
        second_score - best_score
    } else {
        255.0 - best_score
    };
    let accepted = best_score <= match_threshold && margin >= minimum_margin;
    let confidence = js_max(
        0.0,
        js_min(
            1.0,
            ((match_threshold - best_score) / match_threshold) * 0.75
                + js_min(1.0, margin / 8.0) * 0.25,
        ),
    );
    let sticky = if accepted {
        Some(detect_sticky_bands_impl(
            previous,
            current,
            width,
            height,
            horizontal,
            sticky_tolerance,
            sticky_max_band_ratio,
            sticky_min_band,
        ))
    } else {
        None
    };
    Ok(MatchOutcome {
        status: if accepted {
            STATUS_MATCHED
        } else {
            STATUS_FAILED_SCORED
        },
        shift: if accepted { best_shift } else { 0 },
        score: best_score,
        still_score,
        margin,
        confidence,
        evaluated_shifts,
        sticky,
    })
}

unsafe fn write_outcome(out: *mut u8, outcome: &MatchOutcome) {
    write_i32(out, 0, outcome.status);
    write_i32(out, 4, outcome.shift);
    write_f64(out, 8, outcome.score);
    write_f64(out, 16, outcome.still_score);
    write_f64(out, 24, outcome.margin);
    write_f64(out, 32, outcome.confidence);
    write_i32(out, 40, outcome.evaluated_shifts);
    match &outcome.sticky {
        Some(sticky) => {
            write_i32(out, 44, 1);
            write_i32(out, 48, sticky.start);
            write_i32(out, 52, sticky.end);
            write_i32(out, 56, sticky.axis);
            write_f64(out, 64, sticky.tolerance);
        }
        None => {
            write_i32(out, 44, 0);
            write_i32(out, 48, 0);
            write_i32(out, 52, 0);
            write_i32(out, 56, 0);
            write_f64(out, 64, 0.0);
        }
    }
}

/// Matcher entry point. Out-parameters are encoded in the 72-byte record described at the top.
///
/// `sticky_*` arguments are the already-normalised options; `sticky_min_band` is passed in because
/// the JS side derives it from the line count (`Math.max(2, Math.round(minBand || lineCount *
/// 0.004))`), which keeps this function identical to the JS pipeline.
#[no_mangle] // The `ordered` arguments are part of the ABI documented above.
#[allow(clippy::too_many_arguments)]
pub extern "C" fn find_best_shift(
    previous_ptr: *const u8,
    current_ptr: *const u8,
    width: usize,
    height: usize,
    axis: u32,
    still_threshold: f64,
    max_shift_ratio: f64,
    match_threshold: f64,
    minimum_margin: f64,
    sticky_tolerance: f64,
    sticky_max_band_ratio: f64,
    sticky_min_band: f64,
    out_ptr: *mut u8,
) -> i32 {
    if axis > 1 || !valid_dimensions(width, height) {
        return STATUS_INVALID;
    }
    let frame_len = width * height;
    if !valid_range(previous_ptr as usize, frame_len)
        || !valid_range(current_ptr as usize, frame_len)
        || !valid_range(out_ptr as usize, OUT_BYTES)
    {
        return STATUS_INVALID;
    }
    // SAFETY: both frame ranges were validated against the current linear memory.
    let previous = unsafe { std::slice::from_raw_parts(previous_ptr, frame_len) };
    let current = unsafe { std::slice::from_raw_parts(current_ptr, frame_len) };
    match find_best_shift_impl(
        previous,
        current,
        width,
        height,
        axis == 1,
        still_threshold,
        max_shift_ratio,
        match_threshold,
        minimum_margin,
        sticky_tolerance,
        sticky_max_band_ratio,
        sticky_min_band,
    ) {
        Ok(outcome) => {
            // SAFETY: `out_ptr` was validated for OUT_BYTES above.
            unsafe { write_outcome(out_ptr, &outcome) };
            0
        }
        Err(code) => code,
    }
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn detect_sticky_bands(
    previous_ptr: *const u8,
    current_ptr: *const u8,
    width: usize,
    height: usize,
    axis: u32,
    tolerance: f64,
    max_band_ratio: f64,
    min_band: f64,
    out_ptr: *mut u8,
) -> i32 {
    if axis > 1 || !valid_dimensions(width, height) {
        return STATUS_INVALID;
    }
    let frame_len = width * height;
    if !valid_range(previous_ptr as usize, frame_len)
        || !valid_range(current_ptr as usize, frame_len)
        || !valid_range(out_ptr as usize, OUT_BYTES)
    {
        return STATUS_INVALID;
    }
    // SAFETY: ranges validated above.
    let previous = unsafe { std::slice::from_raw_parts(previous_ptr, frame_len) };
    let current = unsafe { std::slice::from_raw_parts(current_ptr, frame_len) };
    let sticky = detect_sticky_bands_impl(
        previous,
        current,
        width,
        height,
        axis == 1,
        tolerance,
        max_band_ratio,
        min_band,
    );
    // Reuse the match record layout: status 0, shift 0, score 0, ... sticky fields.
    let outcome = MatchOutcome {
        status: 0,
        shift: 0,
        score: 0.0,
        still_score: 0.0,
        margin: 0.0,
        confidence: 0.0,
        evaluated_shifts: 0,
        sticky: Some(sticky),
    };
    // SAFETY: `out_ptr` was validated for OUT_BYTES above.
    unsafe { write_outcome(out_ptr, &outcome) };
    0
}
