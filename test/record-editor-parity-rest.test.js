'use strict'

// Round 30 native record-editor parity: recovery salvage (record.editor-salvage /
// record.editor-cancel-salvage), record again / back to recordings
// (record.editor-rerecord / record.editor-back), and the GIF / fps export options
// that now ride record.editor-export.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const root = path.join(__dirname, '..')
const { createRecordDomain } = require('../main/domains/record')
const { createGuiCommands } = require('../main/services/gui-commands')
const shared = require('../shared/recording-export-options')
const { readSource } = require('./helpers/source-read')

function createHarness({ project: projectOverride = null, recordingService: recordingOverride = null } = {}) {
  const calls = { submitted: [], status: [], cancel: [], routes: [], openedNative: [], closedNative: [] }
  const sessions = new Map()
  const windows = []
  const windowsByContents = new Map()
  let contentsId = 0
  const project = projectOverride || {
    id: 'p1', name: 'Take one', state: 'ready',
    media: { durationMs: 5000, video: { width: 1280, height: 720 }, audio: { tracks: 1, codec: 'aac' } },
    edit: { revision: 1, keepRanges: [] },
    captureConfig: { frameRate: 30 },
    source: { fileName: 'capture.webm' }
  }
  const recordingService = recordingOverride || {
    sessions,
    ffmpegPath: '',
    async registerPersistedSession({ id, directory = '', inputPath = '', metadata = null, projectId = null } = {}) {
      const existing = sessions.get(String(id))
      if (existing) return existing
      const session = { id: String(id), directory, inputPath, metadata, projectId, state: 'ready', references: 0 }
      sessions.set(session.id, session)
      return session
    },
    detachSession: (id) => sessions.delete(String(id)),
    peekSession: (id) => sessions.get(String(id)) || null,
    cleanupSession: async (id) => sessions.delete(String(id))
  }
  const exportService = {
    submit: async (input) => { calls.submitted.push(input); return { ok: true, task: { taskId: 't1', state: 'queued' } } },
    status: (query) => { calls.status.push(query); return { ok: true, task: { taskId: 't1', state: 'running' } } },
    cancel: async (query) => { calls.cancel.push(query); return { ok: true, state: 'cancelled' } }
  }
  const projectService = {
    createProject: () => {},
    getProject: async (id) => (id === project.id ? project : null),
    publicProject: (value) => ({ id: value.id, name: value.name, state: value.state, edit: value.edit }),
    projectDirectory: () => path.join(root, '.tmp-test', 'rec-editor-parity-rest'),
    sourcePathOf: async (id) => (id === project.id ? path.join(root, '.tmp-test', 'rec-editor-parity-rest', project.source?.fileName || 'source.webm') : ''),
    summaryOf: (value) => ({ id: value.id, name: value.name, state: value.state, durationMs: value.media?.durationMs || 0 }),
    renameProject: async () => ({ ok: true, project })
  }
  const display = {
    id: 1, label: 'DISPLAY1', scaleFactor: 1,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1080 }
  }
  const createLocalWindow = (pagePath, options = {}) => {
    const closedListeners = []
    const win = {
      pagePath, options, destroyed: false,
      isDestroyed: () => win.destroyed,
      setAlwaysOnTop() {}, setContentProtection() {}, setIgnoreMouseEvents() {},
      setBounds() {}, setPosition() {}, center() {}, minimize() {}, isMinimized: () => false,
      show() {}, showInactive() {}, hide() {}, focus() {},
      loadFile: () => Promise.resolve(),
      on: (event, listener) => { if (event === 'closed') closedListeners.push(listener) },
      once: () => {},
      close: () => {
        if (win.destroyed) return
        win.destroyed = true
        for (const listener of closedListeners) listener()
      },
      webContents: {
        id: ++contentsId,
        send: () => {},
        mainFrame: { id: `frame-${contentsId}` },
        session: { setDisplayMediaRequestHandler: () => {} }
      }
    }
    windows.push(win)
    windowsByContents.set(win.webContents, win)
    return win
  }
  const domain = createRecordDomain({
    app: { getPath: () => path.join(root, '.tmp-test') },
    desktopCapturer: {
      getSources: async (request = {}) => {
        const types = Array.isArray(request.types) ? request.types : []
        if (types.includes('window')) return []
        return [{ id: 'screen:1', display_id: '1', thumbnail: { isEmpty: () => false } }]
      }
    },
    path,
    screen: {
      getAllDisplays: () => [display],
      getPrimaryDisplay: () => display,
      getCursorScreenPoint: () => ({ x: 1, y: 2 }),
      getDisplayNearestPoint: () => display,
      getDisplayMatching: () => display,
      dipToScreenRect: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
      screenToDipPoint: (point) => ({ x: point.x, y: point.y })
    },
    dialog: { showSaveDialog: async () => ({ canceled: true }) },
    BrowserWindow: {
      fromWebContents: (contents) => windowsByContents.get(contents) || null,
      getAllWindows: () => []
    },
    rootDirectory: root,
    createLocalWindow,
    getSettings: () => ({ record: { saveDirectory: path.join(root, '.tmp-test', 'rec-editor-parity-rest', 'exports') }, screenshot: {}, fixedContent: {} }),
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
    getRecordingExportService: () => exportService,
    getRecordingWorkbench: () => ({
      shell: { showItemInFolder: () => {} },
      createMainWindow: (route) => { calls.routes.push(route) },
      updateSettings: () => {},
      backdropColor: () => '#101010'
    }),
    canOpenNativeEditor: () => true,
    openNativeEditor: (payload) => { calls.openedNative.push(payload); return true },
    closeNativeEditor: (id) => { calls.closedNative.push(id) },
    nativeEditorEnv: {}
  })
  return { domain, controller: domain.createRecordingController(), project, projectService, exportService, calls, windows, sessions }
}

test('record.editor-salvage/cancel-salvage/rerecord/back route to the recording bridge methods', async () => {
  const seen = { salvage: [], cancelSalvage: [], rerecord: [], back: [] }
  const commands = createGuiCommands({
    settingsService: { getPublicSettings: (settings) => settings },
    historyService: {},
    windowActions: {},
    functionRouter: {},
    recordController: {
      editorSalvageFromBridge: async (_event, params) => { seen.salvage.push(params); return { ok: true, salvaged: true } },
      editorCancelSalvageFromBridge: async (_event, params) => { seen.cancelSalvage.push(params); return { ok: true, cancelled: true } },
      editorRerecordFromBridge: async (_event, params) => { seen.rerecord.push(params); return { ok: true } },
      editorBackFromBridge: async (_event, params) => { seen.back.push(params); return { ok: true } }
    }
  })
  assert.deepEqual(await commands.invoke('record.editor-salvage', { projectId: 'p1' }), { ok: true, salvaged: true })
  assert.deepEqual(await commands.invoke('record.editor-cancel-salvage', { projectId: 'p1' }), { ok: true, cancelled: true })
  assert.deepEqual(await commands.invoke('record.editor-rerecord', { projectId: 'p1' }), { ok: true })
  assert.deepEqual(await commands.invoke('record.editor-back', { projectId: 'p1' }), { ok: true })
  assert.deepEqual(seen.salvage, [{ projectId: 'p1' }])
  assert.deepEqual(seen.cancelSalvage, [{ projectId: 'p1' }])
  assert.deepEqual(seen.rerecord, [{ projectId: 'p1' }])
  assert.deepEqual(seen.back, [{ projectId: 'p1' }])
  for (const method of ['record.editor-salvage', 'record.editor-cancel-salvage', 'record.editor-rerecord', 'record.editor-back']) {
    await assert.rejects(() => commands.invoke(method, 'nope'), /object/)
  }
})

test('record.editor-export carries the gif edge/fps and video fps options into the request', async () => {
  const harness = createHarness()
  const gif = await harness.controller.editorExportFromBridge(null, {
    projectId: 'p1', startMs: 0, endMs: 2000, format: 'gif', gifFps: 20, gifEdge: 640
  })
  assert.equal(gif.status, 'accepted')
  assert.deepEqual(harness.calls.submitted[0].request, {
    format: 'gif',
    range: { startMs: 0, endMs: 2000 },
    gif: { edge: 640, fps: 20 }
  })
  assert.equal(shared.normalizeExportRequest(harness.calls.submitted[0].request, {
    durationMs: 5000, video: { width: 1280, height: 720, frameRate: 30 }, audio: { exists: true }
  }).ok, true, 'the submitted GIF request passes the shared normaliser')

  const video = await harness.controller.editorExportFromBridge(null, {
    projectId: 'p1', startMs: 0, endMs: 2000, format: 'mp4', videoFps: '30'
  })
  assert.equal(video.status, 'accepted')
  assert.equal(harness.calls.submitted[1].request.video.fps, 30)
  assert.equal(shared.normalizeExportRequest(harness.calls.submitted[1].request, {
    durationMs: 5000, video: { width: 1280, height: 720, frameRate: 30 }, audio: { exists: true }
  }).ok, true)

  const sixty = await harness.controller.editorExportFromBridge(null, {
    projectId: 'p1', startMs: 0, endMs: 2000, format: 'webm', videoFps: '60'
  })
  assert.equal(sixty.status, 'accepted')
  assert.equal(harness.calls.submitted[2].request.video.fps, 60)
  assert.equal(shared.normalizeExportRequest(harness.calls.submitted[2].request, {
    durationMs: 5000, video: { width: 1280, height: 720, frameRate: 30 }, audio: { exists: true }
  }).code, 'fps-above-source', 'the native UI never offers this request for a 30 fps source')
})

test('record.editor-export falls back to the default gif/fps options on invalid values', async () => {
  const harness = createHarness()
  await harness.controller.editorExportFromBridge(null, {
    projectId: 'p1', format: 'gif', gifFps: 17, gifEdge: 9999
  })
  assert.deepEqual(harness.calls.submitted[0].request.gif, { edge: 1280, fps: 15 })
  await harness.controller.editorExportFromBridge(null, {
    projectId: 'p1', format: 'mp4', videoFps: 'fast', gifFps: 10, gifEdge: 480
  })
  assert.equal(harness.calls.submitted[1].request.video.fps, 'source')
  assert.equal(harness.calls.submitted[1].request.gif, undefined, 'video exports carry no gif options')
})

test('record.editor-salvage answers the reload-shaped init payload for an already salvaged asset', async () => {
  const project = {
    id: 'p1', name: 'Take one', state: 'ready',
    media: { durationMs: 5000, video: { width: 1280, height: 720 }, audio: { tracks: 1, codec: 'aac' } },
    edit: { revision: 1, keepRanges: [] }, captureConfig: { frameRate: 30 },
    source: { fileName: 'capture.salvaged.webm' }
  }
  const harness = createHarness({ project })
  const answer = await harness.controller.editorSalvageFromBridge(null, { projectId: 'p1' })
  assert.equal(answer.ok, true)
  assert.equal(answer.salvaged, false, 'a reused asset reports salvaged:false like the WebView handler')
  assert.equal(answer.reason, '')
  assert.equal(answer.durationMs, 5000)
  assert.equal(answer.recovery.state, 'ready')
  assert.equal(answer.project.id, 'p1')
  assert.equal(answer.metadata.durationMs, 5000)
  assert.equal(answer.metadata.video.width, 1280)
  assert.match(answer.sourceUrl, /^file:/)
})

test('record.editor-salvage maps failures to the public path-free answer', async () => {
  const busy = { id: 'p1', name: 'Take', state: 'capturing', media: {}, edit: { revision: 1, keepRanges: [] } }
  const harness = createHarness({ project: busy })
  assert.deepEqual(await harness.controller.editorSalvageFromBridge(null, { projectId: 'p1' }), {
    ok: false, code: 'project-busy', reason: { code: 'project-busy' }, attempted: null
  })
  assert.deepEqual(await harness.controller.editorSalvageFromBridge(null, {}), { ok: false, code: 'invalid-request' })
  assert.deepEqual(await harness.controller.editorSalvageFromBridge(null, { projectId: 'nope' }), {
    ok: false, code: 'not-found', reason: { code: 'not-found' }, attempted: null
  })
  const plain = createHarness()
  assert.deepEqual(await plain.controller.editorSalvageFromBridge(null, { projectId: 'p1' }), {
    ok: false, code: 'not-recoverable', reason: { code: 'not-recoverable' }, attempted: null
  })
})

test('record.editor-cancel-salvage reports not-running without an active job', async () => {
  const harness = createHarness()
  assert.deepEqual(await harness.controller.editorCancelSalvageFromBridge(null, { projectId: 'p1' }), { ok: false, code: 'not-running' })
  assert.deepEqual(await harness.controller.editorCancelSalvageFromBridge(null, {}), { ok: false, code: 'invalid-request' })
})

test('record.editor-back closes the native editor lease and reopens the recordings route', async () => {
  const harness = createHarness()
  assert.deepEqual(await harness.domain.openEditor('p1'), { ok: true })
  assert.equal(harness.calls.openedNative.length, 1, 'the project opened in the native editor')
  assert.deepEqual(await harness.controller.editorBackFromBridge(null, { projectId: 'p1' }), { ok: true })
  assert.deepEqual(harness.calls.closedNative, ['p1'])
  assert.deepEqual(harness.calls.routes, ['recording'])
  assert.equal(await harness.domain.openEditor('p1').then((r) => r.ok), true, 'the project can be reopened afterwards')
  assert.equal(harness.calls.openedNative.length, 2, 'the lease was released by editorBack')
  assert.deepEqual(await harness.controller.editorBackFromBridge(null, {}), { ok: false, code: 'invalid-request' })
})

test('record.editor-rerecord starts a display take from the bridge and closes the native editor', async () => {
  const harness = createHarness()
  assert.deepEqual(await harness.domain.openEditor('p1'), { ok: true })
  assert.equal(harness.calls.openedNative.length, 1)
  const answer = await harness.controller.editorRerecordFromBridge(null, { projectId: 'p1' })
  assert.deepEqual(answer, { ok: true })
  assert.deepEqual(harness.calls.closedNative, ['p1'], 'the old editor lease is closed first')
  const control = harness.windows.find((win) => win.options?.role === 'record-control')
  assert.ok(control, 'a new capture control window was created')
  assert.equal(control._recordInit.mode, 'display')
  assert.equal(control._recordCaptureConfig.frameRate, 30, 'the capture configuration is reused')
  assert.deepEqual(await harness.controller.editorRerecordFromBridge(null, {}), { ok: false, code: 'invalid-request' })
  assert.deepEqual(await harness.controller.editorRerecordFromBridge(null, { projectId: 'nope' }), { ok: false, code: 'not-found' })
})

test('the host wires the round-30 record-editor bridges and the native editor exposes the actions', () => {
  const commands = readSource('main/services/gui-commands.js')
  for (const [method, handler] of [
    ['record.editor-salvage', 'editorSalvageFromBridge'],
    ['record.editor-cancel-salvage', 'editorCancelSalvageFromBridge'],
    ['record.editor-rerecord', 'editorRerecordFromBridge'],
    ['record.editor-back', 'editorBackFromBridge']
  ]) {
    assert.ok(commands.includes(`'${method}'`), `gui-commands has ${method}`)
    assert.ok(commands.includes(`'${handler}'`), `gui-commands routes ${method} to ${handler}`)
  }
  const domain = readSource('main/domains/record/index.js')
  for (const method of ['editorSalvageFromBridge', 'editorCancelSalvageFromBridge', 'editorRerecordFromBridge', 'editorBackFromBridge']) {
    assert.ok(domain.includes(`${method}:`), `record domain exposes ${method}`)
  }
  const auxiliary = readSource('native/gui/src/auxiliary.rs')
  for (const needle of [
    '"record.editor-salvage"',
    '"record.editor-cancel-salvage"',
    '"record.editor-rerecord"',
    '"record.editor-back"',
    'record_editor_salvage_pending',
    'record_editor_salvage_cancel_pending',
    'record_editor_rerecord_pending',
    'record_editor_back_pending',
    '"videoFps": video_fps.as_str()',
    '"gifFps": gif_fps',
    '"gifEdge": gif_edge'
  ]) {
    assert.ok(auxiliary.includes(needle), `auxiliary.rs is missing ${needle}`)
  }
  const editor = readSource('native/gui/src/aux_record_editor.rs')
  for (const needle of [
    'Salvage,', 'CancelSalvage,', 'Rerecord,', 'Back,',
    '"recording.editor.recovery.salvage"',
    '"recording.editor.rerecord"',
    '"recording.editor.back"',
    'pub gif_fps: u32,', 'pub gif_edge: u32,', 'pub video_fps: ExportFps,'
  ]) {
    assert.ok(editor.includes(needle), `aux_record_editor.rs is missing ${needle}`)
  }
})
