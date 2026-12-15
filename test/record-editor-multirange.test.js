'use strict'

// Native record-editor multi-range timeline (round 31): record.editor-save-draft accepts
// the full keepRanges array from the native timeline, record.editor-export maps the
// segments array to the export service's multi-segment request, and the compatibility
// gate stays native for a valid multi-range edit (but not for malformed / over-limit lists).

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const root = path.join(__dirname, '..')
const { createRecordDomain, nativeEditorEditCompatible } = require('../main/domains/record')
const { createRecordingProjectService } = require('../main/services/recording-project-service')
const { normalizeExportRequest } = require('../shared/recording-export-options')
const { readSource } = require('./helpers/source-read')

function fakeWindow() {
  return {
    isDestroyed: () => false, setAlwaysOnTop() {}, setContentProtection() {}, setIgnoreMouseEvents() {},
    setBounds() {}, show() {}, focus() {}, showInactive() {}, hide() {}, close() {}, loadFile: () => Promise.resolve(),
    on() {}, once() {},
    webContents: { send() {}, mainFrame: { id: 'mf' }, session: { setDisplayMediaRequestHandler() {} } }
  }
}

function buildDomain(projectService, exportService, recordingService) {
  return createRecordDomain({
    app: { getPath: () => path.join(root, '.tmp-test') },
    desktopCapturer: { getSources: async () => [] },
    path,
    screen: { getDisplayMatching: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }), getDisplayNearestPoint: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }) },
    dialog: { showSaveDialog: async () => ({ canceled: true }) },
    BrowserWindow: { fromWebContents: () => null },
    rootDirectory: root,
    createLocalWindow: () => fakeWindow(),
    getSettings: () => ({ record: { saveDirectory: path.join(root, '.tmp-test', 'rec-editor-multirange', 'exports') }, screenshot: {}, fixedContent: {} }),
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
    getRecordingExportService: () => exportService
  })
}

function createHarness({ edit = { revision: 1, keepRanges: [] }, durationMs = 5000 } = {}) {
  const calls = { updateDraft: [], submitted: [] }
  const project = {
    id: 'p1', name: 'Take one', state: 'ready',
    media: { durationMs, video: { width: 1280, height: 720 }, audio: { tracks: 1, codec: 'aac' } },
    edit, captureConfig: { frameRate: 30 }
  }
  const projectService = {
    createProject: () => {},
    getProject: async (id) => (id === project.id ? project : null),
    publicProject: (value) => ({ id: value.id, name: value.name, state: value.state, edit: value.edit }),
    projectDirectory: () => path.join(root, '.tmp-test', 'rec-editor-multirange'),
    sourcePathOf: async () => path.join(root, '.tmp-test', 'rec-editor-multirange', 'source.webm'),
    updateDraft: async (id, { expectedRevision, edit: next } = {}) => {
      calls.updateDraft.push({ id, expectedRevision, edit: next })
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) return { ok: false, code: 'invalid-expected-revision' }
      const currentRevision = Number.isSafeInteger(Number(project.edit?.revision)) ? Number(project.edit?.revision) : 1
      if (currentRevision !== expectedRevision) return { ok: false, code: 'revision-conflict', revision: currentRevision }
      project.edit = { ...(project.edit || {}), ...(next || {}), revision: currentRevision + 1 }
      return { ok: true, revision: project.edit.revision, project }
    }
  }
  const sessions = new Map()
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
  const exportService = {
    submit: async (input) => { calls.submitted.push(input); return { ok: true, task: { taskId: 't1', state: 'queued' } } },
    status: async () => ({ ok: true, task: { taskId: 't1', state: 'running' } })
  }
  const domain = buildDomain(projectService, exportService, recordingService)
  return { controller: domain.createRecordingController(), calls, project }
}

const RANGES = [
  { id: 'keep-1', startMs: 200, endMs: 1000 },
  { id: 'keep-2', startMs: 3000, endMs: 4000 }
]

test('record.editor-save-draft with a ranges array persists every keep range with its id in order', async () => {
  const style = { enabled: false, background: '#0f1115', padding: 0.08, radius: 12, shadow: true, ripples: false }
  const zoomSegments = [{ startMs: 0, endMs: 600, scale: 2, focusX: 0.5, focusY: 0.5, easing: 'ease-in-out' }]
  const harness = createHarness({
    edit: { revision: 4, keepRanges: [], format: 'webm', gif: { edge: 960, fps: 20 }, style, zoomSegments, audioGainSegments: [] }
  })
  const answer = await harness.controller.editorSaveDraftFromBridge(null, {
    projectId: 'p1', expectedRevision: 4, ranges: [RANGES[1], RANGES[0]]
  })
  assert.deepEqual(answer, { ok: true, revision: 5 })
  assert.equal(harness.calls.updateDraft.length, 1)
  const sent = harness.calls.updateDraft[0]
  assert.deepEqual(sent.edit.keepRanges, RANGES, 'sorted by start, ids preserved')
  assert.equal(sent.edit.format, 'webm', 'other edit fields survive the multi-range draft write')
  assert.deepEqual(sent.edit.style, style)
  assert.deepEqual(sent.edit.zoomSegments, zoomSegments)
  assert.equal('revision' in sent.edit, false)
  assert.deepEqual(harness.project.edit.keepRanges, RANGES)

  // A second multi-range save uses the returned revision and keeps the native editor eligible.
  const next = await harness.controller.editorSaveDraftFromBridge(null, {
    projectId: 'p1', expectedRevision: 5,
    ranges: [{ id: 'keep-1', startMs: 100, endMs: 900 }, { id: 'keep-2', startMs: 2000, endMs: 4500 }]
  })
  assert.deepEqual(next, { ok: true, revision: 6 })
  assert.deepEqual(harness.calls.updateDraft[1].edit.keepRanges, [
    { id: 'keep-1', startMs: 100, endMs: 900 },
    { id: 'keep-2', startMs: 2000, endMs: 4500 }
  ])
  assert.equal(
    nativeEditorEditCompatible(harness.project.edit),
    false,
    'the preserved webm format / zoom segments still keep this edit on the WebView editor'
  )
})

test('record.editor-save-draft rejects bad range lists without a write', async () => {
  const harness = createHarness()
  const bad = [
    [],
    [{ id: 'keep-1', startMs: 1000, endMs: 3000 }, { id: 'keep-2', startMs: 2000, endMs: 4000 }],
    [{ id: 'keep-1', startMs: 3000, endMs: 1000 }],
    [{ id: 'keep-1', startMs: 0, endMs: 50 }],
    [{ id: 'keep-1', startMs: 4000, endMs: 6000 }],
    Array.from({ length: 21 }, (_, i) => ({ id: `keep-${i + 1}`, startMs: i * 200, endMs: i * 200 + 100 }))
  ]
  for (const ranges of bad) {
    assert.deepEqual(
      await harness.controller.editorSaveDraftFromBridge(null, { projectId: 'p1', expectedRevision: 1, ranges }),
      { ok: false, code: 'invalid-range' },
      JSON.stringify(ranges).slice(0, 120)
    )
  }
  assert.equal(harness.calls.updateDraft.length, 0, 'nothing was persisted')
})

test('record.editor-export maps the native segments array to the export service segments request', async () => {
  const harness = createHarness({ durationMs: 12000 })
  const answer = await harness.controller.editorExportFromBridge(null, {
    projectId: 'p1', format: 'mp4',
    segments: [{ startMs: 1000, endMs: 3000 }, { startMs: 5000, endMs: 8000 }],
    resolution: '720p', quality: 'high'
  })
  assert.equal(answer.status, 'accepted')
  assert.equal(harness.calls.submitted.length, 1)
  const request = harness.calls.submitted[0].request
  assert.deepEqual(request.segments, [{ startMs: 1000, endMs: 3000 }, { startMs: 5000, endMs: 8000 }])
  assert.equal(request.range, undefined, 'segments is the only selection form in the request')
  assert.deepEqual(request.video, { resolution: '720p', quality: 'high', fps: 'source' })
  const normalized = normalizeExportRequest(request, {
    durationMs: 12000, video: { width: 1280, height: 720, frameRate: 30 }, audio: { exists: true }
  })
  assert.equal(normalized.ok, true, 'the multi-segment request passes the shared export normaliser')
  assert.deepEqual(normalized.value.segments, [{ startMs: 1000, endMs: 3000 }, { startMs: 5000, endMs: 8000 }])
  assert.equal(normalized.value.totalDurationMs, 5000)

  // A GIF export carries the same segments plus the gif options.
  const gif = await harness.controller.editorExportFromBridge(null, {
    projectId: 'p1', format: 'gif', gifFps: 20, gifEdge: 640,
    segments: [{ startMs: 0, endMs: 2000 }, { startMs: 4000, endMs: 6000 }]
  })
  assert.equal(gif.status, 'accepted')
  assert.deepEqual(harness.calls.submitted[1].request.segments, [{ startMs: 0, endMs: 2000 }, { startMs: 4000, endMs: 6000 }])
  assert.deepEqual(harness.calls.submitted[1].request.gif, { edge: 640, fps: 20 })

  // An overlapping selection is rejected by the shared normaliser (the bridge passes it through).
  assert.equal(normalizeExportRequest({
    format: 'mp4', segments: [{ startMs: 1000, endMs: 3000 }, { startMs: 2000, endMs: 4000 }]
  }, { durationMs: 12000 }).ok, false)
})

test('nativeEditorEditCompatible accepts a valid multi-range edit and rejects over-limit or malformed lists', () => {
  const base = {
    revision: 1, keepRanges: [], format: 'mp4', gif: { edge: 1280, fps: 15 },
    style: { enabled: false, background: '#0f1115', padding: 0.08, radius: 12, shadow: true, ripples: false },
    zoomSegments: [], audioGainSegments: []
  }
  assert.equal(nativeEditorEditCompatible({ ...base, revision: 2, keepRanges: RANGES }), true)
  assert.equal(nativeEditorEditCompatible({ ...base, keepRanges: Array.from({ length: 20 }, (_, i) => ({ id: `keep-${i + 1}`, startMs: i * 100, endMs: i * 100 + 100 })) }), true)
  assert.equal(nativeEditorEditCompatible({ ...base, keepRanges: Array.from({ length: 21 }, (_, i) => ({ id: `keep-${i + 1}`, startMs: i * 100, endMs: i * 100 + 100 })) }), false)
  assert.equal(nativeEditorEditCompatible({ ...base, keepRanges: [RANGES[1], RANGES[0]] }), false, 'unsorted')
  assert.equal(nativeEditorEditCompatible({ ...base, keepRanges: [{ id: 'a', startMs: 1000, endMs: 3000 }, { id: 'b', startMs: 2000, endMs: 4000 }] }), false, 'overlapping')
  assert.equal(nativeEditorEditCompatible({ ...base, keepRanges: [{ id: 'a', startMs: 3000, endMs: 1000 }] }), false, 'reversed')
  const zoom = { id: 'zoom-1', startMs: 0, endMs: 1200, scale: 2, focusX: 0.5, focusY: 0.5, easing: 'ease-in-out' }
  assert.equal(
    nativeEditorEditCompatible({ ...base, keepRanges: RANGES, zoomSegments: [zoom] }),
    true,
    'canonical zoom segments ride the native timeline now'
  )
  assert.equal(
    nativeEditorEditCompatible({ ...base, keepRanges: RANGES, zoomSegments: [{ startMs: 0, endMs: 600, scale: 2 }] }),
    false,
    'non-canonical zoom still stays WebView'
  )
})

test('a real manifest round-trips a multi-range native draft through updateDraft CAS', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'highlighter-rec-editor-multirange-'))
  t.after(() => fs.rm(parent, { recursive: true, force: true }))
  const service = createRecordingProjectService({
    root: path.join(parent, 'recordings'),
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {} }
  })
  const { project } = await service.createProject({ name: 'Take', mode: 'display' })
  const sealed = await service.sealProject(project.id, {
    metadata: { durationMs: 12000, video: { width: 1280, height: 720 }, audio: { exists: false } }
  })
  assert.equal(sealed.ok, true)
  const controller = buildDomain(service, { submit: async () => ({ ok: true, task: {} }) }, {
    sessions: new Map(), registerPersistedSession: async () => ({ id: 's1', metadata: {} })
  }).createRecordingController()

  const saved = await controller.editorSaveDraftFromBridge(null, {
    projectId: project.id, expectedRevision: 1,
    ranges: [{ id: 'keep-1', startMs: 1000, endMs: 3000 }, { id: 'keep-2', startMs: 5000, endMs: 8000 }]
  })
  assert.deepEqual(saved, { ok: true, revision: 2 })
  const persisted = await service.getProject(project.id)
  assert.equal(persisted.edit.revision, 2)
  assert.deepEqual(persisted.edit.keepRanges, [
    { id: 'keep-1', startMs: 1000, endMs: 3000 },
    { id: 'keep-2', startMs: 5000, endMs: 8000 }
  ])
  assert.equal(nativeEditorEditCompatible(persisted.edit), true, 'the multi-range draft stays eligible for the native editor')

  const conflict = await controller.editorSaveDraftFromBridge(null, {
    projectId: project.id, expectedRevision: 1, ranges: RANGES
  })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.code, 'revision-conflict')
  assert.equal(conflict.revision, 2)
})

test('the native host sends the segments and ranges arrays on the bridge payloads', () => {
  const source = readSource('native/gui/src/auxiliary.rs')
  assert.match(source, /"segments": segments/)
  assert.match(source, /"ranges": ranges/)
  assert.match(source, /"startMs": start_ms/)
  assert.match(source, /"startMs": range.start_ms/)
  const editor = readSource('native/gui/src/aux_record_editor.rs')
  assert.match(editor, /segments: state\n\s*\.keep_ranges/)
  assert.match(editor, /ranges: state\.keep_ranges\.clone\(\)/)
  assert.match(editor, /pub const MAX_KEEP_RANGES: usize = 20;/)
})
