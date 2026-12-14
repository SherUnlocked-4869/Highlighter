'use strict'

// Native long-capture overlay switch: with the native host enabled the WebView
// overlay window never loads its page; a native overlay process is opened, state
// is polled through overlaySnapshot and bounds are applied through the shared
// applyOverlayBounds clamp. The WebView path stays as the fallback.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const root = path.join(__dirname, '..')
const { createLongCaptureDomain } = require('../main/domains/long-capture')

class FakeSession {
  constructor({ axis } = {}) {
    this.strips = []
    this.axis = axis || 'vertical'
    this.cleaned = false
  }
  addStrip() { return true }
  setTrim() { return true }
  getSize() { return { width: 800, height: 600 } }
  async render() { return null }
  cleanup() { this.cleaned = true }
}

function fakeWindow(role) {
  const win = {
    role,
    _shown: 0,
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
    loadFile() { win._loads += 1; return Promise.resolve() },
    on(event, callback) { if (event === 'closed') win._onClosed = callback },
    webContents: {
      send(channel, payload) { win._sent.push({ channel, payload }) },
      id: `wc-${role}`
    }
  }
  return win
}

function createHarness({ native = true, openResult = true } = {}) {
  const created = { overlay: null, controller: null, order: [] }
  const nativeCalls = { opened: [], hooks: [], closed: 0 }
  const domain = createLongCaptureDomain({
    app: { getPath: () => root },
    desktopCapturer: { getSources: async () => [{ id: 'screen:1', display_id: '1' }] },
    path,
    screen: {
      getDisplayMatching: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 })
    },
    dialog: {},
    clipboard: { writeImage() {} },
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
    getSettings: () => ({ screenshot: { saveDirectory: '', nameTemplate: '', longCaptureDirection: 'vertical' } }),
    log: () => {},
    assertManagedDataWritable: () => {},
    isMigrationInProgress: () => false,
    LongCaptureSession: FakeSession,
    getLongCaptureTempRoot: () => path.join(root, '.tmp-long-overlay-test'),
    captureDomain: { ownsWindow: () => true },
    pinDomain: null,
    persistHistoryFile: async () => {},
    ensureDirectory: () => {},
    makeCaptureName: () => 'long.png',
    LONG_CAPTURE_PREFIX: 'LongCapture',
    updateSettings: () => {},
    canOpenNativeLongOverlay: () => native,
    openNativeLongOverlay: (payload, hooks) => {
      nativeCalls.opened.push(payload)
      nativeCalls.hooks.push(hooks)
      return openResult
    },
    closeNativeLongOverlay: () => { nativeCalls.closed += 1 }
  })
  return { domain, created, nativeCalls }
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

test('the native overlay replaces the WebView overlay window and gets the init bounds', async () => {
  const harness = createHarness()
  const state = await start(harness)
  assert.equal(harness.created.overlay._loads, 0, 'the WebView overlay page must not load')
  assert.equal(harness.created.overlay._showInactive, 0)
  assert.equal(harness.nativeCalls.opened.length, 1)
  assert.deepEqual(harness.nativeCalls.opened[0], {
    displayBounds: { x: 0, y: 0, width: 1920, height: 1080 },
    selectionBounds: { x: 100, y: 100, width: 400, height: 300 }
  })
  assert.equal(state.nativeOverlay, true)
  assert.ok(harness.created.controller._shown >= 1, 'the controller window still shows')
  assert.equal(harness.created.controller._loads, 1)
  const snapshot = harness.domain.overlaySnapshot()
  assert.equal(snapshot.editing, false)
  assert.equal(snapshot.lockedAxis, '')
  assert.equal(snapshot.active, false)
  assert.deepEqual(snapshot.selectionBounds, { x: 100, y: 100, width: 400, height: 300 })
})

test('editing, locked axis and active state flow into overlaySnapshot for the native poll', async () => {
  const harness = createHarness()
  const state = await start(harness)
  assert.equal(harness.domain.setLongOverlayEditing(state, true, 'vertical', false), true)
  let snapshot = harness.domain.overlaySnapshot()
  assert.equal(snapshot.editing, true)
  assert.equal(snapshot.lockedAxis, '', 'an empty take allows free resize')
  assert.equal(harness.created.overlay._sent.some((item) => item.channel === 'long-overlay:editing'), false)

  harness.domain.setLongOverlayEditing(state, true, 'vertical', true)
  snapshot = harness.domain.overlaySnapshot()
  assert.equal(snapshot.lockedAxis, 'vertical', 'with content the axis locks')

  const controller = harness.domain.createLongCaptureController()
  controller.longOverlayActive({ sender: harness.created.controller.webContents }, true)
  assert.equal(harness.domain.overlaySnapshot().active, true)
  assert.equal(harness.created.overlay._sent.some((item) => item.channel === 'long-overlay:active'), false)
})

test('overlay bounds are clamped and pushed to the controller; native exit closes the take', async () => {
  const harness = createHarness()
  const state = await start(harness)
  harness.domain.setLongOverlayEditing(state, true, 'vertical', false)
  const applied = harness.domain.applyOverlayBounds({ x: 1800, y: 100, width: 400, height: 300 })
  assert.equal(applied.x, 1520, 'x is clamped to the display right edge')
  assert.deepEqual(harness.domain.overlaySnapshot().selectionBounds, applied)
  assert.ok(harness.created.controller._sent.some((item) => item.channel === 'long-capture:selection-updated'))

  // The selection is not editable unless editing is on.
  harness.domain.setLongOverlayEditing(state, false, 'vertical', false)
  assert.equal(harness.domain.applyOverlayBounds({ x: 0, y: 0, width: 400, height: 300 }), null)

  harness.nativeCalls.hooks[0].onExit()
  assert.equal(harness.nativeCalls.closed, 1)
  assert.equal(harness.created.overlay.destroyed, true)
  assert.equal(harness.created.controller.destroyed, true)
  assert.equal(harness.domain.getState(), null)
})

test('without the native host or when its spawn fails the WebView overlay is loaded and shown', async () => {
  const disabled = createHarness({ native: false })
  await start(disabled)
  assert.equal(disabled.nativeCalls.opened.length, 0)
  assert.equal(disabled.created.overlay._loads, 1)
  assert.equal(disabled.created.overlay._showInactive, 1)
  assert.notEqual(disabled.domain.getState().nativeOverlay, true)

  const failing = createHarness({ openResult: false })
  await start(failing)
  assert.equal(failing.nativeCalls.opened.length, 1)
  assert.equal(failing.created.overlay._loads, 1, 'a failed native spawn falls back to the WebView page')
  assert.equal(failing.created.overlay._showInactive, 1)
  assert.notEqual(failing.domain.getState().nativeOverlay, true)
})
