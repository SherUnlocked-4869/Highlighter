'use strict'

// Native -> WebView record-editor hand-off (record.editor-open-webview) plus the
// capability gate that keeps projects with stored advanced edits on the WebView editor.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const root = path.join(__dirname, '..')
const { createRecordDomain, nativeEditorEditCompatible } = require('../main/domains/record')
const { createGuiCommands } = require('../main/services/gui-commands')

function fakeWindow() {
  return {
    isDestroyed: () => false, setAlwaysOnTop() {}, setContentProtection() {}, setIgnoreMouseEvents() {},
    setBounds() {}, show() {}, focus() {}, showInactive() {}, hide() {}, close() {}, loadFile: () => Promise.resolve(),
    on() {}, once() {},
    webContents: { send() {}, mainFrame: { id: 'mf' }, session: { setDisplayMediaRequestHandler() {} } }
  }
}

function createHarness({ nativeAllowed = true, edit = { revision: 2 } } = {}) {
  const calls = { open: [], close: [], windows: [] }
  let nativeExit = null
  const sessions = new Map()
  const project = {
    id: 'p1', name: 'Take one', state: 'ready',
    media: { durationMs: 5000, video: { width: 1280, height: 720 }, audio: { tracks: 1, codec: 'aac' } },
    edit, captureConfig: { frameRate: 30 }
  }
  const recordingService = {
    sessions,
    transcode: async () => 'out.mp4',
    cleanupSession: async () => true,
    registerPersistedSession: async (input) => {
      const session = { id: input.id, projectId: input.projectId, metadata: input.metadata, state: 'ready' }
      sessions.set(session.id, session)
      return session
    },
    detachSession: (id) => sessions.delete(id)
  }
  const projectService = {
    createProject: () => {},
    getProject: async (id) => (id === project.id ? project : null),
    publicProject: (value) => ({ id: value.id, name: value.name, state: value.state }),
    projectDirectory: () => path.join(root, '.tmp-test', 'rec-editor-webview-handoff'),
    sourcePathOf: async () => path.join(root, '.tmp-test', 'rec-editor-webview-handoff', 'source.webm'),
    deleteProject: async () => ({ ok: true })
  }
  const domain = createRecordDomain({
    app: { getPath: () => path.join(root, '.tmp-test') },
    desktopCapturer: { getSources: async () => [] },
    path,
    screen: { getDisplayMatching: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }), getDisplayNearestPoint: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }) },
    dialog: { showSaveDialog: async () => ({ canceled: true }) },
    BrowserWindow: { fromWebContents: () => null },
    rootDirectory: root,
    createLocalWindow: (pagePath, options) => { calls.windows.push({ pagePath, options }); return fakeWindow() },
    getSettings: () => ({ record: { saveDirectory: path.join(root, '.tmp-test', 'rec-editor-webview-handoff', 'exports') }, screenshot: {}, fixedContent: {} }),
    log: () => {},
    assertGameModeDisabled: () => {},
    assertManagedDataWritable: () => {},
    getRecordingService: () => recordingService,
    peekRecordingService: () => recordingService,
    managedRecordingWriters: { track: (fn) => (typeof fn === 'function' ? fn() : fn), assertOpen: () => {} },
    makeCaptureName: (prefix) => `${prefix}-test.png`,
    VIDEO_CAPTURE_PREFIX: 'video',
    performanceMonitor: { record: () => {}, snapshot: () => {} },
    getRecordingProjectService: () => projectService,
    getRecordingExportService: () => ({ submit: async () => ({ ok: true, task: {} }), status: async () => ({ ok: true }) }),
    canOpenNativeEditor: () => nativeAllowed,
    openNativeEditor: (payload, hooks) => {
      calls.open.push(payload)
      nativeExit = hooks?.onExit || null
      return true
    },
    closeNativeEditor: (id) => { calls.close.push(id); return true },
    nativeEditorEnv: {}
  })
  return { domain, calls, controller: domain.createRecordingController(), exitNative: () => nativeExit && nativeExit(), sessions }
}

test('record.editor-open-webview hands the same project over to the WebView editor once', async () => {
  const h = createHarness()
  const opened = await h.domain.openEditor('p1')
  assert.equal(opened.ok, true)
  assert.equal(h.calls.open.length, 1)
  assert.equal(h.calls.windows.length, 0)

  const answer = await h.controller.editorOpenWebViewFromBridge(null, { projectId: 'p1' })
  assert.equal(answer.ok, true)
  assert.deepEqual(h.calls.close, ['p1'], 'the native window is closed after the lease is dropped')
  assert.equal(h.calls.windows.length, 1)
  assert.ok(h.calls.windows[0].pagePath.endsWith(path.join('record', 'editor.html')))

  // The native process exiting after the hand-off must not release the WebView lease.
  h.exitNative()
  const again = await h.domain.openEditor('p1')
  assert.equal(again.ok, true)
  assert.equal(h.calls.open.length, 1, 'no second native window')
  assert.equal(h.calls.windows.length, 1, 'no second WebView window')
  const del = await h.controller.projectDelete(null, { projectId: 'p1' })
  assert.equal(del.code, 'busy', 'the WebView editor still owns the project lease')

  // A second hand-off request has no native lease left.
  const second = await h.controller.editorOpenWebViewFromBridge(null, { projectId: 'p1' })
  assert.deepEqual(second, { ok: false, code: 'not-native' })
  assert.equal(h.calls.windows.length, 1)
})

test('record.editor-open-webview rejects projects without a native editor lease', async () => {
  const h = createHarness()
  assert.deepEqual(await h.controller.editorOpenWebViewFromBridge(null, { projectId: 'p1' }), { ok: false, code: 'not-native' })
  assert.equal(h.calls.windows.length, 0)
  assert.equal(h.calls.close.length, 0)
  assert.deepEqual(await h.controller.editorOpenWebViewFromBridge(null, {}), { ok: false, code: 'not-found' })
  assert.deepEqual(await h.controller.editorOpenWebViewFromBridge(null, { projectId: 'other' }), { ok: false, code: 'not-native' })
})

test('stored advanced edits keep the project on the WebView editor even when native is allowed', async () => {
  const edits = [
    { revision: 2, audioGainSegments: [{ startMs: 0, endMs: 100, gain: 2 }] },
    { revision: 2, format: 'gif' },
    { revision: 2, gif: { edge: 854, fps: 20 } },
    { revision: 2, style: { enabled: true } },
    { revision: 2, style: { background: '#ffffff' } },
    { revision: 2, style: { radius: 4 } }
  ]
  for (const edit of edits) {
    const h = createHarness({ edit })
    const answer = await h.domain.openEditor('p1')
    assert.equal(answer.ok, true, JSON.stringify(edit))
    assert.equal(h.calls.open.length, 0, `native must not open: ${JSON.stringify(edit)}`)
    assert.equal(h.calls.windows.length, 1, `WebView fallback: ${JSON.stringify(edit)}`)
    assert.equal(nativeEditorEditCompatible(edit), false)
  }
})

test('stored canonical zoom segments stay eligible for the native editor', async () => {
  const zoom = { id: 'zoom-1', startMs: 0, endMs: 1200, scale: 2, focusX: 0.5, focusY: 0.5, easing: 'ease-in-out' }
  const edit = { revision: 2, zoomSegments: [zoom] }
  assert.equal(nativeEditorEditCompatible(edit), true)
  assert.equal(
    nativeEditorEditCompatible({ revision: 2, zoomSegments: [{ startMs: 0, endMs: 600, scale: 2 }] }),
    false,
    'non-canonical zoom segments stay on the WebView editor'
  )
  const h = createHarness({ edit })
  const answer = await h.domain.openEditor('p1')
  assert.equal(answer.ok, true)
  assert.equal(h.calls.open.length, 1)
  assert.equal(h.calls.windows.length, 0)
})

test('an untouched default edit stays eligible for the native editor', async () => {
  const edit = {
    revision: 1, keepRanges: [], format: 'mp4', gif: { edge: 1280, fps: 15 },
    style: { enabled: false, background: '#0f1115', padding: 0.08, radius: 12, shadow: true, ripples: false },
    zoomSegments: [], audioGainSegments: []
  }
  assert.equal(nativeEditorEditCompatible(edit), true)
  // A single keep range is exactly what the native trim represents, so a project that
  // has already saved a native (or WebView) trim draft stays eligible after reopening.
  assert.equal(
    nativeEditorEditCompatible({
      ...edit,
      revision: 2,
      keepRanges: [{ id: 'keep-1', startMs: 1000, endMs: 4000 }]
    }),
    true
  )
  // Multi-range cuts are rendered by the native timeline and ride the export service's
  // segments request, so a valid stored multi-range edit stays native too.
  assert.equal(
    nativeEditorEditCompatible({
      ...edit,
      revision: 3,
      keepRanges: [{ id: 'keep-1', startMs: 100, endMs: 500 }, { id: 'keep-2', startMs: 600, endMs: 900 }]
    }),
    true
  )
  assert.equal(nativeEditorEditCompatible(undefined), true)
  assert.equal(nativeEditorEditCompatible({}), true)
  const h = createHarness({ edit })
  const answer = await h.domain.openEditor('p1')
  assert.equal(answer.ok, true)
  assert.equal(h.calls.open.length, 1)
  assert.equal(h.calls.windows.length, 0)
})

test('record.editor-open-webview routes to the recording controller bridge method', async () => {
  const calls = []
  const commands = createGuiCommands({
    settingsService: { getPublicSettings: (settings) => settings },
    historyService: {},
    windowActions: {},
    functionRouter: {},
    recordController: {
      editorOpenWebViewFromBridge: async (_event, params) => { calls.push(params); return { ok: true } }
    }
  })
  const answer = await commands.invoke('record.editor-open-webview', { projectId: 'p1' })
  assert.deepEqual(answer, { ok: true })
  assert.deepEqual(calls, [{ projectId: 'p1' }])
  await assert.rejects(() => commands.invoke('record.editor-open-webview', 'nope'), /object/)
})
