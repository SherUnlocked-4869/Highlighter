'use strict'

// Default-on rollout of the native record editor: eligible (compatible) edits open the
// native window when the GUI host is enabled, tricky stored edits stay on the WebView
// editor, and HIGHLIGHTER_NATIVE_RECORD_EDITOR is a tri-state override (0 = WebView,
// 1 = native even for advanced edits, unset = default-on for compatible edits).

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const root = path.join(__dirname, '..')
const { createRecordDomain, nativeEditorEditCompatible, nativeRecordEditorPreference } = require('../main/domains/record')
const { readSource } = require('./helpers/source-read')

const DEFAULT_EDIT = {
  revision: 1, keepRanges: [], format: 'mp4', gif: { edge: 1280, fps: 15 },
  style: { enabled: false, background: '#0f1115', padding: 0.08, radius: 12, shadow: true, ripples: false },
  zoomSegments: [], audioGainSegments: []
}

const ZOOM = {
  id: 'zoom-1', startMs: 0, endMs: 1200, scale: 2,
  focusX: 0.5, focusY: 0.5, easing: 'ease-in-out'
}

function fakeWindow() {
  return {
    isDestroyed: () => false, setAlwaysOnTop() {}, setContentProtection() {}, setIgnoreMouseEvents() {},
    setBounds() {}, show() {}, focus() {}, showInactive() {}, hide() {}, close() {}, loadFile: () => Promise.resolve(),
    on() {}, once() {},
    webContents: { send() {}, mainFrame: { id: 'mf' }, session: { setDisplayMediaRequestHandler() {} } }
  }
}

function createHarness({ nativeAllowed = true, edit = DEFAULT_EDIT, nativeEditorEnv = {} } = {}) {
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
    projectDirectory: () => path.join(root, '.tmp-test', 'rec-editor-default-eligibility'),
    sourcePathOf: async () => path.join(root, '.tmp-test', 'rec-editor-default-eligibility', 'source.webm'),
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
    getSettings: () => ({ record: { saveDirectory: path.join(root, '.tmp-test', 'rec-editor-default-eligibility', 'exports') }, screenshot: {}, fixedContent: {} }),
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
    nativeEditorEnv
  })
  return { domain, calls, exitNative: () => nativeExit && nativeExit() }
}

test('nativeRecordEditorPreference is tri-state: unset auto, 0 WebView, 1 native', () => {
  assert.equal(nativeRecordEditorPreference({}), 'auto')
  assert.equal(nativeRecordEditorPreference(null), 'auto')
  assert.equal(nativeRecordEditorPreference({ HIGHLIGHTER_NATIVE_RECORD_EDITOR: '' }), 'auto')
  assert.equal(nativeRecordEditorPreference({ HIGHLIGHTER_NATIVE_RECORD_EDITOR: '0' }), 'webview')
  assert.equal(nativeRecordEditorPreference({ HIGHLIGHTER_NATIVE_RECORD_EDITOR: '1' }), 'native')
  assert.equal(nativeRecordEditorPreference({ HIGHLIGHTER_NATIVE_RECORD_EDITOR: ' 0 ' }), 'webview')
  assert.equal(nativeRecordEditorPreference({ HIGHLIGHTER_NATIVE_RECORD_EDITOR: 'yes' }), 'auto')
})

test('the default (no env) opens the native editor for a compatible default edit', async () => {
  const h = createHarness()
  const answer = await h.domain.openEditor('p1')
  assert.equal(answer.ok, true)
  assert.equal(h.calls.open.length, 1, 'native window opened by default')
  assert.equal(h.calls.open[0].project.id, 'p1')
  assert.equal(h.calls.windows.length, 0, 'no WebView editor window is created')
})

test('HIGHLIGHTER_NATIVE_RECORD_EDITOR=0 forces the WebView editor for compatible edits', async () => {
  const h = createHarness({ nativeEditorEnv: { HIGHLIGHTER_NATIVE_RECORD_EDITOR: '0' } })
  const answer = await h.domain.openEditor('p1')
  assert.equal(answer.ok, true)
  assert.equal(h.calls.open.length, 0)
  assert.equal(h.calls.windows.length, 1)
  assert.ok(h.calls.windows[0].pagePath.endsWith(path.join('record', 'editor.html')))
})

test('HIGHLIGHTER_NATIVE_RECORD_EDITOR=1 forces native even for stored advanced edits', async () => {
  const edit = { revision: 3, keepRanges: [{ id: 'keep-1', startMs: 100, endMs: 900 }] }
  const h = createHarness({ edit, nativeEditorEnv: { HIGHLIGHTER_NATIVE_RECORD_EDITOR: '1' } })
  const answer = await h.domain.openEditor('p1')
  assert.equal(answer.ok, true)
  assert.equal(h.calls.open.length, 1)
  assert.equal(h.calls.windows.length, 0)
})

test('with the default policy stored advanced edits still fall back to the WebView editor', async () => {
  const edits = [
    { revision: 2, audioGainSegments: [{ startMs: 0, endMs: 100, gain: 2 }] },
    { revision: 2, format: 'gif' },
    { revision: 2, gif: { edge: 854, fps: 20 } },
    { revision: 2, style: { enabled: true } }
  ]
  for (const edit of edits) {
    const h = createHarness({ edit })
    const answer = await h.domain.openEditor('p1')
    assert.equal(answer.ok, true, JSON.stringify(edit))
    assert.equal(h.calls.open.length, 0, `native must not open: ${JSON.stringify(edit)}`)
    assert.equal(h.calls.windows.length, 1, `WebView fallback: ${JSON.stringify(edit)}`)
  }
})

test('the default policy opens the native editor for stored canonical zoom segments', async () => {
  const edit = { ...DEFAULT_EDIT, revision: 3, zoomSegments: [ZOOM] }
  assert.equal(nativeEditorEditCompatible(edit), true)
  const h = createHarness({ edit })
  const answer = await h.domain.openEditor('p1')
  assert.equal(answer.ok, true)
  assert.equal(h.calls.open.length, 1, 'native opens for canonical zoom segments')
  assert.equal(h.calls.windows.length, 0)
})

test('non-canonical zoom segments stay on the WebView editor', async () => {
  const edits = [
    [{ id: 'zoom-1', startMs: 0, endMs: 500, scale: 2, focusX: 0.5, focusY: 0.5, easing: 'ease-in-out' }],
    [{ id: 'zoom-1', startMs: 0, endMs: 600, scale: 9, focusX: 0.5, focusY: 0.5, easing: 'ease-in-out' }],
    [{ startMs: 0, endMs: 600, scale: 2 }],
    [ZOOM, { ...ZOOM, id: 'zoom-2', startMs: 600, endMs: 1800 }]
  ]
  for (const zoomSegments of edits) {
    assert.equal(nativeEditorEditCompatible({ ...DEFAULT_EDIT, zoomSegments }), false, JSON.stringify(zoomSegments))
    const h = createHarness({ edit: { ...DEFAULT_EDIT, zoomSegments } })
    const answer = await h.domain.openEditor('p1')
    assert.equal(answer.ok, true)
    assert.equal(h.calls.open.length, 0)
    assert.equal(h.calls.windows.length, 1)
  }
})

test('the default policy opens the native editor for a stored multi-range edit', async () => {
  const edit = {
    ...DEFAULT_EDIT,
    revision: 4,
    keepRanges: [{ id: 'keep-1', startMs: 100, endMs: 500 }, { id: 'keep-2', startMs: 600, endMs: 900 }]
  }
  const h = createHarness({ edit })
  const answer = await h.domain.openEditor('p1')
  assert.equal(answer.ok, true)
  assert.equal(h.calls.open.length, 1, 'native opens for a valid multi-range edit')
  assert.equal(h.calls.windows.length, 0)
})

test('a disabled host gate still wins over the tri-state override', async () => {
  for (const nativeEditorEnv of [{}, { HIGHLIGHTER_NATIVE_RECORD_EDITOR: '1' }]) {
    const h = createHarness({ nativeAllowed: false, nativeEditorEnv })
    const answer = await h.domain.openEditor('p1')
    assert.equal(answer.ok, true)
    assert.equal(h.calls.open.length, 0)
    assert.equal(h.calls.windows.length, 1)
  }
})

test('main.js no longer requires the env flag: the host-enabled predicate is the only gate', () => {
  const source = readSource('main.js')
  const match = source.match(/\n\s*canOpenNativeEditor:\s*\(\)\s*=>[^\n]*\n/)
  assert.ok(match, 'main.js injects canOpenNativeEditor')
  assert.match(match[0], /guiHost\?\.enabled\?\.\(\)\s*===\s*true/)
  assert.doesNotMatch(match[0], /HIGHLIGHTER_NATIVE_RECORD_EDITOR/)
  assert.match(source, /canOpenNativeEditor:\s*\(\)\s*=>\s*guiHost\?\.enabled\?\.\(\)\s*===\s*true,/)
})
