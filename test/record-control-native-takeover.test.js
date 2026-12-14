'use strict'

// Native record-control bar takeover: while a take is recording/paused the WebView
// control window (engine owner) is hidden and the native bar is opened; the state
// and actions go through the same normalized state/issueCommand path as the tray.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const root = path.join(__dirname, '..')
const { createRecordDomain } = require('../main/domains/record')


function createHarness() {
  const created = []
  const native = { payloads: [], hooks: [], closed: 0, allow: true, failOpen: false }
  const domain = createRecordDomain({
    app: { getPath: () => path.join(root, 'tmp-videos') },
    desktopCapturer: {
      getSources: async () => [{ id: 'screen:1', display_id: '1', thumbnail: { isEmpty: () => false } }]
    },
    path,
    screen: {
      getDisplayMatching: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }),
      getDisplayNearestPoint: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } })
    },
    dialog: { showSaveDialog: async () => ({ canceled: true }) },
    BrowserWindow: { fromWebContents: (sender) => sender?.window || null },
    rootDirectory: root,
    createLocalWindow: () => {
      const win = {
        _shown: 0,
        _hidden: 0,
        _sent: [],
        isDestroyed: () => false,
        setAlwaysOnTop: () => {},
        setContentProtection: () => {},
        setIgnoreMouseEvents: () => {},
        setBounds: () => {},
        show: () => { win._shown += 1 },
        showInactive: () => { win._shown += 1 },
        hide: () => { win._hidden += 1 },
        close: () => {},
        loadFile: () => Promise.resolve(),
        on: (event, cb) => { if (event === 'closed') win._onClosed = cb },
        webContents: {
          send: (channel, payload) => win._sent.push({ channel, payload }),
          mainFrame: { id: 'record-main-frame' },
          setBackgroundThrottling: () => {},
          session: { setDisplayMediaRequestHandler: () => {} }
        }
      }
      win.webContents.window = win
      created.push(win)
      return win
    },
    getSettings: () => ({
      record: { frameRate: 24, saveDirectory: '', audioSystem: true, audioMicrophone: false, audioSystemGain: 1, audioMicrophoneGain: 1 }
    }),
    log: () => {},
    assertGameModeDisabled: () => {},
    assertManagedDataWritable: () => {},
    getRecordingService: () => ({ transcode: () => Promise.resolve('out.mp4'), cleanupSession: async () => true }),
    managedRecordingWriters: { track: async (fn) => (typeof fn === 'function' ? fn() : fn), assertOpen: () => {} },
    makeCaptureName: (prefix) => `${prefix}-test.png`,
    VIDEO_CAPTURE_PREFIX: 'video',
    performanceMonitor: { record: () => {}, snapshot: () => {} },
    canOpenNativeRecordControl: () => native.allow,
    openNativeRecordControl: (payload, hooks) => {
      if (native.failOpen) return false
      native.payloads.push(payload)
      native.hooks.push(hooks)
      return true
    },
    closeNativeRecordControl: () => { native.closed += 1 }
  })
  return { domain, created, native }
}

async function activeTake(harness) {
  const control = await harness.domain.createRecordWindow({ selectionBounds: { x: 10, y: 10, width: 200, height: 150 } })
  const controller = harness.domain.createRecordingController()
  return { control, controller, event: { sender: control.webContents } }
}

test('recording hides the WebView control window and opens the native bar once per take', async () => {
  const harness = createHarness()
  const { control, controller, event } = await activeTake(harness)
  assert.equal(control._recordNativeHidden, undefined)

  controller.state(event, { status: 'recording', elapsedMs: 100, microphoneMuted: false, stateVersion: 1 })
  assert.equal(harness.native.payloads.length, 1)
  assert.equal(harness.native.payloads[0].mode, 'display')
  assert.equal(harness.native.payloads[0].microphone, false)
  assert.equal(harness.native.payloads[0].systemAudio, true)
  assert.equal(control._recordNativeHidden, true)
  assert.equal(control._hidden, 1, 'the WebView control window is hidden')

  controller.state(event, { status: 'recording', elapsedMs: 900, microphoneMuted: false, stateVersion: 2 })
  assert.equal(harness.native.payloads.length, 1, 'an elapsed tick does not reopen the native bar')
  const state = controller.controlState()
  assert.equal(state.status, 'recording')
  assert.equal(state.elapsedMs, 900)
  assert.equal(state.mode, 'display')

  const paused = await controller.controlAction(null, { action: 'pause' })
  assert.deepEqual(paused, { ok: true })
  const command = control._sent.filter((item) => item.channel === 'record:command').at(-1)
  assert.equal(command.payload.command, 'pause')
  assert.equal(typeof command.payload.requestId, 'string')

  controller.state(event, { status: 'paused', elapsedMs: 1200, microphoneMuted: false, stateVersion: 3 })
  assert.equal(harness.native.payloads.length, 1, 'paused keeps the same native bar')
  assert.equal(harness.native.closed, 0)

  controller.state(event, { status: 'finalizing', elapsedMs: 1200, microphoneMuted: false, stateVersion: 4 })
  assert.equal(harness.native.closed, 1, 'finalizing closes the native bar')
  assert.equal(control._recordNativeHidden, false)
  assert.ok(control._shown >= 1, 'the WebView bar is shown again for the finish flow')
})

test('the native bar delegates pause, stop and microphone mute to the arbitrated commands', async () => {
  const harness = createHarness()
  const { control, controller, event } = await activeTake(harness)
  controller.state(event, { status: 'recording', elapsedMs: 0, microphoneMuted: false, stateVersion: 1 })
  assert.deepEqual(await controller.controlAction(null, { action: 'resume' }), { ok: false }, 'resume is refused while recording')
  assert.deepEqual(await controller.controlAction(null, { action: 'bogus' }), { ok: false, code: 'unknown-action' })
  assert.deepEqual(await controller.controlAction(null, { action: 'stop' }), { ok: true })
  const commands = control._sent.filter((item) => item.channel === 'record:command').map((item) => item.payload.command)
  assert.deepEqual(commands, ['stop'])
  assert.deepEqual(await controller.controlAction(null, { action: 'set-microphone-muted', value: true }), { ok: false, code: 'microphone-unavailable' })
})

test('a native bar closed by the user restores the WebView bar for the rest of the take', async () => {
  const harness = createHarness()
  const { control, controller, event } = await activeTake(harness)
  controller.state(event, { status: 'recording', elapsedMs: 0, microphoneMuted: false, stateVersion: 1 })
  assert.equal(harness.native.payloads.length, 1)
  harness.native.hooks[0].onExit()
  assert.equal(control._recordNativeHidden, false)
  const shown = control._shown
  controller.state(event, { status: 'recording', elapsedMs: 500, microphoneMuted: false, stateVersion: 2 })
  assert.equal(harness.native.payloads.length, 1, 'the bar is not reopened for the same take')
  assert.equal(control._shown, shown, 'the WebView bar stays visible')

  controller.state(event, { status: 'finalizing', elapsedMs: 500, microphoneMuted: false, stateVersion: 3 })
  controller.state(event, { status: 'recording', elapsedMs: 0, microphoneMuted: false, stateVersion: 4 })
  assert.equal(harness.native.payloads.length, 2, 'a later take may use the native bar again')
})

test('without the native host (or when its spawn fails) the WebView bar stays visible', async () => {
  const disabled = createHarness()
  disabled.native.allow = false
  const first = await activeTake(disabled)
  first.controller.state(first.event, { status: 'recording', elapsedMs: 0, microphoneMuted: false, stateVersion: 1 })
  assert.equal(disabled.native.payloads.length, 0)
  assert.notEqual(first.control._recordNativeHidden, true)

  const failing = createHarness()
  failing.native.failOpen = true
  const second = await activeTake(failing)
  second.controller.state(second.event, { status: 'recording', elapsedMs: 0, microphoneMuted: false, stateVersion: 1 })
  assert.equal(failing.native.payloads.length, 0)
  assert.notEqual(second.control._recordNativeHidden, true)
})

test('dismiss ("more") hands the bar back to the WebView window for the rest of the take', async () => {
  const harness = createHarness()
  const { control, controller, event } = await activeTake(harness)
  controller.state(event, { status: 'recording', elapsedMs: 0, microphoneMuted: false, stateVersion: 1 })
  assert.equal(harness.native.payloads.length, 1)
  assert.deepEqual(await controller.controlAction(null, { action: 'dismiss' }), { ok: true })
  assert.equal(harness.native.closed, 1)
  assert.equal(control._recordNativeHidden, false)
  const shown = control._shown
  controller.state(event, { status: 'recording', elapsedMs: 500, microphoneMuted: false, stateVersion: 2 })
  assert.equal(harness.native.payloads.length, 1, 'dismissed native bar does not reopen for the same take')
  assert.equal(control._shown, shown)
  assert.deepEqual(await controller.controlAction(null, { action: 'dismiss' }), { ok: false, code: 'not-native' })
})

test('error text and save progress travel into controlState for the native bar', async () => {
  const harness = createHarness()
  const { controller, event } = await activeTake(harness)
  controller.state(event, { status: 'recording', elapsedMs: 10, microphoneMuted: false, stateVersion: 1, error: 'boom', saveProgress: '50%' })
  let state = controller.controlState()
  assert.equal(state.error, 'boom')
  assert.equal(state.saveProgress, '50%')
  controller.state(event, { status: 'recording', elapsedMs: 20, microphoneMuted: false, stateVersion: 2, error: '', saveProgress: '' })
  state = controller.controlState()
  assert.equal(state.error, '')
  assert.equal(state.saveProgress, '')
})
