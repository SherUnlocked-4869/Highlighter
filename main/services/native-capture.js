'use strict'

// Thin Node-side client for native/capture-helper (Rust). It replaces the screenshot-desktop
// helper in the native Windows capture path: that helper is a C# program embedded in a .bat
// file, so every capture spawned cmd.exe + csc.exe, compiled a fresh copy and round-tripped a
// PNG through a temporary directory. This helper is one process spawn, one BitBlt and one
// streaming PNG encode to stdout.
//
// The module deliberately never throws for helper problems: every function resolves a
// discriminated result so the capture domain can fall back to the screenshot-desktop path (and
// then to Electron's desktopCapturer) exactly as it did before the Rust helper existed.

const fs = require('node:fs')
const path = require('node:path')

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const DEFAULT_LIST_TIMEOUT_MS = 3000
const DEFAULT_CAPTURE_TIMEOUT_MS = 6000
const DEFAULT_MAX_PNG_BYTES = 96 * 1024 * 1024
const MAX_LIST_BYTES = 32 * 1024
// Device names come from EnumDisplayMonitors (e.g. `\\.\DISPLAY1`); accepting only that shape
// here means a malformed environment value can never become a helper argument.
const DISPLAY_DEVICE_PATTERN = /^(?:\\{1,2}\.\\)?DISPLAY\d+$/
const DISPLAY_INTEGER_PATTERN = /^-?\d+$/
const DISPLAY_SCALE_PATTERN = /^\d+(?:[.,]\d+)?$/

// Dev checkouts build into native/capture-helper/bin (gitignored); packaged builds put the
// executable into process.resourcesPath/native/capture-helper through extraResources. The
// packaged copy wins only when it exists, so one module serves both layouts without asking
// Electron whether the app is packaged.
function defaultExecutable() {
  const packaged = process.resourcesPath
    ? path.join(process.resourcesPath, 'native', 'capture-helper', 'HighlighterCaptureHelper.exe')
    : null
  if (packaged && fs.existsSync(packaged)) return packaged
  return path.join(__dirname, '..', '..', 'native', 'capture-helper', 'bin', 'HighlighterCaptureHelper.exe')
}

function executableFor({ appRoot, resourcesPath, packaged, helperPath } = {}) {
  if (helperPath) return helperPath
  if (appRoot || resourcesPath) {
    return path.join(appRoot || resourcesPath, 'native', 'capture-helper', ...(packaged ? [] : ['bin']), 'HighlighterCaptureHelper.exe')
  }
  return defaultExecutable()
}

// Same record format as screenshot-desktop's `listDisplays()` output:
//   DEVICE;top;right;bottom;left;dpiScale
// Parsed independently (rather than only reusing screenshot-desktop's parser) because this
// module must stay usable when the legacy dependency is unavailable.
function parseDisplayRecords(text) {
  const displays = []
  for (const line of String(text || '').split(/\r\n|\n|\r/)) {
    const fields = line.trim().split(';').map((field) => field.trim())
    const id = fields[0]
    if (!DISPLAY_DEVICE_PATTERN.test(id)) continue
    if (fields.length !== 6 ||
        !fields.slice(1, 5).every((field) => DISPLAY_INTEGER_PATTERN.test(field)) ||
        !DISPLAY_SCALE_PATTERN.test(fields[5])) {
      throw new Error(`Invalid capture helper display record for ${id}`)
    }
    const [top, right, bottom, left] = fields.slice(1, 5).map(Number)
    const dpiScale = Number(fields[5].replace(',', '.'))
    const width = right - left
    const height = bottom - top
    if (![top, right, bottom, left, width, height].every(Number.isSafeInteger) ||
        width <= 0 || height <= 0 || !Number.isFinite(dpiScale) || dpiScale <= 0) {
      throw new Error(`Invalid capture helper display geometry for ${id}`)
    }
    displays.push({ id, name: id, top, right, bottom, left, dpiScale, width, height })
  }
  if (!displays.length) throw new Error('No capture helper display records found')
  return displays
}

function describeHelperError(error) {
  if (!error) return { code: 'helper-failed', message: 'unknown capture helper error' }
  if (error.code === 'ENOENT') {
    return { code: 'helper-missing', message: 'capture helper executable not found' }
  }
  if (error.killed || error.signal) {
    return { code: 'helper-timeout', message: 'capture helper timed out' }
  }
  if (typeof error.code === 'string') {
    return { code: 'helper-start-failed', message: `${error.code}: ${error.message || ''}`.trim() }
  }
  if (typeof error.code === 'number') {
    const detail = String(error.stderr || '').trim()
    return {
      code: 'helper-failed',
      message: detail || `capture helper exited with code ${error.code}`
    }
  }
  return { code: 'helper-failed', message: String(error.message || error) }
}

function pngInfo(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null
  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)
  if (!(width > 0 && height > 0)) return null
  return { width, height }
}

// `execFile` and `spawn` are injected so the module is unit-testable without a real binary.
// `appRoot`/`resourcesPath`/`packaged` follow the other native helpers in main/services (dev
// builds live in native/<name>/bin, packaged builds in process.resourcesPath/native/<name>).
function createNativeCapture({
  execFile,
  appRoot,
  resourcesPath,
  packaged,
  helperPath,
  listTimeoutMs = DEFAULT_LIST_TIMEOUT_MS,
  captureTimeoutMs = DEFAULT_CAPTURE_TIMEOUT_MS,
  maxPngBytes = DEFAULT_MAX_PNG_BYTES,
  log = () => {}
} = {}) {
  if (typeof execFile !== 'function') throw new TypeError('createNativeCapture needs execFile')
  const executable = executableFor({ appRoot, resourcesPath, packaged, helperPath })

  function listDisplays() {
    return new Promise((resolve) => {
      execFile(
        executable,
        ['list'],
        { windowsHide: true, timeout: listTimeoutMs, encoding: 'utf8', maxBuffer: MAX_LIST_BYTES },
        (error, stdout) => {
          if (error) return resolve({ error: describeHelperError(error) })
          try {
            resolve({ displays: parseDisplayRecords(stdout) })
          } catch (parseError) {
            resolve({ error: { code: 'helper-protocol', message: parseError.message } })
          }
        }
      )
    })
  }

  function capture(displayId) {
    const id = String(displayId || '')
    if (!DISPLAY_DEVICE_PATTERN.test(id)) {
      return Promise.resolve({ error: { code: 'invalid-display', message: `invalid display id: ${id}` } })
    }
    return new Promise((resolve) => {
      execFile(
        executable,
        ['capture', id],
        { windowsHide: true, timeout: captureTimeoutMs, encoding: 'buffer', maxBuffer: maxPngBytes },
        (error, stdout, stderr) => {
          if (error) {
            log('Capture helper failed:', String(stderr || '').trim() || error.message || error.code)
            return resolve({ error: describeHelperError(error) })
          }
          const bytes = Buffer.isBuffer(stdout) ? stdout : Buffer.alloc(0)
          const info = pngInfo(bytes)
          if (!info) return resolve({ error: { code: 'helper-protocol', message: 'helper output is not a valid PNG' } })
          resolve({ imageBuffer: bytes, width: info.width, height: info.height })
        }
      )
    })
  }

  return { executable, listDisplays, capture }
}

module.exports = {
  createNativeCapture,
  executableFor,
  parseDisplayRecords,
  describeHelperError,
  pngInfo
}
