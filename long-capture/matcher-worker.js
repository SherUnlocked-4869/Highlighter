importScripts('matcher.js')

// 2026-12-08: prefer the Rust/WASM core (native/matcher-wasm, built by
// scripts/build-matcher-wasm.js) when the runtime lets us compile it. The loader is a classic
// script that embeds the wasm as base64, so it needs no fetch() and works from file://.
//
// Long capture must keep working even where WebAssembly compilation is blocked (e.g. a stricter
// CSP than long-capture.html ships), so every failure path here falls back to the JS matcher
// loaded above: a failed import, a failed instantiation, or a failure inside a later call.
const jsMatcher = LongCaptureMatcher
let engine = jsMatcher
try {
  if (typeof importScripts === 'function') importScripts('matcher-wasm.js')
  const wasmMatcher = typeof self !== 'undefined' ? self.LongCaptureMatcherWasm : null
  if (wasmMatcher && wasmMatcher.available) engine = wasmMatcher
} catch (error) {
  engine = jsMatcher
}

// The worker keeps the JS gray conversion even when the wasm engine loads: the wasm call has to
// copy the whole RGBA strip into linear memory and the gray result back out, which measured
// 0.72 ms vs 0.54 ms for V8 on a 96x2160 strip. Only the matcher itself is worth accelerating.
function toGrayscale(rgba) {
  return jsMatcher.toGrayscale(rgba)
}

function findBestShift(previous, current, width, height, axis) {
  if (engine !== jsMatcher) {
    try {
      return engine.findBestShift(previous, current, width, height, axis)
    } catch (error) {
      engine = jsMatcher
    }
  }
  return jsMatcher.findBestShift(previous, current, width, height, axis)
}

let previous = null
let width = 0
let height = 0
let axis = 'vertical'
let position = 0
let maxPosition = 0
let pending = null

self.onmessage = (event) => {
  const message = event.data || {}
  if (message.type === 'reset') {
    previous = pending = null
    position = maxPosition = 0
    return
  }
  if (message.type === 'commit') {
    if (pending?.id === message.id) {
      ({ frame: previous, width, height, axis, position, maxPosition } = pending)
      pending = null
    }
    return
  }
  if (message.type !== 'frame') return

  // A retry supersedes a proposal that failed to reach the strip store.
  pending = null
  const current = toGrayscale(new Uint8ClampedArray(message.rgba))
  if (!previous) {
    pending = { id: message.id, frame: current, width: message.width, height: message.height,
      axis: message.axis, position: 0, maxPosition: 0 }
    self.postMessage({ id: message.id, status: 'initialized' })
    return
  }
  if (width !== message.width || height !== message.height || axis !== message.axis) {
    self.postMessage({ id: message.id, status: 'size-changed' })
    return
  }

  const result = findBestShift(previous, current, width, height, axis)
  if (result.status === 'matched') {
    // Track the viewport within the stitched extent (as in Snow Shot). A
    // reverse scroll first traverses existing pixels; only overflow is new.
    const candidate = position + result.shift
    const extension = candidate < 0 ? candidate : Math.max(0, candidate - maxPosition)
    const nextPosition = Math.max(0, candidate)
    pending = { id: message.id, frame: current, width, height, axis, position: nextPosition,
      maxPosition: Math.max(maxPosition, candidate) + Math.max(0, -candidate) }
    result.extension = extension
  }
  self.postMessage({ id: message.id, ...result })
}
