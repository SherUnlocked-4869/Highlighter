'use strict'

// Long-capture controller bridge: the native controller window polls
// `long-capture.controller-state` and dispatches `long-capture.controller-action`.
// The WebView controller stays the capture engine, reports its live status through
// the preload `long-capture:state` channel, and receives mirrored commands.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const root = path.join(__dirname, '..')
const { createLongCaptureDomain } = require('../main/domains/long-capture')
const { createGuiCommands } = require('../main/services/gui-commands')
const { readSource } = require('./helpers/source-read')

class FakeSession {
  constructor({ axis } = {}) {
    this.strips = []
    this.axis = axis || 'vertical'
    this.trimStart = 0
    this.trimEnd = 0
    this.cleaned = false
    this.oversize = false
    this.renderCalls = 0
    this.renderPath = ''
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
    if (this.oversize) return { width: 70000, height: 600, strips: 1, trimStart: 0, trimEnd: 0 }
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
    if (!this.renderPath) this.renderPath = path.join(os.tmpdir(), 'highlighter-lc-controller-test.png')
    fs.writeFileSync(this.renderPath, 'rendered-image')
    return this.renderPath
  }

  cleanup() {
    this.cleaned = true
    this.strips = []
    this.trimStart = 0
    this.trimEnd = 0
  }
}

function fakeWindow(role) {
  const win = {
    role,
    _shown: 0,
    _hidden: 0,
    _showInactive: 0,
    _loads: 0,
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
    showInactive() { win._showInactive += 1 },
    hide() { win._hidden += 1 },
    loadFile() { win._loads += 1; return Promise.resolve() },
    on(event, callback) { if (event === 'closed') win._onClosed = callback },
    webContents: {
      send(channel, payload) { win._sent.push({ channel, payload }) },
      id: `wc-${role}`
    }
  }
  return win
}

function createHarness({ nativeController = false, openControllerResult = true, saveDirectory = '' } = {}) {
  const created = { overlay: null, controller: null, order: [] }
  const native = { opened: [], onExit: null, closed: 0 }
  const calls = { settings: [], dialog: [], clipboardWrites: [], pins: [], history: [], tempDirectories: [] }
  const settings = {
    screenshot: {
      saveDirectory,
      nameTemplate: '',
      longCaptureDirection: 'vertical'
    }
  }
  let nextSession = null
  const domain = createLongCaptureDomain({
    app: { getPath: () => root },
    desktopCapturer: { getSources: async () => [{ id: 'screen:1', display_id: '1' }] },
    path,
    screen: {
      getDisplayMatching: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 })
    },
    dialog: {
      showSaveDialog: async (payload) => { calls.dialog.push(payload); return { canceled: true } }
    },
    clipboard: { writeImage: (image) => calls.clipboardWrites.push(image) },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false }) },
    fs,
    rootDirectory: root,
    createLocalWindow: (_page, options = {}) => {
      const role = options.role === 'long-capture-overlay' ? 'overlay' : 'controller'
      const win = fakeWindow(role)
      created[role] = win
      created.order.push(role)
      return win
    },
    getSettings: () => settings,
    log: () => {},
    assertManagedDataWritable: () => {},
    isMigrationInProgress: () => false,
    LongCaptureSession: class extends FakeSession {
      constructor(options) { super(options); nextSession = this; calls.tempDirectories.push(options.tempRoot) }
    },
    getLongCaptureTempRoot: () => path.join(root, '.tmp-long-controller-test'),
    captureDomain: { ownsWindow: () => true },
    pinDomain: { createPinWindow: (buffer, meta) => calls.pins.push({ buffer, meta }) },
    persistHistoryFile: async (filePath, meta) => { calls.history.push({ filePath, meta }) },
    ensureDirectory: (target) => fs.mkdirSync(target, { recursive: true }),
    makeCaptureName: () => 'LongCapture-one.png',
    LONG_CAPTURE_PREFIX: 'LongCapture',
    updateSettings: (patch) => calls.settings.push(patch),
    canOpenNativeLongController: () => nativeController,
    openNativeLongController: (payload, hooks) => {
      native.opened.push(payload)
      native.onExit = hooks?.onExit || null
      return openControllerResult
    },
    closeNativeLongController: () => { native.closed += 1 }
  })
  return { domain, created, native, calls, settings, session: () => nextSession }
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

function commandsFor(getDomain) {
  return { commands: createGuiCommands({
    app: { getVersion: () => '0.0.0', getPath: () => root },
    getPaths: () => null,
    getSettings: () => ({}),
    settingsService: { getPublicSettings: (value) => value, updateSettings: (patch) => ({ patch, settings: {} }) },
    historyService: {},
    windowActions: {},
    functionRouter: {},
    getLongCaptureDomain: getDomain
  }) }
}

test('controller snapshot is null with no capture and starts in the preparing state', async () => {
  const h = createHarness()
  assert.equal(h.domain.controllerSnapshot(), null)
  await start(h)
  assert.deepEqual(h.domain.controllerSnapshot(), {
    status: 'preparing',
    axis: 'vertical',
    width: 0,
    height: 0,
    strips: 0,
    confidence: 0,
    hasContent: false,
    selectionEditing: false,
    trimStart: 0,
    trimEnd: 0,
    previewBase64: '',
    previewWidth: 0,
    previewHeight: 0
  })
})

test('snapshot derives geometry, trim and editing while the renderer report adds status and confidence', async () => {
  const h = createHarness()
  await start(h)
  const controller = h.domain.createLongCaptureController()
  const event = { sender: h.created.controller.webContents }

  assert.equal(controller.longState(event, { status: 'ready', confidence: 0 }), true)
  assert.equal(h.domain.controllerSnapshot().status, 'ready')
  controller.longOverlayActive(event, true)
  assert.equal(h.domain.controllerSnapshot().status, 'capturing', 'overlay-active is the authoritative capturing signal')

  addStrip(h)
  assert.equal(controller.longState(event, { status: 'capturing', confidence: 92 }), true)
  let snapshot = h.domain.controllerSnapshot()
  assert.equal(snapshot.status, 'capturing')
  assert.equal(snapshot.width, 800)
  assert.equal(snapshot.height, 600)
  assert.equal(snapshot.strips, 1)
  assert.equal(snapshot.confidence, 92)
  assert.equal(snapshot.hasContent, true)

  controller.longOverlayActive(event, false)
  controller.longState(event, { status: 'paused', confidence: 92 })
  h.domain.getState().selectionEditing = true
  h.domain.getState().session.setTrim(10, 20)
  snapshot = h.domain.controllerSnapshot()
  assert.deepEqual(snapshot, {
    status: 'paused',
    axis: 'vertical',
    width: 800,
    height: 570,
    strips: 1,
    confidence: 92,
    hasContent: true,
    selectionEditing: true,
    trimStart: 10,
    trimEnd: 20,
    previewBase64: '',
    previewWidth: 0,
    previewHeight: 0
  })

  // Confidence is clamped and unknown statuses leave the previous phase alone.
  controller.longState(event, { status: 'bogus', confidence: 400 })
  snapshot = h.domain.controllerSnapshot()
  assert.equal(snapshot.status, 'paused')
  assert.equal(snapshot.confidence, 100)
  assert.equal(controller.longState({ sender: { id: 'other' } }, { status: 'ready', confidence: 1 }), false, 'foreign senders are ignored')
  assert.equal(controller.longState(event, null), false)
  assert.equal(h.domain.controllerSnapshot().status, 'paused')
})

test('gui-command controller-state returns the snapshot or null when no capture is active', async () => {
  const h = createHarness()
  const { commands } = commandsFor(() => h.domain)
  assert.equal(await commands.invoke('long-capture.controller-state', {}), null)
  await start(h)
  assert.deepEqual(await commands.invoke('long-capture.controller-state', {}), h.domain.controllerSnapshot())
  assert.equal(await commandsFor(() => null).commands.invoke('long-capture.controller-state', {}), null)
})

test('gui-command controller-action validates payload shape before dispatching', async () => {
  const h = createHarness()
  const { commands } = commandsFor(() => h.domain)
  await start(h)
  await assert.rejects(() => commands.invoke('long-capture.controller-action', {}), /action must be a string/)
  await assert.rejects(() => commands.invoke('long-capture.controller-action', { action: 'explode' }), /unknown long-capture controller action/)
  await assert.rejects(() => commands.invoke('long-capture.controller-action', { action: 'set-axis', axis: 'diagonal' }), /axis must be vertical or horizontal/)
  await assert.rejects(() => commands.invoke('long-capture.controller-action', { action: 'trim', start: -1, end: 0 }), /non-negative integer/)
  await assert.rejects(() => commands.invoke('long-capture.controller-action', { action: 'trim', end: 0 }), /non-negative integer/)
  await assert.rejects(() => commands.invoke('long-capture.controller-action', 'nope'), /expected an object/)
  const missing = commandsFor(() => null).commands
  await assert.rejects(() => missing.invoke('long-capture.controller-action', { action: 'toggle' }), /unavailable/)
})

test('toggle sends the engine command and set-axis works only before content, persisting settings', async () => {
  const h = createHarness()
  await start(h)
  const toggle = await h.domain.controllerAction({ action: 'toggle' })
  assert.deepEqual(toggle, { ok: true, action: 'toggle' })
  assert.deepEqual(controllerCommands(h), [{ action: 'toggle' }])

  const axis = await h.domain.controllerAction({ action: 'set-axis', axis: 'horizontal' })
  assert.deepEqual(axis, { ok: true, action: 'set-axis', axis: 'horizontal' })
  assert.equal(h.domain.getState().session.axis, 'horizontal')
  assert.deepEqual(h.calls.settings, [{ screenshot: { longCaptureDirection: 'horizontal' } }])
  assert.deepEqual(controllerCommands(h).at(-1), { action: 'set-axis', axis: 'horizontal' })
  assert.equal(h.domain.controllerSnapshot().axis, 'horizontal')

  addStrip(h, 300, 200)
  const refused = await h.domain.controllerAction({ action: 'set-axis', axis: 'vertical' })
  assert.deepEqual(refused, { ok: false, code: 'has-content' })
  assert.equal(h.domain.getState().session.axis, 'horizontal')
  assert.deepEqual(await h.domain.controllerAction({ action: 'set-axis', axis: 'diagonal' }), { ok: false, code: 'invalid-axis' })
  assert.deepEqual(await h.domain.controllerAction({ action: 'explode' }), { ok: false, code: 'unknown-action' })
  assert.deepEqual(await h.domain.controllerAction(null), { ok: false, code: 'invalid-action' })
})

test('adjust-selection toggles the overlay editing state and mirrors it to the WebView engine', async () => {
  const h = createHarness()
  await start(h)
  const event = { sender: h.created.controller.webContents }
  const bridge = h.domain.createLongCaptureController()
  bridge.longOverlayActive(event, true)
  assert.equal(h.domain.controllerSnapshot().status, 'capturing')
  const first = await h.domain.controllerAction({ action: 'adjust-selection' })
  assert.deepEqual(first, { ok: true, action: 'adjust-selection', selectionEditing: true })
  assert.deepEqual(controllerCommands(h).slice(0, 2), [
    { action: 'set-capturing', active: false },
    { action: 'sync-selection', enabled: true }
  ], 'a running capture is paused before the selection becomes editable')
  bridge.longOverlayActive(event, false)
  assert.equal(h.domain.getState().selectionEditing, true)
  assert.equal(h.domain.getState().overlayLockedAxis, '')
  assert.equal(h.domain.controllerSnapshot().selectionEditing, true)
  assert.deepEqual(controllerCommands(h).at(-1), { action: 'sync-selection', enabled: true })

  addStrip(h)
  await h.domain.controllerAction({ action: 'adjust-selection' })
  await h.domain.controllerAction({ action: 'adjust-selection' })
  assert.equal(h.domain.getState().selectionEditing, true)
  assert.equal(h.domain.getState().overlayLockedAxis, 'vertical', 'content locks editing to the capture axis')
  assert.deepEqual(controllerCommands(h).at(-1), { action: 'sync-selection', enabled: true })
  await h.domain.controllerAction({ action: 'adjust-selection' })
  assert.equal(h.domain.getState().selectionEditing, false)
})

test('trim applies session.setTrim, returns the total and syncs the renderer mirror', async () => {
  const h = createHarness()
  await start(h)
  assert.deepEqual(await h.domain.controllerAction({ action: 'trim', start: 1, end: 2 }), { ok: false, code: 'no-content' })
  addStrip(h)
  const result = await h.domain.controllerAction({ action: 'trim', start: 10, end: 20 })
  assert.equal(result.ok, true)
  assert.equal(result.action, 'trim')
  assert.deepEqual(result.total, { width: 800, height: 570, strips: 1, trimStart: 10, trimEnd: 20 })
  assert.equal(h.domain.getState().session.trimStart, 10)
  assert.equal(h.domain.getState().session.trimEnd, 20)
  assert.deepEqual(controllerCommands(h).at(-1), { action: 'sync-total', total: result.total })
  const tooMuch = await h.domain.controllerAction({ action: 'trim', start: 400, end: 300 })
  assert.equal(tooMuch.ok, false)
  assert.equal(tooMuch.code, 'invalid-trim')
  assert.equal(h.domain.getState().session.trimStart, 10, 'a refused trim keeps the previous values')
})

test('finish actions route to finishLongCapture: copy, save cancel, too-large and fast-save', async (t) => {
  const h = createHarness()
  await start(h)
  addStrip(h)

  // copy succeeds and closes the capture after it resolves.
  const copied = await h.domain.controllerAction({ action: 'copy' })
  assert.equal(copied.ok, true)
  assert.equal(copied.action, 'copy')
  assert.equal(h.calls.clipboardWrites.length, 1)
  assert.equal(h.calls.history.length, 1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.domain.getState(), null)

  // save with a canceled dialog keeps the capture open and reports canceled.
  const second = createHarness()
  await start(second)
  addStrip(second)
  const canceled = await second.domain.controllerAction({ action: 'save' })
  assert.deepEqual(canceled, { canceled: true })
  assert.equal(second.created.controller.destroyed, false)
  assert.equal(second.calls.dialog.length, 1)

  // copy on an oversized capture returns the capabilities refusal instead of composing.
  const big = createHarness()
  await start(big)
  addStrip(big)
  big.domain.getState().session.oversize = true
  const refused = await big.domain.controllerAction({ action: 'copy' })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'long-capture-too-large')
  assert.equal(big.calls.clipboardWrites.length, 0)

  // fast-save is save + fast: no dialog, writes into the configured directory.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'highlighter-lc-fast-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const fast = createHarness({ saveDirectory: dir })
  await start(fast)
  addStrip(fast)
  const saved = await fast.domain.controllerAction({ action: 'fast-save' })
  assert.equal(saved.ok, true)
  assert.equal(saved.action, 'save')
  assert.equal(saved.savedPath, path.join(dir, 'LongCapture-one.png'))
  assert.equal(fs.existsSync(saved.savedPath), true)
  assert.equal(fast.calls.dialog.length, 0)

  // close closes the capture.
  const third = createHarness()
  await start(third)
  assert.deepEqual(await third.domain.controllerAction({ action: 'close' }), { ok: true })
  assert.equal(third.domain.getState(), null)
  assert.equal(third.created.controller.destroyed, true)
  assert.equal(third.created.overlay.destroyed, true)
})

test('the native controller opens while the WebView controller stays loaded hidden as the engine', async () => {
  const h = createHarness({ nativeController: true })
  const state = await start(h)
  assert.equal(h.native.opened.length, 1)
  assert.deepEqual(h.native.opened[0], {
    displayBounds: { x: 0, y: 0, width: 1920, height: 1080 },
    selectionBounds: { x: 100, y: 100, width: 400, height: 300 },
    scaleFactor: 1,
    windowBounds: { x: 510, y: 100, width: 420, height: 570 }
  })
  assert.equal(h.created.controller._loads, 1, 'the WebView controller is still the capture engine')
  assert.equal(h.created.controller._shown, 0, 'the WebView controller is not shown')
  assert.equal(h.created.controller._hidden, 1)
  assert.equal(state.nativeController, true)

  h.native.onExit()
  assert.equal(h.domain.getState(), null)
  assert.equal(h.created.controller.destroyed, true)
  assert.equal(h.created.overlay.destroyed, true)
  assert.equal(h.native.closed, 1)
})

test('without the gate or when the native controller spawn fails the WebView controller is shown', async () => {
  const disabled = createHarness({ nativeController: false })
  await start(disabled)
  assert.equal(disabled.native.opened.length, 0)
  assert.equal(disabled.created.controller._shown, 1)
  assert.equal(disabled.created.controller._hidden, 0)

  const failing = createHarness({ nativeController: true, openControllerResult: false })
  await start(failing)
  assert.equal(failing.native.opened.length, 1)
  assert.equal(failing.created.controller._shown, 1, 'a failed native spawn falls back to the WebView controller')
  assert.notEqual(failing.domain.getState().nativeController, true)
})

test('the host polls controller state and the renderer/preload expose the report and command channels', () => {
  const auxiliary = readSource('native/gui/src/auxiliary.rs')
  assert.match(auxiliary, /long-capture\.controller-state/)
  assert.match(auxiliary, /long_controller_poll_pending/)
  assert.match(auxiliary, /should_adopt_polled/)
  assert.match(auxiliary, /request_repaint_after\(Duration::from_millis\(200\)\)/)
  assert.match(auxiliary, /long_controller_local_until/)
  const preload = readSource('preload-long-capture.js')
  assert.match(preload, /reportState/)
  assert.match(preload, /long-capture:state/)
  assert.match(preload, /onControllerCommand/)
  assert.match(preload, /long-capture:controller-command/)
  const renderer = readSource('long-capture/long-capture.js')
  assert.match(renderer, /function reportState\(\)/)
  assert.match(renderer, /onControllerCommand/)
  assert.match(renderer, /sync-total/)
  const ipc = readSource('main/ipc/capture-ipc.js')
  assert.match(ipc, /ipcMain\.on\('long-capture:state', controller\.longState\)/)
  const security = readSource('main/services/ipc-security.js')
  assert.match(security, /'long-capture:state'/)
})
