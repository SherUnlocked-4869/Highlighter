'use strict'

// record.editor-export bridge: translates the native editor payload (trim range +
// format/resolution/quality) into the export service request and writes to the
// configured save directory (the bridge has no save dialog parent).

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const root = path.join(__dirname, '..')
const { createRecordDomain } = require('../main/domains/record')

function fakeWindow() {
  return {
    isDestroyed: () => false, setAlwaysOnTop() {}, setContentProtection() {}, setIgnoreMouseEvents() {},
    setBounds() {}, show() {}, showInactive() {}, hide() {}, close() {}, loadFile: () => Promise.resolve(),
    on() {},
    webContents: { send() {}, mainFrame: { id: 'mf' }, session: { setDisplayMediaRequestHandler() {} } }
  }
}

function createHarness({ project: projectOverride = null, exportResult = null } = {}) {
  const submitted = []
  const statusQueries = []
  const sessions = new Map()
  const project = projectOverride || {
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
  const exportService = {
    submit: async (input) => {
      submitted.push(input)
      if (exportResult) return exportResult
      return { ok: true, task: { taskId: 't1', state: 'queued' } }
    },
    status: async (query) => {
      statusQueries.push(query)
      return { ok: true, task: { taskId: 't1', state: 'running' } }
    }
  }
  const projectService = {
    createProject: () => {},
    getProject: async (id) => (id === project.id ? project : null),
    publicProject: (value) => ({ id: value.id, name: value.name, state: value.state }),
    projectDirectory: () => path.join(root, '.tmp-test', 'rec-editor-export-bridge'),
    sourcePathOf: async () => path.join(root, '.tmp-test', 'rec-editor-export-bridge', 'source.webm')
  }
  const domain = createRecordDomain({
    app: { getPath: () => path.join(root, '.tmp-test') },
    desktopCapturer: { getSources: async () => [] },
    path,
    screen: { getDisplayMatching: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }), getDisplayNearestPoint: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }) },
    dialog: { showSaveDialog: async () => ({ canceled: true }) },
    BrowserWindow: { fromWebContents: () => null },
    rootDirectory: root,
    createLocalWindow: () => fakeWindow(),
    getSettings: () => ({ record: { saveDirectory: path.join(root, '.tmp-test', 'rec-editor-export-bridge', 'exports') }, screenshot: {}, fixedContent: {} }),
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
  return { controller: domain.createRecordingController(), submitted, statusQueries, sessions }
}

test('record.editor-export translates the native editor payload into an export request', async () => {
  const harness = createHarness()
  const answer = await harness.controller.editorExportFromBridge(null, {
    projectId: 'p1', startMs: 500, endMs: 2500, format: 'mp4', resolution: '720p', quality: 'high'
  })
  assert.equal(answer.status, 'accepted')
  assert.ok(answer.targetPath.endsWith('Take one.mp4'), answer.targetPath)
  assert.ok(answer.targetPath.includes('rec-editor-export-bridge'), 'written to the configured save directory')
  assert.equal(harness.submitted.length, 1)
  const submission = harness.submitted[0]
  assert.equal(submission.ownerId, 'bridge:native-editor')
  assert.equal(submission.sessionId, 'p1')
  assert.equal(typeof submission.requestId, 'string')
  assert.deepEqual(submission.request, {
    format: 'mp4',
    range: { startMs: 500, endMs: 2500 },
    video: { resolution: '720p', quality: 'high', fps: 'source' }
  })
})

test('record.editor-export handles gif (no video options), default range and invalid option fallbacks', async () => {
  const harness = createHarness()
  const gif = await harness.controller.editorExportFromBridge(null, { projectId: 'p1', format: 'gif' })
  assert.equal(gif.status, 'accepted')
  assert.ok(gif.targetPath.endsWith('.gif'))
  assert.deepEqual(harness.submitted[0].request, { format: 'gif', gif: { edge: 1280, fps: 15 } })

  const fallback = await harness.controller.editorExportFromBridge(null, {
    projectId: 'p1', format: 'webm', resolution: 'gigantic', quality: 'ultra'
  })
  assert.equal(fallback.status, 'accepted')
  assert.deepEqual(harness.submitted[1].request.video, { resolution: 'source', quality: 'ultra', fps: 'source' })
})

test('record.editor-export rejects invalid requests, unknown projects and non-ready projects', async () => {
  const harness = createHarness()
  assert.deepEqual(await harness.controller.editorExportFromBridge(null, { format: 'mp4' }), { status: 'failed', code: 'invalid-request' })
  assert.deepEqual(await harness.controller.editorExportFromBridge(null, { projectId: 'p1', format: 'avi' }), { status: 'failed', code: 'unsupported-format' })
  assert.deepEqual(await harness.controller.editorExportFromBridge(null, { projectId: 'nope', format: 'mp4' }), { status: 'failed', code: 'not-found' })
  const busy = createHarness({ project: { id: 'p1', name: 'Take', state: 'capturing' } })
  assert.deepEqual(await busy.controller.editorExportFromBridge(null, { projectId: 'p1', format: 'mp4' }), { status: 'failed', code: 'not-ready' })
  assert.equal(harness.submitted.length, 0)
})
test('record.editor-export-status is owner-scoped and reports the accepted requestId', async () => {
  const harness = createHarness()
  const accepted = await harness.controller.editorExportFromBridge(null, { projectId: 'p1', format: 'mp4' })
  assert.equal(accepted.status, 'accepted')
  assert.equal(typeof accepted.requestId, 'string')
  const answer = await harness.controller.editorExportStatusFromBridge(null, {
    projectId: 'p1', taskId: 't1', requestId: accepted.requestId
  })
  assert.equal(answer.ok, true)
  assert.equal(answer.task.state, 'running')
  assert.equal(harness.statusQueries.length, 1)
  assert.equal(harness.statusQueries[0].ownerId, 'bridge:native-editor')
  assert.equal(harness.statusQueries[0].taskId, 't1')
  assert.equal(harness.statusQueries[0].requestId, accepted.requestId)
  assert.equal(harness.statusQueries[0].sessionId, 'p1')
})
test('record.editor-reload returns a fresh editor init payload', async () => {
  const harness = createHarness()
  const answer = await harness.controller.editorReloadFromBridge(null, { projectId: 'p1' })
  assert.equal(answer.ok, true)
  assert.equal(answer.project.id, 'p1')
  assert.equal(answer.project.name, 'Take one')
  assert.equal(answer.metadata.durationMs, 5000)
  assert.equal(answer.metadata.video.width, 1280)
  assert.equal(answer.recovery.state, 'ready')
  const missing = await harness.controller.editorReloadFromBridge(null, { projectId: 'nope' })
  assert.deepEqual(missing, { ok: false, code: 'not-found' })
  const noId = await harness.controller.editorReloadFromBridge(null, {})
  assert.deepEqual(noId, { ok: false, code: 'not-found' })
})
test('record.editor-thumbnail reports missing ffmpeg and missing ids without spawning', async () => {
  const harness = createHarness()
  assert.deepEqual(await harness.controller.editorThumbnailFromBridge(null, {}), { ok: false, code: 'not-found' })
  assert.deepEqual(await harness.controller.editorThumbnailFromBridge(null, { projectId: 'p1' }), { ok: false, code: 'ffmpeg-unavailable' })
})
