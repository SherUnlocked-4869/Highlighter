'use strict'

// Native record-editor draft autosave (record.editor-save-draft): merges the single trim
// range into the current project.edit, keeps the other edit fields and uses the same
// compare-and-set contract as the WebView editor's record-editor:save-draft channel.
// Also covers the single-keep-range compatibility gate: after the first native save the
// project must stay eligible for the native editor.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const root = path.join(__dirname, '..')
const { createRecordDomain, nativeEditorEditCompatible } = require('../main/domains/record')
const { createGuiCommands } = require('../main/services/gui-commands')
const { createRecordingProjectService } = require('../main/services/recording-project-service')

function fakeWindow() {
  return {
    isDestroyed: () => false, setAlwaysOnTop() {}, setContentProtection() {}, setIgnoreMouseEvents() {},
    setBounds() {}, show() {}, focus() {}, showInactive() {}, hide() {}, close() {}, loadFile: () => Promise.resolve(),
    on() {}, once() {},
    webContents: { send() {}, mainFrame: { id: 'mf' }, session: { setDisplayMediaRequestHandler() {} } }
  }
}

function buildDomain(projectService) {
  const recordingService = {
    sessions: new Map(),
    transcode: async () => 'out.mp4',
    cleanupSession: async () => true,
    registerPersistedSession: async (input) => ({ id: input.id, projectId: input.projectId, metadata: input.metadata, state: 'ready' }),
    detachSession: () => true
  }
  return createRecordDomain({
    app: { getPath: () => path.join(root, '.tmp-test') },
    desktopCapturer: { getSources: async () => [] },
    path,
    screen: { getDisplayMatching: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }), getDisplayNearestPoint: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }) },
    dialog: { showSaveDialog: async () => ({ canceled: true }) },
    BrowserWindow: { fromWebContents: () => null },
    rootDirectory: root,
    createLocalWindow: () => fakeWindow(),
    getSettings: () => ({ record: { saveDirectory: path.join(root, '.tmp-test', 'rec-editor-draft-save', 'exports') }, screenshot: {}, fixedContent: {} }),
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
    getRecordingExportService: () => ({ submit: async () => ({ ok: true, task: {} }), status: async () => ({ ok: true }) })
  })
}

function createHarness({ edit = { revision: 1, keepRanges: [] } } = {}) {
  const calls = { updateDraft: [] }
  const project = {
    id: 'p1', name: 'Take one', state: 'ready',
    media: { durationMs: 5000, video: { width: 1280, height: 720 }, audio: { tracks: 1, codec: 'aac' } },
    edit, captureConfig: { frameRate: 30 }
  }
  const projectService = {
    createProject: () => {},
    getProject: async (id) => (id === project.id ? project : null),
    publicProject: (value) => ({ id: value.id, name: value.name, state: value.state, edit: value.edit }),
    projectDirectory: () => path.join(root, '.tmp-test', 'rec-editor-draft-save'),
    sourcePathOf: async () => path.join(root, '.tmp-test', 'rec-editor-draft-save', 'source.webm'),
    updateDraft: async (id, { expectedRevision, edit: next } = {}) => {
      calls.updateDraft.push({ id, expectedRevision, edit: next })
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) return { ok: false, code: 'invalid-expected-revision' }
      const currentRevision = Number.isSafeInteger(Number(project.edit?.revision)) ? Number(project.edit?.revision) : 1
      if (currentRevision !== expectedRevision) return { ok: false, code: 'revision-conflict', revision: currentRevision }
      project.edit = { ...(project.edit || {}), ...(next || {}), revision: currentRevision + 1 }
      return { ok: true, revision: project.edit.revision, project }
    }
  }
  const domain = buildDomain(projectService)
  return { controller: domain.createRecordingController(), calls, project }
}

test('record.editor-save-draft routes to the recording controller bridge method', async () => {
  const seen = []
  const commands = createGuiCommands({
    settingsService: { getPublicSettings: (settings) => settings },
    historyService: {},
    windowActions: {},
    functionRouter: {},
    recordController: {
      editorSaveDraftFromBridge: async (_event, params) => { seen.push(params); return { ok: true, revision: 4 } }
    }
  })
  const params = { projectId: 'p1', expectedRevision: 3, startMs: 100, endMs: 500 }
  assert.deepEqual(await commands.invoke('record.editor-save-draft', params), { ok: true, revision: 4 })
  assert.deepEqual(seen, [params])
  await assert.rejects(() => commands.invoke('record.editor-save-draft', 'nope'), /object/)
})

test('record.editor-save-draft merges one keep range without clobbering the other edit fields', async () => {
  const style = { enabled: false, background: '#0f1115', padding: 0.08, radius: 12, shadow: true, ripples: false }
  const zoomSegments = [{ startMs: 0, endMs: 600, scale: 2, focusX: 0.5, focusY: 0.5, easing: 'ease-in-out' }]
  const edit = {
    revision: 4, keepRanges: [], format: 'webm', gif: { edge: 960, fps: 20 },
    style, zoomSegments, audioGainSegments: []
  }
  const harness = createHarness({ edit })
  const answer = await harness.controller.editorSaveDraftFromBridge(null, {
    projectId: 'p1', expectedRevision: 4, startMs: 1000, endMs: 3500
  })
  assert.deepEqual(answer, { ok: true, revision: 5 })
  assert.equal(harness.calls.updateDraft.length, 1)
  const sent = harness.calls.updateDraft[0]
  assert.equal(sent.id, 'p1')
  assert.equal(sent.expectedRevision, 4)
  assert.deepEqual(sent.edit.keepRanges, [{ id: 'keep-1', startMs: 1000, endMs: 3500 }])
  assert.equal(sent.edit.format, 'webm', 'format is copied from the current edit')
  assert.deepEqual(sent.edit.gif, { edge: 960, fps: 20 })
  assert.deepEqual(sent.edit.style, style)
  assert.deepEqual(sent.edit.zoomSegments, zoomSegments)
  assert.equal('revision' in sent.edit, false, 'revision stays owned by updateDraft')
  assert.equal(harness.project.edit.revision, 5)
  assert.deepEqual(harness.project.edit.keepRanges, [{ id: 'keep-1', startMs: 1000, endMs: 3500 }])
  assert.equal(harness.project.edit.format, 'webm')

  // A second save uses the revision returned by the first and reuses the range id.
  const again = await harness.controller.editorSaveDraftFromBridge(null, {
    projectId: 'p1', expectedRevision: 5, startMs: 2000, endMs: 3000
  })
  assert.deepEqual(again, { ok: true, revision: 6 })
  assert.deepEqual(harness.calls.updateDraft[1].edit.keepRanges, [{ id: 'keep-1', startMs: 2000, endMs: 3000 }])
})

test('record.editor-save-draft surfaces a revision-conflict with the current revision and project', async () => {
  const harness = createHarness({ edit: { revision: 3, keepRanges: [] } })
  const first = await harness.controller.editorSaveDraftFromBridge(null, {
    projectId: 'p1', expectedRevision: 3, startMs: 0, endMs: 1000
  })
  assert.equal(first.ok, true)
  assert.equal(first.revision, 4)

  const conflict = await harness.controller.editorSaveDraftFromBridge(null, {
    projectId: 'p1', expectedRevision: 3, startMs: 2000, endMs: 3000
  })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.code, 'revision-conflict')
  assert.equal(conflict.revision, 4)
  assert.equal(conflict.project.id, 'p1')
  assert.equal(conflict.project.edit.revision, 4)
  assert.deepEqual(
    harness.project.edit.keepRanges,
    [{ id: 'keep-1', startMs: 0, endMs: 1000 }],
    'a stale save never overwrites the newer edit'
  )
})

test('an untouched project.edit without revision or keepRanges saves with the schema default revision 1', async () => {
  const harness = createHarness({ edit: {} })
  const answer = await harness.controller.editorSaveDraftFromBridge(null, {
    projectId: 'p1', expectedRevision: 1, startMs: 200, endMs: 900
  })
  assert.deepEqual(answer, { ok: true, revision: 2 })
  assert.equal(harness.calls.updateDraft[0].expectedRevision, 1)
  assert.deepEqual(harness.calls.updateDraft[0].edit.keepRanges, [{ id: 'keep-1', startMs: 200, endMs: 900 }])
})

test('record.editor-save-draft rejects invalid ranges, missing ids and unknown projects without a write', async () => {
  const harness = createHarness()
  assert.deepEqual(await harness.controller.editorSaveDraftFromBridge(null, {}), { ok: false, code: 'invalid-request' })
  assert.deepEqual(
    await harness.controller.editorSaveDraftFromBridge(null, { projectId: 'nope', expectedRevision: 1, startMs: 0, endMs: 100 }),
    { ok: false, code: 'not-found' }
  )
  for (const range of [{ startMs: 300, endMs: 300 }, { startMs: -1, endMs: 100 }, { startMs: 0, endMs: 6000 }, { startMs: 0 }]) {
    assert.deepEqual(
      await harness.controller.editorSaveDraftFromBridge(null, { projectId: 'p1', expectedRevision: 1, ...range }),
      { ok: false, code: 'invalid-range' },
      JSON.stringify(range)
    )
  }
  assert.equal(harness.calls.updateDraft.length, 0)
})

test('nativeEditorEditCompatible accepts single and multi keep ranges but rejects advanced or malformed edits', () => {
  const base = {
    revision: 1, keepRanges: [], format: 'mp4', gif: { edge: 1280, fps: 15 },
    style: { enabled: false, background: '#0f1115', padding: 0.08, radius: 12, shadow: true, ripples: false },
    zoomSegments: [], audioGainSegments: []
  }
  const range = { id: 'keep-1', startMs: 1000, endMs: 4000 }
  const second = { id: 'keep-2', startMs: 5000, endMs: 6000 }
  assert.equal(nativeEditorEditCompatible(base), true)
  assert.equal(nativeEditorEditCompatible({ ...base, revision: 2, keepRanges: [range] }), true)
  assert.equal(
    nativeEditorEditCompatible({ ...base, revision: 2, keepRanges: [range, second] }),
    true,
    'multi-range cuts are representable by the native timeline now'
  )
  const zoom = { id: 'zoom-1', startMs: 0, endMs: 1200, scale: 2, focusX: 0.5, focusY: 0.5, easing: 'ease-in-out' }
  assert.equal(
    nativeEditorEditCompatible({ ...base, keepRanges: [range], zoomSegments: [zoom] }),
    true,
    'canonical zoom segments are representable by the native timeline now'
  )
  assert.equal(
    nativeEditorEditCompatible({ ...base, keepRanges: [range], zoomSegments: [{ startMs: 0, endMs: 600, scale: 2 }] }),
    false,
    'non-canonical zoom segments stay on the WebView editor'
  )
  assert.equal(nativeEditorEditCompatible({ ...base, keepRanges: [range], format: 'gif' }), false)
  // Unsorted, overlapping, malformed or over-limit ranges stay on the WebView editor.
  assert.equal(nativeEditorEditCompatible({ ...base, keepRanges: [second, range] }), false)
  assert.equal(nativeEditorEditCompatible({ ...base, keepRanges: [{ id: 'a', startMs: 1000, endMs: 6000 }, { id: 'b', startMs: 5000, endMs: 7000 }] }), false)
  assert.equal(nativeEditorEditCompatible({ ...base, keepRanges: [{ id: 'a', startMs: 4000, endMs: 1000 }] }), false)
  assert.equal(nativeEditorEditCompatible({ ...base, keepRanges: Array.from({ length: 21 }, (_, i) => ({ id: `keep-${i + 1}`, startMs: i * 200, endMs: i * 200 + 100 })) }), false)
})

test('a real manifest round-trips the native trim draft through updateDraft CAS', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'highlighter-rec-editor-draft-'))
  t.after(() => fs.rm(parent, { recursive: true, force: true }))
  const service = createRecordingProjectService({
    root: path.join(parent, 'recordings'),
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {} }
  })
  const { project } = await service.createProject({ name: 'Take', mode: 'display' })
  const sealed = await service.sealProject(project.id, {
    metadata: { durationMs: 5000, video: { width: 1280, height: 720 }, audio: { exists: false } }
  })
  assert.equal(sealed.ok, true)
  const controller = buildDomain(service).createRecordingController()

  const saved = await controller.editorSaveDraftFromBridge(null, {
    projectId: project.id, expectedRevision: 1, startMs: 1000, endMs: 4000
  })
  assert.deepEqual(saved, { ok: true, revision: 2 })
  const persisted = await service.getProject(project.id)
  assert.equal(persisted.edit.revision, 2)
  assert.deepEqual(persisted.edit.keepRanges, [{ id: 'keep-1', startMs: 1000, endMs: 4000 }])
  assert.equal(persisted.edit.format, 'mp4')
  assert.deepEqual(persisted.edit.gif, { edge: 1280, fps: 15 })
  assert.equal(nativeEditorEditCompatible(persisted.edit), true, 'the saved trim keeps the project native')

  const conflict = await controller.editorSaveDraftFromBridge(null, {
    projectId: project.id, expectedRevision: 1, startMs: 0, endMs: 500
  })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.code, 'revision-conflict')
  assert.equal(conflict.revision, 2)
  assert.equal((await service.getProject(project.id)).edit.revision, 2)

  const next = await controller.editorSaveDraftFromBridge(null, {
    projectId: project.id, expectedRevision: 2, startMs: 2000, endMs: 4500
  })
  assert.deepEqual(next, { ok: true, revision: 3 })
  assert.deepEqual((await service.getProject(project.id)).edit.keepRanges, [{ id: 'keep-1', startMs: 2000, endMs: 4500 }])
})
