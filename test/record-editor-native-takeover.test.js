'use strict'

// Opt-in native record-editor takeover: openEditor() opens the native window when the
// injected predicate allows it, tracks the native editor lease and falls back to the
// WebView editor window otherwise.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const root = path.join(__dirname, '..')
const { createRecordDomain } = require('../main/domains/record')

function fakeWindow() {
  return {
    isDestroyed: () => false, setAlwaysOnTop() {}, setContentProtection() {}, setIgnoreMouseEvents() {},
    setBounds() {}, show() {}, focus() {}, showInactive() {}, hide() {}, close() {}, loadFile: () => Promise.resolve(),
    on() {}, once() {},
    webContents: { send() {}, mainFrame: { id: 'mf' }, session: { setDisplayMediaRequestHandler() {} } }
  }
}

function createHarness({ nativeAllowed = true } = {}) {
  const calls = { open: [], close: [], windows: [] }
  let nativeExit = null
  const sessions = new Map()
  const project = {
    id: 'p1', name: 'Take one', state: 'ready',
    media: { durationMs: 5000, video: { width: 1280, height: 720 }, audio: { tracks: 1, codec: 'aac' } },
    edit: { revision: 2 }, captureConfig: { frameRate: 30 }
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
    publicProject: (value) => ({ id: value.id, name: value.name, state: value.state, durationMs: 5000 }),
    projectDirectory: () => path.join(root, '.tmp-test', 'rec-editor-native'),
    sourcePathOf: async () => path.join(root, '.tmp-test', 'rec-editor-native', 'source.webm'),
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
    getSettings: () => ({ record: { saveDirectory: path.join(root, '.tmp-test', 'rec-editor-native', 'exports') }, screenshot: {}, fixedContent: {} }),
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
  return { domain, calls, exitNative: () => nativeExit && nativeExit() }
}

test('openEditor opens the native editor when allowed, reuses it and reopens after exit', async () => {
  const h = createHarness({ nativeAllowed: true })
  const first = await h.domain.openEditor('p1')
  assert.equal(first.ok, true)
  assert.equal(h.calls.open.length, 1)
  assert.equal(h.calls.open[0].project.id, 'p1')
  assert.equal(h.calls.open[0].metadata.durationMs, 5000)
  assert.equal(h.calls.open[0].recovery.state, 'ready')
  assert.equal(h.calls.windows.length, 0, 'no WebView editor window is created')

  const again = await h.domain.openEditor('p1')
  assert.equal(again.ok, true)
  assert.equal(h.calls.open.length, 1, 'already open → no second native window')
  assert.equal(h.calls.windows.length, 0)

  h.exitNative()
  const reopened = await h.domain.openEditor('p1')
  assert.equal(reopened.ok, true)
  assert.equal(h.calls.open.length, 2)
})

test('openEditor falls back to the WebView editor window when native is not allowed', async () => {
  const h = createHarness({ nativeAllowed: false })
  const answer = await h.domain.openEditor('p1')
  assert.equal(answer.ok, true)
  assert.equal(h.calls.open.length, 0)
  assert.equal(h.calls.windows.length, 1)
  assert.ok(h.calls.windows[0].pagePath.endsWith(path.join('record', 'editor.html')))
})

test('the native editor lease blocks project deletion while open', async () => {
  const h = createHarness({ nativeAllowed: true })
  await h.domain.openEditor('p1')
  const controller = h.domain.createRecordingController()
  const answer = await controller.projectDelete(null, { projectId: 'p1' })
  assert.equal(answer.ok, false)
  assert.equal(answer.code, 'busy')
  h.exitNative()
  const after = await controller.projectDelete(null, { projectId: 'p1' })
  assert.equal(after.ok, true)
})
