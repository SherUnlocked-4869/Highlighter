'use strict'

// Builds native/matcher-wasm (Rust -> wasm32-unknown-unknown) and regenerates the loader that
// the long-capture worker imports: long-capture/matcher-wasm.js.
//
// The wasm bytes are embedded in the loader as base64 on purpose. The long-capture window is a
// file:// document under a `script-src 'self'` CSP, and its matcher worker is a classic worker
// loaded with importScripts(); fetching a sibling .wasm at runtime is not reliable there, while a
// base64 constant is just another same-origin script. A built copy is also dropped in
// native/matcher-wasm/bin/ (git-ignored) so Node can cross-check the embedded bytes against a
// fresh build; the production path never reads it.
//
// Run: node scripts/build-matcher-wasm.js

const { execFileSync } = require('node:child_process')
const { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs')
const path = require('node:path')

const source = path.resolve(__dirname, '../native/matcher-wasm')
const target = path.join(source, 'target')
const binaryDirectory = path.join(source, 'bin')
const wasmPath = path.join(
  target, 'wasm32-unknown-unknown', 'release', 'highlighter_matcher_wasm.wasm'
)
const builtPath = path.join(binaryDirectory, 'highlighter_matcher_wasm.wasm')
const loaderPath = path.resolve(__dirname, '../long-capture/matcher-wasm.js')
const temporaryLoaderPath = path.join(path.dirname(loaderPath), `.matcher-wasm-${process.pid}.tmp.js`)

const BASE64_LINE_LENGTH = 100

const LOADER_TEMPLATE = `// GENERATED FILE - do not edit.
// Built by scripts/build-matcher-wasm.js from native/matcher-wasm/src/lib.rs (Rust, no deps).
// Regenerate with: node scripts/build-matcher-wasm.js
//
// The module is embedded as base64 because the long-capture worker runs from a file:// document
// under a strict CSP, where fetching a sibling .wasm file is not reliable. In Node only, the
// loader also cross-checks the embedded bytes against a freshly built copy when one is present
// (HIGHLIGHTER_MATCHER_WASM_FILE or native/matcher-wasm/bin/); a mismatch is reported through
// \`available === false\` so the tests catch a stale embedded artifact instead of silently
// validating the wrong module.
(function (root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  else root.LongCaptureMatcherWasm = api
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict'

  const WASM_BASE64 =
__BASE64_LITERAL__
  const WASM_BYTE_LENGTH = __WASM_BYTE_LENGTH__
  const OUT_BYTES = 72

  // Outcome record layout; keep in sync with OUT_BYTES and the offsets in lib.rs.
  const STATUS_STILL = 0
  const STATUS_FAILED_COARSE = 1
  const STATUS_MATCHED = 2
  const STATUS_FAILED_SCORED = 3
  const OFFSET_STATUS = 0
  const OFFSET_SHIFT = 4
  const OFFSET_SCORE = 8
  const OFFSET_STILL_SCORE = 16
  const OFFSET_MARGIN = 24
  const OFFSET_CONFIDENCE = 32
  const OFFSET_EVALUATED = 40
  const OFFSET_HAS_STICKY = 44
  const OFFSET_STICKY_START = 48
  const OFFSET_STICKY_END = 52
  const OFFSET_STICKY_AXIS = 56
  const OFFSET_STICKY_TOLERANCE = 64

  // Must stay in sync with MAX_DIMENSION / MAX_FRAME_BYTES in lib.rs. A frame outside these
  // limits is rejected with a RangeError; the worker then falls back to the JS matcher.
  const MAX_DIMENSION = 65536
  const MAX_FRAME_BYTES = 67108864

  function decodeBase64(text) {
    if (typeof Buffer !== 'undefined') {
      const buffer = Buffer.from(text, 'base64')
      return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    }
    const binary = atob(text)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
    return bytes
  }

  function bytesEqual(left, right) {
    if (left.length !== right.length) return false
    for (let index = 0; index < left.length; index++) {
      if (left[index] !== right[index]) return false
    }
    return true
  }

  function readBuiltWasm() {
    // Node-only development cross-check. Never reachable in the long-capture worker.
    if (typeof process !== 'object' || !process || !process.versions || !process.versions.node) return null
    let filename = null
    try {
      if (process.env && process.env.HIGHLIGHTER_MATCHER_WASM_FILE) {
        filename = process.env.HIGHLIGHTER_MATCHER_WASM_FILE
      } else {
        const builtPath = require('node:path').resolve(
          __dirname, '..', 'native', 'matcher-wasm', 'bin', 'highlighter_matcher_wasm.wasm'
        )
        if (require('node:fs').existsSync(builtPath)) filename = builtPath
      }
      if (!filename) return null
      return new Uint8Array(require('node:fs').readFileSync(filename))
    } catch (error) {
      return null
    }
  }

  const embeddedBytes = decodeBase64(WASM_BASE64)
  const builtBytes = readBuiltWasm()
  const source = builtBytes ? 'file' : 'embedded'

  let instanceExports = null
  let available = false
  let failure = null
  let staleBuild = false
  try {
    if (builtBytes && !bytesEqual(builtBytes, embeddedBytes)) {
      throw new Error(
        'the built matcher wasm differs from the embedded copy; rerun node scripts/build-matcher-wasm.js'
      )
    }
    const bytes = builtBytes || embeddedBytes
    const module = new WebAssembly.Module(bytes)
    const instance = new WebAssembly.Instance(module, {})
    instanceExports = instance.exports
    const required = [
      'memory', 'alloc', 'dealloc', 'to_grayscale', 'find_best_shift', 'detect_sticky_bands'
    ]
    for (const name of required) {
      if (!instanceExports[name]) throw new Error('matcher wasm is missing the ' + name + ' export')
    }
    available = true
  } catch (error) {
    staleBuild = source === 'file' && !!(builtBytes && !bytesEqual(builtBytes, embeddedBytes))
    instanceExports = null
    available = false
    failure = String((error && error.message) || error)
  }

  const buffers = {
    first: { pointer: 0, length: 0 },
    second: { pointer: 0, length: 0 },
    record: { pointer: 0, length: 0 }
  }

  function memoryView() {
    return new Uint8Array(instanceExports.memory.buffer)
  }

  function ensureBuffer(slot, length) {
    if (slot.length >= length) return slot.pointer
    if (slot.pointer) instanceExports.dealloc(slot.pointer, slot.length)
    const pointer = length > 0 ? instanceExports.alloc(length) : 0
    slot.pointer = pointer
    slot.length = length
    if (length > 0 && !pointer) throw new Error('matcher wasm could not allocate ' + length + ' bytes')
    return pointer
  }

  function asBytes(value) {
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    }
    if (value instanceof ArrayBuffer) return new Uint8Array(value)
    throw new TypeError('frame data must be a Uint8Array')
  }

  // Same contract as assertFramePair in long-capture/matcher.js; diagnostics stay English so the
  // generated file does not add un-migrated UI text to the i18n gate.
  function assertFramePair(previous, current, width, height, axis) {
    if (!(previous instanceof Uint8Array) || !(current instanceof Uint8Array)) {
      throw new TypeError('frame data must be a Uint8Array')
    }
    if (previous.length !== current.length || previous.length !== width * height) {
      throw new RangeError('frame dimensions do not match')
    }
    if (!['vertical', 'horizontal'].includes(axis)) throw new TypeError('unsupported stitching axis')
  }

  function assertSupportedSize(width, height) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
      width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_FRAME_BYTES) {
      throw new RangeError('matcher wasm: frame size out of range')
    }
  }

  function readRecord() {
    const view = new DataView(instanceExports.memory.buffer, buffers.record.pointer, OUT_BYTES)
    return {
      status: view.getInt32(OFFSET_STATUS, true),
      shift: view.getInt32(OFFSET_SHIFT, true),
      score: view.getFloat64(OFFSET_SCORE, true),
      stillScore: view.getFloat64(OFFSET_STILL_SCORE, true),
      margin: view.getFloat64(OFFSET_MARGIN, true),
      confidence: view.getFloat64(OFFSET_CONFIDENCE, true),
      evaluatedShifts: view.getInt32(OFFSET_EVALUATED, true),
      hasSticky: view.getInt32(OFFSET_HAS_STICKY, true),
      stickyStart: view.getInt32(OFFSET_STICKY_START, true),
      stickyEnd: view.getInt32(OFFSET_STICKY_END, true),
      stickyAxis: view.getInt32(OFFSET_STICKY_AXIS, true),
      stickyTolerance: view.getFloat64(OFFSET_STICKY_TOLERANCE, true)
    }
  }

  // Copies both frames into the wasm heap and returns the pointers; allocation can grow memory,
  // so every view is created after the last allocation in the caller.
  function copyFrames(previous, current, width, height, axis) {
    assertFramePair(previous, current, width, height, axis)
    assertSupportedSize(width, height)
    const length = width * height
    const first = ensureBuffer(buffers.first, length)
    memoryView().set(previous, first)
    const second = ensureBuffer(buffers.second, length)
    memoryView().set(current, second)
    const record = ensureBuffer(buffers.record, OUT_BYTES)
    return { first, second, record }
  }

  function normaliseStickyOptions(sticky, lineCount) {
    const options = sticky || {}
    const rawTolerance = Number(options.tolerance)
    const tolerance = Number.isFinite(rawTolerance) ? Math.max(0, rawTolerance) : 1.5
    const rawRatio = Number(options.maxBandRatio)
    const maxBandRatio = Number.isFinite(rawRatio) ? rawRatio : 0.4
    const minBand = Math.max(2, Math.round(Number(options.minBand) || lineCount * 0.004))
    return { tolerance, maxBandRatio, minBand }
  }

  function buildMatchResult(record, axis) {
    if (record.status === STATUS_STILL) {
      return { status: 'still', shift: 0, score: record.stillScore, confidence: 1 }
    }
    if (record.status === STATUS_FAILED_COARSE) {
      return {
        status: 'failed',
        shift: 0,
        score: Number.POSITIVE_INFINITY,
        confidence: 0,
        evaluatedShifts: 0
      }
    }
    if (record.status === STATUS_FAILED_SCORED && !Number.isFinite(record.score)) {
      return {
        status: 'failed',
        shift: 0,
        score: Number.POSITIVE_INFINITY,
        confidence: 0,
        evaluatedShifts: record.evaluatedShifts
      }
    }
    const result = {
      status: record.status === STATUS_MATCHED ? 'matched' : 'failed',
      shift: record.status === STATUS_MATCHED ? record.shift : 0,
      score: record.score,
      stillScore: record.stillScore,
      margin: record.margin,
      confidence: record.confidence,
      evaluatedShifts: record.evaluatedShifts
    }
    if (record.status === STATUS_MATCHED && record.hasSticky) {
      result.sticky = {
        start: record.stickyStart,
        end: record.stickyEnd,
        axis,
        tolerance: record.stickyTolerance
      }
    }
    return result
  }

  function toGrayscale(rgba) {
    if (!available) throw new Error('matcher wasm is unavailable: ' + failure)
    const bytes = asBytes(rgba)
    const grayLength = Math.floor(bytes.length / 4)
    const input = ensureBuffer(buffers.first, bytes.length)
    if (bytes.length > 0) memoryView().set(bytes, input)
    const output = ensureBuffer(buffers.second, grayLength)
    const status = instanceExports.to_grayscale(input, bytes.length, output)
    if (status !== 0) throw new Error('matcher wasm to_grayscale failed with status ' + status)
    return memoryView().slice(output, output + grayLength)
  }

  function findBestShift(previous, current, width, height, axis, options) {
    if (!available) throw new Error('matcher wasm is unavailable: ' + failure)
    if (options === undefined) options = {}
    const stillThreshold = Number(options.stillThreshold) || 2.8
    const maxShiftRatio = Number(options.maxShiftRatio) || 0.82
    const matchThreshold = Number(options.matchThreshold) || 24
    const minimumMargin = Number(options.minimumMargin) || 0.8
    const horizontal = axis === 'horizontal'
    const sticky = normaliseStickyOptions(options.sticky, horizontal ? width : height)
    const pointers = copyFrames(previous, current, width, height, axis)
    const status = instanceExports.find_best_shift(
      pointers.first,
      pointers.second,
      width,
      height,
      horizontal ? 1 : 0,
      stillThreshold,
      maxShiftRatio,
      matchThreshold,
      minimumMargin,
      sticky.tolerance,
      sticky.maxBandRatio,
      sticky.minBand,
      pointers.record
    )
    if (status !== 0) throw new Error('matcher wasm find_best_shift failed with status ' + status)
    return buildMatchResult(readRecord(), axis)
  }

  function detectStickyBands(previous, current, width, height, axis, options) {
    if (!available) throw new Error('matcher wasm is unavailable: ' + failure)
    if (axis === undefined) axis = 'vertical'
    if (options === undefined) options = {}
    const horizontal = axis === 'horizontal'
    const sticky = normaliseStickyOptions(options, horizontal ? width : height)
    const pointers = copyFrames(previous, current, width, height, axis)
    const status = instanceExports.detect_sticky_bands(
      pointers.first,
      pointers.second,
      width,
      height,
      horizontal ? 1 : 0,
      sticky.tolerance,
      sticky.maxBandRatio,
      sticky.minBand,
      pointers.record
    )
    if (status !== 0) throw new Error('matcher wasm detect_sticky_bands failed with status ' + status)
    const record = readRecord()
    return {
      start: record.stickyStart,
      end: record.stickyEnd,
      axis,
      tolerance: record.stickyTolerance
    }
  }

  return {
    available,
    wasmByteLength: embeddedBytes.length,
    source,
    staleBuild,
    error: failure,
    findBestShift,
    detectStickyBands,
    toGrayscale
  }
})
`

execFileSync('cargo', [
  'build', '--locked', '--release', '--target', 'wasm32-unknown-unknown',
  '--manifest-path', path.join(source, 'Cargo.toml'), '--target-dir', target
], { stdio: 'inherit', windowsHide: true })

const wasmBytes = readFileSync(wasmPath)
// Fail the build (not the worker) if the toolchain emits something the runtime cannot compile.
new WebAssembly.Module(wasmBytes)

mkdirSync(binaryDirectory, { recursive: true })
const temporaryBinaryPath = path.join(binaryDirectory, `.built-${process.pid}.tmp.wasm`)
try {
  copyFileSync(wasmPath, temporaryBinaryPath)
  renameSync(temporaryBinaryPath, builtPath)
} finally {
  rmSync(temporaryBinaryPath, { force: true })
}

const base64 = wasmBytes.toString('base64')
const chunks = base64.match(new RegExp('.{1,' + BASE64_LINE_LENGTH + '}', 'g')) || []
const base64Literal = chunks
  .map((chunk, index) => `    '${chunk}'${index === chunks.length - 1 ? '' : ' +'}`)
  .join('\n')
const loader = LOADER_TEMPLATE
  .replace('__BASE64_LITERAL__', () => base64Literal)
  .replace('__WASM_BYTE_LENGTH__', () => String(wasmBytes.length))

try {
  writeFileSync(temporaryLoaderPath, loader)
  renameSync(temporaryLoaderPath, loaderPath)
} finally {
  rmSync(temporaryLoaderPath, { force: true })
}

// Reload the freshly written loader once so a broken template fails the build itself.
delete require.cache[require.resolve(loaderPath)]
const loaded = require(loaderPath)
if (!loaded.available) {
  throw new Error('generated matcher wasm loader did not instantiate: ' + loaded.error)
}
if (loaded.wasmByteLength !== wasmBytes.length) {
  throw new Error('generated loader embedded ' + loaded.wasmByteLength + ' bytes, expected ' + wasmBytes.length)
}

console.log(
  `matcher wasm: ${wasmBytes.length} bytes wasm, ${base64.length} bytes base64, ` +
  `${Buffer.byteLength(loader)} bytes loader -> ${path.relative(process.cwd(), loaderPath)}`
)
