'use strict'

// Round 27 long-capture controller: the native preview thumbnail and the default
// (non-env) takeover. The preview travels through the same long-capture:state
// report (renderer -> main) and long-capture.controller-state snapshot (main ->
// native poll); the renderer throttles its PNG encode so the 200ms poll never
// pays for an encode per tick.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const root = path.join(__dirname, '..')
const {
  createLongCaptureDomain,
  normalizeControllerPreview,
  nativeLongControllerTakeoverEnabled
} = require('../main/domains/long-capture')
const { readSource } = require('./helpers/source-read')

// ---------------------------------------------------------------------------
// Domain harness (long-capture session + windows), same shape as the bridge test.
// ---------------------------------------------------------------------------

class FakeSession {
  constructor({ axis } = {}) {
    this.strips = []
    this.axis = axis || 'vertical'
    this.trimStart = 0
    this.trimEnd = 0
    this.cleaned = false
    this.renderCalls = 0
  }

  getUntrimmed() {
    if (!this.strips.length) return { width: 0, height: 0, strips: 0 }
    if (this.axis === 'vertical') {
      return {
        width: this.strips[0].width,
        height: this.strips.reduce((total, strip) => total + strip.height, 0),
        strips: this.strips.length
      }
    }
    return {
      width: this.strips.reduce((total, strip) => total + strip.width, 0),
      height: this.strips[0].height,
      strips: this.strips.length
    }
  }

  getSize() {
    const size = this.getUntrimmed()
    if (!size.strips) return { ...size, trimStart: 0, trimEnd: 0 }
    if (this.axis === 'vertical') size.height = Math.max(1, size.height - this.trimStart - this.trimEnd)
    else size.width = Math.max(1, size.width - this.trimStart - this.trimEnd)
    return { ...size, trimStart: this.trimStart, trimEnd: this.trimEnd }
  }

  addStrip(buffer, metadata = {}) {
    this.strips.push({ width: Math.round(metadata.width) || 100, height: Math.round(metadata.height) || 100 })
    return this.getSize()
  }

  setTrim(start = 0, end = 0) {
    const raw = this.getUntrimmed()
    if (!raw.strips) throw new Error('no content')
    const length = this.axis === 'vertical' ? raw.height : raw.width
    const nextStart = Math.max(0, Math.round(Number(start) || 0))
    const nextEnd = Math.max(0, Math.round(Number(end) || 0))
    if (nextStart + nextEnd >= length) throw new Error('trim must keep one pixel')
    this.trimStart = nextStart
    this.trimEnd = nextEnd
    return this.getSize()
  }

  async render() {
    this.renderCalls += 1
    const filePath = path.join(os.tmpdir(), 'highlighter-lc-controller-preview-test.png')
    fs.writeFileSync(filePath, 'rendered-image')
    return filePath
  }

  cleanup() {
    this.cleaned = true
    this.strips = []
  }
}

function fakeWindow(role) {
  const win = {
    role,
    _shown: 0,
    _hidden: 0,
    _sent: [],
    destroyed: false,
    isDestroyed() { return win.destroyed },
    close() { win.destroyed = true },
    setIgnoreMouseEvents() {},
    setAlwaysOnTop() {},
    setContentProtection() {},
    setFocusable() {},
    focus() {},
    moveTop() {},
    show() { win._shown += 1 },
    showInactive() {},
    hide() { win._hidden += 1 },
    loadFile() { return Promise.resolve() },
    on(event, callback) { if (event === 'closed') win._onClosed = callback },
    webContents: {
      send(channel, payload) { win._sent.push({ channel, payload }) },
      id: 'wc-' + role
    }
  }
  return win
}

function createHarness({ nativeController = true } = {}) {
  const created = { overlay: null, controller: null }
  const calls = { clipboardWrites: [], history: [], dialog: [] }
  const settings = { screenshot: { saveDirectory: '', nameTemplate: '', longCaptureDirection: 'vertical' } }
  const domain = createLongCaptureDomain({
    app: { getPath: () => root },
    desktopCapturer: { getSources: async () => [{ id: 'screen:1', display_id: '1' }] },
    path,
    screen: {
      getDisplayMatching: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 })
    },
    dialog: { showSaveDialog: async (payload) => { calls.dialog.push(payload); return { canceled: true } } },
    clipboard: { writeImage: (image) => calls.clipboardWrites.push(image) },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false }) },
    fs,
    rootDirectory: root,
    createLocalWindow: (_page, options = {}) => {
      const role = options.role === 'long-capture-overlay' ? 'overlay' : 'controller'
      const win = fakeWindow(role)
      created[role] = win
      return win
    },
    getSettings: () => settings,
    log: () => {},
    assertManagedDataWritable: () => {},
    isMigrationInProgress: () => false,
    LongCaptureSession: FakeSession,
    getLongCaptureTempRoot: () => path.join(root, '.tmp-test', 'long-capture-controller-preview'),
    captureDomain: { ownsWindow: () => true },
    pinDomain: { createPinWindow: () => {} },
    persistHistoryFile: async (filePath, meta) => { calls.history.push({ filePath, meta }) },
    ensureDirectory: (target) => fs.mkdirSync(target, { recursive: true }),
    makeCaptureName: () => 'LongCapture-one.png',
    LONG_CAPTURE_PREFIX: 'LongCapture',
    updateSettings: () => {},
    canOpenNativeLongController: () => nativeController,
    openNativeLongController: () => true,
    closeNativeLongController: () => {}
  })
  return { domain, created, calls }
}

function captureWindow() {
  return {
    destroyed: false,
    isDestroyed() { return this.destroyed },
    close() { this.destroyed = true },
    _captureInit: { captureBounds: { x: 0, y: 0, width: 1920, height: 1080 } }
  }
}

async function start(harness) {
  const ok = await harness.domain.createLongCaptureFromSelection(captureWindow(), { selection: { x: 100, y: 100, w: 400, h: 300 } })
  assert.equal(ok, true)
  return harness.domain.getState()
}

function addStrip(harness, width = 800, height = 600) {
  const controller = harness.domain.createLongCaptureController()
  return controller.longAddStrip(
    { sender: harness.created.controller.webContents },
    { arrayBuffer: Buffer.from('strip'), metadata: { width, height, axis: harness.domain.getState().session.axis } }
  )
}

function controllerCommands(harness) {
  return harness.created.controller._sent
    .filter((item) => item.channel === 'long-capture:controller-command')
    .map((item) => item.payload)
}

// ---------------------------------------------------------------------------
// Preview payload validation / snapshot shape
// ---------------------------------------------------------------------------

test('normalizeControllerPreview accepts only a bounded bare-base64 thumbnail', () => {
  assert.deepEqual(
    normalizeControllerPreview({ base64: 'aGVsbG8=', width: 96, height: 240 }),
    { base64: 'aGVsbG8=', width: 96, height: 240 }
  )
  assert.equal(normalizeControllerPreview(null), null)
  assert.equal(normalizeControllerPreview([]), null)
  assert.equal(normalizeControllerPreview({ base64: '', width: 96, height: 240 }), null)
  assert.equal(normalizeControllerPreview({ base64: 'aGVsbG8=', width: 0, height: 240 }), null)
  assert.equal(normalizeControllerPreview({ base64: 'aGVsbG8=', width: 1025, height: 240 }), null)
  assert.equal(normalizeControllerPreview({ base64: 'aGVsbG8=', width: 96, height: 1025 }), null)
  assert.equal(normalizeControllerPreview({ base64: 'data:image/png;base64,aGVsbG8=', width: 96, height: 240 }), null,
    'the snapshot carries bare base64, not a data URL')
  assert.equal(normalizeControllerPreview({ base64: 'not base64!', width: 96, height: 240 }), null)
  assert.equal(normalizeControllerPreview({ base64: 'A'.repeat(512 * 1024 + 1), width: 96, height: 240 }), null)
  assert.equal(normalizeControllerPreview({ base64: 'aGVsbG8=', width: 96, height: 240, extra: true }).height, 240)
})

test('controller snapshot exposes the reported preview and state-only reports keep it', async () => {
  const h = createHarness()
  await start(h)
  const controller = h.domain.createLongCaptureController()
  const event = { sender: h.created.controller.webContents }
  const preview = { base64: 'aGVsbG8=', width: 96, height: 240 }

  assert.equal(controller.longState(event, { status: 'ready', confidence: 0, preview }), true)
  let snapshot = h.domain.controllerSnapshot()
  assert.equal(snapshot.previewBase64, 'aGVsbG8=')
  assert.equal(snapshot.previewWidth, 96)
  assert.equal(snapshot.previewHeight, 240)

  // A state-only report (no preview key) must not clear the last thumbnail.
  assert.equal(controller.longState(event, { status: 'capturing', confidence: 77 }), true)
  snapshot = h.domain.controllerSnapshot()
  assert.equal(snapshot.previewBase64, 'aGVsbG8=')
  assert.equal(snapshot.confidence, 77)

  // Invalid previews are refused (the reported fields stay empty, not the raw data).
  assert.equal(controller.longState(event, { preview: { base64: '!!', width: 96, height: 240 } }), true)
  snapshot = h.domain.controllerSnapshot()
  assert.equal(snapshot.previewBase64, '')
  assert.equal(snapshot.previewWidth, 0)
  assert.equal(snapshot.previewHeight, 0)

  controller.longState(event, { preview })
  assert.equal(h.domain.controllerSnapshot().previewBase64, 'aGVsbG8=')
  controller.longState(event, { preview: null })
  assert.equal(h.domain.controllerSnapshot().previewBase64, '')
  assert.equal(controller.longState({ sender: { id: 'other' } }, { preview }), false)
  assert.equal(h.domain.controllerSnapshot().previewBase64, '')
})

// ---------------------------------------------------------------------------
// Default (non-env) takeover gating
// ---------------------------------------------------------------------------

test('native controller takeover is on by default and only an explicit kill switch disables it', () => {
  assert.equal(nativeLongControllerTakeoverEnabled({}), true)
  assert.equal(nativeLongControllerTakeoverEnabled({ HIGHLIGHTER_NATIVE_LONG_CONTROLLER: '1' }), true)
  assert.equal(nativeLongControllerTakeoverEnabled({ HIGHLIGHTER_NATIVE_LONG_CONTROLLER: 'true' }), true)
  assert.equal(nativeLongControllerTakeoverEnabled({ HIGHLIGHTER_NATIVE_LONG_CONTROLLER: '' }), true)
  for (const value of ['0', 'false', 'FALSE', 'off', 'no', ' 0 ']) {
    assert.equal(nativeLongControllerTakeoverEnabled({ HIGHLIGHTER_NATIVE_LONG_CONTROLLER: value }), false, value)
  }
})

test('main.js opens the native controller when guiHost is enabled, with the env kill switch only', () => {
  const main = readSource('main.js')
  const gateLine = main.split('\n').find((line) => line.includes('canOpenNativeLongController:')) || ''
  assert.ok(gateLine.includes('guiHost?.enabled?.() === true'), gateLine)
  assert.ok(gateLine.includes('nativeLongControllerTakeoverEnabled()'), gateLine)
  assert.equal(gateLine.includes('HIGHLIGHTER_NATIVE_LONG_CONTROLLER'), false, 'no env opt-in on the gate line')
  assert.equal(main.includes("HIGHLIGHTER_NATIVE_LONG_CONTROLLER === '1'"), false)
  assert.equal(main.includes("const { createLongCaptureDomain, nativeLongControllerTakeoverEnabled } = require('./main/domains/long-capture')"), true)
  // The domain still checks the injected predicate before hiding the WebView window.
  const domain = readSource('main/domains/long-capture/index.js')
  assert.ok(domain.includes('canOpenNativeLongController() === true'))
  assert.ok(domain.includes('if (nativeController) controllerWindow.hide()'))
})

test('the native controller window survives focus changes (overlay editing / scrolling the page)', () => {
  const auxiliary = readSource('native/gui/src/auxiliary.rs')
  assert.ok(auxiliary.includes('let quit_on_blur = !options.demo && !pin_window && kind != "long-capture-controller";'))
  assert.ok(auxiliary.includes('quit_on_blur,'))
  // Preview decode is keyed on the polled previewBase64 and uploads one texture.
  assert.ok(auxiliary.includes('fn sync_long_controller_preview'))
  assert.ok(auxiliary.includes('long-capture-controller-preview'))
  assert.ok(auxiliary.includes('preview_base64'))
  const renderer = readSource('native/gui/src/aux_long_capture_controller.rs')
  assert.ok(renderer.includes("pub preview: Option<&'a TextureHandle>"))
  assert.ok(renderer.includes('preview_target_rect'))
})

// ---------------------------------------------------------------------------
// Finish from the native panel mirrors the WebView finish ordering
// ---------------------------------------------------------------------------

test('native finish stops the engine and clears selection editing before composing', async () => {
  const h = createHarness()
  await start(h)
  addStrip(h)
  const bridge = h.domain.createLongCaptureController()
  const event = { sender: h.created.controller.webContents }
  bridge.longOverlayActive(event, true)
  const adjusted = await h.domain.controllerAction({ action: 'adjust-selection' })
  assert.equal(adjusted.selectionEditing, true)
  assert.equal(h.domain.getState().selectionEditing, true)
  // adjust-selection pauses the running capture itself; mark it active again to
  // prove the finish path sends its own stop command.
  h.domain.getState().overlayActive = true
  h.created.controller._sent.length = 0

  const result = await h.domain.controllerAction({ action: 'copy' })
  assert.equal(result.ok, true)
  assert.equal(result.action, 'copy')
  const commands = controllerCommands(h)
  assert.deepEqual(commands, [
    { action: 'sync-selection', enabled: false },
    { action: 'set-capturing', active: false }
  ])
  assert.equal(h.domain.getState().selectionEditing, false)
  assert.equal(h.calls.clipboardWrites.length, 1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.domain.getState(), null)
})

test('native finish refuses an empty capture instead of composing it', async () => {
  const h = createHarness()
  await start(h)
  const result = await h.domain.controllerAction({ action: 'copy' })
  assert.deepEqual(result, { ok: false, code: 'no-content' })
  assert.equal(h.calls.clipboardWrites.length, 0)
  assert.equal(h.domain.getState() === null, false, 'the capture stays open for the user to add a strip')
})

// ---------------------------------------------------------------------------
// Renderer throttled preview report (VM with a fake canvas/preload API)
// ---------------------------------------------------------------------------

const controllerSource = readSource('long-capture/long-capture.js')
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function createFakeCanvas(width = 1, height = 1) {
  const canvas = {
    _width: width,
    _height: height,
    _draws: [],
    style: {},
    hidden: false,
    get width() { return canvas._width },
    set width(value) { canvas._width = Math.max(0, Math.round(Number(value) || 0)) },
    get height() { return canvas._height },
    set height(value) { canvas._height = Math.max(0, Math.round(Number(value) || 0)) },
    getContext() {
      return { drawImage: (...args) => canvas._draws.push(args) }
    },
    toDataURL() {
      return 'data:image/png;base64,' + 'A'.repeat(Math.max(8, canvas.width * canvas.height))
    }
  }
  return canvas
}

function createPreviewContext() {
  const reports = []
  const elements = new Map()
  const classList = () => ({ toggle() {}, add() {}, remove() {} })
  function element(id) {
    if (elements.has(id)) return elements.get(id)
    const node = {
      id,
      textContent: '',
      hidden: false,
      disabled: false,
      value: '0',
      max: '0',
      title: '',
      style: {},
      dataset: {},
      classList: classList(),
      setAttribute() {},
      removeAttribute() {},
      getAttribute() { return null },
      addEventListener() {},
      focus() {},
      onclick: null,
      onchange: null
    }
    elements.set(id, node)
    return node
  }
  const preview = createFakeCanvas(160, 180)
  elements.set('preview', preview)
  const document = {
    documentElement: { style: { setProperty() {} } },
    body: { classList: classList() },
    getElementById: (id) => element(id),
    createElement: (tag) => (tag === 'canvas' ? createFakeCanvas() : element('created:' + tag)),
    querySelectorAll: () => []
  }
  const sandbox = {
    console,
    document,
    setTimeout,
    clearTimeout,
    performance: { now: () => Date.now() },
    Uint8ClampedArray,
    Math,
    t: (key, params) => (params ? key + ':' + JSON.stringify(params) : key),
    setLanguage: () => {},
    applyTranslations: () => {},
    addEventListener: () => {},
    Worker: class { postMessage() {} terminate() {} },
    HTMLMediaElement: { HAVE_CURRENT_DATA: 2 },
    window: null
  }
  sandbox.window = sandbox
  sandbox.window.longCaptureLimits = {
    capabilities: () => ({ copy: true, pin: true, save: true, edge: 0, limits: { maxEdge: 0, maxPixels: 0 } })
  }
  sandbox.window.longCaptureAPI = {
    onInit() {},
    onSelectionUpdated() {},
    onInterfaceLanguage() {},
    ready() {},
    setOverlayActive() {},
    setSelectionEditing: async () => {},
    addStrip: async () => ({ width: 0, height: 0, strips: 1, trimStart: 0, trimEnd: 0 }),
    setTrim: async () => ({}),
    finish: async () => ({}),
    reportState: (snapshot) => reports.push(snapshot)
  }
  const context = vm.createContext(sandbox)
  vm.runInContext(controllerSource, context, { filename: 'long-capture/long-capture.js' })
  return { context, reports, preview, run: (code) => vm.runInContext(code, context) }
}

test('the renderer throttles the preview report and caps the thumbnail edge', async () => {
  const h = createPreviewContext()
  h.run("axis = 'vertical'; total = { width: 800, height: 1000, strips: 2, trimStart: 0, trimEnd: 0 }; preview.width = 160; preview.height = 400")
  // Several changes in the same throttle window coalesce into one report.
  h.run('schedulePreviewReport(); schedulePreviewReport(); schedulePreviewReport()')
  await delay(500)
  const withPreview = h.reports.filter((report) => report.preview)
  assert.equal(withPreview.length, 1, 'one throttled preview report per burst')
  const first = withPreview[0].preview
  assert.equal(first.width, 144)
  assert.equal(first.height, 360)
  assert.equal(Math.max(first.width, first.height), 360, 'thumbnail edge is capped')
  assert.match(first.base64, /^A+$/)
  assert.equal('data:' in first, false, 'bare base64, no data URL prefix')

  // A state-only report after the preview does not re-send the large string.
  h.run('reportState()')
  const afterState = h.reports[h.reports.length - 1]
  assert.equal(afterState.preview, undefined)
  const count = h.reports.length
  h.run('reportState()')
  assert.equal(h.reports.length, count, 'unchanged state stays deduplicated')

  // Trimming changes the reported crop (source slice -> shorter thumbnail).
  h.run('total = { width: 800, height: 1000, strips: 2, trimStart: 100, trimEnd: 100 }; schedulePreviewReport()')
  await delay(500)
  const trimmed = h.reports.filter((report) => report.preview).at(-1).preview
  assert.ok(trimmed.height < 360, 'trim shrinks the reported preview')
  assert.ok(trimmed.height >= 300, 'trimmed preview still covers the visible extent')

  // A very long capture keeps the same cap on the along edge.
  h.run('total = { width: 800, height: 16384, strips: 4, trimStart: 0, trimEnd: 0 }; preview.width = 160; preview.height = 16384; schedulePreviewReport()')
  await delay(500)
  const long = h.reports.filter((report) => report.preview).at(-1).preview
  assert.equal(long.height, 360)
  assert.ok(long.width >= 1 && long.width <= 360)

  // Horizontal captures keep the landscape orientation of the preview.
  h.run("axis = 'horizontal'; total = { width: 1000, height: 800, strips: 3, trimStart: 0, trimEnd: 0 }; preview.width = 400; preview.height = 160; schedulePreviewReport()")
  await delay(500)
  const horizontal = h.reports.filter((report) => report.preview).at(-1).preview
  assert.equal(horizontal.width, 360)
  assert.equal(horizontal.height, 144)
})
