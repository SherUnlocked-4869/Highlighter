'use strict'

// Native capture toolbar bridge (round 26).
//
// The Rust `--window capture-toolbar` shell polls `capture.toolbar-state`; its buttons
// call `capture.toolbar-action`. Main keeps the snapshot on the capture window (the
// renderer reports tool / undo / redo / hasSelection through `capture:toolbar-state`),
// forwards actions to that window as `capture:toolbar-command`, and the capture page
// runs the same handlers the in-page toolbar buttons use.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { EventEmitter } = require('node:events')

const { readSource } = require('./helpers/source-read')
const { createGuiCommands } = require('../main/services/gui-commands')
const {
  createCaptureDomain,
  CAPTURE_TOOLBAR_TOOLS,
  CAPTURE_TOOLBAR_ACTIONS,
  normalizeCaptureToolbarState
} = require('../main/domains/capture')

const root = path.join(__dirname, '..')

// The full snapshot main normalises a renderer report into (round 28 added the style
// fields; the older four remain the first four).
const DEFAULT_TOOLBAR_STATE = {
  tool: 'select', canUndo: false, canRedo: false, hasSelection: false,
  color: '#ff3b30', width: 4, styleEditable: false
}

function createCommands(getCaptureDomain) {
  return createGuiCommands({
    app: { getVersion: () => '1.0.0', getPath: () => root },
    getPaths: () => null,
    getSettings: () => ({}),
    settingsService: {
      getPublicSettings: (value) => value,
      updateSettings: (patch) => ({ patch, settings: patch }),
      resetSettings: () => ({})
    },
    historyService: {},
    windowActions: {},
    functionRouter: {},
    getCaptureDomain
  })
}

test('capture.toolbar-state returns null without a capture domain and reads the snapshot', async () => {
  const none = createCommands(undefined)
  assert.equal(await none.invoke('capture.toolbar-state', {}), null)

  const snapshot = { tool: 'rect', canUndo: true, canRedo: false, hasSelection: true }
  const commands = createCommands(() => ({ toolbarSnapshot: () => snapshot }))
  assert.deepEqual(await commands.invoke('capture.toolbar-state', {}), snapshot)
})

test('capture.toolbar-action validates the action/tool and routes to the capture domain', async () => {
  const calls = []
  const commands = createCommands(() => ({
    toolbarSnapshot: () => null,
    applyToolbarAction: (payload) => { calls.push(payload); return { ok: true, ...payload } }
  }))

  assert.deepEqual(await commands.invoke('capture.toolbar-action', { action: 'select-tool', tool: 'pen' }), {
    ok: true, action: 'select-tool', tool: 'pen'
  })
  assert.deepEqual(await commands.invoke('capture.toolbar-action', { action: 'undo' }), { ok: true, action: 'undo' })
  assert.deepEqual(calls, [{ action: 'select-tool', tool: 'pen' }, { action: 'undo' }])

  await assert.rejects(() => commands.invoke('capture.toolbar-action', { action: 'explode' }), /unknown capture toolbar action/)
  await assert.rejects(() => commands.invoke('capture.toolbar-action', { action: 'select-tool' }), /tool must be a string/)
  await assert.rejects(() => commands.invoke('capture.toolbar-action', { action: 'select-tool', tool: 'crayon' }), /unknown capture toolbar tool/)
  await assert.rejects(() => commands.invoke('capture.toolbar-action', 'nope'), /expected an object/)
  assert.equal(calls.length, 2, 'invalid requests never reach the domain')

  const unavailable = createCommands(undefined)
  await assert.rejects(() => unavailable.invoke('capture.toolbar-action', { action: 'undo' }), /capture domain is unavailable/)
})

test('the toolbar vocabulary covers the twelve capture tools and nine actions', () => {
  assert.deepEqual([...CAPTURE_TOOLBAR_TOOLS], [
    'select', 'rect', 'ellipse', 'arrow', 'line', 'pen',
    'highlight', 'blur', 'text', 'serial', 'watermark', 'magnifier'
  ])
  assert.deepEqual([...CAPTURE_TOOLBAR_ACTIONS], [
    'select-tool', 'undo', 'redo', 'copy', 'pin', 'save', 'close', 'set-color', 'set-width'
  ])
  assert.deepEqual(
    normalizeCaptureToolbarState({ tool: 'blur', canUndo: true, canRedo: true, hasSelection: false }),
    { ...DEFAULT_TOOLBAR_STATE, tool: 'blur', canUndo: true, canRedo: true }
  )
  assert.deepEqual(
    normalizeCaptureToolbarState({ tool: 'pen', color: '#1687FF', width: 8, styleEditable: true }),
    { ...DEFAULT_TOOLBAR_STATE, tool: 'pen', color: '#1687ff', width: 8, styleEditable: true }
  )
  // Bad style values fall back to the capture defaults instead of the whole snapshot.
  assert.deepEqual(
    normalizeCaptureToolbarState({ tool: 'text', color: 'red', width: 12, styleEditable: 'yes' }),
    { ...DEFAULT_TOOLBAR_STATE, tool: 'text' }
  )
  assert.equal(normalizeCaptureToolbarState({ tool: 'nope' }), null)
  assert.equal(normalizeCaptureToolbarState(null), null)
  assert.deepEqual(normalizeCaptureToolbarState({ tool: 'text' }), {
    ...DEFAULT_TOOLBAR_STATE, tool: 'text'
  })
})

function createHarness(overrides = {}) {
  const created = []
  const domain = createCaptureDomain({
    app: { isPackaged: false },
    spawn: () => ({
      stdout: { setEncoding: () => {}, on: () => {} },
      stderr: { setEncoding: () => {}, on: () => {} },
      once: () => {},
      stdin: { write: () => {}, end: () => {} },
      kill: () => {}
    }),
    fs: { existsSync: () => false },
    path,
    screen: {
      getDisplayMatching: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }),
      getDisplayNearestPoint: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }),
      getCursorScreenPoint: () => ({ x: 10, y: 10 }),
      dipToScreenRect: (_display, bounds) => bounds
    },
    BrowserWindow: { fromWebContents: (sender) => sender?.__window || created[created.length - 1] || null },
    nativeImage: { createFromBuffer: () => ({}) },
    clipboard: { writeImage: () => {} },
    dialog: { showErrorBox: () => {} },
    performance: { now: () => 0 },
    rootDirectory: root,
    isWin: false,
    createLocalWindow: () => {
      const win = Object.assign(new EventEmitter(), {
        isDestroyed: () => win._closed === true,
        setAlwaysOnTop: () => {},
        setPosition: () => {},
        setBounds: () => {},
        setResizable: () => {},
        setOpacity: () => {},
        showInactive: () => {},
        focus: () => {},
        close: () => {
          if (win._closed) return
          win.emit('close')
          win._closed = true
          win.emit('closed')
        },
        loadFile: () => Promise.resolve(),
        getContentBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
        getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
        _sent: [],
        webContents: {}
      })
      win.webContents = {
        __window: win,
        send: (channel, payload) => win._sent.push({ channel, payload })
      }
      created.push(win)
      return win
    },
    getSettings: () => ({ screenshot: {} }),
    log: () => {},
    assertGameModeDisabled: () => {},
    getDisplayCapture: async () => ({ imageBuffer: Buffer.from([1]), sourceId: 's', scaleFactor: 1 }),
    pinDomain: { bringPinToFront: () => {}, pinFromCapture: () => ({}) },
    createRecordWindow: async () => {},
    createLongCaptureFromSelection: async () => {},
    createRecognitionWindow: () => {},
    persistHistory: () => {},
    saveImageBuffer: async () => '',
    imageDataToBuffer: (value) => (Buffer.isBuffer(value) ? value : Buffer.from(String(value || ''))),
    dataUrlToBuffer: () => Buffer.from([1]),
    bufferToDataUrl: () => 'data:image/png;base64,AA==',
    performanceMonitor: { record: () => {}, snapshot: () => {} },
    ...overrides
  })
  return { domain, created }
}

test('toolbarSnapshot is null without a capture and the controller stores renderer reports', async () => {
  const { domain } = createHarness()
  assert.equal(domain.toolbarSnapshot(), null)

  const win = await domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) })
  assert.deepEqual(domain.toolbarSnapshot(), {
    tool: 'select', canUndo: false, canRedo: false, hasSelection: true,
    color: '#ff3b30', width: 4, styleEditable: false
  })

  const controller = domain.createCaptureController()
  assert.equal(controller.toolbarState(
    { sender: win.webContents },
    { tool: 'rect', canUndo: true, canRedo: true, hasSelection: false, color: '#1687FF', width: 8, styleEditable: true }
  ), true)
  assert.deepEqual(domain.toolbarSnapshot(), {
    tool: 'rect', canUndo: true, canRedo: true, hasSelection: false,
    color: '#1687ff', width: 8, styleEditable: true
  })

  assert.equal(controller.toolbarState({ sender: win.webContents }, { tool: 'crayon' }), false)
  assert.deepEqual(domain.toolbarSnapshot(), {
    tool: 'rect', canUndo: true, canRedo: true, hasSelection: false,
    color: '#1687ff', width: 8, styleEditable: true
  })

  win.close()
  assert.equal(domain.toolbarSnapshot(), null)
  assert.equal(controller.toolbarState(
    { sender: win.webContents },
    { tool: 'pen', canUndo: false, canRedo: false, hasSelection: true }
  ), false, 'a closed window cannot report')
})

test('applyToolbarAction forwards capture:toolbar-command and echoes select-tool in the snapshot', async () => {
  const { domain } = createHarness()
  assert.deepEqual(domain.applyToolbarAction({ action: 'undo' }), { ok: false, code: 'no-active-capture' })

  const win = await domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) })
  win._sent.length = 0

  assert.deepEqual(domain.applyToolbarAction({ action: 'select-tool', tool: 'pen' }), {
    ok: true, action: 'select-tool', tool: 'pen'
  })
  assert.deepEqual(win._sent.map((item) => item.channel), ['capture:toolbar-command'])
  assert.deepEqual(win._sent[0].payload, { action: 'select-tool', tool: 'pen' })
  assert.equal(domain.toolbarSnapshot().tool, 'pen', 'the click is visible on the next poll')

  for (const action of ['undo', 'redo', 'copy', 'pin', 'save', 'close']) {
    const before = win._sent.length
    assert.deepEqual(domain.applyToolbarAction({ action }), { ok: true, action })
    assert.deepEqual(win._sent[before], { channel: 'capture:toolbar-command', payload: { action } })
  }

  const sent = win._sent.length
  assert.deepEqual(domain.applyToolbarAction({ action: 'select-tool', tool: 'crayon' }), { ok: false, code: 'invalid-tool' })
  assert.deepEqual(domain.applyToolbarAction({ action: 'explode' }), { ok: false, code: 'unknown-action' })
  assert.equal(win._sent.length, sent, 'rejected actions are not forwarded')

  win.close()
  assert.deepEqual(domain.applyToolbarAction({ action: 'undo' }), { ok: false, code: 'no-active-capture' })
})

test('preload exposes capture:toolbar-state and the capture:toolbar-command subscription', () => {
  const preload = readSource('preload-capture.js')
  assert.match(preload, /reportToolbarState: \(state\) => ipcRenderer\.send\('capture:toolbar-state', state\)/)
  assert.match(preload, /onToolbarCommand: \(callback\) => \{/)
  assert.match(preload, /ipcRenderer\.on\('capture:toolbar-command', handler\)/)
})

test('capture.js reports its toolbar snapshot and routes native commands through the in-page handlers', () => {
  const source = readSource('capture/capture.js')
  assert.match(source, /function toolbarStateSnapshot\(\)/)
  assert.match(source, /canUndo: historyIndex > 0/)
  assert.match(source, /canRedo: historyIndex < annotationHistory\.length - 1/)
  assert.match(source, /hasSelection: !!selection && selection\.w >= 2 && selection\.h >= 2 && selectState !== 'auto'/)
  assert.match(source, /window\.captureAPI\.reportToolbarState\(state\)/)
  assert.match(source, /window\.captureAPI\.onToolbarCommand\?\.\(/)
  assert.match(source, /renderOverlay\(\)\n\s*reportToolbarState\(\)/)
  assert.match(source, /function setTool\(tool\) \{[\s\S]*?reportToolbarState\(\)[\s\S]*?\n\}/)
  assert.match(source, /command\.action === 'select-tool'[\s\S]*?setTool\(button\.dataset\.tool\)/)
  assert.match(source, /command\.action === 'undo'\) undoAnnotations\(\)/)
  assert.match(source, /command\.action === 'redo'\) redoAnnotations\(\)/)
  assert.match(source, /command\.action === 'copy'\) void performAction\('copy'\)/)
  assert.match(source, /command\.action === 'pin'\) void performAction\('pin'\)/)
  assert.match(source, /command\.action === 'save'\) void performAction\('save'\)/)
  assert.match(source, /command\.action === 'close'\) closeCaptureWindow\(\)/)
})

test('the capture-toolbar host polls capture.toolbar-state and honours pending local clicks', () => {
  const auxiliary = readSource('native/gui/src/auxiliary.rs')
  assert.match(auxiliary, /kind == "capture-toolbar" && self\.bridge\.online\(\)/)
  assert.match(auxiliary, /\.call\("capture\.toolbar-state"/)
  assert.match(auxiliary, /CaptureToolbarState::parse\(&value\)/)
  assert.match(auxiliary, /adopt_polled\(next, pending\)/)
  assert.match(auxiliary, /CaptureToolbarAction::SelectTool\(tool\) => \{[\s\S]*?pending\.tool = Some\(tool\)/)
  assert.match(auxiliary, /CaptureToolbarAction::SetColor\(color\) => \{[\s\S]*?pending\.color = Some\(color\)/)
  assert.match(auxiliary, /CaptureToolbarAction::SetWidth\(width\) => \{[\s\S]*?pending\.width = Some\(width\)/)
  assert.match(auxiliary, /"action": "set-color",\n\s+"color": aux_capture_toolbar::annotation_color_hex\(color\)/)
  assert.match(auxiliary, /\{ "action": "set-width", "width": width \}/)
  assert.match(auxiliary, /Reply::Ok\(value\) if value\.is_null\(\) => close = true/)
  const toolbar = readSource('native/gui/src/aux_capture_toolbar.rs')
  assert.match(toolbar, /pub fn adopt_polled\(/)
})

test('the capture role policy and capture IPC wiring include the toolbar state listener', () => {
  assert.match(readSource('main/services/ipc-security.js'), /'capture:toolbar-state'/)
  assert.match(readSource('main/ipc/capture-ipc.js'), /ipcMain\.on\('capture:toolbar-state', controller\.toolbarState\)/)
  assert.match(readSource('main/ipc/index.js'), /getCaptureDomain: \(\) => captureDomain/)
})
