'use strict'

// Native record-editor secondary actions: rename (record.editor-rename), reveal
// (record.editor-reveal) and export cancel (record.editor-cancel-export). They re-use the
// recording project / export services so the native editor never names a path or a task it
// could not normally reach. Also covers the gui-commands routing and the host wiring.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const root = path.join(__dirname, '..')
const { createRecordDomain } = require('../main/domains/record')
const { createGuiCommands } = require('../main/services/gui-commands')
const { readSource } = require('./helpers/source-read')

function fakeWindow() {
  return {
    isDestroyed: () => false, setAlwaysOnTop() {}, setContentProtection() {}, setIgnoreMouseEvents() {},
    setBounds() {}, show() {}, focus() {}, showInactive() {}, hide() {}, close() {}, loadFile: () => Promise.resolve(),
    on() {}, once() {},
    webContents: { send() {}, mainFrame: { id: 'mf' }, session: { setDisplayMediaRequestHandler() {} } }
  }
}

function createHarness({ projectService: projectServiceOverride, exportService: exportServiceOverride, workbench } = {}) {
  const calls = { rename: [], status: [], cancel: [] }
  const revealed = []
  const project = {
    id: 'p1', name: 'Take one', state: 'ready',
    media: { durationMs: 5000, video: { width: 1280, height: 720 }, audio: { tracks: 1, codec: 'aac' } },
    edit: { revision: 1, keepRanges: [] }, captureConfig: { frameRate: 30 }
  }
  const projectService = projectServiceOverride === undefined ? {
    createProject: () => {},
    getProject: async (id) => (id === project.id ? project : null),
    publicProject: (value) => ({ id: value.id, name: value.name, state: value.state, edit: value.edit }),
    projectDirectory: () => path.join(root, '.tmp-test', 'rec-editor-actions'),
    sourcePathOf: async (id) => (id === project.id ? path.join(root, '.tmp-test', 'rec-editor-actions', 'source.webm') : ''),
    summaryOf: (value) => ({ id: value.id, name: value.name, state: value.state, durationMs: value.media?.durationMs || 0 }),
    renameProject: async (id, name) => {
      calls.rename.push({ id, name })
      const cleaned = typeof name === 'string' ? name.trim() : ''
      if (!cleaned || cleaned.length > 120) return { ok: false, code: 'invalid-name' }
      if (id !== project.id) return { ok: false, code: 'not-found' }
      project.name = cleaned
      return { ok: true, project }
    }
  } : projectServiceOverride
  const exportService = exportServiceOverride === undefined ? {
    submit: async () => ({ ok: true, task: { taskId: 't1', state: 'queued' } }),
    status: (query) => {
      calls.status.push(query)
      return { ok: true, task: { taskId: 't1', state: 'running', progress: 25 } }
    },
    cancel: async (query) => {
      calls.cancel.push(query)
      return { ok: true, state: 'cancelled', task: { taskId: 't1', state: 'cancelled' } }
    }
  } : exportServiceOverride
  const shell = workbench === undefined ? { showItemInFolder: (p) => revealed.push(p) } : workbench?.shell
  const domain = createRecordDomain({
    app: { getPath: () => path.join(root, '.tmp-test') },
    desktopCapturer: { getSources: async () => [] },
    path,
    screen: { getDisplayMatching: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }), getDisplayNearestPoint: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }) },
    dialog: { showSaveDialog: async () => ({ canceled: true }) },
    BrowserWindow: { fromWebContents: () => null },
    rootDirectory: root,
    createLocalWindow: () => fakeWindow(),
    getSettings: () => ({ record: { saveDirectory: path.join(root, '.tmp-test', 'rec-editor-actions', 'exports') }, screenshot: {}, fixedContent: {} }),
    log: () => {},
    assertGameModeDisabled: () => {},
    assertManagedDataWritable: () => {},
    getRecordingService: () => ({ cleanupSession: async () => true, detachSession: () => true, sessions: new Map() }),
    peekRecordingService: () => ({ sessions: new Map() }),
    managedRecordingWriters: { track: (fn) => (typeof fn === 'function' ? fn() : fn), assertOpen: () => {} },
    makeCaptureName: (prefix) => `${prefix}-test.png`,
    VIDEO_CAPTURE_PREFIX: 'video',
    performanceMonitor: { record: () => {}, snapshot: () => {} },
    getRecordingProjectService: () => projectService,
    getRecordingExportService: () => exportService,
    getRecordingWorkbench: () => (workbench === undefined ? { shell } : workbench)
  })
  return { controller: domain.createRecordingController(), project, projectService, exportService, calls, revealed, shell }
}

test('record.editor-rename/reveal/cancel-export route to the recording controller bridge methods', async () => {
  const seen = { rename: [], reveal: [], cancel: [] }
  const commands = createGuiCommands({
    settingsService: { getPublicSettings: (settings) => settings },
    historyService: {},
    windowActions: {},
    functionRouter: {},
    recordController: {
      editorRenameFromBridge: async (_event, params) => { seen.rename.push(params); return { ok: true, project: { id: 'p1', name: 'Hi' } } },
      editorRevealFromBridge: async (_event, params) => { seen.reveal.push(params); return { ok: true } },
      editorCancelExportFromBridge: async (_event, params) => { seen.cancel.push(params); return { ok: true, state: 'cancelled' } }
    }
  })
  const rename = { projectId: 'p1', name: 'Hi' }
  assert.deepEqual(await commands.invoke('record.editor-rename', rename), { ok: true, project: { id: 'p1', name: 'Hi' } })
  assert.deepEqual(await commands.invoke('record.editor-reveal', { projectId: 'p1' }), { ok: true })
  assert.deepEqual(
    await commands.invoke('record.editor-cancel-export', { projectId: 'p1', taskId: 't1' }),
    { ok: true, state: 'cancelled' }
  )
  assert.deepEqual(seen.rename, [rename])
  assert.deepEqual(seen.reveal, [{ projectId: 'p1' }])
  assert.deepEqual(seen.cancel, [{ projectId: 'p1', taskId: 't1' }])
  for (const method of ['record.editor-rename', 'record.editor-reveal', 'record.editor-cancel-export']) {
    await assert.rejects(() => commands.invoke(method, 'nope'), /object/)
  }
})

test('record.editor-rename renames through the project service and returns the summary', async () => {
  const harness = createHarness()
  const answer = await harness.controller.editorRenameFromBridge(null, { projectId: 'p1', name: '  Edited take  ' })
  assert.deepEqual(answer, { ok: true, project: { id: 'p1', name: 'Edited take', state: 'ready', durationMs: 5000 } })
  assert.equal(harness.project.name, 'Edited take')
  assert.deepEqual(harness.calls.rename, [{ id: 'p1', name: '  Edited take  ' }], 'the service owns trimming')

  assert.deepEqual(
    await harness.controller.editorRenameFromBridge(null, { projectId: 'p1', name: '   ' }),
    { ok: false, code: 'invalid-name' }
  )
  assert.deepEqual(await harness.controller.editorRenameFromBridge(null, {}), { ok: false, code: 'invalid-request' })
  assert.deepEqual(
    await harness.controller.editorRenameFromBridge(null, { projectId: 'nope', name: 'X' }),
    { ok: false, code: 'not-found' }
  )
  assert.equal(harness.project.name, 'Edited take', 'rejected renames leave the manifest name untouched')
})

test('record.editor-rename maps service failures and an unavailable project service to codes', async () => {
  const harness = createHarness()
  const original = harness.projectService.renameProject
  harness.projectService.renameProject = async () => { throw new Error('disk full') }
  assert.deepEqual(
    await harness.controller.editorRenameFromBridge(null, { projectId: 'p1', name: 'Next' }),
    { ok: false, code: 'rename-failed' }
  )
  harness.projectService.renameProject = original
  const unavailable = createHarness({ projectService: null })
  assert.deepEqual(
    await unavailable.controller.editorRenameFromBridge(null, { projectId: 'p1', name: 'Next' }),
    { ok: false, code: 'project-service-unavailable' }
  )
})

test('record.editor-reveal shows the main-owned source path in the folder', async () => {
  const harness = createHarness()
  assert.deepEqual(await harness.controller.editorRevealFromBridge(null, { projectId: 'p1' }), { ok: true })
  assert.deepEqual(harness.revealed, [path.join(root, '.tmp-test', 'rec-editor-actions', 'source.webm')])
  assert.deepEqual(await harness.controller.editorRevealFromBridge(null, {}), { ok: false, code: 'invalid-request' })
  assert.deepEqual(
    await harness.controller.editorRevealFromBridge(null, { projectId: 'nope' }),
    { ok: false, code: 'not-found' }
  )
  assert.equal(harness.revealed.length, 1)

  const noShell = createHarness({ workbench: {} })
  assert.deepEqual(
    await noShell.controller.editorRevealFromBridge(null, { projectId: 'p1' }),
    { ok: false, code: 'unavailable' }
  )
  const missingService = createHarness({ projectService: null })
  assert.deepEqual(
    await missingService.controller.editorRevealFromBridge(null, { projectId: 'p1' }),
    { ok: false, code: 'project-service-unavailable' }
  )
})

test('record.editor-cancel-export cancels the bridge owner task and passes the owner id', async () => {
  const harness = createHarness()
  const answer = await harness.controller.editorCancelExportFromBridge(null, { projectId: 'p1', taskId: 't1' })
  assert.deepEqual(answer, { ok: true, state: 'cancelled', task: { taskId: 't1', state: 'cancelled' } })
  assert.deepEqual(harness.calls.cancel, [{ taskId: 't1', ownerId: 'bridge:native-editor' }])
  assert.deepEqual(await harness.controller.editorCancelExportFromBridge(null, {}), { ok: false, code: 'invalid-request' })
})

test('record.editor-cancel-export can resolve the task from a requestId before cancelling', async () => {
  const harness = createHarness()
  const answer = await harness.controller.editorCancelExportFromBridge(null, { projectId: 'p1', requestId: 'req-1' })
  assert.equal(answer.ok, true)
  assert.equal(harness.calls.status.length, 1)
  assert.equal(harness.calls.status[0].ownerId, 'bridge:native-editor')
  assert.equal(harness.calls.status[0].requestId, 'req-1')
  assert.equal(harness.calls.status[0].taskId, '')
  assert.deepEqual(harness.calls.cancel, [{ taskId: 't1', ownerId: 'bridge:native-editor' }])
})

test('record.editor-cancel-export surfaces lookup, service and cancel failures as codes', async () => {
  const lookupFail = createHarness()
  lookupFail.exportService.status = () => ({ ok: false, code: 'task-not-found' })
  assert.deepEqual(
    await lookupFail.controller.editorCancelExportFromBridge(null, { projectId: 'p1', requestId: 'req-1' }),
    { ok: false, code: 'task-not-found' }
  )
  assert.equal(lookupFail.calls.cancel.length, 0)

  const noService = createHarness({ exportService: null })
  assert.deepEqual(
    await noService.controller.editorCancelExportFromBridge(null, { taskId: 't1' }),
    { ok: false, code: 'export-service-unavailable' }
  )

  const throwing = createHarness()
  throwing.exportService.cancel = async () => { throw new Error('boom') }
  assert.deepEqual(
    await throwing.controller.editorCancelExportFromBridge(null, { taskId: 't1' }),
    { ok: false, code: 'cancel-failed' }
  )

  const publish = createHarness()
  publish.exportService.cancel = async () => ({ ok: false, code: 'publish-in-progress', state: 'publishing' })
  assert.deepEqual(
    await publish.controller.editorCancelExportFromBridge(null, { taskId: 't1' }),
    { ok: false, code: 'publish-in-progress', state: 'publishing' }
  )
})

test('the host wires the new bridges and the native editor exposes the matching actions', () => {
  const commands = readSource('main/services/gui-commands.js')
  for (const [method, handler] of [
    ['record.editor-rename', 'editorRenameFromBridge'],
    ['record.editor-reveal', 'editorRevealFromBridge'],
    ['record.editor-cancel-export', 'editorCancelExportFromBridge']
  ]) {
    assert.ok(commands.includes(`'${method}'`), `gui-commands has ${method}`)
    assert.ok(commands.includes(`'${handler}'`), `gui-commands routes ${method} to ${handler}`)
  }

  const auxiliary = readSource('native/gui/src/auxiliary.rs')
  assert.match(auxiliary, /"record\.editor-rename"/)
  assert.match(auxiliary, /"record\.editor-reveal"/)
  assert.match(auxiliary, /"record\.editor-cancel-export"/)
  assert.match(auxiliary, /record_editor_rename_pending/)
  assert.match(auxiliary, /record_editor_reveal_pending/)
  assert.match(auxiliary, /record_editor_cancel_pending/)
  // The status poll must both feed progress and keep polling while cancelling.
  assert.match(auxiliary, /ExportStatus::Queued \| ExportStatus::Running \| ExportStatus::Cancelling/)
  assert.match(auxiliary, /\.get\("progress"\)/)
  assert.match(auxiliary, /\.apply_export_status\(next, progress\)/)

  const editor = readSource('native/gui/src/aux_record_editor.rs')
  assert.match(editor, /Rename \{\s*name: String,\s*\}/)
  assert.match(editor, /\bReveal,/)
  assert.match(editor, /\bCancelExport,/)
  assert.match(editor, /"recording\.editor\.cancel-export"/)
  assert.match(editor, /"recording\.editor\.rename"/)
  assert.match(editor, /"recording\.editor\.reveal"/)
  assert.match(editor, /export_progress: Option<u8>/)
})