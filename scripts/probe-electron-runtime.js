const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { app, screen } = require('electron')

const RESULT_PREFIX = 'HIGHLIGHTER_RUNTIME_PROBE='
const projectRoot = path.resolve(__dirname, '..')
const requireNativeRuntime = process.env.HIGHLIGHTER_REQUIRE_NATIVE_RUNTIME === '1'
const requireCaptureRuntime = process.env.HIGHLIGHTER_REQUIRE_CAPTURE_RUNTIME === '1'
const probeDataRoot = process.env.HIGHLIGHTER_RUNTIME_PROBE_DATA_ROOT
  ? path.resolve(process.env.HIGHLIGHTER_RUNTIME_PROBE_DATA_ROOT)
  : path.join(os.tmpdir(), `highlighter-runtime-probe-${process.pid}`)

app.disableHardwareAcceleration()
fs.mkdirSync(probeDataRoot, { recursive: true })
app.setPath('userData', probeDataRoot)

function fileStatus(filePath) {
  const exists = fs.existsSync(filePath)
  return {
    exists,
    name: path.basename(filePath),
    size: exists ? fs.statSync(filePath).size : 0
  }
}

async function probeRuntime() {
  const SelectionHook = require('selection-hook')
  const expectedSelectionBuildId = require('../vendor/selection-hook/scripts/source-build-id').sourceBuildId()
  if (SelectionHook.nativeBuildId !== expectedSelectionBuildId) throw new Error('Selection native build does not match its source')
  const selectionHook = new SelectionHook()
  const selectionHookRunning = selectionHook.isRunning()
  selectionHook.cleanup()

  const sharp = require('sharp')
  const sharpBuffer = await sharp({
    create: {
      width: 2,
      height: 2,
      channels: 4,
      background: { r: 20, g: 40, b: 60, alpha: 1 }
    }
  }).png().toBuffer()

  let captureRuntime = { required: false }
  if (requireCaptureRuntime) {
    const { execFile } = require('node:child_process')
    const { findNativeDisplay, getNativeDisplayBounds } = require('../main/services/capture-geometry')
    const { createNativeCapture } = require('../main/services/native-capture')
    const display = screen.getPrimaryDisplay()
    const physicalBounds = screen.dipToScreenRect(null, display.bounds)
    const tolerance = Math.max(1, Math.ceil(display.scaleFactor || 1))
    const verifyCapture = async (imageBuffer, nativeDisplay) => {
      const metadata = await sharp(imageBuffer).metadata()
      const expected = getNativeDisplayBounds(nativeDisplay)
      if (metadata.width !== expected.width || metadata.height !== expected.height) {
        throw new Error(`Native capture size mismatch: ${metadata.width}x${metadata.height}, expected ${expected.width}x${expected.height}`)
      }
      const sample = await sharp(imageBuffer)
        .resize({ width: 32, height: 32, fit: 'fill' })
        .removeAlpha()
        .raw()
        .toBuffer()
      if (!sample.some((value) => value > 2)) throw new Error('Native capture returned a blank frame')
      return metadata
    }

    // 1. Rust helper (main/services/native-capture.js): the production backend since
    // 2026-12-08. A missing/misbuilt helper must fail this gate, not silently fall back.
    const nativeCapture = createNativeCapture({ execFile, appRoot: projectRoot, packaged: false })
    const rustListStarted = performance.now()
    const listed = await nativeCapture.listDisplays()
    const rustListMs = performance.now() - rustListStarted
    if (listed.error) throw new Error(`Rust capture helper list failed: ${listed.error.code}: ${listed.error.message}`)
    const nativeDisplay = findNativeDisplay(listed.displays, physicalBounds, tolerance)
    if (!nativeDisplay) throw new Error('Rust capture helper display does not match the Electron primary display')
    const rustCaptureStarted = performance.now()
    const captured = await nativeCapture.capture(nativeDisplay.id)
    const rustCaptureMs = performance.now() - rustCaptureStarted
    if (captured.error) throw new Error(`Rust capture helper capture failed: ${captured.error.code}: ${captured.error.message}`)
    const metadata = await verifyCapture(captured.imageBuffer, nativeDisplay)

    // 2. The screenshot-desktop backend must stay functional: it is the runtime fallback when
    // the helper is missing, fails or times out.
    const screenshotDesktop = require('screenshot-desktop')
    const { listNativeDisplays } = require('../main/services/native-display-list')
    const legacyListStarted = performance.now()
    const legacyDisplays = await listNativeDisplays(screenshotDesktop.parseDisplaysOutput)
    const legacyListMs = performance.now() - legacyListStarted
    const legacyDisplay = findNativeDisplay(legacyDisplays, physicalBounds, tolerance)
    if (!legacyDisplay) throw new Error('Legacy capture display does not match the Electron primary display')
    const legacyCaptureStarted = performance.now()
    const legacyBuffer = await screenshotDesktop({ format: 'png', screen: legacyDisplay.id })
    const legacyCaptureMs = performance.now() - legacyCaptureStarted
    const legacyMetadata = await verifyCapture(legacyBuffer, legacyDisplay)
    captureRuntime = {
      required: true,
      backend: 'rust-helper',
      nativeDisplayCount: listed.displays.length,
      width: metadata.width,
      height: metadata.height,
      nonBlank: true,
      timing: {
        rustListMs: Math.round(rustListMs * 100) / 100,
        rustCaptureMs: Math.round(rustCaptureMs * 100) / 100,
        legacyListMs: Math.round(legacyListMs * 100) / 100,
        legacyCaptureMs: Math.round(legacyCaptureMs * 100) / 100
      },
      legacy: {
        backend: 'screenshot-desktop',
        width: legacyMetadata.width,
        height: legacyMetadata.height,
        nonBlank: true
      }
    }
  }

  const smartSelectPath = path.join(projectRoot, 'native', 'smart-select', 'SmartSelect.exe')
  const sidecarPath = path.join(projectRoot, 'native', 'ocr', 'HighlighterOcrSidecar.exe')
  const onnxRuntimePath = path.join(projectRoot, 'native', 'ocr', 'onnxruntime.dll')
  const modelDir = path.join(projectRoot, 'ocr', 'models', 'ppocr-v4-ch')
  const ffmpegPath = require('ffmpeg-static')
  const nativeFiles = {
    smartSelect: fileStatus(smartSelectPath),
    ocrSidecar: fileStatus(sidecarPath),
    captureHelper: fileStatus(path.join(projectRoot, 'native', 'capture-helper', 'bin', 'HighlighterCaptureHelper.exe')),
    clipboardSidecar: fileStatus(path.join(projectRoot, 'native', 'clipboard', 'bin', 'HighlighterClipboard.exe')),
    clipboardBuildInfo: fileStatus(path.join(projectRoot, 'native', 'clipboard', 'bin', 'build-info.json')),
    onnxRuntime: fileStatus(onnxRuntimePath),
    ffmpeg: fileStatus(ffmpegPath)
  }

  const nativeRuntimeBuilt = nativeFiles.smartSelect.exists
    && nativeFiles.ocrSidecar.exists
    && nativeFiles.onnxRuntime.exists
    && nativeFiles.captureHelper.exists
    && nativeFiles.clipboardSidecar.exists && nativeFiles.clipboardBuildInfo.exists
  let ocrFilesValidated = false
  if (nativeRuntimeBuilt) {
    const { OcrService } = require('../main/services/ocr-service')
    const service = new OcrService({
      tempDir: path.join(os.tmpdir(), 'highlighter-runtime-probe'),
      sidecarPath,
      modelDir
    })
    await service.validateFiles()
    ocrFilesValidated = true
  } else if (requireNativeRuntime) {
    const missing = Object.entries(nativeFiles)
      .filter(([name, status]) => name !== 'ffmpeg' && !status.exists)
      .map(([, status]) => status.name)
    throw new Error(`Native runtime is incomplete: ${missing.join(', ')}`)
  }

  if (!nativeFiles.ffmpeg.exists) throw new Error('FFmpeg runtime is missing')

  return {
    versions: {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      v8: process.versions.v8
    },
    platform: {
      name: process.platform,
      arch: process.arch
    },
    modules: {
      selectionHook: {
        loaded: true,
        initiallyRunning: selectionHookRunning
      },
      sharp: {
        loaded: true,
        pngBytes: sharpBuffer.length
      }
    },
    captureRuntime,
    components: {
      ...nativeFiles,
      nativeRuntimeBuilt,
      ocrFilesValidated
    },
    displays: screen.getAllDisplays().map((display) => ({
      bounds: display.bounds,
      workArea: display.workArea,
      scaleFactor: display.scaleFactor,
      rotation: display.rotation
    }))
  }
}

let completed = false
const timeout = setTimeout(() => {
  if (completed) return
  completed = true
  console.error('Electron runtime probe timed out')
  app.exit(1)
}, 30000)

app.whenReady()
  .then(probeRuntime)
  .then((result) => {
    if (completed) return
    completed = true
    clearTimeout(timeout)
    process.stdout.write(`${RESULT_PREFIX}${JSON.stringify(result)}\n`)
    app.exit(0)
  })
  .catch((error) => {
    if (completed) return
    completed = true
    clearTimeout(timeout)
    console.error(error.stack || error.message || String(error))
    app.exit(1)
  })
