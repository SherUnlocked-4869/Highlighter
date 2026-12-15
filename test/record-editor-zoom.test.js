'use strict'

// Native record-editor zoom segments (round 33): the Rust editor parses
// edit.zoomSegments into state, adds/removes source-time zooms and sends zoomSegments
// on the draft/export bridge payloads. The main process persists the canonical shared
// normaliser shape through record.editor-save-draft and forwards it as request.demo.zooms
// so the export pipeline renders the same camera plan as the WebView editor.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const root = path.join(__dirname, '..')
const { createRecordDomain, nativeEditorEditCompatible } = require('../main/domains/record')
const { createRecordingProjectService } = require('../main/services/recording-project-service')
const { normalizeExportRequest } = require('../shared/recording-export-options')
const { normalizeZoomSegments } = require('../shared/recording-demo')
const { readSource } = require('./helpers/source-read')

const ZOOMS = normalizeZoomSegments([
  { startMs: 1000, endMs: 2400, scale: 2, focusX: 0.4, focusY: 0.6, easing: 'ease-in-out' }
])
const STYLE = {
  enabled: false, background: '#0f1115', padding: 0.08,
  radius: 12, shadow: true, ripples: false
}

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
    getSettings: () => ({ record: { saveDirectory: path.join(root, '.tmp-test', 'rec-editor-zoom', 'exports') }, screenshot: {}, fixedContent: {} }),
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
    projectDirectory: () => path.join(root, '.tmp-test', 'rec-editor-zoom'),
    sourcePathOf: async () => path.join(root, '.tmp-test', 'rec-editor-zoom', 'source.webm'),
    updateDraft: async (id, { expectedRevision, edit: next } = {}) => {
      calls.updateDraft.push({ id, expectedRevision, edit: next })
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) return { ok: false, code: 'invalid-expected-revision' }
      const currentRevision = Number.isSafeInteger(Number(project.edit?.revision)) ? Number(project.edit.revision) : 1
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

test('record.editor-save-draft persists canonical zoomSegments and keeps style and format', async () => {
  const harness = createHarness({
    edit: { revision: 4, keepRanges: [], format: 'mp4', gif: { edge: 1280, fps: 15 }, style: STYLE, zoomSegments: [], audioGainSegments: [] }
  })
  const answer = await harness.controller.editorSaveDraftFromBridge(null, {
    projectId: 'p1', expectedRevision: 4,
    ranges: [{ id: 'keep-1', startMs: 0, endMs: 5000 }],
    zoomSegments: ZOOMS
  })
  assert.deepEqual(answer, { ok: true, revision: 5 })
  assert.equal(harness.calls.updateDraft.length, 1)
  const sent = harness.calls.updateDraft[0]
  assert.deepEqual(sent.edit.zoomSegments, ZOOMS)
  assert.deepEqual(sent.edit.style, STYLE, 'the native editor does not own the demo style')
  assert.equal(sent.edit.format, 'mp4')
  assert.equal('revision' in sent.edit, false, 'the CAS revision travels separately')
  assert.deepEqual(harness.project.edit.zoomSegments, ZOOMS)

  // A caller that omits the zoomSegments key (older native build) leaves the plan alone.
  const again = await harness.controller.editorSaveDraftFromBridge(null, {
    projectId: 'p1', expectedRevision: 5, ranges: [{ id: 'keep-1', startMs: 100, endMs: 5000 }]
  })
  assert.deepEqual(again, { ok: true, revision: 6 })
  assert.deepEqual(harness.calls.updateDraft[1].edit.zoomSegments, ZOOMS)

  // An explicit empty list clears the camera plan.
  const cleared = await harness.controller.editorSaveDraftFromBridge(null, {
    projectId: 'p1', expectedRevision: 6, ranges: [{ id: 'keep-1', startMs: 100, endMs: 5000 }], zoomSegments: []
  })
  assert.deepEqual(cleared, { ok: true, revision: 7 })
  assert.deepEqual(harness.calls.updateDraft[2].edit.zoomSegments, [])
})

test('record.editor-save-draft rejects non-canonical zoomSegments without a write', async () => {
  const harness = createHarness()
  const bad = [
    'nope',
    {},
    [{ startMs: 0, endMs: 600, scale: 2 }],
    [{ ...ZOOMS[0], endMs: 1500 }],
    [{ ...ZOOMS[0], scale: 9 }],
    [{ ...ZOOMS[0], focusX: 2 }],
    [{ ...ZOOMS[0], easing: 'bogus' }],
    [...ZOOMS, { ...ZOOMS[0], id: 'zoom-2' }],
    Array.from({ length: 9 }, (_, i) => ({ ...ZOOMS[0], id: `zoom-${i + 1}`, startMs: i * 1000, endMs: i * 1000 + 600 }))
  ]
  for (const zoomSegments of bad) {
    assert.deepEqual(
      await harness.controller.editorSaveDraftFromBridge(null, {
        projectId: 'p1', expectedRevision: 1, ranges: [{ id: 'keep-1', startMs: 0, endMs: 5000 }], zoomSegments
      }),
      { ok: false, code: 'invalid-zoom' },
      JSON.stringify(zoomSegments).slice(0, 120)
    )
  }
  assert.equal(harness.calls.updateDraft.length, 0, 'nothing was persisted')
})

test('record.editor-export forwards zoomSegments as request.demo.zooms and the normaliser maps them to output time', async () => {
  const harness = createHarness({ durationMs: 12000, edit: { revision: 1, keepRanges: [], style: STYLE, zoomSegments: ZOOMS } })
  const answer = await harness.controller.editorExportFromBridge(null, {
    projectId: 'p1', format: 'mp4',
    segments: [{ startMs: 500, endMs: 2500 }, { startMs: 4000, endMs: 5000 }],
    zoomSegments: ZOOMS, resolution: '720p', quality: 'high'
  })
  assert.equal(answer.status, 'accepted')
  const request = harness.calls.submitted[0].request
  assert.deepEqual(request.demo, { style: STYLE, zooms: ZOOMS, clicks: [] })
  assert.equal(request.range, undefined)

  const metadata = { durationMs: 12000, video: { width: 1280, height: 720, frameRate: 30 }, audio: { exists: true } }
  const normalized = normalizeExportRequest(request, metadata)
  assert.equal(normalized.ok, true, 'the demo request passes the shared export normaliser')
  assert.equal(normalized.value.demo.rendered, true)
  assert.deepEqual(
    normalized.value.demo.zooms.map(({ startMs, endMs, scale, focusX, focusY, easing }) => ({ startMs, endMs, scale, focusX, focusY, easing })),
    [{ startMs: 500, endMs: 1900, scale: 2, focusX: 0.4, focusY: 0.6, easing: 'ease-in-out' }],
    'source-time zooms are clipped and mapped through the kept segments'
  )

  // GIF exports ignore the demo pipeline (same as the WebView buildRequest branch).
  const gif = await harness.controller.editorExportFromBridge(null, {
    projectId: 'p1', format: 'gif', gifFps: 15, gifEdge: 1280,
    segments: [{ startMs: 500, endMs: 2500 }], zoomSegments: ZOOMS
  })
  assert.equal(gif.status, 'accepted')
  assert.equal(harness.calls.submitted[1].request.demo, undefined)

  // Without the zoomSegments key the export request stays the pre-zoom shape.
  const plain = await harness.controller.editorExportFromBridge(null, {
    projectId: 'p1', format: 'mp4', segments: [{ startMs: 0, endMs: 2000 }]
  })
  assert.equal(plain.status, 'accepted')
  assert.equal(harness.calls.submitted[2].request.demo, undefined)

  const before = harness.calls.submitted.length
  const bad = await harness.controller.editorExportFromBridge(null, {
    projectId: 'p1', format: 'mp4', segments: [{ startMs: 0, endMs: 2000 }],
    zoomSegments: [{ startMs: 0, endMs: 600, scale: 2 }]
  })
  assert.deepEqual(bad, { status: 'failed', code: 'invalid-zoom' })
  assert.equal(harness.calls.submitted.length, before, 'a malformed camera plan must not submit')
})

test('nativeEditorEditCompatible accepts canonical zoom segments and rejects non-canonical lists', () => {
  const base = {
    revision: 1, keepRanges: [], format: 'mp4', gif: { edge: 1280, fps: 15 },
    style: STYLE, zoomSegments: [], audioGainSegments: []
  }
  assert.equal(nativeEditorEditCompatible({ ...base, zoomSegments: ZOOMS }), true)
  const eight = Array.from({ length: 8 }, (_, i) => ({ ...ZOOMS[0], id: `zoom-${i + 1}`, startMs: i * 1000, endMs: i * 1000 + 600 }))
  assert.equal(nativeEditorEditCompatible({ ...base, zoomSegments: eight }), true)
  assert.equal(nativeEditorEditCompatible({ ...base, zoomSegments: [...eight, { ...eight[0], id: 'zoom-9', startMs: 9000, endMs: 9600 }] }), false)
  assert.equal(nativeEditorEditCompatible({ ...base, zoomSegments: [{ startMs: 0, endMs: 600, scale: 2 }] }), false, 'non-canonical shape')
  assert.equal(nativeEditorEditCompatible({ ...base, zoomSegments: [{ ...ZOOMS[0], endMs: 1500 }] }), false, 'shorter than 600 ms')
  assert.equal(nativeEditorEditCompatible({ ...base, zoomSegments: [{ ...ZOOMS[0], scale: 9 }] }), false, 'scale would be clamped')
  assert.equal(nativeEditorEditCompatible({ ...base, zoomSegments: [ZOOMS[0], { ...ZOOMS[0], id: 'zoom-2' }] }), false, 'overlap')
  assert.equal(nativeEditorEditCompatible({ ...base, zoomSegments: 'nope' }), false)
})

test('a real manifest round-trips a native zoom draft and stays native-compatible', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'highlighter-rec-editor-zoom-'))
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
    ranges: [{ id: 'keep-1', startMs: 0, endMs: 12000 }],
    zoomSegments: ZOOMS
  })
  assert.deepEqual(saved, { ok: true, revision: 2 })
  const persisted = await service.getProject(project.id)
  assert.deepEqual(persisted.edit.zoomSegments, ZOOMS)
  assert.equal(nativeEditorEditCompatible(persisted.edit), true, 'the zoom draft stays eligible for the native editor')
})

test('the native host serialises zoomSegments on the draft and export bridge payloads', () => {
  const host = readSource('native/gui/src/auxiliary.rs')
  assert.equal((host.match(/"zoomSegments": zoom_segments/g) || []).length, 2)
  assert.match(host, /aux_record_editor::zoom_segments_json\(&zoom_segments\)/)
  const editor = readSource('native/gui/src/aux_record_editor.rs')
  assert.match(editor, /pub zoom_segments: Vec<ZoomSegment>/)
  assert.match(editor, /value\.get\("zoomSegments"\)/)
  assert.match(editor, /pub fn zoom_segments_json\(segments: &\[ZoomSegment\]\)/)
})
