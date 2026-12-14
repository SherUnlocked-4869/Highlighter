const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { registerAppIpc } = require('../main/ipc/app-ipc')
const { registerCaptureIpc } = require('../main/ipc/capture-ipc')
const { registerCodingPlanIpc, createCodingPlanIpcController } = require('../main/ipc/coding-plan-ipc')
const { registerDataRootIpc } = require('../main/ipc/data-root-ipc')
const { registerDiagnosticsIpc } = require('../main/ipc/diagnostics-ipc')
const { registerOcrIpc } = require('../main/ipc/ocr-ipc')
const { registerRecordingIpc } = require('../main/ipc/recording-ipc')
const { registerRecordingExportIpc } = require('../main/ipc/recording-export-ipc')
const { registerRecordingWorkbenchIpc, registerRecordingEditorIpc } = require('../main/ipc/recording-workbench-ipc')
const { registerSearchIpc } = require('../main/ipc/search-ipc')
const { registerSelectionIpc } = require('../main/ipc/selection-ipc')
const { IPC_SURFACES } = require('../main/services/ipc-security')
const { createRendererWindowState, RENDERER_ROUTES, SAFE_ROUTES } = require('../main/services/main-window-reclaimer')
const { registerWindowReclaimIpc } = require('../main/ipc/window-reclaim-ipc')

function createIpcMain() {
  const handlers = new Map()
  const listeners = new Map()
  return {
    handlers,
    listeners,
    handle: (channel, handler) => handlers.set(channel, handler),
    on: (channel, listener) => listeners.set(channel, listener)
  }
}

function createController(methods) {
  return Object.fromEntries(methods.map((method) => [method, (...args) => ({ method, args })]))
}

test('app and data-root IPC modules own their fixed channel surfaces', () => {
  const ipcMain = createIpcMain()
  registerAppIpc({
    ipcMain,
    controller: createController([
      'openExternal',
      'executeFunction',
      'getInfo',
      'getDisplayDiagnostics',
      'chooseDirectory',
      'openDataDirectory',
      'openSaveDirectory',
      'getProxyStatus',
      'completeAi',
      'translateText'
    ])
  })
  registerDataRootIpc({
    ipcMain,
    // D04: local backups ride the same data-root surface.
    controller: createController(['get', 'open', 'change', 'backupCreate', 'backupInspect', 'backupRestore', 'backupDelete'])
  })

  assert.deepEqual([...ipcMain.handlers.keys()], [
    'shell:open-external',
    'app:execute-function',
    'app:get-info',
    'app:get-display-diagnostics',
    'dialog:choose-directory',
    'app:open-data-directory',
    'app:open-save-directory',
    'app:get-proxy-status',
    'ai:complete',
    'ai:translate',
    'data-root:get',
    'data-root:open',
    'data-root:change',
    'data-root:backup-create',
    'data-root:backup-inspect',
    'data-root:backup-restore',
    'data-root:backup-delete'
  ])
  assert.equal(ipcMain.handlers.get('app:execute-function')(null, { name: 'screenshot' }).method, 'executeFunction')
  assert.equal(ipcMain.handlers.get('data-root:change')().method, 'change')
  assert.equal(ipcMain.handlers.get('data-root:backup-create')(null, { modules: ['history'] }).method, 'backupCreate')
  assert.equal(ipcMain.handlers.get('data-root:backup-inspect')(null, 'C:/backup').args[0], 'C:/backup')
})

test('diagnostics IPC exposes preview and boolean-only crash dump export options', () => {
  const ipcMain = createIpcMain()
  registerDiagnosticsIpc({
    ipcMain,
    controller: createController(['preview', 'export'])
  })

  assert.deepEqual([...ipcMain.handlers.keys()], ['diagnostics:preview', 'diagnostics:export'])
  assert.equal(ipcMain.handlers.get('diagnostics:preview')().method, 'preview')
  assert.deepEqual(ipcMain.handlers.get('diagnostics:export')(null, { includeCrashDumps: 'yes' }).args[0], { includeCrashDumps: false })
  assert.deepEqual(ipcMain.handlers.get('diagnostics:export')(null, { includeCrashDumps: true }).args[0], { includeCrashDumps: true })
})

test('capture IPC module owns capture, long-capture, and recognition channels', () => {
  const ipcMain = createIpcMain()
  registerCaptureIpc({
    ipcMain,
    controller: createController([
      'ready',
      'renderReady',
      'renderError',
      'close',
      'startRegionRecording',
      'startLong',
      'smartSelect',
      'copy',
      'save',
      'toolbarState',
      'pin',
      'pinReannotate',
      'startLivePin',
      'openRecognition',
      'startSplit',
      'recordHistory',
      'exportPdf',
      'longReady',
      'longOverlayReady',
      'longOverlayActive',
      'longAddStrip',
      'longState',
      'longSetTrim',
      'longSetSelectionEditing',
      'longOverlayBoundsChanged',
      'longFinish',
      'longClose',
      'recognitionReady',
      'recognitionTable',
      'recognitionCopy',
      'recognitionExportExcel',
      'recognitionExportPdf',
      'recognitionClose',
      'recognitionDocumentRun',
      'recognitionDocumentRetry',
      'recognitionDocumentFigureFrame',
      'recognitionDocumentInsertFigure',
      'recognitionDocumentReplaceFigure',
      'recognitionDocumentFormula',
      'recognitionDocumentBlock',
      'recognitionDocumentMoveBlock',
      'recognitionDocumentCancel',
      'recognitionDocumentExport',
      'recognitionDocumentCopyFigure',
      'recognitionDocumentSaveFigure'
    ])
  })

  assert.deepEqual([...ipcMain.listeners.keys()], [
    'capture:ready',
    'capture:render-ready',
    'capture:render-error',
    'capture:close',
    'capture:save',
    'capture:toolbar-state',
    'long-capture:ready',
    'long-overlay:ready',
    'long-capture:overlay-active',
    'long-capture:state',
    'long-overlay:bounds-changed',
    'long-capture:close',
    'recognition:ready',
    'recognition:close'
  ])
  assert.deepEqual([...ipcMain.handlers.keys()], [
    'capture:start-region-recording',
    'capture:start-long',
    'capture:smart-select',
    'capture:copy',
    'capture:pin',
    'capture:pin-reannotate',
    // Feature 2: capture toolbar live-pin entry.
    'capture:start-live-pin',
    'capture:open-recognition',
    // Feature 5：截图工具栏的拆图入口（handler 由 createImageSplitCaptureEntry 提供）。
    'capture:start-split',
    'capture:record-history',
    'capture:export-pdf',
    // 批次 1（docs/plans/2026-10-25-history-reedit-batch0-contracts.md §12）：可编辑文档的
    // 提交/状态/载入。新增通道必须同步注册表与角色 allowlist —— 更新这条顺序断言是契约
    // 要求的一部分，不是为绕过它。
    'capture:commit-document',
    'capture:commit-status',
    'capture:load-document',
    'long-capture:add-strip',
    'long-capture:set-trim',
    'long-capture:set-selection-editing',
    'long-capture:finish',
    'recognition:table',
    'recognition:copy',
    'recognition:export-excel',
    'recognition:export-pdf',
    // Feature 3：文档识别（需求 §3）的 12 个通道。
    'recognition:document-run',
    'recognition:document-retry',
    'recognition:document-figure-frame',
    'recognition:document-insert-figure',
    'recognition:document-replace-figure',
    'recognition:document-formula',
    'recognition:document-block',
    'recognition:document-move-block',
    'recognition:document-cancel',
    'recognition:document-export',
    'recognition:document-copy-figure',
    'recognition:document-save-figure'
  ])
})

test('OCR IPC module owns status, recognition, and translation channels', () => {
  const ipcMain = createIpcMain()
  registerOcrIpc({
    ipcMain,
    controller: createController(['ocrStatus', 'ocr', 'translate', 'convertImage'])
  })

  assert.deepEqual([...ipcMain.handlers.keys()], ['ocr:status', 'capture:ocr', 'capture:translate', 'capture:convert-image'])
  assert.deepEqual([...ipcMain.listeners.keys()], [])
  assert.equal(ipcMain.handlers.get('ocr:status')().method, 'ocrStatus')
  assert.equal(ipcMain.handlers.get('capture:ocr')(null, 'x').method, 'ocr')
  assert.equal(ipcMain.handlers.get('capture:translate')(null, 'x').method, 'translate')
  assert.equal(ipcMain.handlers.get('capture:convert-image')(null, 'x').method, 'convertImage')
})

test('selection IPC module owns the toolbar, stream, chat, and pin channels', () => {
  const ipcMain = createIpcMain()
  registerSelectionIpc({
    ipcMain,
    controller: createController([
      'BrowserWindow',
      'clipboard',
      'shell',
      'log',
      'getSettings',
      'isProcessing',
      'hideToolbar',
      'openToolbarAiAction',
      'getPinDomain',
      'streams',
      'conversations'
    ])
  })

  assert.deepEqual([...ipcMain.listeners.keys()], [
    'toolbar:action',
    'window:toggle-pin',
    'stream:cancel',
    'stream:finish',
    'chat:ask'
  ])
  assert.deepEqual([...ipcMain.handlers.keys()], ['chat:copy'])
  assert.throws(() => registerSelectionIpc({ ipcMain: null, controller: {} }), /Selection IPC requires/)
  assert.throws(() => registerSelectionIpc({ ipcMain: createIpcMain(), controller: null }), /Selection IPC requires/)
})

test('search IPC module owns query, state, and file action channels', () => {
  const ipcMain = createIpcMain()
  registerSearchIpc({
    ipcMain,
    controller: createController([
      'query',
      'getStatus',
      'ensureReady',
      'openPath',
      'revealPath',
      'copyPath',
      'getFileIcon',
      'ready',
      'close',
      // M2/W5: the renderer mirrors its query/state so a reclaimed window can be
      // rebuilt in the same place; it is a listener (send-only, no reply).
      'saveState'
    ])
  })

  assert.deepEqual([...ipcMain.handlers.keys()], [
    'search:query',
    'search:status',
    'search:ensure-ready',
    'search:open-path',
    'search:reveal-path',
    'search:copy-path',
    'search:file-icon'
  ])
  assert.deepEqual([...ipcMain.listeners.keys()], ['search:ready', 'search:close', 'search:state'])
  assert.equal(ipcMain.handlers.get('search:query')(null, { search: 'a' }).method, 'query')
  assert.equal(ipcMain.listeners.get('search:state')(null, { keyword: 'a' }).method, 'saveState')
})

test('recording IPC module owns control, annotation and live-state channels', () => {
  const ipcMain = createIpcMain()
  registerRecordingIpc({
    ipcMain,
    controller: createController([
      'ready',
      'frameReady',
      'frameSnapshot',
      'performance',
      'setAnnotationCommand',
      'startSession',
      'appendChunk',
      'finishSession',
      'saveMp4',
      'cancelSession',
      'setFrameState',
      'resizePreview',
      'restart',
      'probeSession',
      'closePreview',
      'close',
      // R2 (contracts §9.2): the live-control state channel.
      'getState',
      'state',
      'commandResult'
    ])
  })

  assert.deepEqual([...ipcMain.listeners.keys()], [
    'record:ready',
    'record-frame:ready',
    'record-frame:snapshot',
    'record:performance',
    'record:close',
    // R2 (contracts §9.2): the renderer's authoritative state report and the result of a
    // tray/shortcut command. `record:command` / `record:state-changed` are main -> renderer pushes
    // and therefore deliberately have no registration here.
    'record:state',
    'record:command-result'
  ])
  assert.deepEqual([...ipcMain.handlers.keys()], [
    'record:set-annotation-command',
    'record:start-session',
    'record:append-chunk',
    'record:finish-session',
    'record:save-mp4',
    'record:cancel-session',
    'record:set-frame-state',
    'record:resize-preview',
    'record:restart',
    // Feature E (plan §8.1/§8.3): probe the sealed source and close the preview session.
    'record:probe-session',
    'record:close-preview',
    // R2 (contracts §9.2): pull fallback for a lost state push.
    'record:get-state'
  ])
  assert.equal(ipcMain.handlers.get('record:get-state')().method, 'getState')
  assert.equal(ipcMain.listeners.get('record:state')(null, { status: 'recording' }).method, 'state')
  assert.equal(ipcMain.listeners.get('record:command-result')(null, { requestId: 'r' }).method, 'commandResult')
})

test('recording workbench and editor IPC modules own their documented channel surfaces', () => {
  // R2/R3 (contracts §8/§9.1/§9.3): the workbench channels belong to the main role, the editor
  // channels to the record-editor role. Both registrars are separate so neither page can reach the
  // other's surface.
  const workbenchIpc = createIpcMain()
  registerRecordingWorkbenchIpc({
    ipcMain: workbenchIpc,
    controller: createController([
      'workbenchState',
      'workbenchStart',
      'workbenchFocus',
      'workbenchWindows',
      'projectList',
      'projectOpen',
      'projectRename',
      'projectDelete',
      'projectReveal',
      'projectSalvage',
      'projectSalvageCancel'
    ])
  })
  assert.deepEqual([...workbenchIpc.handlers.keys()], [
    'record:workbench-state',
    'record:workbench-start',
    'record:workbench-focus',
    // R4 (docs/plans/2026-11-03-recording-r4-contracts.md §2.1): the recordable-window list.
    'record:workbench-windows',
    'record:project-list',
    'record:project-open',
    'record:project-rename',
    'record:project-delete',
    'record:project-reveal',
    // D03: salvage the decodable part of a damaged recording + cancel its remux.
    'record:project-salvage',
    'record:project-salvage-cancel'
  ])
  assert.deepEqual([...workbenchIpc.listeners.keys()], [])
  assert.equal(workbenchIpc.handlers.get('record:workbench-state')().method, 'workbenchState')
  assert.equal(workbenchIpc.handlers.get('record:workbench-windows')().method, 'workbenchWindows')
  assert.equal(workbenchIpc.handlers.get('record:project-delete')(null, { projectId: 'p' }).method, 'projectDelete')

  const editorIpc = createIpcMain()
  registerRecordingEditorIpc({
    ipcMain: editorIpc,
    controller: createController([
      'editorReady',
      'editorClose',
      'editorWindow',
      'editorSaveDraft',
      'editorExport',
      'editorExportStatus',
      'editorCancelExport',
      'editorRename',
      'editorRerecord',
      'editorReveal',
      'editorBack',
      'editorReload',
      'editorEvents',
      'editorSalvage',
      'editorCancelSalvage',
      'editorPinFrame'
    ])
  })
  assert.deepEqual([...editorIpc.handlers.keys()], [
    'record-editor:save-draft',
    'record-editor:export',
    'record-editor:export-status',
    'record-editor:cancel-export',
    'record-editor:rename',
    'record-editor:rerecord',
    'record-editor:reveal',
    'record-editor:back',
    // Additive (approved 2026-11-03, contract §9.3): recovery retry + revision-conflict reload.
    'record-editor:reload',
    // R5 §2.2: the project event track (data only, no paths).
    'record-editor:events',
    // D03: recovery-banner salvage + cancel.
    'record-editor:salvage',
    'record-editor:cancel-salvage',
    // B08 (H05): the frozen pin frame channel moved out of main.js into this registrar.
    'record:pin-frame'
  ])
  assert.deepEqual([...editorIpc.listeners.keys()], [
    'record-editor:ready',
    'record-editor:close',
    'record-editor:window'
  ])
  // `record-editor:init` and `record:export-progress` are main -> renderer pushes, so neither may
  // appear here (a policy entry would make secureIpcMain.assertComplete demand a registration).
  assert.equal(editorIpc.handlers.has('record-editor:init'), false)
  assert.equal(editorIpc.handlers.has('record:export-progress'), false)
  assert.equal(editorIpc.handlers.get('record-editor:reload')(null, { projectId: 'p' }).method, 'editorReload')
  assert.equal(editorIpc.handlers.get('record-editor:events')(null, { projectId: 'p' }).method, 'editorEvents')

  assert.throws(() => registerRecordingWorkbenchIpc({ ipcMain: null, controller: {} }), /Recording workbench IPC requires/)
  assert.throws(() => registerRecordingWorkbenchIpc({ ipcMain: createIpcMain(), controller: null }), /Recording workbench IPC requires/)
  assert.throws(() => registerRecordingEditorIpc({ ipcMain: null, controller: {} }), /Recording editor IPC requires/)
  assert.throws(() => registerRecordingEditorIpc({ ipcMain: createIpcMain(), controller: null }), /Recording editor IPC requires/)
})

test('recording export IPC owns exactly the three trim/export invoke channels (feature E)', () => {
  const ipcMain = createIpcMain()
  registerRecordingExportIpc({
    ipcMain,
    controller: createController(['exportRecording', 'exportStatus', 'cancelExport'])
  })

  // `record:export-progress` is a main -> renderer push, so it must NOT appear here: a policy
  // entry for it would make secureIpcMain.assertComplete() demand a registration that a push
  // channel never has.
  assert.deepEqual([...ipcMain.handlers.keys()], [
    'record:export',
    'record:export-status',
    'record:cancel-export'
  ])
  assert.deepEqual([...ipcMain.listeners.keys()], [])
  assert.equal(ipcMain.handlers.get('record:export')(null, { sessionId: 's' }).method, 'exportRecording')
  assert.equal(ipcMain.handlers.get('record:export-status')(null, { taskId: 't' }).method, 'exportStatus')
  assert.equal(ipcMain.handlers.get('record:cancel-export')(null, { taskId: 't' }).method, 'cancelExport')
  assert.throws(() => registerRecordingExportIpc({ ipcMain: null, controller: {} }), /Recording export IPC requires/)
  assert.throws(() => registerRecordingExportIpc({ ipcMain: createIpcMain(), controller: null }), /Recording export IPC requires/)
})

test('coding plan IPC owns one provider-creation channel and gates writes', async () => {
  const ipcMain = createIpcMain()
  let writableChecks = 0
  const controller = createCodingPlanIpcController({
    settingsService: {
      getSettings: () => ({ providers: [] }),
      updateSettings: (patch) => ({ patch, settings: { providers: patch.providers } })
    },
    testProviderConnection: async () => ({ ok: true, models: [{ id: 'kimi-k3', name: 'Kimi K3' }] }),
    appVersion: '2.2.8',
    assertWritable: () => { writableChecks += 1 }
  })
  registerCodingPlanIpc({ ipcMain, controller })

  assert.deepEqual([...ipcMain.handlers.keys()], ['coding-plan:create-provider'])
  const result = await ipcMain.handlers.get('coding-plan:create-provider')(null, { presetId: 'opencode-go', apiKey: 'sk-x' })
  assert.equal(writableChecks, 1)
  assert.equal(result.verified, true)
  assert.equal(result.provider.presetId, 'opencode-go')
  assert.throws(() => registerCodingPlanIpc({ ipcMain: null, controller }), /Coding plan IPC requires/)
})

test('main process delegates migrated IPC channels without registering them directly', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8')
  // H05: every channel registration lives in the aggregated module; main.js only hands over the
  // live collaborators. The two window: channels are pinned by the architecture gate (D26).
  const ipcIndex = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'index.js'), 'utf8')
  for (const prefix of [
    'capture:',
    'long-capture:',
    'long-overlay:',
    'recognition:',
    'record:',
    'record-frame:',
    'record-editor:',
    'search:',
    'data-root:',
    'ocr:',
    'toolbar:',
    'stream:',
    'chat:'
  ]) {
    assert.doesNotMatch(main, new RegExp(`ipcMain\\.(?:handle|on)\\('${prefix}`))
    assert.doesNotMatch(main, new RegExp(`secureIpcMain\\.(?:handle|on)\\('${prefix}`))
  }
  for (const registration of [
    'registerAppIpc',
    'registerDataRootIpc',
    'registerCaptureIpc',
    'registerOcrIpc',
    'registerRecordingIpc',
    'registerRecordingWorkbenchIpc',
    'registerRecordingEditorIpc',
    'registerSearchIpc',
    'registerSelectionIpc'
  ]) {
    assert.match(ipcIndex, new RegExp(`${registration}\\(\\{`))
  }
  assert.match(main, /registerAllIpc\(\{/)
})

test('recording export channels are registered through the bootstrap, not inline in main.js', () => {
  const root = path.join(__dirname, '..')
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8')
  // H05: the registration block moved to main/ipc/index.js.
  const ipcIndex = fs.readFileSync(path.join(root, 'main', 'ipc', 'index.js'), 'utf8')
  // The record domain owns window/session ownership, so the aggregation only asks the bootstrap to
  // register the three export channels with the record controller it already created. One
  // controller instance is shared by every recording surface (contract §9/§10).
  assert.match(ipcIndex, /const recordController = recordDomain\.createRecordingController\(\)/)
  assert.match(ipcIndex, /registerRecordingExportFeatureIpc\(\{ ipcMain, controller: recordController \}\)/)
  assert.match(ipcIndex, /registerRecordingIpc\(\{ ipcMain, controller: recordController \}\)/)
  assert.match(ipcIndex, /registerRecordingWorkbenchIpc\(\{ ipcMain, controller: recordController \}\)/)
  assert.match(ipcIndex, /registerRecordingEditorIpc\(\{ ipcMain, controller: recordController \}\)/)
  assert.doesNotMatch(main, /secureIpcMain\.handle\('record:export/)
  assert.match(main, /createRecordingExportRef\(\{/)
  // R1 (contracts §6/§7): the persistent project service is a lazy ref, never constructed inline.
  assert.match(main, /createRecordingProjectRef\(\{/)
  assert.match(main, /getRecordingProjectService: \(\) => recordingProjectRef\.get\(\)/)
})

test('main role exposes the renderer window-state listener and no reply channel', () => {
  const mainSurface = IPC_SURFACES.find((surface) => surface.role === 'main')
  assert.ok(mainSurface.listeners.includes('window:renderer-state'))
  assert.equal(mainSurface.handles.includes('window:renderer-state'), false)
})

test('window reclaim IPC validates the sender, route whitelist and dirty flag', () => {
  const ipcMain = createIpcMain()
  const state = createRendererWindowState({ now: () => 1000 })
  const webContents = { id: 'main' }
  const win = { isDestroyed: () => false, webContents }
  const registration = registerWindowReclaimIpc({ ipcMain, state, getMainWindow: () => win })

  assert.equal(registration.channel, 'window:renderer-state')
  const listener = ipcMain.listeners.get('window:renderer-state')
  assert.equal(listener({ sender: webContents }, { route: 'history', dirty: true, dirtyReason: 'draft' }), true)
  assert.deepEqual(state.get(), { route: 'history', dirty: true, dirtyReason: 'draft', updatedAt: 1000 })

  // A non-main sender, an unknown route, a non-boolean dirty flag and a null
  // payload are all dropped without touching the recorded state.
  assert.equal(listener({ sender: { id: 'other' } }, { route: 'home', dirty: false }), false)
  assert.equal(listener({ sender: webContents }, { route: 'not-a-route', dirty: false }), false)
  assert.equal(listener({ sender: webContents }, { route: 'history', dirty: 'yes' }), false)
  assert.equal(listener({ sender: webContents }, null), false)
  assert.deepEqual(state.get(), { route: 'history', dirty: true, dirtyReason: 'draft', updatedAt: 1000 })

  // The set the reclaimer may destroy on is a strict subset of the reportable one.
  assert.ok(SAFE_ROUTES.every((route) => RENDERER_ROUTES.includes(route)))
  assert.ok(SAFE_ROUTES.length < RENDERER_ROUTES.length)
  assert.throws(() => registerWindowReclaimIpc({}), /Window reclaim IPC requires/)
})
