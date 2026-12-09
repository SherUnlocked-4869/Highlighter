'use strict'

// 2026-12-08 Rust capture helper (native/capture-helper).
//
// Two layers are covered here:
//   1. main/services/native-capture.js - the Node client: display-record parsing parity with
//      the legacy screenshot-desktop parser, helper path resolution, and every error mapping
//      the capture domain relies on to fall back safely.
//   2. main/domains/capture integration - the native path must use the Rust helper when it
//      answers, must fall back to screenshot-desktop when it does not, and must stop spawning a
//      permanently missing helper while still retrying transient failures.
//
// The binary-level test at the end runs only when native/capture-helper/bin exists (the native
// build is not part of the JS test job; CI exercises it in the packaged runtime probe).

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const {
  createNativeCapture,
  executableFor,
  parseDisplayRecords
} = require('../main/services/native-capture')
const { createCaptureDomain } = require('../main/domains/capture')
const {
  findNativeDisplay,
  getNativeDisplayBounds,
  readPngSize
} = require('../main/services/capture-geometry')
const screenshotDesktop = require('screenshot-desktop')

const ROOT = path.resolve(__dirname, '..')
const HELPER = path.join(ROOT, 'native', 'capture-helper', 'bin', 'HighlighterCaptureHelper.exe')
const HELPER_BUILT = fs.existsSync(HELPER)

const DISPLAY = { id: 7, scaleFactor: 1, bounds: { x: 0, y: 0, width: 3840, height: 2160 } }
const NATIVE_SIZE = { left: 0, top: 0, right: 3840, bottom: 2160, width: 3840, height: 2160 }
const RECORD = { id: '\\\\.\\DISPLAY1', name: '\\\\.\\DISPLAY1', top: 0, right: 3840, bottom: 2160, left: 0, dpiScale: 1, width: 3840, height: 2160 }

// Minimal PNG header: signature, IHDR tag and the two dimensions readPngSize()/pngInfo() read.
// The body is padding so the buffer is knowingly above the blank-capture decode limit.
function fakePng(width, height, padding = 0) {
  const buffer = Buffer.alloc(33 + padding)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buffer, 0)
  buffer.write('IHDR', 12, 'ascii')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  return buffer
}

function createExecFileStub(handlers) {
  const calls = []
  function execFileStub(file, args, options, callback) {
    calls.push({ file, args, options })
    const key = args[0]
    const handler = handlers[key]
    if (!handler) throw new Error(`unexpected execFile call: ${args.join(' ')}`)
    handler({ file, args, options, callback })
  }
  execFileStub.calls = calls
  return execFileStub
}

test('native-capture: display records match screenshot-desktop parsing exactly', () => {
  const sample = [
    '\\\\.\\DISPLAY1;0;3840;2160;0;1.5',
    'DISPLAY2;-1080;1920;1080;0;1',
    'some echo line that is not a record',
    ''
  ].join('\r\n')
  const expected = [
    { id: '\\\\.\\DISPLAY1', name: '\\\\.\\DISPLAY1', top: 0, right: 3840, bottom: 2160, left: 0, dpiScale: 1.5, width: 3840, height: 2160 },
    { id: 'DISPLAY2', name: 'DISPLAY2', top: -1080, right: 1920, bottom: 1080, left: 0, dpiScale: 1, width: 1920, height: 2160 }
  ]
  assert.deepEqual(parseDisplayRecords(sample), screenshotDesktop.parseDisplaysOutput(sample))
  assert.deepEqual(parseDisplayRecords(sample), expected)
})

test('native-capture: a comma decimal separator and missing records are handled', () => {
  const record = parseDisplayRecords('DISPLAY1;0;800;600;0;1,25')
  assert.equal(record.length, 1)
  assert.equal(record[0].dpiScale, 1.25)
  assert.throws(() => parseDisplayRecords(''), /No capture helper display records/)
  assert.throws(() => parseDisplayRecords('DISPLAY1;0;800'), /Invalid capture helper display record/)
  assert.throws(() => parseDisplayRecords('DISPLAY1;0;800;600;0;fast'), /Invalid capture helper display record/)
})

test('native-capture: helper executable resolves in dev and packaged layouts', () => {
  const dev = executableFor({ appRoot: 'C:\\repo', packaged: false })
  assert.equal(dev, path.join('C:\\repo', 'native', 'capture-helper', 'bin', 'HighlighterCaptureHelper.exe'))
  const packaged = executableFor({ resourcesPath: 'C:\\app\\resources', packaged: true })
  assert.equal(packaged, path.join('C:\\app\\resources', 'native', 'capture-helper', 'HighlighterCaptureHelper.exe'))
  assert.equal(executableFor({ helperPath: 'C:\\explicit.exe' }), 'C:\\explicit.exe')
  // No electron-adjacent arguments: main.js constructs the client with only execFile, so the
  // default must resolve the checkout's native build path from this module's location.
  assert.equal(
    executableFor(),
    path.join(ROOT, 'native', 'capture-helper', 'bin', 'HighlighterCaptureHelper.exe')
  )
  const fromMainJs = createNativeCapture({ execFile: () => {} })
  assert.equal(fromMainJs.executable, executableFor())
})

test('native-capture: listDisplays maps helper failures to fallback codes', async () => {
  const output = '\\\\.\\DISPLAY1;0;3840;2160;0;1.5\n'
  const stubs = [
    (callback) => callback(null, output, ''),
    (callback) => callback(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })),
    (callback) => callback(null, 'garbage output', ''),
    (callback) => callback(Object.assign(new Error('killed'), { killed: true })),
    (callback) => callback(Object.assign(new Error('exit'), { code: 2, stderr: 'capture-helper: no displays' }))
  ]
  const expected = [
    null, 'helper-missing', 'helper-protocol', 'helper-timeout', 'helper-failed'
  ]
  for (let index = 0; index < stubs.length; index++) {
    const execFile = (file, args, options, callback) => stubs[index](callback)
    const client = createNativeCapture({ execFile, helperPath: 'C:\\helper.exe' })
    const result = await client.listDisplays()
    if (expected[index] === null) {
      assert.equal(result.displays.length, 1)
      assert.equal(result.displays[0].width, 3840)
    } else {
      assert.equal(result.error.code, expected[index])
    }
  }
})

test('native-capture: capture validates the display id, PNG signature and dimensions', async () => {
  const execFile = createExecFileStub({
    capture: ({ callback }) => callback(null, fakePng(2560, 1440), '')
  })
  const client = createNativeCapture({ execFile, helperPath: 'C:\\helper.exe' })
  const captured = await client.capture('\\\\.\\DISPLAY1')
  assert.equal(captured.width, 2560)
  assert.equal(captured.height, 1440)
  assert.ok(Buffer.isBuffer(captured.imageBuffer))
  assert.deepEqual(execFile.calls[0].args, ['capture', '\\\\.\\DISPLAY1'])

  const invalid = await client.capture('not a display; rm -rf')
  assert.equal(invalid.error.code, 'invalid-display')
  assert.equal(execFile.calls.length, 1, 'invalid ids must not spawn the helper')
})

test('native-capture: capture maps spawn/timeout/failed/protocol errors', async () => {
  const cases = [
    { callback: (cb) => cb(Object.assign(new Error('missing'), { code: 'ENOENT' })), expected: 'helper-missing' },
    { callback: (cb) => cb(Object.assign(new Error('killed'), { killed: true })), expected: 'helper-timeout' },
    { callback: (cb) => cb(Object.assign(new Error('exit'), { code: 4, stderr: 'capture-helper: BitBlt failed' })), expected: 'helper-failed' },
    { callback: (cb) => cb(null, Buffer.from('not a png at all, definitely not'), ''), expected: 'helper-protocol' },
    { callback: (cb) => cb(null, fakePng(0, 0), ''), expected: 'helper-protocol' }
  ]
  for (const entry of cases) {
    const execFile = (file, args, options, callback) => entry.callback(callback)
    const client = createNativeCapture({ execFile, helperPath: 'C:\\helper.exe' })
    const captured = await client.capture('\\\\.\\DISPLAY1')
    assert.equal(captured.error.code, entry.expected)
  }
})

function createDomain({ nativeCapture, legacy, listNativeDisplays, log = () => {} }) {
  const decodes = []
  return createCaptureDomain({
    app: { isPackaged: false },
    spawn: () => ({ stdout: { setEncoding() {}, on() {} }, stderr: { setEncoding() {}, on() {} }, once() {}, stdin: { write() {}, end() {} }, kill() {} }),
    execFile: () => {},
    fs,
    path,
    screen: {
      getDisplayMatching: () => DISPLAY,
      getDisplayNearestPoint: () => DISPLAY,
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      dipToScreenRect: (_display, bounds) => bounds
    },
    BrowserWindow: { fromWebContents: () => null },
    desktopCapturer: { getSources: async () => [] },
    nativeImage: {
      createFromBuffer: (buffer) => {
        decodes.push(buffer.length)
        return { isEmpty: () => false, getSize: () => NATIVE_SIZE, resize: () => ({ toBitmap: () => Buffer.alloc(32 * 32 * 4) }) }
      }
    },
    clipboard: { writeImage: () => {} },
    dialog: { showErrorBox: () => {} },
    performance: { now: () => 0 },
    rootDirectory: ROOT,
    isWin: true,
    createLocalWindow: () => ({ isDestroyed: () => false }),
    getSettings: () => ({ screenshot: {} }),
    log,
    assertGameModeDisabled: () => {},
    getScreenshotDesktop: () => legacy,
    nativeCapture,
    listNativeDisplays,
    findNativeDisplay,
    getNativeDisplayBounds,
    readPngSize,
    shouldFilterApp: () => false,
    pinDomain: {},
    createRecordWindow: async () => {},
    createLongCaptureFromSelection: async () => {},
    createRecognitionWindow: () => {},
    persistHistory: () => {},
    saveImageBuffer: async () => '',
    imageDataToBuffer: (value) => value,
    dataUrlToBuffer: () => Buffer.from([1]),
    bufferToDataUrl: () => 'data:image/png;base64,AA==',
    performanceMonitor: { record() {}, snapshot() {} }
  })
}

test('capture domain: the Rust helper wins the native path without touching screenshot-desktop', async () => {
  const imageBuffer = fakePng(3840, 2160, 300 * 1024)
  let legacyCalls = 0
  let listCalls = 0
  const nativeCapture = {
    listDisplays: async () => ({ displays: [RECORD] }),
    capture: async () => ({ imageBuffer, width: 3840, height: 2160 })
  }
  const domain = createDomain({
    nativeCapture,
    legacy: async () => { legacyCalls++; return fakePng(3840, 2160, 300 * 1024) },
    listNativeDisplays: async () => { listCalls++; return [RECORD] }
  })
  const capture = await domain.getDisplayCapture(DISPLAY)
  assert.equal(capture.backend, 'native')
  assert.equal(capture.imageBuffer, imageBuffer)
  assert.equal(legacyCalls, 0)
  assert.equal(listCalls, 0)
})

test('capture domain: transient helper capture failures fall back and retry', async () => {
  const legacyBuffer = fakePng(3840, 2160, 300 * 1024)
  let legacyCalls = 0
  let captureCalls = 0
  const logged = []
  const nativeCapture = {
    listDisplays: async () => ({ displays: [RECORD] }),
    capture: async () => {
      captureCalls++
      return { error: { code: 'helper-timeout', message: 'timed out' } }
    }
  }
  const domain = createDomain({
    nativeCapture,
    legacy: async () => { legacyCalls++; return legacyBuffer },
    listNativeDisplays: async () => [RECORD],
    log: (message) => logged.push(message)
  })
  const first = await domain.getDisplayCapture(DISPLAY)
  assert.equal(first.backend, 'native')
  assert.equal(first.imageBuffer, legacyBuffer)
  assert.equal(legacyCalls, 1)
  assert.ok(logged.some((message) => message.startsWith('Native capture helper fallback:')))
  await domain.getDisplayCapture(DISPLAY)
  assert.equal(captureCalls, 2, 'a timeout is not permanent; the next capture retries the helper')
  assert.equal(legacyCalls, 2)
})

test('capture domain: a missing helper is disabled after the first probe', async () => {
  const legacyBuffer = fakePng(3840, 2160, 300 * 1024)
  let listCalls = 0
  let captureCalls = 0
  const nativeCapture = {
    listDisplays: async () => { listCalls++; return { error: { code: 'helper-missing', message: 'not built' } } },
    capture: async () => { captureCalls++; return { error: { code: 'helper-missing', message: 'not built' } } }
  }
  const domain = createDomain({
    nativeCapture,
    legacy: async () => legacyBuffer,
    listNativeDisplays: async () => { listCalls++; return [RECORD] }
  })
  const first = await domain.getDisplayCapture(DISPLAY)
  assert.equal(first.backend, 'native')
  assert.equal(listCalls, 2, 'one Rust probe, then the legacy list')
  assert.equal(captureCalls, 0, 'the helper stays disabled for the capture itself')
  await domain.getDisplayCapture(DISPLAY)
  assert.equal(listCalls, 2, 'the display list is cached; the legacy list runs once')
  assert.equal(captureCalls, 0, 'a missing helper is not spawned again this session')
})

test('capture domain: without a nativeCapture client the legacy path is unchanged', async () => {
  const legacyBuffer = fakePng(3840, 2160, 300 * 1024)
  let legacyCalls = 0
  const domain = createDomain({
    nativeCapture: null,
    legacy: async () => { legacyCalls++; return legacyBuffer },
    listNativeDisplays: async () => [RECORD]
  })
  const capture = await domain.getDisplayCapture(DISPLAY)
  assert.equal(capture.backend, 'native')
  assert.equal(capture.imageBuffer, legacyBuffer)
  assert.equal(legacyCalls, 1)
})

test('capture helper binary: list and capture produce a correctly sized PNG', { skip: !HELPER_BUILT && 'native/capture-helper is not built' }, async () => {
  const { execFile } = require('node:child_process')
  const sharp = require('sharp')
  const client = createNativeCapture({ execFile, helperPath: HELPER })
  const listed = await client.listDisplays()
  if (listed.error) assert.fail(`helper list failed: ${listed.error.code} ${listed.error.message}`)
  assert.ok(listed.displays.length >= 1)
  assert.deepEqual(listed.displays, parseDisplayRecords(listed.displays.map((display) =>
    [display.id, display.top, display.right, display.bottom, display.left, display.dpiScale].join(';')).join('\n')))

  const captured = await client.capture(listed.displays[0].id)
  if (captured.error) assert.fail(`helper capture failed: ${captured.error.code} ${captured.error.message}`)
  assert.equal(captured.width, listed.displays[0].width)
  assert.equal(captured.height, listed.displays[0].height)
  const metadata = await sharp(captured.imageBuffer).metadata()
  assert.equal(metadata.width, listed.displays[0].width)
  assert.equal(metadata.height, listed.displays[0].height)
  assert.equal(metadata.format, 'png')
  const sample = await sharp(captured.imageBuffer).resize(32, 32, { fit: 'fill' }).removeAlpha().raw().toBuffer()
  assert.ok(sample.some((value) => value > 2), 'capture must not be a blank frame')

  const invalid = await client.capture('\\\\.\\DISPLAY99')
  assert.ok(invalid.error, 'an unknown display must be rejected')
})
