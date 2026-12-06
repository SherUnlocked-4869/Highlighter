const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const {
  createMainWindowReclaimer,
  createRendererWindowState
} = require('../main/services/main-window-reclaimer')

const root = path.join(__dirname, '..')
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8')
const recordDomainSource = fs.readFileSync(path.join(root, 'main/domains/record/index.js'), 'utf8')

test('main.js delegates record domain instead of inlining recording windows and IPC', () => {
  assert.match(main, /require\('\.\/main\/domains\/record'\)/)
  assert.match(main, /createRecordDomain\(\{/)
  assert.match(main, /recordDomain\s*=\s*createRecordDomain/)
  assert.doesNotMatch(main, /function createRecordWindow\(/)
  assert.doesNotMatch(main, /function closeRecordFlow\(/)
  assert.doesNotMatch(main, /function requireRecordSender\(/)
  assert.doesNotMatch(main, /const recordingIpcController/)
  assert.doesNotMatch(main, /let recordWindow = null/)
})

test('main.js routes record ownership through the domain', () => {
  assert.match(main, /recordDomain\?\.ownsControlWindow\(win\)/)
  assert.match(main, /recordDomain\?\.ownsFrameWindow\(win\)/)
  assert.match(main, /recordDomain\?\.isTaskActive\(\)/)
  assert.match(main, /recordDomain\.createRecordWindow\(/)
  // H05: the controller is created by the aggregated IPC module.
  const ipcIndex = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'index.js'), 'utf8')
  assert.match(ipcIndex, /const recordController = recordDomain\.createRecordingController\(\)/)
  // R1 (plan §5.2 exit safety): main.js awaits a BOUNDED recording shutdown before quitting.
  assert.match(main, /recordDomain\.shutdown\(\{ timeoutMs: 3000 \}\)/)
})

test('record domain owns window lifecycle, annotation routing, and MP4 save', () => {
  assert.match(recordDomainSource, /function createRecordWindow/)
  assert.match(recordDomainSource, /function createRecordingController/)
  assert.match(recordDomainSource, /function requireRecordSender/)
  assert.match(recordDomainSource, /function requireRecordFrameSender/)
  assert.match(recordDomainSource, /function sendRecordAnnotationCommand/)
  assert.match(recordDomainSource, /saveMp4/)
  assert.match(recordDomainSource, /setContentProtection\(true\)/)
})

// Shared harness: the record domain needs a window whose session can register the
// display-media handler (P0-3-T2) and a settings object carrying the frozen audio keys.
function createRecordHarness() {
  const { createRecordDomain } = require('../main/domains/record')
  const created = []
  const domain = createRecordDomain({
    app: { getPath: () => path.join(root, 'tmp-videos') },
    desktopCapturer: {
      getSources: async () => [{ id: 'screen:1', display_id: '1', thumbnail: { isEmpty: () => false } }]
    },
    path,
    screen: {
      getDisplayMatching: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }),
      getDisplayNearestPoint: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } })
    },
    dialog: { showSaveDialog: async () => ({ canceled: true }) },
    BrowserWindow: { fromWebContents: () => null },
    rootDirectory: root,
    createLocalWindow: (pagePath) => {
      const win = {
        pagePath,
        isDestroyed: () => false,
        setAlwaysOnTop: () => {},
        setContentProtection: () => {},
        setIgnoreMouseEvents: () => {},
        setBounds: () => {},
        show: () => {},
        showInactive: () => {},
        hide: () => {},
        close: () => {},
        loadFile: () => Promise.resolve(),
        on: (event, cb) => { if (event === 'closed') win._onClosed = cb },
        webContents: {
          send: () => {},
          mainFrame: { id: 'record-main-frame' },
          session: {
            setDisplayMediaRequestHandler: (handler) => {
              win.displayMediaHandler = handler
              win.displayMediaHandlerCalls = (win.displayMediaHandlerCalls || []).concat([handler])
            }
          }
        }
      }
      created.push(win)
      return win
    },
    getSettings: () => ({
      record: {
        frameRate: 24,
        saveDirectory: '',
        audioSystem: true,
        audioMicrophone: false,
        audioSystemGain: 1,
        audioMicrophoneGain: 1
      }
    }),
    log: () => {},
    assertGameModeDisabled: () => {},
    assertManagedDataWritable: () => {},
    getRecordingService: () => ({
      transcode: () => Promise.resolve('out.mp4'),
      cleanupSession: async () => true
    }),
    managedRecordingWriters: {
      track: async (fn) => (typeof fn === 'function' ? fn() : fn),
      assertOpen: () => {}
    },
    makeCaptureName: (prefix) => `${prefix}-test.png`,
    VIDEO_CAPTURE_PREFIX: 'video',
    performanceMonitor: { record: () => {}, snapshot: () => {} }
  })
  return { created, domain }
}

test('record domain factory tracks control and frame window ownership', async () => {
  const { created, domain } = createRecordHarness()

  assert.equal(domain.ownsControlWindow(null), false)
  assert.equal(domain.ownsFrameWindow(null), false)
  assert.equal(domain.isTaskActive(), false)

  const control = await domain.createRecordWindow({
    selectionBounds: { x: 10, y: 10, width: 200, height: 150 }
  })
  assert.ok(control)
  assert.equal(domain.ownsControlWindow(control), true)
  assert.equal(domain.isTaskActive(), true)
  assert.equal(created.length, 2, 'the frame and control windows are both created')
})

test('the record window registers the display-media handler and carries the frozen audio keys (P0-3-T2)', async () => {
  const { created, domain } = createRecordHarness()
  const control = await domain.createRecordWindow({
    selectionBounds: { x: 10, y: 10, width: 200, height: 150 }
  })

  // The handler is registered on the record window's own session, and it must honour the
  // renderer's audioRequested flag: a "system sound off" recording has to stay track-free.
  assert.equal(typeof control.displayMediaHandler, 'function', 'the display-media handler is registered')

  const withAudio = await new Promise((resolve) => {
    control.displayMediaHandler({ videoRequested: true, audioRequested: true }, resolve)
  })
  assert.equal(withAudio.video.id, 'screen:1', 'the display is picked by display id')
  assert.equal(withAudio.audio, process.platform === 'win32' ? 'loopback' : undefined)

  const withoutAudio = await new Promise((resolve) => {
    control.displayMediaHandler({ videoRequested: true, audioRequested: false }, resolve)
  })
  assert.equal(withoutAudio.video.id, 'screen:1')
  assert.equal('audio' in withoutAudio, false, 'no audio track is offered when the renderer did not ask')

  const noVideo = await new Promise((resolve) => {
    control.displayMediaHandler({ videoRequested: false, audioRequested: true }, resolve)
  })
  assert.deepEqual(noVideo, {})

  // The four frozen keys reach the renderer so it stops relying on its own fallbacks.
  assert.deepEqual(
    {
      audioSystem: control._recordInit.audioSystem,
      audioMicrophone: control._recordInit.audioMicrophone,
      audioSystemGain: control._recordInit.audioSystemGain,
      audioMicrophoneGain: control._recordInit.audioMicrophoneGain
    },
    { audioSystem: true, audioMicrophone: false, audioSystemGain: 1, audioMicrophoneGain: 1 }
  )
  assert.equal(created.length, 2)
})

// OCR 评审修复：handler 注册在**共享默认 session** 上，必须校验请求来源帧，否则任何渲染进程
// 调用 getDisplayMedia 都能拿到屏幕 + Windows loopback 音频；且窗口关闭后必须注销，
// 否则它仍存活并指向旧 display。
test('the display-media handler only serves the record window frame and is unregistered on close (P0-3-T2)', async () => {
  const { domain } = createRecordHarness()
  const control = await domain.createRecordWindow({ selectionBounds: { x: 10, y: 10, width: 200, height: 150 } })

  const foreignFrame = await new Promise((resolve) => {
    control.displayMediaHandler({ frame: { id: 'some-other-frame' }, videoRequested: true, audioRequested: true }, resolve)
  })
  assert.deepEqual(foreignFrame, {}, 'a request from another frame must be refused')

  const ownFrame = await new Promise((resolve) => {
    control.displayMediaHandler({
      frame: control.webContents.mainFrame,
      videoRequested: true,
      audioRequested: false
    }, resolve)
  })
  assert.equal(ownFrame.video.id, 'screen:1', 'the record window frame is still served')

  // 窗口关闭 → 共享 session 上的 handler 必须被清掉。
  assert.equal(control.displayMediaHandlerCalls.length, 1)
  control._onClosed()
  assert.equal(control.displayMediaHandlerCalls.length, 2)
  assert.equal(control.displayMediaHandlerCalls[1], null, 'closing the window unregisters the handler')
})

test('saving an MP4 forwards the audio option derived from the frozen record keys (P0-3-T3/T4)', () => {
  // The transcode call itself is exercised end-to-end by test/recording-service.test.js; what
  // this asserts is that the domain derives the option from the frozen keys rather than
  // hard-coding `-an`, which is what would silently export a silent MP4.
  assert.match(
    recordDomainSource,
    /service\.transcode\(sessionId, result\.filePath, \(elapsedMicroseconds\) => \{[\s\S]{0,220}?\}, \{ audio: !!\(settings\.record\.audioSystem \|\| settings\.record\.audioMicrophone\) \}\)/,
    'the save path must forward { audio } built from the frozen record keys'
  )
})


// Feature E (plan §8.3): the regression that motivated the whole session/export split - the old
// save path ran cleanupSession immediately after a successful transcode, deleting the recording
// while the preview stayed open.
test('the legacy MP4 save no longer deletes the recording session (feature E1)', () => {
  const saveMp4 = recordDomainSource.slice(
    recordDomainSource.indexOf('saveMp4: async'),
    recordDomainSource.indexOf('probeSession: async')
  )
  assert.ok(saveMp4.length > 0, 'the saveMp4 handler must still exist')
  assert.doesNotMatch(saveMp4, /cleanupSession/, 'a successful save must not clean the source session')
  assert.doesNotMatch(saveMp4, /_recordSessionId = null/, 'the session handle must survive a save')
  assert.match(saveMp4, /return outputPath/, 'the legacy empty-string|path return type is unchanged')
})

test('the record domain owns probe, export, cancel and close-preview for feature E (plan §8.3)', () => {
  assert.match(recordDomainSource, /probeSession: async/)
  assert.match(recordDomainSource, /exportRecording: async/)
  assert.match(recordDomainSource, /exportStatus:/)
  assert.match(recordDomainSource, /cancelExport: async/)
  assert.match(recordDomainSource, /closePreview: async/)
  // The renderer never supplies the target: the domain asks the main process for it and freezes
  // the answer before submitting the task.
  assert.match(recordDomainSource, /chooseExportTarget\(win,/)
  assert.match(recordDomainSource, /showSaveDialog\(win,[\s\S]{0,600}?setAlwaysOnTop\(true, 'screen-saver'\)/)
  // Shutdown cancels exports BEFORE disposing sessions, because a running encoder holds a source
  // reference and an early directory removal would break it.
  const shutdown = recordDomainSource.slice(recordDomainSource.indexOf('async function disposeRecordingResources'))
  assert.match(shutdown, /exportService\.dispose\(\)[\s\S]*?activeService\.dispose\(\)/)
})


// Shared harness for the feature-E export channels. The window lookup is by webContents, so the
// domain's own ownership check (recordWindow === win) is really exercised, and the export
// service is a double: this file tests the domain contract, while
// test/recording-export.test.js drives the real encoder against real media.
function createExportHarness({ probeResponse = { ok: true }, submitAnswer = null, cancelAnswer = null, dialogResult = null } = {}) {
  const { createRecordDomain } = require('../main/domains/record')
  const sent = []
  const submitted = []
  const cancelled = []
  const windowsByContents = new Map()
  const exportService = {
    submit: async (input) => {
      submitted.push(input)
      input.onEvent({ taskId: 'task-1', state: 'running', progress: 10 })
      input.onEvent({ taskId: 'task-1', state: 'succeeded', progress: 100, receipt: { status: 'saved', resultId: 'r1' } })
      return submitAnswer || { ok: true, task: { taskId: 'task-1', state: 'queued' } }
    },
    status: () => ({ ok: true, task: { taskId: 'task-1', state: 'running' } }),
    cancel: (query) => {
      cancelled.push(query)
      return cancelAnswer || { ok: true, state: 'cancelling' }
    }
  }
  const settings = {
    record: {
      frameRate: 24,
      saveDirectory: '',
      audioSystem: true,
      audioMicrophone: false,
      audioSystemGain: 1,
      audioMicrophoneGain: 1
    }
  }
  const domain = createRecordDomain({
    app: { getPath: () => path.join(root, 'tmp-videos') },
    desktopCapturer: { getSources: async () => [{ id: 'screen:1', display_id: '1' }] },
    path,
    screen: {
      getDisplayMatching: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }),
      getDisplayNearestPoint: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } })
    },
    dialog: {
      showSaveDialog: async () => dialogResult || { canceled: true }
    },
    BrowserWindow: { fromWebContents: (contents) => windowsByContents.get(contents) || null },
    rootDirectory: root,
    createLocalWindow: (pagePath) => {
      const win = {
        pagePath,
        isDestroyed: () => false,
        setAlwaysOnTop: () => {},
        setContentProtection: () => {},
        setIgnoreMouseEvents: () => {},
        setBounds: () => {},
        show: () => {},
        showInactive: () => {},
        hide: () => {},
        close: () => {},
        loadFile: () => Promise.resolve(),
        on: () => {},
        webContents: {
          id: 42,
          send: (channel, payload) => sent.push({ channel, payload }),
          mainFrame: { id: 'frame-' + pagePath },
          session: { setDisplayMediaRequestHandler: () => {} }
        }
      }
      windowsByContents.set(win.webContents, win)
      return win
    },
    getSettings: () => settings,
    log: () => {},
    assertGameModeDisabled: () => {},
    assertManagedDataWritable: () => {},
    getRecordingService: () => ({
      cleanupSession: async () => true,
      probeSession: async () => probeResponse
    }),
    getRecordingExportService: () => exportService,
    managedRecordingWriters: { track: async (fn) => (typeof fn === 'function' ? fn() : fn), assertOpen: () => {} },
    makeCaptureName: () => 'Highlighter_Video.png',
    VIDEO_CAPTURE_PREFIX: 'video',
    performanceMonitor: { record: () => {}, snapshot: () => {} }
  })
  return { domain, sent, submitted, cancelled, exportService }
}

test('record:export takes the target from the save dialog and streams progress to that window (feature E2)', async () => {
  const { domain, sent, submitted } = createExportHarness({
    dialogResult: { canceled: false, filePath: path.join(root, 'tmp-videos', 'out.mp4') }
  })
  const control = await domain.createRecordWindow({ selectionBounds: { x: 10, y: 10, width: 200, height: 150 } })
  control._recordSessionId = 'session-1'
  const controller = domain.createRecordingController()
  const answer = await controller.exportRecording(
    { sender: control.webContents },
    { sessionId: 'session-1', requestId: 'req-1', request: { format: 'mp4', range: { startMs: 0, endMs: 1000 } } }
  )
  assert.equal(answer.status, 'accepted')
  assert.equal(submitted.length, 1)
  // The target came from the dialog; the owner id comes from the transport, not the payload.
  assert.match(submitted[0].targetPath, /out\.mp4$/)
  assert.equal(submitted[0].ownerId, 'web-contents:42')
  // The request carries the range/format only - there is no path field to smuggle.
  assert.deepEqual(submitted[0].request, { format: 'mp4', range: { startMs: 0, endMs: 1000 } })
  const progress = sent.filter((entry) => entry.channel === 'record:export-progress')
  assert.equal(progress.length, 2, 'both task events reach the window that started the task')
  assert.equal(progress.at(-1).payload.state, 'succeeded')
  assert.equal(progress.at(-1).payload.receipt.resultId, 'r1')
})

test('a dismissed save dialog creates no export task (feature E2)', async () => {
  const { domain, submitted } = createExportHarness({ dialogResult: { canceled: true } })
  const control = await domain.createRecordWindow({ selectionBounds: { x: 10, y: 10, width: 200, height: 150 } })
  control._recordSessionId = 'session-1'
  const controller = domain.createRecordingController()
  const answer = await controller.exportRecording(
    { sender: control.webContents },
    { sessionId: 'session-1', requestId: 'req-1', request: { format: 'mp4', range: { startMs: 0, endMs: 1000 } } }
  )
  assert.equal(answer.status, 'cancelled')
  assert.equal(submitted.length, 0, 'a cancelled dialog must not register a task (plan §8.3)')
})

test('the export channels refuse a window that does not own the session', async () => {
  const { domain, submitted, cancelled } = createExportHarness({
    dialogResult: { canceled: false, filePath: path.join(root, 'tmp-videos', 'out.mp4') }
  })
  const control = await domain.createRecordWindow({ selectionBounds: { x: 10, y: 10, width: 200, height: 150 } })
  control._recordSessionId = 'session-1'
  const controller = domain.createRecordingController()

  // A session id the window does not own is refused before anything is queued.
  await assert.rejects(
    () => controller.exportRecording(
      { sender: control.webContents },
      { sessionId: 'other-session', requestId: 'req-1', request: { format: 'mp4', range: { startMs: 0, endMs: 1000 } } }
    ),
    /录制会话不匹配/
  )
  assert.equal(submitted.length, 0)

  // Status and cancel are owner-scoped: the owner window is accepted.
  const status = controller.exportStatus({ sender: control.webContents }, { taskId: 'task-1', sessionId: 'session-1' })
  assert.equal(status.ok, true)
  const cancelledAnswer = await controller.cancelExport({ sender: control.webContents }, { taskId: 'task-1', sessionId: 'session-1' })
  assert.equal(cancelledAnswer.ok, true)
  assert.deepEqual(cancelled.at(-1), { taskId: 'task-1', ownerId: 'web-contents:42' })
})

test('probeSession surfaces the probe failure code instead of a guessed duration', async () => {
  const { domain } = createExportHarness({ probeResponse: { ok: false, code: 'renderer-duration-disagrees' } })
  const control = await domain.createRecordWindow({ selectionBounds: { x: 10, y: 10, width: 200, height: 150 } })
  control._recordSessionId = 'session-1'
  const controller = domain.createRecordingController()
  const answer = await controller.probeSession(
    { sender: control.webContents },
    { sessionId: 'session-1', durationMs: 5000 }
  )
  assert.deepEqual(answer, { ok: false, code: 'renderer-duration-disagrees' })
})

// --------------------------------------------------------------------------------------------
// R1-R3: persistent projects, the live control-bar state channel, the workbench and the editor.
//
// These drive the DOMAIN through its controllers with in-memory doubles for the recording service,
// the persistent project service (W1) and the export queue (feature E). They assert behaviour
// (who gets called, with what, and what the renderer receives), not source text.
// --------------------------------------------------------------------------------------------

function makeProject(overrides = {}) {
  return {
    id: overrides.id || 'project-1',
    name: overrides.name || 'Recording',
    mode: overrides.mode || 'display',
    state: overrides.state || 'capturing',
    createdAt: 1,
    updatedAt: 2,
    captureConfig: overrides.captureConfig || {
      target: {
        mode: 'display',
        displayId: '1',
        displayName: 'DISPLAY1',
        boundsDip: { x: 0, y: 0, width: 800, height: 600 },
        pixelSize: { width: 800, height: 600 },
        scaleFactor: 1
      },
      frameRate: 30,
      quality: 'standard',
      countdown: 3,
      audio: { system: true, microphone: false, microphoneDeviceId: '', systemGain: 1, microphoneGain: 1 }
    },
    source: { assetId: 'capture', fileName: 'capture.webm', mediaKind: 'video', mimeType: 'video/webm', bytes: 10 },
    media: overrides.media || {
      durationMs: 5000,
      video: { width: 800, height: 600 },
      audio: { tracks: 1, codec: 'opus' },
      timebase: 1000,
      probedAt: 3
    },
    captureOutcome: { video: true, audio: { system: true, microphone: false }, warnings: [] },
    edit: { revision: 1, keepRanges: [], format: 'mp4', gif: { edge: 1280, fps: 15 } },
    exports: [],
    recovery: { committedByteOffset: 0, lastChunkSequence: 0, cleanStop: true, errorCode: '' },
    ...overrides
  }
}

function createProjectServiceStub(overrides = {}) {
  const projects = new Map()
  const eventTracks = new Map()
  const calls = []
  const record = (name, ...args) => { calls.push([name, ...args]) }
  let sequence = 0
  const service = {
    calls,
    projects,
    projectDirectory: (projectId) => path.resolve('recordings', String(projectId || '')),
    sourcePathOf: async (projectId) => (projects.has(String(projectId)) ? path.resolve('recordings', String(projectId), 'capture.webm') : ''),
    createProject: async ({ mode, captureConfig, name } = {}) => {
      record('createProject', { mode, captureConfig, name })
      const id = `project-${++sequence}`
      const project = makeProject({ id, mode, name, captureConfig })
      projects.set(id, project)
      return { project, directory: path.resolve('recordings', id) }
    },
    getProject: async (projectId) => projects.get(String(projectId)) || null,
    readProjectFile: async () => null,
    listProjects: async ({ offset = 0, limit = 20 } = {}) => {
      const items = [...projects.values()].map((project) => ({ id: project.id, name: project.name, state: project.state }))
      return { items: items.slice(offset, offset + limit), total: items.length, offset, limit }
    },
    checkpoint: async (projectId, offsets) => { record('checkpoint', projectId, offsets); return true },
    sealProject: async (projectId, { metadata, captureOutcome, recovery } = {}) => {
      record('sealProject', projectId, { metadata, captureOutcome, recovery })
      if (overrides.sealAnswer) {
        if (overrides.sealAnswer.project) projects.set(String(projectId), overrides.sealAnswer.project)
        return overrides.sealAnswer
      }
      const project = projects.get(String(projectId))
      const next = {
        ...project,
        state: metadata ? 'ready' : 'recoverable',
        recovery: { ...project.recovery, cleanStop: true, errorCode: metadata ? '' : 'probe-failed' }
      }
      projects.set(String(projectId), next)
      return metadata ? { ok: true, project: next } : { ok: false, code: 'probe-failed', project: next }
    },
    updateDraft: async (projectId, { expectedRevision, edit } = {}) => {
      record('updateDraft', projectId, { expectedRevision, edit })
      if (overrides.updateDraftAnswer) return overrides.updateDraftAnswer
      const project = projects.get(String(projectId))
      if (!project) return { ok: false, code: 'not-found' }
      if (project.edit.revision !== expectedRevision) return { ok: false, code: 'revision-conflict', revision: project.edit.revision }
      const next = { ...project, edit: { ...project.edit, ...edit, revision: project.edit.revision + 1 } }
      projects.set(String(projectId), next)
      return { ok: true, revision: next.edit.revision, project: next }
    },
    renameProject: async (projectId, name) => {
      record('renameProject', projectId, name)
      const project = projects.get(String(projectId))
      if (!project) return { ok: false, code: 'not-found' }
      const next = { ...project, name }
      projects.set(String(projectId), next)
      return { ok: true, project: next }
    },
    appendExport: async (projectId, entry) => { record('appendExport', projectId, entry); return { ok: true } },
    markRecoverable: async (projectId, errorCode) => {
      record('markRecoverable', projectId, errorCode)
      const project = projects.get(String(projectId))
      if (project) projects.set(String(projectId), { ...project, state: 'recoverable', recovery: { ...project.recovery, errorCode } })
      return { ok: true }
    },
    markReady: async (projectId, payload) => {
      record('markReady', projectId, payload)
      if (overrides.markReadyAnswer) return overrides.markReadyAnswer
      const project = projects.get(String(projectId))
      if (!project) return { ok: false, code: 'not-found' }
      const next = { ...project, state: 'ready', recovery: { ...project.recovery, cleanStop: true, errorCode: '' } }
      projects.set(String(projectId), next)
      return { ok: true, project: next }
    },
    deleteProject: async (projectId) => {
      record('deleteProject', projectId)
      if (overrides.deleteAnswer) return overrides.deleteAnswer
      projects.delete(String(projectId))
      return { ok: true }
    },
    writeEventTrack: async (projectId, track) => {
      record('writeEventTrack', projectId, track)
      if (!projects.has(String(projectId))) return { ok: false, code: 'not-found' }
      eventTracks.set(String(projectId), JSON.parse(JSON.stringify(track)))
      return { ok: true }
    },
    readEventTrack: async (projectId) => {
      record('readEventTrack', projectId)
      const track = eventTracks.get(String(projectId))
      return track ? JSON.parse(JSON.stringify(track)) : null
    },
    summaryOf: (project) => ({ id: project.id, name: project.name, state: project.state }),
    publicProject: (project) => ({
      id: project.id,
      name: project.name,
      mode: project.mode,
      state: project.state,
      edit: project.edit,
      media: project.media,
      captureConfig: project.captureConfig,
      captureOutcome: project.captureOutcome,
      exports: project.exports,
      source: { mediaKind: project.source.mediaKind, mimeType: project.source.mimeType, bytes: project.source.bytes },
      recovery: { cleanStop: project.recovery.cleanStop, errorCode: project.recovery.errorCode }
    }),
    dispose: async () => { record('dispose') }
  }
  return service
}

function createRecordingServiceStub(overrides = {}) {
  const sessions = new Map()
  const calls = []
  const record = (name, ...args) => { calls.push([name, ...args]) }
  let sequence = 0
  const probeMetadata = {
    durationMs: 5000,
    startMs: 0,
    durationSource: 'container',
    video: { codec: 'vp9', width: 800, height: 600, frameRate: 30 },
    audio: { exists: true, codec: 'opus', sampleRate: 48000, channels: 1 },
    timebase: 'ms-media-timeline'
  }
  return {
    sessions,
    calls,
    async startSession({ directory = null, projectId = null } = {}) {
      record('startSession', { directory, projectId })
      const id = `session-${++sequence}`
      const sessionDirectory = directory || path.resolve('tmp-recordings', id)
      const session = {
        id,
        directory: sessionDirectory,
        inputPath: path.join(sessionDirectory, 'capture.webm'),
        projectId: projectId ? String(projectId) : null,
        ownedDirectory: !directory,
        state: 'capturing',
        writeQueue: Promise.resolve(),
        bytesWritten: 0,
        lastChunkSequence: 0,
        references: 0,
        metadata: null
      }
      sessions.set(id, session)
      return { id, directory: session.directory, inputPath: session.inputPath }
    },
    async registerPersistedSession({ id, directory, inputPath = '', metadata = null, projectId = null } = {}) {
      record('registerPersistedSession', { id, directory, inputPath, projectId })
      const existing = sessions.get(String(id))
      if (existing) return existing
      const session = {
        id: String(id),
        directory,
        inputPath: inputPath || path.join(directory, 'capture.webm'),
        projectId: projectId ? String(projectId) : null,
        ownedDirectory: false,
        state: 'ready',
        writeQueue: Promise.resolve(),
        bytesWritten: 10,
        lastChunkSequence: 0,
        references: 0,
        metadata
      }
      sessions.set(session.id, session)
      return session
    },
    detachSession(sessionId) {
      record('detachSession', sessionId)
      return sessions.delete(String(sessionId))
    },
    peekSession: (sessionId) => sessions.get(String(sessionId)) || null,
    async appendChunk(sessionId, value, { sequence = null } = {}) {
      record('appendChunk', sessionId, Buffer.isBuffer(value) ? value.length : 0, sequence)
      if (overrides.appendError) throw overrides.appendError
      const session = sessions.get(String(sessionId))
      if (sequence !== null && sequence !== undefined) {
        const sequenceNumber = Number(sequence)
        if (!Number.isSafeInteger(sequenceNumber) || sequenceNumber < 1) {
          const error = new Error('invalid sequence')
          error.code = 'invalid-sequence'
          error.received = sequence
          throw error
        }
        if (sequenceNumber > session.lastChunkSequence + 1) {
          const error = new Error('sequence gap')
          error.code = 'sequence-gap'
          error.expected = session.lastChunkSequence + 1
          error.received = sequenceNumber
          throw error
        }
        session.lastChunkSequence = sequenceNumber
      }
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value || [])
      session.bytesWritten += chunk.length
      return { committedBytes: session.bytesWritten, sequence, lastChunkSequence: session.lastChunkSequence }
    },
    async finishSession(sessionId) {
      record('finishSession', sessionId)
      if (overrides.finishError) throw overrides.finishError
      const session = sessions.get(String(sessionId))
      session.state = 'ready'
      if (overrides.finishAnswer) {
        const answer = typeof overrides.finishAnswer === 'function'
          ? overrides.finishAnswer(session)
          : { ...overrides.finishAnswer }
        return {
          id: session.id,
          state: 'ready',
          inputPath: session.inputPath,
          previewUrl: `file://${session.inputPath}`,
          bytesWritten: session.bytesWritten,
          projectId: session.projectId,
          ...answer
        }
      }
      return {
        id: session.id,
        state: 'ready',
        inputPath: session.inputPath,
        previewUrl: `file://${session.inputPath}`,
        bytesWritten: session.bytesWritten,
        projectId: session.projectId
      }
    },
    async probeSession(sessionId, options = {}) {
      record('probeSession', sessionId, options)
      if (overrides.probeError) throw overrides.probeError
      if (overrides.probeAnswer) return overrides.probeAnswer
      return { ok: true, metadata: probeMetadata }
    },
    async cleanupSession(sessionId) {
      record('cleanupSession', sessionId)
      // T-002 revision: a test can hold one take's cleanup open (double-recording interleaving)
      // without touching production code.
      if (typeof overrides.cleanupGate === 'function') {
        const gate = overrides.cleanupGate(String(sessionId))
        if (gate) await gate
      }
      const session = sessions.get(String(sessionId))
      if (!session) return false
      // W1 semantics: a live export lease defers the removal, and a project-owned directory is
      // never deleted (only the table entry goes away).
      if (session.references > 0) {
        session.pendingClose = true
        return false
      }
      if (overrides.cleanupAnswer !== undefined) return overrides.cleanupAnswer
      sessions.delete(String(sessionId))
      return true
    },
    async transcode() { return 'out.mp4' },
    async dispose() { record('dispose') }
  }
}

function createExportServiceStub() {
  const submitted = []
  const cancelled = []
  const tasks = []
  return {
    submitted,
    cancelled,
    tasks,
    async submit(input) {
      submitted.push(input)
      input.onEvent?.({ taskId: 'task-1', state: 'running', progress: 10 })
      input.onEvent?.({ taskId: 'task-1', state: 'succeeded', progress: 100, receipt: { status: 'saved', resultId: 'result-1', fileName: 'out.mp4' } })
      return {
        ok: true,
        task: { taskId: 'task-1', state: 'queued', requestId: input.requestId, sessionId: input.sessionId, format: input.request?.format }
      }
    },
    status(query) { return { ok: true, task: { taskId: query.taskId || 'task-1', state: 'running' } } },
    cancel(query) { cancelled.push(query); return { ok: true, state: 'cancelling' } },
    list() { return tasks },
    async dispose() {}
  }
}

function createProjectHarness(overrides = {}) {
  const { createRecordDomain } = require('../main/domains/record')
  const windows = []
  const windowsByContents = new Map()
  const sent = []
  const settings = {
    record: {
      frameRate: 24,
      saveDirectory: '',
      audioSystem: true,
      audioMicrophone: false,
      audioSystemGain: 1,
      audioMicrophoneGain: 1,
      quality: 'standard',
      countdown: 3,
      audioMicrophoneDeviceId: '',
      lastMode: 'display',
      lastDisplayId: ''
    }
  }
  const updateSettingsCalls = []
  const regionSelections = []
  // P1-01 review: the workbench passes the capture request id to the overlay and waits for that
  // request's receipt. The fake overlay behaves like the real BrowserWindow: it is returned from
  // createRegionSelection and reports 'closed' only when the test emits it.
  const regionOverlays = []
  const createRegionOverlay = (options) => {
    const closedListeners = []
    const overlay = {
      options,
      destroyed: false,
      isDestroyed: () => overlay.destroyed,
      once: (event, listener) => {
        if (event === 'closed') closedListeners.push(listener)
      },
      emitClosed: () => {
        if (overlay.destroyed) return
        overlay.destroyed = true
        for (const listener of closedListeners.slice()) listener()
      }
    }
    regionOverlays.push(overlay)
    return overlay
  }
  const routes = []
  const shellCalls = []
  const trayRefreshes = []
  // T-002 (roadmap §4.1): the recording-ended notification is the only trigger that lets the hidden
  // main window reschedule a reclaim it missed while a take was active. Each entry also snapshots
  // how much cleanup had completed, so the tests can prove "cleanup first, notify second".
  const recordingEnded = []
  // R4 window-source test doubles: the mutable list lets a test make a window vanish between the
  // workbench list call and the source watch, and desktopCalls proves what was (not) enumerated.
  const windowSources = Array.isArray(overrides.windowSources) ? overrides.windowSources : []
  const ownWindowTitles = Array.isArray(overrides.ownWindowTitles) ? overrides.ownWindowTitles : []
  const desktopCalls = []
  const saveDialogs = []
  let contentsId = 0
  const display = {
    id: 1,
    label: 'DISPLAY1',
    scaleFactor: Number(overrides.displayScaleFactor) > 0 ? Number(overrides.displayScaleFactor) : 1,
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    workArea: { x: 0, y: 0, width: 800, height: 600 }
  }
  const secondDisplay = { id: 2, label: 'DISPLAY2', scaleFactor: 2, bounds: { x: 800, y: 0, width: 1600, height: 900 }, workArea: { x: 800, y: 0, width: 1600, height: 900 } }
  const projectService = overrides.projectService || createProjectServiceStub(overrides.projectServiceOverrides)
  const recordingService = overrides.recordingService || createRecordingServiceStub(overrides.recordingServiceOverrides)
  const exportService = overrides.exportService || createExportServiceStub()
  // R5 event track: fake track service proving the lifecycle the domain drives; the real service is
  // covered by test/pointer-track-service.test.js.
  const pointerCalls = []
  let pointerResults = overrides.pointerResults || { sampledAtHz: 20, pointer: [], clicks: [], truncated: false }
  const pointerService = overrides.pointerService || {
    start() {
      pointerCalls.push('start')
      return overrides.pointerStartFails === true ? false : true
    },
    async stop() {
      pointerCalls.push('stop')
      return JSON.parse(JSON.stringify(pointerResults))
    },
    dispose() { pointerCalls.push('dispose') }
  }
  let dialogResult = overrides.dialogResult || { canceled: true }

  const domain = createRecordDomain({
    app: { getPath: (name) => path.resolve('tmp', name) },
    desktopCapturer: {
      getSources: async (request = {}) => {
        const types = Array.isArray(request.types) ? request.types : []
        desktopCalls.push({ types: [...types], thumbnailSize: request.thumbnailSize || null })
        if (types.includes('window')) {
          if (overrides.windowEnumerationError === true) throw new Error('window enumeration blocked')
          return windowSources.map((entry) => ({
            id: entry.id,
            name: entry.name,
            appName: entry.appName || '',
            thumbnail: { isEmpty: () => false, getSize: () => ({ width: entry.width || 0, height: entry.height || 0 }) }
          }))
        }
        // P1-01 re-review: a test can hold the desktop-source enumeration open to cancel or
        // replace the region overlay while createRecordWindow() is awaiting it.
        if (typeof overrides.deferScreenSources === 'function') await overrides.deferScreenSources()
        return [{ id: 'screen:1', display_id: '1', thumbnail: { isEmpty: () => false } }]
      }
    },
    path,
    screen: {
      getAllDisplays: () => [display, secondDisplay],
      getPrimaryDisplay: () => display,
      getCursorScreenPoint: () => ({ x: 1, y: 2 }),
      getDisplayNearestPoint: () => display,
      getDisplayMatching: () => display,
      dipToScreenRect: () => ({ x: 0, y: 0, width: 800, height: 600 }),
      // R5 §2.2: identity by default (DIP == physical in the harness); a test omits it to prove the
      // scaleFactor fallback.
      screenToDipPoint: overrides.screenToDipPoint === undefined
        ? (point) => ({ x: point.x, y: point.y })
        : overrides.screenToDipPoint
    },
    dialog: {
      // Capture the native save-dialog options so a test can assert the frozen format mapping
      // (extension, filter, title) without a real dialog.
      showSaveDialog: async (...args) => {
        saveDialogs.push(args[1] || null)
        return dialogResult
      }
    },
    BrowserWindow: {
      fromWebContents: (contents) => windowsByContents.get(contents) || null,
      getAllWindows: () => ownWindowTitles.map((title) => ({ getTitle: () => title, isDestroyed: () => false }))
    },
    rootDirectory: root,
    createLocalWindow: (pagePath, options = {}) => {
      const closedListeners = []
      const readyListeners = []
      const win = {
        pagePath,
        role: options.role || '',
        options,
        destroyed: false,
        shown: 0,
        focused: 0,
        isDestroyed: () => win.destroyed,
        setAlwaysOnTop: () => {},
        setContentProtection: () => {},
        setIgnoreMouseEvents: () => {},
        setBounds: () => {},
        setPosition: () => {},
        center: () => {},
        minimize: () => {},
        isMinimized: () => false,
        show: () => { win.shown += 1 },
        showInactive: () => {},
        hide: () => {},
        focus: () => { win.focused += 1 },
        // P1-01 re-review: a test can hold a window load open to cancel the overlay between the
        // window creation and the workbench receipt.
        loadFile: () => (typeof overrides.loadFile === 'function' ? overrides.loadFile(pagePath) : Promise.resolve()),
        on: (event, listener) => { if (event === 'closed') closedListeners.push(listener) },
        once: (event, listener) => { if (event === 'ready-to-show') readyListeners.push(listener) },
        close: () => {
          if (win.destroyed) return
          win.destroyed = true
          for (const listener of closedListeners) listener()
        },
        webContents: {
          id: ++contentsId,
          send: (channel, payload) => sent.push({ channel, payload, window: win }),
          mainFrame: { id: `frame-${pagePath}` },
          session: {
            setDisplayMediaRequestHandler: (handler) => {
              // T-002: a post-publish setup failure must tear the take down without notifying.
              if (overrides.displayMediaHandlerError === true && handler !== null) throw new Error('handler install failed')
              win.displayMediaHandler = handler
            }
          }
        },
        closedListeners,
        readyListeners
      }
      windows.push(win)
      windowsByContents.set(win.webContents, win)
      return win
    },
    getSettings: () => settings,
    log: () => {},
    assertGameModeDisabled: () => {},
    assertManagedDataWritable: () => {},
    getRecordingService: () => recordingService,
    peekRecordingService: () => recordingService,
    managedRecordingWriters: {
      track: async (task) => (typeof task === 'function' ? task() : task),
      assertOpen: () => {}
    },
    makeCaptureName: () => 'Highlighter_Video_2026-11-03.png',
    VIDEO_CAPTURE_PREFIX: 'Highlighter_Video',
    performanceMonitor: { record: () => {}, snapshot: () => {} },
    getRecordingExportService: () => exportService,
    getExportResultService: () => null,
    getRegionPreferences: () => null,
    getRecordingProjectService: () => projectService,
    getPointerTrackService: () => (overrides.noPointerService === true ? null : pointerService),
    getRecordingWorkbench: () => ({
      shell: { showItemInFolder: (target) => shellCalls.push(target) },
      updateSettings: (patch) => {
        updateSettingsCalls.push(patch)
        if (patch?.record) Object.assign(settings.record, patch.record)
      },
      createMainWindow: (route) => routes.push(route),
      backdropColor: () => '#101010',
      createRegionSelection: (options) => {
        regionSelections.push(options)
        return Promise.resolve(createRegionOverlay(options))
      },
      positionAutomationWindow: () => false,
      refreshTray: () => trayRefreshes.push(Date.now()),
      notifyRecordingEnded: (payload) => {
        recordingEnded.push({
          ...payload,
          cleanupCallsAtNotify: recordingService.calls.filter(([name]) => name === 'cleanupSession' || name === 'detachSession').length,
          destroyedAtNotify: windows.filter((win) => win.role === 'record-control' && win.destroyed).length
        })
        // T-002 revision: lets a test wire a REAL main-window reclaimer to this domain.
        if (typeof overrides.onRecordingEnded === 'function') overrides.onRecordingEnded(payload)
      }
    }),
    // R4 test seams: short intervals instead of patching global timers.
    ...(overrides.windowSourcePollMs ? { windowSourcePollMs: overrides.windowSourcePollMs } : {}),
    ...(overrides.windowTokenTtlMs ? { windowTokenTtlMs: overrides.windowTokenTtlMs } : {})
  })

  const controller = domain.createRecordingController()
  const editorWindow = () => windows.filter((win) => win.role === 'record-editor').at(-1) || null
  const controlWindow = () => windows.filter((win) => win.role === 'record-control').at(-1) || null
  const eventFor = (win) => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame })
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
  return {
    domain,
    controller,
    windows,
    sent,
    settings,
    updateSettingsCalls,
    regionSelections,
    regionOverlays,
    routes,
    shellCalls,
    trayRefreshes,
    recordingEnded,
    windowSources,
    ownWindowTitles,
    desktopCalls,
    saveDialogs,
    pointerCalls,
    get pointerResults() { return pointerResults },
    setPointerResults: (value) => { pointerResults = value },
    pointerService,
    projectService,
    recordingService,
    exportService,
    display,
    editorWindow,
    controlWindow,
    eventFor,
    tick,
    setDialogResult: (value) => { dialogResult = value }
  }
}

test('repeat entry focuses the active control bar instead of replacing it (contract §10.1)', async () => {
  const harness = createProjectHarness()
  const first = await harness.domain.createRecordWindow({ mode: 'display' })
  assert.ok(first)
  const second = await harness.domain.createRecordWindow({ mode: 'display' })
  assert.equal(second, first, 'the second entry returns the SAME control window')
  assert.equal(harness.windows.length, 2, 'no extra frame/control windows are created')
  assert.equal(first.focused > 0 || first.shown > 0, true, 'the existing bar is brought forward')
  assert.equal(harness.domain.isTaskActive(), true)
})

test('record:init carries the R2 contract shape, the merged config and the E2E-only flag', async () => {
  const harness = createProjectHarness()
  const previous = process.env.HIGHLIGHTER_E2E_FAKE_CAPTURE
  process.env.HIGHLIGHTER_E2E_FAKE_CAPTURE = '1'
  let control
  try {
    control = await harness.domain.createRecordWindow({
      mode: 'region',
      display: harness.display,
      selectionBounds: { x: 10, y: 20, width: 200, height: 150 },
      capture: { frameRate: 60, quality: 'ultra', countdown: 0, audioSystem: false, audioMicrophone: true, audioMicrophoneDeviceId: 'device-7' }
    })
  } finally {
    if (previous === undefined) delete process.env.HIGHLIGHTER_E2E_FAKE_CAPTURE
    else process.env.HIGHLIGHTER_E2E_FAKE_CAPTURE = previous
  }
  const init = control._recordInit
  assert.equal(init.mode, 'region')
  assert.equal(init.frameRate, 60, 'the workbench override wins over settings')
  assert.equal(init.quality, 'ultra')
  assert.equal(init.countdownSeconds, 0)
  assert.deepEqual(init.audio, { system: false, microphone: true, microphoneDeviceId: 'device-7', systemGain: 1, microphoneGain: 1 })
  assert.equal(init.fakeCapture, true, 'only the main-process environment can enable the E2E source')
  assert.equal(init.sessionId, '')
  assert.equal(init.projectId, '')
  assert.equal(init.display.id, '1')
  assert.equal(init.display.name, 'DISPLAY1')
  assert.equal(init.display.scaleFactor, 1)
  assert.deepEqual(init.selectionBounds, { x: 10, y: 20, width: 200, height: 150 })
  // Legacy flat keys are still present for an older recorder build.
  assert.equal(init.audioSystem, false)
  assert.equal(init.audioMicrophone, true)
  // The project capture target records the SELECTION for region mode.
  assert.equal(control._recordCaptureConfig.target.mode, 'region')
  assert.deepEqual(control._recordCaptureConfig.target.boundsDip, { x: 10, y: 20, width: 200, height: 150 })
  assert.equal(control._recordCaptureConfig.target.displayId, '1')

  // Without the environment flag the init payload says false (default off).
  const plain = await createProjectHarness().domain.createRecordWindow({ mode: 'display' })
  assert.equal(plain._recordInit.fakeCapture, false)
})

test('capture config falls back from settings to shipped defaults and normalizes every axis', async () => {
  const harness = createProjectHarness()
  harness.settings.record.frameRate = 999
  harness.settings.record.quality = 'nonsense'
  harness.settings.record.countdown = 4
  const control = await harness.domain.createRecordWindow({ mode: 'display' })
  assert.equal(control._recordInit.frameRate, 24, 'an unsupported frame rate falls back to the normalized default')
  assert.equal(control._recordInit.quality, 'standard')
  assert.equal(control._recordInit.countdownSeconds, 3)
  assert.deepEqual(control._recordInit.audio, { system: true, microphone: false, microphoneDeviceId: '', systemGain: 1, microphoneGain: 1 })
})

test('record:start-session creates the project first and writes the session into it (contract §10.4)', async () => {
  const harness = createProjectHarness()
  const control = await harness.domain.createRecordWindow({ mode: 'display', capture: { frameRate: 30, quality: 'high' } })
  const answer = await harness.controller.startSession(harness.eventFor(control))
  assert.equal(answer.projectId, 'project-1')
  assert.ok(answer.id)
  assert.equal(harness.windows.length, 2, 'no editor opens on start')
  const createCall = harness.projectService.calls.find(([name]) => name === 'createProject')
  assert.equal(createCall[1].mode, 'display')
  assert.equal(createCall[1].captureConfig.frameRate, 30)
  assert.equal(createCall[1].captureConfig.quality, 'high')
  assert.equal(createCall[1].name, 'Highlighter_Video_2026-11-03', 'the capture-name template names the project')
  const startCall = harness.recordingService.calls.find(([name]) => name === 'startSession')
  assert.equal(startCall[1].projectId, 'project-1')
  assert.match(startCall[1].directory, /project-1$/, 'the session writes straight into the project directory')
  // The last VALID configuration is remembered (contract §4.1) ...
  const persisted = harness.updateSettingsCalls.find((patch) => patch?.record)
  assert.equal(persisted.record.lastMode, 'display')
  assert.equal(persisted.record.lastDisplayId, '1')
  assert.equal(persisted.record.frameRate, 30)
  // ... and the control bar's own state cache starts at `preparing`.
  const state = harness.controller.getState(harness.eventFor(control))
  assert.equal(state.status, 'preparing')
})

test('record:append-chunk acknowledges order and checkpoints the project without blocking (contract §10.5)', async () => {
  const harness = createProjectHarness()
  const control = await harness.domain.createRecordWindow({ mode: 'display' })
  const session = await harness.controller.startSession(harness.eventFor(control))
  const ack = await harness.controller.appendChunk(harness.eventFor(control), {
    sessionId: session.id,
    arrayBuffer: Buffer.from('12345'),
    sequence: 1,
    bytes: 5
  })
  assert.deepEqual(ack, { committedBytes: 5, sequence: 1, lastChunkSequence: 1 })
  await harness.tick()
  const checkpoint = harness.projectService.calls.find(([name]) => name === 'checkpoint')
  assert.ok(checkpoint, 'the manifest checkpoint is driven from the ACK')
  assert.equal(checkpoint[1], 'project-1')
  assert.equal(checkpoint[2].committedByteOffset, 5)
  assert.equal(checkpoint[2].lastChunkSequence, 1)

  // A chunk from another window is refused before the service is touched.
  const other = createProjectHarness()
  await other.domain.createRecordWindow({ mode: 'display' })
  await assert.rejects(
    () => other.controller.appendChunk(other.eventFor(other.controlWindow()), { sessionId: 'nope', arrayBuffer: Buffer.from('x'), sequence: 1 }),
    /录制会话不匹配/
  )
  assert.equal(other.recordingService.calls.some(([name]) => name === 'appendChunk'), false)
})

test('a chunk write failure surfaces instead of being swallowed', async () => {
  const failure = Object.assign(new Error('disk full'), { code: 'write-failed' })
  const harness = createProjectHarness({ recordingServiceOverrides: { appendError: failure } })
  const control = await harness.domain.createRecordWindow({ mode: 'display' })
  const session = await harness.controller.startSession(harness.eventFor(control))
  await assert.rejects(
    () => harness.controller.appendChunk(harness.eventFor(control), { sessionId: session.id, arrayBuffer: Buffer.from('abc'), sequence: 1 }),
    /disk full/
  )
})

test('record:finish-session seals the project, detaches the session and opens the editor (contract §10.6)', async () => {
  const harness = createProjectHarness()
  const control = await harness.domain.createRecordWindow({ mode: 'display' })
  const session = await harness.controller.startSession(harness.eventFor(control))
  await harness.controller.appendChunk(harness.eventFor(control), { sessionId: session.id, arrayBuffer: Buffer.from('abcdef'), sequence: 1 })
  const answer = await harness.controller.finishSession(harness.eventFor(control), { sessionId: session.id })
  assert.equal(answer.ok, true)
  assert.equal(answer.projectId, 'project-1')
  assert.equal(answer.recovered, false, 'a successful probe seals the project as ready')
  const seal = harness.projectService.calls.find(([name]) => name === 'sealProject')
  assert.equal(seal[1], 'project-1')
  assert.equal(seal[2].metadata.durationMs, 5000)
  assert.deepEqual(seal[2].captureOutcome.audio, { system: true, microphone: false }, 'captureOutcome reflects the requested buses and the probed audio track')
  assert.equal(harness.recordingService.calls.some(([name, id]) => name === 'detachSession' && id === session.id), true)
  // The source is NOT deleted: the project owns it now.
  const editor = harness.editorWindow()
  assert.ok(editor, 'the editor window opens on finish')
  assert.equal(editor._recordProjectId, 'project-1')
  await harness.tick()
  assert.equal(control.destroyed, true, 'the control bar closes after the reply is queued')
  assert.equal(harness.projectService.calls.some(([name]) => name === 'deleteProject'), false)
})

test('a probe failure still seals into a recoverable project and opens a read-only editor', async () => {
  const harness = createProjectHarness({ recordingServiceOverrides: { probeAnswer: { ok: false, code: 'no-video-track' } } })
  const control = await harness.domain.createRecordWindow({ mode: 'display' })
  const session = await harness.controller.startSession(harness.eventFor(control))
  const answer = await harness.controller.finishSession(harness.eventFor(control), { sessionId: session.id })
  assert.equal(answer.ok, true)
  assert.equal(answer.recovered, true, 'the caller is told the project is not exportable')
  const seal = harness.projectService.calls.find(([name]) => name === 'sealProject')
  assert.equal(seal[2].metadata, null, 'a failed probe never invents metadata')
  await harness.tick()
  const editor = harness.editorWindow()
  assert.ok(editor, 'a recoverable project still opens, read-only')
  assert.equal(editor._recordEditorInit.recovery.state, 'recoverable')
  assert.equal(editor._recordEditorInit.recovery.errorCode, 'probe-failed')
})

test('finish keeps the control bar usable when the session or the manifest write fails', async () => {
  const finishFailure = createProjectHarness({ recordingServiceOverrides: { finishError: Object.assign(new Error('empty'), { code: 'finish-failed' }) } })
  const firstControl = await finishFailure.domain.createRecordWindow({ mode: 'display' })
  const firstSession = await finishFailure.controller.startSession(finishFailure.eventFor(firstControl))
  const failedFinish = await finishFailure.controller.finishSession(finishFailure.eventFor(firstControl), { sessionId: firstSession.id })
  assert.deepEqual(failedFinish, { ok: false, code: 'finish-failed', committedBytes: 0 })
  assert.equal(firstControl.destroyed, false, 'the bar stays for a retry or an abandon')

  const sealFailure = createProjectHarness({ projectServiceOverrides: { sealAnswer: { ok: false, code: 'write-failed' } } })
  const control = await sealFailure.domain.createRecordWindow({ mode: 'display' })
  const session = await sealFailure.controller.startSession(sealFailure.eventFor(control))
  const failedSeal = await sealFailure.controller.finishSession(sealFailure.eventFor(control), { sessionId: session.id })
  assert.deepEqual(failedSeal, { ok: false, code: 'write-failed' })
  assert.equal(control.destroyed, false)
  assert.equal(sealFailure.recordingService.calls.some(([name]) => name === 'detachSession'), false, 'the source stays owned until a manifest proves durable')
})

test('record:cancel-session abandons the take, deletes its project and answers { ok:true } (contract §9.2/§10.7)', async () => {
  const harness = createProjectHarness()
  const control = await harness.domain.createRecordWindow({ mode: 'display' })
  const session = await harness.controller.startSession(harness.eventFor(control))
  assert.deepEqual(await harness.controller.cancelSession(harness.eventFor(control), { sessionId: session.id }), { ok: true, deferred: false })
  assert.equal(harness.recordingService.calls.some(([name, id]) => name === 'cleanupSession' && id === session.id), true)
  assert.equal(harness.projectService.calls.some(([name, id]) => name === 'deleteProject' && id === 'project-1'), true)
  assert.equal(harness.projectService.projects.has('project-1'), false)
})

// ---------------------------------------------------------------------------
// C01 (plan items 01/02): an interrupted capture keeps its confirmed prefix.
// ---------------------------------------------------------------------------

test('C01 (02): an interrupted take is sealed with the confirmed prefix and a recoverable receipt', async () => {
  const harness = createProjectHarness({
    recordingServiceOverrides: {
      finishAnswer: {
        bytesWritten: 5,
        committedBytes: 5,
        lastChunkSequence: 1,
        lastReceivedSequence: 3,
        recovered: true,
        timedOut: false,
        failure: {
          code: 'ENOSPC',
          message: 'no space left on device',
          missingSequenceFrom: 2,
          missingSequenceTo: 3
        }
      }
    }
  })
  const control = await harness.domain.createRecordWindow({ mode: 'display' })
  const session = await harness.controller.startSession(harness.eventFor(control))
  await harness.controller.appendChunk(harness.eventFor(control), { sessionId: session.id, arrayBuffer: Buffer.from('first'), sequence: 1 })
  const answer = await harness.controller.finishSession(harness.eventFor(control), { sessionId: session.id })
  assert.equal(answer.ok, true, 'the confirmed prefix must still reach a project')
  assert.equal(answer.interrupted, true)
  assert.equal(answer.code, 'ENOSPC')
  assert.equal(answer.committedBytes, 5)
  assert.equal(answer.missingSequenceFrom, 2)
  assert.equal(answer.missingSequenceTo, 3)
  const seal = harness.projectService.calls.find(([name]) => name === 'sealProject')
  assert.ok(seal, 'the project is sealed')
  assert.equal(seal[2].recovery.committedByteOffset, 5)
  assert.equal(seal[2].recovery.lastChunkSequence, 1)
  assert.equal(seal[2].recovery.cleanStop, false, 'an interrupted writer never reports a clean stop')
  assert.equal(seal[2].recovery.errorCode, 'ENOSPC')
  assert.equal(seal[2].recovery.missingSequenceFrom, 2)
  assert.equal(seal[2].recovery.missingSequenceTo, 3)
  assert.ok(
    seal[2].captureOutcome.warnings.includes('capture-interrupted:ENOSPC:2-3'),
    'the recovery UI is told the fragment range that never reached disk'
  )
  await harness.tick()
  assert.equal(harness.recordingService.calls.some(([name]) => name === 'detachSession'), true)
  assert.ok(harness.editorWindow(), 'the user can open and repair the confirmed part')
})

test('C01 (02): zero confirmed fragments is its own result and leaves the take recoverable', async () => {
  const harness = createProjectHarness({
    recordingServiceOverrides: {
      finishError: Object.assign(new Error('录制内容为空'), {
        code: 'no-confirmed-media',
        committedBytes: 0,
        failure: { code: 'ENOSPC', missingSequenceFrom: 1, missingSequenceTo: 1 }
      })
    }
  })
  const control = await harness.domain.createRecordWindow({ mode: 'display' })
  const session = await harness.controller.startSession(harness.eventFor(control))
  const answer = await harness.controller.finishSession(harness.eventFor(control), { sessionId: session.id })
  assert.deepEqual(answer, { ok: false, code: 'no-confirmed-media', committedBytes: 0 })
  assert.equal(control.destroyed, false, 'the bar stays so the user can discard or retry')
  assert.equal(harness.projectService.calls.some(([name]) => name === 'sealProject'), false)
  assert.equal(harness.projectService.calls.some(([name]) => name === 'deleteProject'), false, 'the empty project stays visible as a recoverable card')
})

test('C01 (01): abandoning a take whose last write is in flight defers the project deletion', async () => {
  const harness = createProjectHarness({ recordingServiceOverrides: { cleanupAnswer: false } })
  const control = await harness.domain.createRecordWindow({ mode: 'display' })
  const session = await harness.controller.startSession(harness.eventFor(control))
  const live = harness.recordingService.sessions.get(session.id)
  live.pendingWrites = 1
  const answer = await harness.controller.cancelSession(harness.eventFor(control), { sessionId: session.id })
  assert.deepEqual(answer, { ok: true, deferred: true })
  assert.equal(harness.projectService.calls.some(([name]) => name === 'deleteProject'), false, 'nothing is deleted under the writer')
  assert.equal(typeof live.onClosed, 'function', 'the deletion is attached to the close')
  await live.onClosed()
  assert.equal(harness.projectService.calls.some(([name, id]) => name === 'deleteProject' && id === 'project-1'), true)
  assert.equal(harness.projectService.projects.has('project-1'), false, 'the explicit abandon still removes the material')
})

test('the control bar reports state and the main process arbitrates tray/shortcut commands (contract §9.2)', async () => {
  const harness = createProjectHarness()
  const control = await harness.domain.createRecordWindow({ mode: 'display' })
  const session = await harness.controller.startSession(harness.eventFor(control))
  assert.equal(harness.domain.pauseResumeActive(), false, 'nothing is recording yet')
  // The renderer reports `recording`, then the tray's pause must dispatch ONE command.
  harness.controller.state(harness.eventFor(control), { sessionId: session.id, status: 'recording', elapsedMs: 1200, microphoneMuted: false, stateVersion: 1 })
  assert.equal(harness.domain.getActiveState().status, 'recording')
  assert.equal(harness.domain.pauseResumeActive(), true)
  const command = harness.sent.filter((entry) => entry.channel === 'record:command').at(-1)
  assert.equal(command.payload.command, 'pause')
  assert.equal(typeof command.payload.requestId, 'string')
  assert.ok(command.payload.requestId.length > 0)
  // R2 (contracts §9.2): issueCommand must NOT echo the PRE-command cached state; the POST-command
  // state is pushed when the renderer reports its command result, so the version guard can adopt it.
  assert.equal(
    harness.sent.filter((entry) => entry.channel === 'record:state-changed').length,
    0,
    'a command push alone does not echo state'
  )
  // The renderer acknowledges; a paused state makes the same entry resume.
  harness.controller.commandResult(harness.eventFor(control), { requestId: command.payload.requestId, ok: true, state: { status: 'paused', stateVersion: 2 } })
  const echo = harness.sent.filter((entry) => entry.channel === 'record:state-changed').at(-1)
  assert.ok(echo, 'the post-command state is echoed')
  assert.equal(echo.payload.status, 'paused', 'the echo carries the POST-command state')
  assert.equal(echo.payload.stateVersion, 2)
  assert.equal(harness.domain.getActiveState().status, 'paused')
  assert.equal(harness.domain.pauseResumeActive(), true)
  assert.equal(harness.sent.filter((entry) => entry.channel === 'record:command').at(-1).payload.command, 'resume')
  // Finish is dispatched from `recording`.
  harness.controller.state(harness.eventFor(control), { sessionId: session.id, status: 'recording', stateVersion: 3 })
  assert.equal(harness.domain.finishActive(), true)
  assert.equal(harness.sent.filter((entry) => entry.channel === 'record:command').at(-1).payload.command, 'stop')
  assert.equal(harness.controller.getState(harness.eventFor(control)).stateVersion, 3)
  // A stale push cannot roll the cache back, and a foreign session id is ignored (not thrown).
  harness.controller.state(harness.eventFor(control), { sessionId: session.id, status: 'countdown', stateVersion: 1 })
  assert.equal(harness.controller.getState(harness.eventFor(control)).status, 'recording')
  const foreign = harness.controller.state(harness.eventFor(control), { sessionId: 'other', status: 'paused', stateVersion: 9 })
  assert.equal(foreign.status, 'recording')
  // The tray template is a snapshot: a live/paused status change must rebuild it so the pause
  // entry flips to resume (and the group disappears once the capture is no longer live).
  assert.ok(harness.trayRefreshes.length >= 2, 'a live and a paused status each refresh the tray')
  const refreshesBefore = harness.trayRefreshes.length
  harness.controller.state(harness.eventFor(control), { sessionId: session.id, status: 'recording', elapsedMs: 1500, stateVersion: 4 })
  assert.equal(harness.trayRefreshes.length, refreshesBefore, 'an elapsed-time tick on the same status does not rebuild')
})

test('the workbench reads config/displays/recent and starts a capture with the workbench override', async () => {
  const harness = createProjectHarness()
  harness.settings.record.lastMode = 'region'
  harness.settings.record.lastDisplayId = '2'
  harness.settings.record.quality = 'high'
  const state = await harness.controller.workbenchState()
  assert.equal(state.config.mode, 'region')
  assert.equal(state.config.quality, 'high')
  assert.equal(state.config.frameRate, 24)
  assert.equal(state.config.audioSystem, true)
  assert.equal(state.displays.length, 2)
  assert.deepEqual(state.displays[0], { id: '1', name: 'DISPLAY1', width: 800, height: 600, scaleFactor: 1, primary: true, label: '1 · 800×600' })
  assert.equal(state.displays[1].primary, false)
  assert.equal(state.active, null)
  assert.deepEqual(state.recent, [])

  // Display start honours the payload config.
  const started = await harness.controller.workbenchStart(null, { mode: 'display', displayId: '1', config: { frameRate: 60, countdown: 0 } })
  assert.deepEqual(started, { ok: true })
  const control = harness.controlWindow()
  assert.equal(control._recordInit.frameRate, 60)
  assert.equal(control._recordInit.countdownSeconds, 0)
  // A second start focuses the running task instead of replacing it.
  const again = await harness.controller.workbenchStart(null, { mode: 'display' })
  assert.deepEqual(again, { ok: true, focused: true })
  assert.equal(harness.windows.length, 2)
  assert.equal(harness.controller.workbenchFocus().ok, true)

  // Region start reuses the capture overlay and carries the workbench's parameters through the
  // one-shot slot the overlay's createRecordWindow() consumes.
  const regionHarness = createProjectHarness()
  const regionStart = regionHarness.controller.workbenchStart(null, { mode: 'region', config: { quality: 'ultra' } })
  await regionHarness.tick()
  assert.equal(regionHarness.regionSelections.length, 1)
  assert.equal(regionHarness.regionSelections[0].mode, 'region')
  const regionControl = await regionHarness.domain.createRecordWindow({ display: regionHarness.display, selectionBounds: { x: 0, y: 0, width: 100, height: 100 }, regionRequestId: regionHarness.regionSelections[0].regionRequestId })
  assert.deepEqual(await regionStart, { ok: true, created: true })
  assert.equal(regionControl._recordMode, 'region')
  assert.equal(regionControl._recordInit.quality, 'ultra')
})

// P1-01 review: cancelling the workbench's region overlay must revoke the one-shot capture
// config, so the next quick-entry region selection cannot silently inherit "this recording only"
// global shortcut capture (the review reproduced the second control window with
// _recordCaptureConfig.demoKeystrokes === true).
test('P1-01 review: a cancelled workbench region selection never authorizes the quick entry', async () => {
  const harness = createProjectHarness()
  const startPromise = harness.controller.workbenchStart(null, {
    mode: 'region',
    config: { quality: 'ultra', demoKeystrokes: true }
  })
  await harness.tick()
  assert.equal(harness.regionSelections.length, 1)
  const requestId = harness.regionSelections[0].regionRequestId
  assert.equal(typeof requestId, 'string')
  assert.ok(requestId.length > 0, 'the workbench overlay is addressed by a capture request id')
  // The user cancels the selection overlay: no control window was created.
  harness.regionOverlays[0].emitClosed()
  assert.deepEqual(await startPromise, { ok: true, created: false })

  // Quick-entry region recording is a different entry: it carries no workbench config and no
  // workbench request id, so the pending slot must not be consumed by it.
  assert.deepEqual(await harness.domain.startRegionRecording(), { ok: true })
  assert.equal(harness.regionSelections.length, 2)
  assert.equal(harness.regionSelections[1].regionRequestId, undefined)
  const quickControl = await harness.domain.createRecordWindow({
    display: harness.display,
    selectionBounds: { x: 0, y: 0, width: 100, height: 100 },
    regionRequestId: ''
  })
  assert.equal(quickControl._recordCaptureConfig.demoKeystrokes, false, 'a cancelled opt-in must not authorize the quick entry')
  assert.equal(quickControl._recordInit.quality, 'standard', 'the cancelled workbench quality must not leak either (persisted default used)')
})

// P1-01 review: the workbench only receives a created receipt once the control window exists;
// a matching request consumes exactly its own config and the closed overlay cannot report it as
// cancelled afterwards.
test('P1-01 review: a created region take resolves the matching workbench request exactly once', async () => {
  const harness = createProjectHarness()
  const startPromise = harness.controller.workbenchStart(null, {
    mode: 'region',
    config: { quality: 'ultra', demoKeystrokes: true }
  })
  await harness.tick()
  const requestId = harness.regionSelections[0].regionRequestId
  const control = await harness.domain.createRecordWindow({
    display: harness.display,
    selectionBounds: { x: 10, y: 20, width: 200, height: 150 },
    regionRequestId: requestId
  })
  assert.deepEqual(await startPromise, { ok: true, created: true })
  assert.equal(control._recordCaptureConfig.demoKeystrokes, true)
  assert.equal(control._recordInit.quality, 'ultra')
  // The overlay closing after the take started is not a second (cancel) receipt.
  harness.regionOverlays[0].emitClosed()
  // Repeat entry only focuses the running bar and never reports a created take.
  assert.deepEqual(await harness.controller.workbenchStart(null, { mode: 'region', config: { demoKeystrokes: true } }), { ok: true, focused: true })
  assert.equal(harness.regionOverlays.length, 1, 'focusing the active take does not open another selection overlay')
})

// P1-01 review: a REPLACED overlay (a new capture supersedes the old one, which is what the
// capture domain does when another region selection starts) must revoke the old request and keep
// the replacement's own config intact.
test('P1-01 review: replacing the region overlay revokes the old request, not the new one', async () => {
  const harness = createProjectHarness()
  const firstStart = harness.controller.workbenchStart(null, { mode: 'region', config: { quality: 'ultra' } })
  await harness.tick()
  const firstRequestId = harness.regionSelections[0].regionRequestId
  const secondStart = harness.controller.workbenchStart(null, { mode: 'region', config: { quality: 'high' } })
  await harness.tick()
  assert.equal(harness.regionSelections.length, 2)
  const secondRequestId = harness.regionSelections[1].regionRequestId
  assert.notEqual(firstRequestId, secondRequestId)
  // The capture domain closes the previous overlay when a new capture window replaces it.
  harness.regionOverlays[0].emitClosed()
  assert.deepEqual(await firstStart, { ok: true, created: false }, 'the replaced request reports no take')
  // The replacement keeps its own one-shot config and consumes exactly that.
  const control = await harness.domain.createRecordWindow({
    display: harness.display,
    selectionBounds: { x: 0, y: 0, width: 80, height: 80 },
    regionRequestId: secondRequestId
  })
  assert.deepEqual(await secondStart, { ok: true, created: true })
  assert.equal(control._recordCaptureConfig.demoKeystrokes, false)
  assert.equal(control._recordInit.quality, 'high', 'the replacement keeps its own quality')
})

// P1-01 review: a pending workbench config can only be consumed by the overlay request that
// created it; an unrelated/quick overlay selecting a rectangle gets the persisted defaults.
// P1-01 re-review: a non-empty request id that is not live is FAIL-CLOSED. The old code fell back
// to the persisted preferences and still created a control window for the unrelated/stale id; the
// re-review requires no frame/control window and a cancelled receipt for the revoked request.
test('P1-01 review: a pending workbench config is only consumed by its own request id', async () => {
  const harness = createProjectHarness()
  const startPromise = harness.controller.workbenchStart(null, {
    mode: 'region',
    config: { demoKeystrokes: true }
  })
  await harness.tick()
  const requestId = harness.regionSelections[0].regionRequestId
  const windowsBefore = harness.windows.filter((win) => win.role === 'record-control' || win.role === 'record-frame').length
  const unrelated = await harness.domain.createRecordWindow({
    display: harness.display,
    selectionBounds: { x: 0, y: 0, width: 50, height: 50 },
    regionRequestId: 'unrelated-request'
  })
  assert.equal(unrelated, null, 'a different request id never consumes the slot and creates no window')
  assert.equal(
    harness.windows.filter((win) => win.role === 'record-control' || win.role === 'record-frame').length,
    windowsBefore,
    'an unrelated/forged request id creates zero recording windows'
  )
  harness.regionOverlays[0].emitClosed()
  assert.deepEqual(await startPromise, { ok: true, created: false })
  // The slot is gone: the bound request id can no longer authorize a later capture and must not
  // silently fall back to persisted preferences either.
  const stale = await harness.domain.createRecordWindow({
    display: harness.display,
    selectionBounds: { x: 0, y: 0, width: 50, height: 50 },
    regionRequestId: requestId
  })
  assert.equal(stale, null, 'a cancelled request id stays invalid and creates no window')
  assert.equal(
    harness.windows.filter((win) => win.role === 'record-control' || win.role === 'record-frame').length,
    windowsBefore,
    'a stale request id creates zero recording windows'
  )
})

// P1-01 re-review: the record domain enters getDesktopSource() after the workbench confirmed the
// rectangle. If the overlay is closed while that enumeration awaits, the old code still created the
// control window with the revoked request's one-shot config (global shortcut capture on, quality
// ultra). The request identity must be re-checked at the last await boundary: zero frame/control
// windows and a cancelled receipt.
test('P1-01 re-review: cancelling the overlay during desktop-source enumeration creates no window', async () => {
  let releaseSources = null
  let enumerationStarted = false
  const harness = createProjectHarness({
    deferScreenSources: () => {
      enumerationStarted = true
      return new Promise((resolve) => { releaseSources = resolve })
    }
  })
  const recordingWindowCount = () => harness.windows
    .filter((win) => win.role === 'record-control' || win.role === 'record-frame').length
  const startPromise = harness.controller.workbenchStart(null, {
    mode: 'region',
    config: { quality: 'ultra', demoKeystrokes: true, audioSystem: false, audioMicrophone: false }
  })
  await harness.tick()
  const requestId = harness.regionSelections[0].regionRequestId
  const createPromise = harness.domain.createRecordWindow({
    display: harness.display,
    selectionBounds: { x: 0, y: 0, width: 100, height: 100 },
    regionRequestId: requestId
  })
  await waitForCondition(() => enumerationStarted, 'the region creation must reach the desktop-source enumeration')
  assert.equal(recordingWindowCount(), 0, 'no recording window exists while the enumeration is pending')
  // The overlay closes (Esc / replaced capture) while getDesktopSource() is still awaiting.
  harness.regionOverlays[0].emitClosed()
  assert.deepEqual(await startPromise, { ok: true, created: false }, 'the workbench receipt is a cancellation')
  releaseSources()
  assert.equal(await createPromise, null, 'the revoked request creates no control window')
  assert.equal(recordingWindowCount(), 0, 'zero frame/control windows are created for the revoked request')
  assert.equal(harness.domain.isTaskActive(), false, 'no take is active afterwards')
})

// P1-01 re-review: the same asynchronous boundary when the overlay is REPLACED by another capture.
// A must create nothing and report a cancellation; the replacement B must consume exactly its own
// one-shot config (the opposite audio/quality/shortcut values prove no cross-request leak either way).
test('P1-01 re-review: replacing the overlay during enumeration aborts A and keeps B on its own config', async () => {
  let releaseA = null
  let aEnumerationStarted = false
  let screenCalls = 0
  const harness = createProjectHarness({
    deferScreenSources: () => {
      screenCalls += 1
      if (screenCalls > 1) return Promise.resolve()
      aEnumerationStarted = true
      return new Promise((resolve) => { releaseA = resolve })
    }
  })
  const recordingWindows = () => harness.windows.filter((win) => win.role === 'record-control' || win.role === 'record-frame')
  const firstStart = harness.controller.workbenchStart(null, {
    mode: 'region',
    config: { quality: 'ultra', demoKeystrokes: true, audioSystem: false, audioMicrophone: false }
  })
  await harness.tick()
  const firstId = harness.regionSelections[0].regionRequestId
  const firstCreate = harness.domain.createRecordWindow({
    display: harness.display,
    selectionBounds: { x: 0, y: 0, width: 100, height: 100 },
    regionRequestId: firstId
  })
  await waitForCondition(() => aEnumerationStarted, 'A must reach the desktop-source enumeration')
  // A second workbench region start opens a new overlay; the capture domain closes the old one.
  const secondStart = harness.controller.workbenchStart(null, {
    mode: 'region',
    config: { quality: 'high', demoKeystrokes: false, audioSystem: true, audioMicrophone: true }
  })
  await harness.tick()
  const secondId = harness.regionSelections[1].regionRequestId
  assert.notEqual(secondId, firstId)
  harness.regionOverlays[0].emitClosed()
  assert.deepEqual(await firstStart, { ok: true, created: false }, 'the replaced request reports cancellation')
  releaseA()
  assert.equal(await firstCreate, null, 'the replaced request creates no window')
  assert.equal(recordingWindows().length, 0, 'A created zero frame/control windows')
  // B confirms its own rectangle and keeps its own config; nothing of A (ultra / demoKeystrokes /
  // audio off) may leak into it, and nothing of B may leak back into A's refused take.
  const secondControl = await harness.domain.createRecordWindow({
    display: harness.display,
    selectionBounds: { x: 0, y: 0, width: 80, height: 80 },
    regionRequestId: secondId
  })
  assert.ok(secondControl, 'the replacement creates its control window')
  assert.deepEqual(await secondStart, { ok: true, created: true })
  assert.equal(recordingWindows().length, 2, 'exactly the replacement frame + control windows exist')
  assert.equal(secondControl._recordMode, 'region')
  assert.equal(secondControl._recordInit.quality, 'high')
  assert.equal(secondControl._recordCaptureConfig.demoKeystrokes, false)
  assert.deepEqual(secondControl._recordInit.audio, {
    system: true,
    microphone: true,
    microphoneDeviceId: '',
    systemGain: 1,
    microphoneGain: 1
  })
})

// P1-01 re-review: the overlay is still interactive while the control window loads (it is closed
// only after createRecordWindow returns). An Esc in that window must tear the half-created windows
// down before they are shown, not leave an orphaned control bar and a "created" receipt.
test('P1-01 re-review: cancelling while the control window loads tears it down and reports no take', async () => {
  let releaseLoad = null
  let loadStarted = false
  const harness = createProjectHarness({
    loadFile: (pagePath) => {
      if (!String(pagePath).endsWith('record.html')) return Promise.resolve()
      loadStarted = true
      return new Promise((resolve) => { releaseLoad = resolve })
    }
  })
  const startPromise = harness.controller.workbenchStart(null, { mode: 'region', config: { quality: 'ultra' } })
  await harness.tick()
  const requestId = harness.regionSelections[0].regionRequestId
  const createPromise = harness.domain.createRecordWindow({
    display: harness.display,
    selectionBounds: { x: 0, y: 0, width: 100, height: 100 },
    regionRequestId: requestId
  })
  await waitForCondition(() => loadStarted, 'the control window load must start')
  harness.regionOverlays[0].emitClosed()
  assert.deepEqual(await startPromise, { ok: true, created: false }, 'the workbench receipt stays a cancellation')
  releaseLoad()
  assert.equal(await createPromise, null, 'the cancelled load reports no created window')
  const controls = harness.windows.filter((win) => win.role === 'record-control')
  const frames = harness.windows.filter((win) => win.role === 'record-frame')
  assert.equal(controls.length, 1, 'the control window existed only long enough to be torn down')
  assert.equal(frames.length, 1)
  assert.equal(controls[0].destroyed, true)
  assert.equal(frames[0].destroyed, true)
  assert.equal(controls[0].shown, 0, 'the cancelled control window is never shown')
  assert.equal(frames[0].shown, 0, 'the cancelled frame window is never shown')
  assert.equal(harness.domain.isTaskActive(), false)
})

// P1-02 re-review: the overlay's request used to expire after five minutes: confirming a slow
// selection then started the take from the PERSISTED preferences, re-enabling the system audio and
// microphone the user had explicitly switched off and resetting quality/mode/shortcut. The request
// now stays bound to its full config until it is confirmed or revoked, so the values that start the
// take are the ones chosen in the workbench both before and after the old deadline.
test('P1-02 re-review: a selection confirmed after five minutes keeps this take audio/quality/mode/shortcut', async () => {
  for (const offsetMs of [0, 301000]) {
    const label = offsetMs === 0 ? 'immediately' : 'after 301 s (past the old TTL)'
    const harness = createProjectHarness()
    // The persisted "last take" values are the OPPOSITE of this take, so any fallback is visible.
    Object.assign(harness.settings.record, {
      audioSystem: true,
      audioMicrophone: true,
      quality: 'standard',
      lastMode: 'display'
    })
    const startPromise = harness.controller.workbenchStart(null, {
      mode: 'region',
      config: { quality: 'ultra', demoKeystrokes: true, audioSystem: false, audioMicrophone: false }
    })
    await harness.tick()
    const requestId = harness.regionSelections[0].regionRequestId
    const realNow = Date.now
    if (offsetMs) {
      const fixed = realNow() + offsetMs
      Date.now = () => fixed
    }
    let control
    try {
      control = await harness.domain.createRecordWindow({
        display: harness.display,
        selectionBounds: { x: 0, y: 0, width: 120, height: 80 },
        regionRequestId: requestId
      })
    } finally {
      Date.now = realNow
    }
    assert.ok(control, label)
    assert.deepEqual(await startPromise, { ok: true, created: true }, label)
    assert.equal(control._recordMode, 'region', `${label}: this take is still region mode`)
    assert.equal(control._recordInit.quality, 'ultra', `${label}: this take keeps ultra quality`)
    assert.equal(control._recordCaptureConfig.demoKeystrokes, true, `${label}: this take keeps the shortcut opt-in`)
    // The recorder receives the explicit "both audio lanes off" choice, never the persisted on/on.
    assert.deepEqual(control._recordInit.audio, {
      system: false,
      microphone: false,
      microphoneDeviceId: '',
      systemGain: 1,
      microphoneGain: 1
    }, `${label}: audio must stay off`)
    assert.equal(control._recordInit.audioSystem, false, label)
    assert.equal(control._recordInit.audioMicrophone, false, label)
  }
})

test('P1-01/P1-02 re-review: the source binds region configs to their request and has no TTL', () => {
  assert.doesNotMatch(recordDomainSource, /REGION_PENDING_TTL_MS/, 'there is no wall-clock expiry on the live request config')
  assert.doesNotMatch(recordDomainSource, /pendingRegionCapture\.at/, 'the slot no longer stores an expiry timestamp')
  assert.match(recordDomainSource, /function liveRegionCapture\(requestId\)/)
  assert.match(recordDomainSource, /function revokeRegionCapture\(requestId\)/)
  assert.match(recordDomainSource, /function createRecordWindowInternal\(options, requestedRegionId\)/)
  // The creation path re-checks the request in both async windows: before the first window and
  // before showing a window that finished loading.
  const checks = recordDomainSource.match(/liveRegionCapture\(requestedRegionId\)/g) || []
  assert.ok(checks.length >= 3, `expected the entry + two async-boundary checks (${checks.length})`)
})

// Waits for an asynchronous production step to reach a specific observable state. The record domain
// awaits several cleanup promises before the async boundary under test, so a single setTimeout(0)
// is not enough and a long fixed delay would slow the whole suite.
async function waitForCondition(check, message, attempts = 400) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(message)
}

test('the workbench records page: list/open/rename/delete/reveal stay path-free and role-safe', async () => {
  const harness = createProjectHarness()
  harness.projectService.projects.set('project-1', makeProject({ id: 'project-1', state: 'ready' }))
  const listed = await harness.controller.projectList(null, { offset: 0, limit: 10 })
  assert.equal(listed.items.length, 1)
  assert.equal(listed.items[0].id, 'project-1')
  assert.equal(listed.total, 1)

  const renamed = await harness.controller.projectRename(null, { projectId: 'project-1', name: '  Demo  ' })
  assert.equal(renamed.ok, true)
  assert.equal(renamed.project.name, '  Demo  ')

  // Reveal resolves the project id in the main process; the renderer never names a directory.
  const revealed = await harness.controller.projectReveal(null, { projectId: 'project-1' })
  assert.equal(revealed.ok, true)
  assert.match(harness.shellCalls.at(-1), /project-1/)

  // Capturing projects are busy; an open editor is a lease; a running export blocks deletion.
  harness.projectService.projects.set('project-busy', makeProject({ id: 'project-busy', state: 'capturing' }))
  assert.deepEqual(await harness.controller.projectDelete(null, { projectId: 'project-busy' }), { ok: false, code: 'busy' })
  assert.equal((await harness.controller.projectOpen(null, { projectId: 'project-busy' })).code, 'project-busy')

  const opened = await harness.controller.projectOpen(null, { projectId: 'project-1' })
  assert.deepEqual(opened, { ok: true })
  assert.deepEqual(await harness.controller.projectDelete(null, { projectId: 'project-1' }), { ok: false, code: 'busy' })

  const deleted = await harness.controller.projectDelete(null, { projectId: 'project-not-open' })
  assert.equal(deleted.ok, false, 'an unknown project is not silently reported as deleted')
  harness.projectService.projects.set('project-2', makeProject({ id: 'project-2', state: 'ready' }))
  assert.deepEqual(await harness.controller.projectDelete(null, { projectId: 'project-2' }), { ok: true })
  assert.equal(harness.projectService.projects.has('project-2'), false)
})

test('openEditor reuses the window, refuses a capturing project and recovers a recoverable one (contract §10)', async () => {
  const harness = createProjectHarness()
  harness.projectService.projects.set('project-1', makeProject({ id: 'project-1', state: 'ready' }))
  assert.deepEqual(await harness.domain.openEditor('project-1'), { ok: true })
  const first = harness.editorWindow()
  assert.equal(first._recordProjectId, 'project-1')
  assert.equal(first._recordEditorInit.project.id, 'project-1')
  assert.match(first._recordEditorInit.sourceUrl, /^file:\/\//, 'the editor receives a derived file URL, never a raw path')
  assert.equal(first._recordEditorInit.metadata.durationMs, 5000)
  assert.deepEqual(first._recordEditorInit.recovery, { state: 'ready', errorCode: '' })
  // Reuse, not a second window.
  assert.deepEqual(await harness.domain.openEditor('project-1'), { ok: true })
  assert.equal(harness.windows.filter((win) => win.role === 'record-editor').length, 1)
  assert.equal(first.focused > 0 || first.shown > 0, true)

  harness.projectService.projects.set('project-capturing', makeProject({ id: 'project-capturing', state: 'capturing' }))
  assert.deepEqual(await harness.domain.openEditor('project-capturing'), { ok: false, code: 'project-busy' })
  assert.deepEqual(await harness.domain.openEditor('missing'), { ok: false, code: 'not-found' })

  // Recoverable: the probe succeeds -> the project becomes ready before the editor opens.
  harness.projectService.projects.set('project-recoverable', makeProject({ id: 'project-recoverable', state: 'recoverable' }))
  assert.deepEqual(await harness.domain.openEditor('project-recoverable'), { ok: true })
  assert.equal(harness.projectService.calls.some(([name, id]) => name === 'markReady' && id === 'project-recoverable'), true)
  const recovered = harness.windows.filter((win) => win.role === 'record-editor').at(-1)
  assert.equal(recovered._recordEditorInit.recovery.state, 'ready')

  // Recoverable with a failing probe: still opens, read-only, with the reason.
  const failing = createProjectHarness({ recordingServiceOverrides: { probeAnswer: { ok: false, code: 'unreadable-media' } } })
  failing.projectService.projects.set('project-bad', makeProject({ id: 'project-bad', state: 'recoverable' }))
  assert.deepEqual(await failing.domain.openEditor('project-bad'), { ok: true })
  const readOnly = failing.windows.filter((win) => win.role === 'record-editor').at(-1)
  assert.equal(readOnly._recordEditorInit.recovery.state, 'recoverable')
  assert.equal(failing.projectService.calls.some(([name]) => name === 'markRecoverable'), true)
})

test('the editor sends its init on ready and handles window actions', async () => {
  const harness = createProjectHarness()
  harness.projectService.projects.set('project-1', makeProject({ id: 'project-1', state: 'ready' }))
  await harness.domain.openEditor('project-1')
  const editor = harness.editorWindow()
  harness.controller.editorReady(harness.eventFor(editor))
  const init = harness.sent.filter((entry) => entry.channel === 'record-editor:init').at(-1)
  assert.equal(init.payload.project.id, 'project-1')
  assert.equal(harness.controller.editorWindow(harness.eventFor(editor), { action: 'minimize' }), true)
  assert.equal(harness.controller.editorWindow(harness.eventFor(editor), { action: 'bogus' }), true)
  harness.controller.editorClose(harness.eventFor(editor))
  assert.equal(editor.destroyed, true)
  assert.equal(harness.domain.ownsEditorWindow(editor), false)
})

test('draft writes use compare-and-set and a conflict carries the current project (contract §9.3)', async () => {
  const harness = createProjectHarness()
  harness.projectService.projects.set('project-1', makeProject({ id: 'project-1', state: 'ready' }))
  await harness.domain.openEditor('project-1')
  const editor = harness.editorWindow()
  const saved = await harness.controller.editorSaveDraft(harness.eventFor(editor), {
    projectId: 'project-1',
    expectedRevision: 1,
    edit: { keepRanges: [{ id: 'keep-1', startMs: 100, endMs: 900 }], format: 'gif', gif: { edge: 1280, fps: 15 }, revision: 99, extra: 'dropped' }
  })
  assert.deepEqual(saved, { ok: true, revision: 2 })
  // The domain never lets a renderer rewrite `revision`/unknown fields into the manifest.
  const update = harness.projectService.calls.find(([name]) => name === 'updateDraft')
  assert.equal(update[2].edit.revision, undefined)
  assert.equal(update[2].edit.extra, undefined)
  assert.deepEqual(update[2].edit.keepRanges, [{ id: 'keep-1', startMs: 100, endMs: 900 }])

  const conflict = await harness.controller.editorSaveDraft(harness.eventFor(editor), { projectId: 'project-1', expectedRevision: 1, edit: {} })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.code, 'revision-conflict')
  assert.equal(conflict.revision, 2)
  assert.equal(conflict.project.id, 'project-1', 'the editor can reload in place')
})

test('editor export uses the project session, the save dialog and records the finished export', async () => {
  const harness = createProjectHarness()
  harness.projectService.projects.set('project-1', makeProject({ id: 'project-1', state: 'ready', name: 'Demo' }))
  await harness.domain.openEditor('project-1')
  const editor = harness.editorWindow()

  // A dismissed dialog creates no task.
  const cancelled = await harness.controller.editorExport(harness.eventFor(editor), {
    projectId: 'project-1',
    requestId: 'req-1',
    request: { format: 'mp4', range: { startMs: 0, endMs: 5000 } }
  })
  assert.deepEqual(cancelled, { status: 'cancelled' })
  assert.equal(harness.exportService.submitted.length, 0)

  harness.setDialogResult({ canceled: false, filePath: path.resolve('tmp', 'out.mp4') })
  const accepted = await harness.controller.editorExport(harness.eventFor(editor), {
    projectId: 'project-1',
    requestId: 'req-2',
    request: { format: 'mp4', range: { startMs: 0, endMs: 5000 } }
  })
  assert.equal(accepted.status, 'accepted')
  const submitted = harness.exportService.submitted.at(-1)
  assert.equal(submitted.sessionId, 'project-1', 'the export borrows the project session')
  assert.equal(submitted.request.format, 'mp4')
  assert.deepEqual(submitted.request.range, { startMs: 0, endMs: 5000 })
  assert.match(submitted.targetPath, /out\.mp4$/)
  assert.match(submitted.ownerId, /^web-contents:/)
  const progress = harness.sent.filter((entry) => entry.channel === 'record:export-progress')
  assert.equal(progress.at(-1).payload.state, 'succeeded')
  await harness.tick()
  const appended = harness.projectService.calls.find(([name]) => name === 'appendExport')
  assert.ok(appended, 'the finished export is recorded on the project')
  assert.equal(appended[1], 'project-1')
  assert.equal(appended[2].exportId, 'task-1')
  assert.equal(appended[2].fileName, 'out.mp4')
  assert.equal(appended[2].editRevision, 1)

  // A recoverable project has no verified duration, so it must not export. (The probe keeps
  // failing here, which is why the project stays recoverable after openEditor's retry.)
  const failing = createProjectHarness({ recordingServiceOverrides: { probeAnswer: { ok: false, code: 'unreadable-media' } } })
  failing.projectService.projects.set('project-bad', makeProject({ id: 'project-bad', state: 'recoverable' }))
  await failing.domain.openEditor('project-bad')
  const notReady = await failing.controller.editorExport(failing.eventFor(failing.editorWindow()), { projectId: 'project-bad', requestId: 'req-3', request: { format: 'mp4', range: { startMs: 0, endMs: 1000 } } })
  assert.deepEqual(notReady, { status: 'failed', code: 'not-ready' })
})

test('editor reload re-probes the source and rename/reveal/rerecord/back stay project-scoped', async () => {
  const harness = createProjectHarness()
  harness.projectService.projects.set('project-1', makeProject({ id: 'project-1', state: 'ready' }))
  await harness.domain.openEditor('project-1')
  const editor = harness.editorWindow()

  harness.projectService.projects.set('project-1', makeProject({ id: 'project-1', state: 'recoverable' }))
  const reloaded = await harness.controller.editorReload(harness.eventFor(editor), { projectId: 'project-1' })
  assert.equal(reloaded.ok, true)
  assert.equal(reloaded.project.id, 'project-1')
  assert.match(reloaded.sourceUrl, /^file:\/\//)
  assert.equal(harness.projectService.calls.some(([name]) => name === 'markReady'), true)

  const renamed = await harness.controller.editorRename(harness.eventFor(editor), { projectId: 'project-1', name: 'Take 2' })
  assert.equal(renamed.ok, true)
  assert.equal(renamed.project.name, 'Take 2')
  assert.equal((await harness.controller.editorReveal(harness.eventFor(editor), { projectId: 'project-1' })).ok, true)

  // A project that does not belong to this window is refused (per-window ownership).
  await assert.rejects(
    () => harness.controller.editorRename(harness.eventFor(editor), { projectId: 'project-other', name: 'x' }),
    /does not belong/
  )

  // Back closes the editor and returns to the workbench route.
  const backHarness = createProjectHarness()
  backHarness.projectService.projects.set('project-back', makeProject({ id: 'project-back', state: 'ready' }))
  await backHarness.domain.openEditor('project-back')
  const backEditor = backHarness.editorWindow()
  assert.deepEqual(backHarness.controller.editorBack(backHarness.eventFor(backEditor)), { ok: true })
  assert.equal(backEditor.destroyed, true, 'back closes the editor window')
  assert.deepEqual(backHarness.routes.at(-1), 'recording', 'the workbench route comes back in front')

  const rerecorded = await harness.controller.editorRerecord(harness.eventFor(editor), { projectId: 'project-1' })
  assert.deepEqual(rerecorded, { ok: true })
  assert.equal(editor.destroyed, true, 'the old editor closes')
  assert.equal(harness.windows.filter((win) => win.role === 'record-control').length, 1, 'a new capture starts with the same config')
  assert.equal(harness.projectService.calls.some(([name]) => name === 'deleteProject'), false, 'the old project is kept')
})

test('shutdown cancels exports first, flushes projects, then releases sessions (contract §10)', async () => {
  const order = []
  const harness = createProjectHarness({
    projectService: { ...createProjectServiceStub(), dispose: async () => { order.push('project') } },
    recordingService: { ...createRecordingServiceStub(), dispose: async () => { order.push('recording') } },
    exportService: { ...createExportServiceStub(), dispose: async () => { order.push('export') } }
  })
  await harness.domain.createRecordWindow({ mode: 'display' })
  await harness.domain.shutdown()
  assert.deepEqual(order, ['export', 'project', 'recording'])
  assert.equal(harness.controlWindow()?.destroyed, true)
})

test('the project service being unavailable degrades to codes instead of throwing', async () => {
  const harness = createProjectHarness()
  const { createRecordDomain } = require('../main/domains/record')
  const broken = createRecordDomain({
    app: { getPath: () => path.resolve('tmp') },
    desktopCapturer: { getSources: async () => [{ id: 'screen:1', display_id: '1' }] },
    path,
    screen: {
      getAllDisplays: () => [],
      getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }),
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      getDisplayNearestPoint: () => ({ id: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }),
      getDisplayMatching: () => ({ id: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } })
    },
    dialog: { showSaveDialog: async () => ({ canceled: true }) },
    BrowserWindow: { fromWebContents: () => null },
    rootDirectory: root,
    createLocalWindow: () => { throw new Error('not used') },
    getSettings: () => harness.settings,
    log: () => {},
    assertGameModeDisabled: () => {},
    assertManagedDataWritable: () => {},
    getRecordingService: () => harness.recordingService,
    peekRecordingService: () => harness.recordingService,
    managedRecordingWriters: { track: async (task) => (typeof task === 'function' ? task() : task), assertOpen: () => {} },
    makeCaptureName: () => 'Recording',
    VIDEO_CAPTURE_PREFIX: 'Recording',
    performanceMonitor: { record: () => {}, snapshot: () => {} },
    getRecordingProjectService: () => { throw new Error('missing persistence module') }
  })
  const controller = broken.createRecordingController()
  assert.equal((await controller.projectList(null, {})).code, 'project-service-unavailable')
  assert.equal((await controller.projectReveal(null, { projectId: 'p' })).code, 'project-service-unavailable')
  assert.equal((await controller.projectDelete(null, { projectId: 'p' })).code, 'project-service-unavailable')
  assert.equal((await controller.projectOpen(null, { projectId: 'p' })).code, 'not-found')
  assert.deepEqual((await controller.workbenchState()).recent, [])
})

test('createRecordingProjectRef constructs the service lazily and resets on demand', () => {
  const { createRecordingProjectRef } = require('../main/domains/record')
  const ref = createRecordingProjectRef({ root: path.resolve('recordings-root'), log: () => {} })
  assert.equal(ref.root, path.resolve('recordings-root'))
  assert.equal(ref.peek(), null, 'nothing is constructed until the first recording action')
  const service = ref.get()
  assert.equal(typeof service.createProject, 'function')
  assert.equal(ref.get(), service, 'the instance is reused')
  ref.reset()
  assert.equal(ref.peek(), null)
  assert.notEqual(ref.get(), service, 'reset rebuilds it (data-root migration)')
  assert.throws(() => createRecordingProjectRef({ root: '', log: () => {} }).get(), /data directory/)
})

// --------------------------------------------------------------------------------------------
// W2b fix round (task-7): p1's contract-review findings, asserted as behaviour.
// --------------------------------------------------------------------------------------------

test('D1: closing the editor detaches its project session and never deletes the project', async () => {
  const harness = createProjectHarness()
  harness.projectService.projects.set('project-1', makeProject({ id: 'project-1', state: 'ready' }))
  await harness.domain.openEditor('project-1')
  const editor = harness.editorWindow()
  assert.equal(harness.recordingService.sessions.has('project-1'), true, 'opening the editor attaches the project session')
  assert.equal(harness.recordingService.calls.some(([name]) => name === 'registerPersistedSession'), true)

  editor.close()
  assert.equal(harness.domain.ownsEditorWindow(editor), false)
  assert.equal(harness.recordingService.sessions.has('project-1'), false, 'closing releases the session handle')
  assert.equal(
    harness.recordingService.calls.some(([name, id]) => name === 'detachSession' && id === 'project-1'),
    true,
    'the release is a detach, not a directory delete'
  )
  // The project (its manifest and capture.webm) is untouched: only the editor lease went away.
  assert.equal(harness.projectService.calls.some(([name]) => name === 'deleteProject'), false)
  assert.equal(harness.projectService.projects.has('project-1'), true)

  // Records can be reopened afterwards; the session is re-attached for the new window and released
  // again on the back path.
  assert.deepEqual(await harness.domain.openEditor('project-1'), { ok: true })
  assert.equal(harness.recordingService.sessions.has('project-1'), true)
  const reopened = harness.editorWindow()
  assert.deepEqual(harness.controller.editorBack(harness.eventFor(reopened)), { ok: true })
  assert.equal(harness.recordingService.sessions.has('project-1'), false, 'editorBack releases the session too')
  assert.equal(harness.projectService.projects.has('project-1'), true)
})

test('D1: a live export lease defers the session release instead of detaching under ffmpeg', async () => {
  const harness = createProjectHarness()
  harness.projectService.projects.set('project-1', makeProject({ id: 'project-1', state: 'ready' }))
  await harness.domain.openEditor('project-1')
  const session = harness.recordingService.sessions.get('project-1')
  session.references = 1
  harness.editorWindow().close()
  assert.equal(
    harness.recordingService.calls.some(([name, id]) => name === 'detachSession' && id === 'project-1'),
    false,
    'a referenced session is never detached mid-export'
  )
  assert.equal(
    harness.recordingService.calls.some(([name, id]) => name === 'cleanupSession' && id === 'project-1'),
    true,
    'the release goes through cleanupSession, which defers removal to the last release'
  )
  assert.equal(session.pendingClose, true)
  assert.equal(harness.recordingService.sessions.has('project-1'), true, 'the table entry stays while the lease is out')

  // A QUEUED (not yet started) export must not be broken by detaching the handle it is about to
  // acquire: the entry stays until that task reaches a terminal state.
  const queued = createProjectHarness()
  queued.projectService.projects.set('project-1', makeProject({ id: 'project-1', state: 'ready' }))
  queued.exportService.tasks.push({ taskId: 'task-queued', sessionId: 'project-1', state: 'queued' })
  await queued.domain.openEditor('project-1')
  queued.editorWindow().close()
  assert.equal(queued.recordingService.sessions.has('project-1'), true, 'a queued export keeps its session handle')
  assert.equal(
    queued.recordingService.calls.some(([name, id]) => name === 'detachSession' && id === 'project-1'),
    false
  )
  // Once the task is gone the release returns to a plain detach (reopen + close proves the path).
  queued.exportService.tasks.splice(0, queued.exportService.tasks.length)
  await queued.domain.openEditor('project-1')
  queued.editorWindow().close()
  assert.equal(queued.recordingService.sessions.has('project-1'), false, 'with no task left the release returns to a detach')
})

test('D2: a chunk sequence gap resolves an ordering ACK instead of rejecting the invoke', async () => {
  const harness = createProjectHarness()
  const control = await harness.domain.createRecordWindow({ mode: 'display' })
  const session = await harness.controller.startSession(harness.eventFor(control))
  const first = await harness.controller.appendChunk(harness.eventFor(control), { sessionId: session.id, arrayBuffer: Buffer.from('aa'), sequence: 1 })
  assert.equal(first.code, undefined)
  assert.equal(first.lastChunkSequence, 1)

  // Skip 2 -> 3: an ordering failure the renderer must be able to localize, so it RESOLVES.
  const gap = await harness.controller.appendChunk(harness.eventFor(control), { sessionId: session.id, arrayBuffer: Buffer.from('bb'), sequence: 3 })
  assert.equal(gap.code, 'sequence-gap')
  assert.equal(gap.expected, 2)
  assert.equal(gap.received, 3)
  assert.equal(gap.lastChunkSequence, 1, 'the ACK carries the last ACCEPTED sequence so classifyChunkAck yields gap')
  assert.equal(gap.committedBytes, 2)
  assert.equal(harness.recordingService.sessions.get(session.id).bytesWritten, 2, 'the gapped chunk is not written')

  // Replaying an accepted sequence stays idempotent (still no error, same ACK).
  const replay = await harness.controller.appendChunk(harness.eventFor(control), { sessionId: session.id, arrayBuffer: Buffer.from('aa'), sequence: 1 })
  assert.equal(replay.code, undefined)
  assert.equal(replay.lastChunkSequence, 1)
})

test('D3: an invalid or missing chunk sequence is surfaced, never downgraded to a legacy append', async () => {
  const harness = createProjectHarness()
  const control = await harness.domain.createRecordWindow({ mode: 'display' })
  const session = await harness.controller.startSession(harness.eventFor(control))

  const invalid = await harness.controller.appendChunk(harness.eventFor(control), { sessionId: session.id, arrayBuffer: Buffer.from('aa'), sequence: 0 })
  assert.equal(invalid.code, 'invalid-sequence')
  assert.equal(invalid.received, 0)
  assert.equal(invalid.expected, 1)
  assert.equal(harness.recordingService.sessions.get(session.id).bytesWritten, 0, 'nothing was appended')

  const callsBefore = harness.recordingService.calls.filter(([name]) => name === 'appendChunk').length
  const missing = await harness.controller.appendChunk(harness.eventFor(control), { sessionId: session.id, arrayBuffer: Buffer.from('aa') })
  assert.equal(missing.code, 'invalid-sequence')
  assert.equal(missing.received, null)
  assert.equal(missing.sequence, null)
  assert.equal(
    harness.recordingService.calls.filter(([name]) => name === 'appendChunk').length,
    callsBefore,
    'a sequence-less chunk never reaches the service (it would disable gap detection)'
  )
})

test('R3: the region quick entry focuses an active capture instead of opening a discarded selection', async () => {
  const harness = createProjectHarness()
  const inactive = await harness.domain.startRegionRecording()
  assert.deepEqual(inactive, { ok: true })
  assert.equal(harness.regionSelections.length, 1, 'no capture yet: the selection overlay opens')

  const control = await harness.domain.createRecordWindow({ mode: 'display' })
  control.focused = 0
  const active = await harness.domain.startRegionRecording()
  assert.deepEqual(active, { ok: true, focused: true })
  assert.equal(harness.regionSelections.length, 1, 'a running capture must not open a selection whose rectangle would be discarded')
  assert.ok(control.focused > 0, 'the running control bar is brought forward')
})

test('R1: shutdown accepts a bounded timeout for the app-exit path and still orders a normal cleanup', async () => {
  const hanging = createProjectHarness({
    projectService: { ...createProjectServiceStub(), dispose: () => new Promise(() => {}) },
    recordingService: createRecordingServiceStub(),
    exportService: createExportServiceStub()
  })
  const startedAt = Date.now()
  const bounded = await hanging.domain.shutdown({ timeoutMs: 30 })
  assert.deepEqual(bounded, { ok: false, timedOut: true })
  assert.ok(Date.now() - startedAt < 2000, 'a wedged child cannot hang quit')

  const order = []
  const normal = createProjectHarness({
    projectService: { ...createProjectServiceStub(), dispose: async () => { order.push('project') } },
    recordingService: { ...createRecordingServiceStub(), dispose: async () => { order.push('recording') } },
    exportService: { ...createExportServiceStub(), dispose: async () => { order.push('export') } }
  })
  assert.deepEqual(await normal.domain.shutdown({ timeoutMs: 3000 }), { ok: true, timedOut: false })
  assert.deepEqual(order, ['export', 'project', 'recording'])
})

// --------------------------------------------------------------------------------------------
// R4 (docs/plans/2026-11-03-recording-r4-contracts.md §2): window recording, main-process half.
// A fake desktopCapturer backs these tests: the token registry, the window-mode control window,
// the display-media binding, the source-lost watch and the editor metadata are all driven through
// the domain's controller surface.
// --------------------------------------------------------------------------------------------

const { calculateRecordControlSize } = require('../record/recording-utils')

function windowSource(id, name, width, height, appName = '') {
  return { id, name, width, height, appName }
}

test('R4: the recordable-window list filters own/empty/tiny/duplicate windows and exposes tokens only', async () => {
  const harness = createProjectHarness({
    ownWindowTitles: ['Highlighter'],
    windowSources: [
      windowSource('window:101', 'Visual Studio Code', 1440, 900, 'Visual Studio Code'),
      windowSource('window:102', 'Highlighter', 1120, 760),
      windowSource('window:103', '', 800, 600),
      windowSource('window:104', 'Tiny panel', 100, 80),
      windowSource('window:101', 'Visual Studio Code (duplicate)', 1440, 900),
      windowSource('window:105', 'Unmeasurable window', 0, 0)
    ]
  })
  const answer = await harness.controller.workbenchWindows()
  assert.equal(answer.ok, true)
  assert.deepEqual(
    answer.windows.map((entry) => [entry.title, entry.width, entry.height]),
    [
      ['Visual Studio Code', 1440, 900],
      // A window whose size could not be measured is kept with 0x0 (contract §2.1: "measurement
      // failed" is not "too small"); the workbench shows its title only.
      ['Unmeasurable window', 0, 0]
    ]
  )
  for (const entry of answer.windows) {
    assert.deepEqual(Object.keys(entry).sort(), ['appName', 'height', 'title', 'token', 'width'])
    assert.match(entry.token, /^[0-9a-f-]{36}$/, 'the token is an opaque uuid')
  }
  assert.equal(answer.windows[0].appName, 'Visual Studio Code')
  // The desktopCapturer source id must never leave the main process.
  assert.doesNotMatch(JSON.stringify(answer), /window:10\d/, 'no source id in the payload')
  // The list measured window sources (the frozen WindowEntry carries sizes).
  assert.equal(harness.desktopCalls.at(-1).types.includes('window'), true)

  // The enumeration failing is a clean error code, not a crash.
  const failing = createProjectHarness({ windowEnumerationError: true })
  assert.deepEqual(await failing.controller.workbenchWindows(), { ok: false, code: 'window-enumeration-failed' })
})

test('R4: window tokens are single-use, expire and are superseded by a refresh (contract §2.1)', async () => {
  const harness = createProjectHarness({
    windowSources: [windowSource('window:201', 'Target window', 1280, 720)],
    windowTokenTtlMs: 40
  })
  const listed = await harness.controller.workbenchWindows()
  const token = listed.windows[0].token

  // A token that never existed is unavailable.
  assert.deepEqual(
    await harness.controller.workbenchStart(null, { mode: 'window', windowToken: 'not-a-token' }),
    { ok: false, code: 'window-unavailable' }
  )
  // Missing token is its own frozen code.
  assert.deepEqual(
    await harness.controller.workbenchStart(null, { mode: 'window' }),
    { ok: false, code: 'window-required' }
  )

  // Successful start consumes the token.
  assert.deepEqual(await harness.controller.workbenchStart(null, { mode: 'window', windowToken: token }), { ok: true })
  const control = harness.controlWindow()
  assert.ok(control)
  assert.equal(harness.controlWindow()._recordMode, 'window')
  assert.deepEqual(
    await harness.controller.workbenchStart(null, { mode: 'window', windowToken: token }),
    { ok: true, focused: true },
    'the repeat entry focuses the running capture before token validation'
  )

  // Expiry: a fresh list, wait past the TTL, then start.
  const expiring = createProjectHarness({
    windowSources: [windowSource('window:202', 'Expiring window', 1280, 720)],
    windowTokenTtlMs: 20
  })
  const expiringToken = (await expiring.controller.workbenchWindows()).windows[0].token
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.deepEqual(
    await expiring.controller.workbenchStart(null, { mode: 'window', windowToken: expiringToken }),
    { ok: false, code: 'window-unavailable' }
  )
  assert.equal(expiring.controlWindow(), null, 'a failed token never creates a recording window')

  // A refresh supersedes the previous list's unused tokens.
  const refreshed = createProjectHarness({ windowSources: [windowSource('window:203', 'Refresh target', 1280, 720)] })
  const firstToken = (await refreshed.controller.workbenchWindows()).windows[0].token
  await refreshed.controller.workbenchWindows()
  assert.deepEqual(
    await refreshed.controller.workbenchStart(null, { mode: 'window', windowToken: firstToken }),
    { ok: false, code: 'window-unavailable' },
    'refreshing the list invalidates the superseded tokens'
  )
})

test('R4: start-time window validation surfaces window-unavailable and window-too-small', async () => {
  const harness = createProjectHarness({ windowSources: [windowSource('window:301', 'Big window', 1600, 900)] })
  const token = (await harness.controller.workbenchWindows()).windows[0].token
  // The window disappeared between listing and starting.
  harness.windowSources.splice(0, harness.windowSources.length)
  assert.deepEqual(
    await harness.controller.workbenchStart(null, { mode: 'window', windowToken: token }),
    { ok: false, code: 'window-unavailable' }
  )
  assert.equal(harness.controlWindow(), null)

  // The window shrank below the frozen minimum between listing and starting.
  const shrinking = createProjectHarness({ windowSources: [windowSource('window:302', 'Shrinking window', 1600, 900)] })
  const shrinkToken = (await shrinking.controller.workbenchWindows()).windows[0].token
  shrinking.windowSources[0].width = 90
  shrinking.windowSources[0].height = 70
  assert.deepEqual(
    await shrinking.controller.workbenchStart(null, { mode: 'window', windowToken: shrinkToken }),
    { ok: false, code: 'window-too-small' }
  )
  assert.equal(shrinking.controlWindow(), null)
})

test('R4: window mode creates a frame-less bottom-centred control bar with the frozen init fields', async () => {
  const harness = createProjectHarness({
    windowSources: [windowSource('window:401', 'Meeting notes', 1600, 900, 'Notepad')],
    ownWindowTitles: ['Highlighter']
  })
  const token = (await harness.controller.workbenchWindows()).windows[0].token
  const started = await harness.controller.workbenchStart(null, {
    mode: 'window',
    windowToken: token,
    config: { frameRate: 30, quality: 'high', countdown: 0, audioSystem: true, audioMicrophone: false }
  })
  assert.deepEqual(started, { ok: true })

  // Window mode has NO annotation frame window (contract §2.2).
  assert.equal(harness.windows.filter((win) => win.role === 'record-frame').length, 0)
  const control = harness.controlWindow()
  assert.ok(control)
  const init = control._recordInit
  assert.equal(init.mode, 'window')
  assert.equal(init.annotation, false)
  assert.deepEqual(init.window, { title: 'Meeting notes', pixelSize: { width: 1600, height: 900 } })
  assert.equal(init.frameRate, 30)
  assert.equal(init.quality, 'high')
  assert.equal(init.countdownSeconds, 0)
  assert.equal(init.sourceId, '', 'a window source id must never reach the renderer')
  assert.deepEqual(init.selectionBounds, { x: 0, y: 0, width: 800, height: 600 }, 'the control-bar display work area')
  assert.equal(init.display.id, '1')
  // captureConfig target: window mode with the window title as display name (contract §2.2).
  assert.equal(control._recordCaptureConfig.target.mode, 'window')
  assert.equal(control._recordCaptureConfig.target.displayName, 'Meeting notes')
  assert.deepEqual(control._recordCaptureConfig.target.pixelSize, { width: 1600, height: 900 })

  // Control bar: bottom-centre of the work area with a 12px margin.
  const expectedSize = calculateRecordControlSize({ x: 0, y: 0, width: 800, height: 600 })
  assert.equal(control.options.width, expectedSize.width)
  assert.equal(control.options.height, expectedSize.height)
  assert.equal(control.options.x, Math.round((800 - expectedSize.width) / 2))
  assert.equal(control.options.y, 600 - expectedSize.height - 12)
})

test('R4: the display-media handler serves the bound window source and keeps the frame check', async () => {
  const harness = createProjectHarness({ windowSources: [windowSource('window:501', 'Bound window', 1280, 720)] })
  const token = (await harness.controller.workbenchWindows()).windows[0].token
  await harness.controller.workbenchStart(null, { mode: 'window', windowToken: token })
  const control = harness.controlWindow()
  assert.equal(typeof control.displayMediaHandler, 'function')

  const ownFrame = await new Promise((resolve) => {
    control.displayMediaHandler({
      frame: control.webContents.mainFrame,
      videoRequested: true,
      audioRequested: false
    }, resolve)
  })
  assert.equal(ownFrame.video.id, 'window:501', 'the handler binds the selected window source')
  assert.equal('audio' in ownFrame, false, 'no audio track when the renderer did not ask for one')

  const withAudio = await new Promise((resolve) => {
    control.displayMediaHandler({
      frame: control.webContents.mainFrame,
      videoRequested: true,
      audioRequested: true
    }, resolve)
  })
  assert.equal(withAudio.video.id, 'window:501')
  assert.equal(withAudio.audio, process.platform === 'win32' ? 'loopback' : undefined)

  const foreignFrame = await new Promise((resolve) => {
    control.displayMediaHandler({ frame: { id: 'some-other-frame' }, videoRequested: true }, resolve)
  })
  assert.deepEqual(foreignFrame, {}, 'another frame must not receive the window source')

  const noVideo = await new Promise((resolve) => {
    control.displayMediaHandler({ frame: control.webContents.mainFrame, videoRequested: false, audioRequested: true }, resolve)
  })
  assert.deepEqual(noVideo, {})

  // Window mode never falls back to enumerating screens for the handler.
  const windowCalls = harness.desktopCalls.filter((call) => call.types.includes('screen'))
  assert.equal(windowCalls.length, 0, 'window mode does not enumerate desktop sources')
})

test('R4: the source-lost watch pushes once when the bound window disappears and then stops', async () => {
  const harness = createProjectHarness({
    windowSources: [windowSource('window:601', 'Closing window', 1280, 720)],
    windowSourcePollMs: 15
  })
  const token = (await harness.controller.workbenchWindows()).windows[0].token
  await harness.controller.workbenchStart(null, { mode: 'window', windowToken: token })
  const control = harness.controlWindow()

  // Alive: no push.
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(harness.sent.filter((entry) => entry.channel === 'record:source-lost').length, 0)

  // The target window closes.
  harness.windowSources.splice(0, harness.windowSources.length)
  await new Promise((resolve) => setTimeout(resolve, 80))
  const lost = harness.sent.filter((entry) => entry.channel === 'record:source-lost')
  assert.equal(lost.length, 1, 'exactly one source-lost push')
  assert.deepEqual(lost[0].payload, { reason: 'closed' })
  assert.equal(lost[0].window, control, 'pushed to the window-mode control bar')

  // The watch stopped: no further enumerations and no repeated push.
  const callsAfterPush = harness.desktopCalls.length
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(harness.sent.filter((entry) => entry.channel === 'record:source-lost').length, 1)
  assert.equal(harness.desktopCalls.length, callsAfterPush, 'the watch stops after reporting the loss')
})

test('R4: closing the window-mode control bar clears the source watch (no leaks)', async () => {
  const harness = createProjectHarness({
    windowSources: [windowSource('window:701', 'Watched window', 1280, 720)],
    windowSourcePollMs: 15
  })
  const token = (await harness.controller.workbenchWindows()).windows[0].token
  await harness.controller.workbenchStart(null, { mode: 'window', windowToken: token })
  const control = harness.controlWindow()
  await new Promise((resolve) => setTimeout(resolve, 40))
  control.close()
  assert.equal(control._recordSourceWatch, null, 'the control window owns no live watch')
  const callsAfterClose = harness.desktopCalls.length
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(harness.desktopCalls.length, callsAfterClose, 'a closed control bar never polls again')
})

test('R4: a window-mode take seals as a window project and hands the editor the probed frame rate', async () => {
  const harness = createProjectHarness({ windowSources: [windowSource('window:801', 'Presented window', 1600, 900)] })
  const token = (await harness.controller.workbenchWindows()).windows[0].token
  await harness.controller.workbenchStart(null, { mode: 'window', windowToken: token })
  const control = harness.controlWindow()
  const session = await harness.controller.startSession(harness.eventFor(control))
  await harness.controller.appendChunk(harness.eventFor(control), {
    sessionId: session.id,
    arrayBuffer: Buffer.from('frame'),
    sequence: 1
  })
  const finished = await harness.controller.finishSession(harness.eventFor(control), { sessionId: session.id })
  assert.equal(finished.ok, true)
  assert.equal(finished.projectId, 'project-1')

  // The project records the window as its capture target (contract §2.2).
  const createCall = harness.projectService.calls.find(([name]) => name === 'createProject')
  assert.equal(createCall[1].mode, 'window')
  assert.equal(createCall[1].captureConfig.target.mode, 'window')
  assert.equal(createCall[1].captureConfig.target.displayName, 'Presented window')

  // The editor receives the probed frame rate so it can offer fps options (R4 §6).
  const editor = harness.editorWindow()
  assert.ok(editor)
  assert.equal(editor._recordEditorInit.metadata.video.frameRate, 30)
  assert.equal(editor._recordEditorInit.metadata.video.width, 800)
  assert.equal(editor._recordEditorInit.metadata.audio.codec, 'opus')
  assert.equal(editor._recordEditorInit.project.mode, 'window')
})

test('R4 (U03): after a restart the editor metadata falls back to the persisted capture frame rate', async () => {
  const harness = createProjectHarness()
  harness.projectService.projects.set('project-restart', makeProject({ id: 'project-restart', state: 'ready' }))
  assert.deepEqual(await harness.domain.openEditor('project-restart'), { ok: true })
  const editor = harness.editorWindow()
  // U03 (review section 4.3.2): editorInitPayload used to read only the in-memory probe map, so
  // a project opened after an app restart reported 0 fps and the editor could not offer 30/60.
  assert.equal(editor._recordEditorInit.metadata.video.frameRate, 30, 'captureConfig.frameRate is the durable fallback')
  assert.equal(editor._recordEditorInit.metadata.video.width, 800)
  assert.equal(editor._recordEditorInit.metadata.audio.codec, 'opus', 'the codec survives in the manifest')
})

// --------------------------------------------------------------------------------------------
// W6b (R4 §4.1/§4.4/§5): the editor export request must reach the new export pipeline intact.
// --------------------------------------------------------------------------------------------

test('R4: editorExport forwards webm + segments + video and maps the save dialog to .webm', async () => {
  const harness = createProjectHarness()
  harness.projectService.projects.set('project-1', makeProject({ id: 'project-1', state: 'ready', name: 'Demo' }))
  await harness.domain.openEditor('project-1')
  const editor = harness.editorWindow()
  harness.setDialogResult({ canceled: false, filePath: path.resolve('tmp', 'demo.webm') })

  const segments = [
    { startMs: 0, endMs: 1000 },
    { startMs: 2000, endMs: 3000 }
  ]
  const video = { longEdge: 1080, quality: 'high', fps: 30 }
  const answer = await harness.controller.editorExport(harness.eventFor(editor), {
    projectId: 'project-1',
    requestId: 'req-webm',
    request: { format: 'webm', segments, video }
  })
  assert.equal(answer.status, 'accepted')

  // The request reaches the service with the R4 keys intact (nothing dropped, nothing invented).
  const submitted = harness.exportService.submitted.at(-1)
  assert.deepEqual(submitted.request, { format: 'webm', segments, video })
  // The main process freezes the target; the save dialog suggested a .webm name/filter.
  assert.match(submitted.targetPath, /demo\.webm$/)
  const dialog = harness.saveDialogs.at(-1)
  assert.match(dialog.defaultPath, /\.webm$/)
  assert.deepEqual(dialog.filters, [{ name: 'WebM 视频', extensions: ['webm'] }])
  assert.match(dialog.title, /WebM/)

  // The finished export is recorded on the project with the webm format.
  await harness.tick()
  const appended = harness.projectService.calls.find(([name]) => name === 'appendExport')
  assert.ok(appended)
  assert.equal(appended[2].format, 'webm')
})

test('R4: editorExport keeps the legacy range path and forwards multi-segment mp4 requests', async () => {
  const harness = createProjectHarness()
  harness.projectService.projects.set('project-1', makeProject({ id: 'project-1', state: 'ready', name: 'Demo' }))
  await harness.domain.openEditor('project-1')
  const editor = harness.editorWindow()
  harness.setDialogResult({ canceled: false, filePath: path.resolve('tmp', 'demo.mp4') })

  // Old editor callers: `range` only, no segments/video.
  const legacy = await harness.controller.editorExport(harness.eventFor(editor), {
    projectId: 'project-1',
    requestId: 'req-legacy',
    request: { format: 'mp4', range: { startMs: 0, endMs: 5000 } }
  })
  assert.equal(legacy.status, 'accepted')
  assert.deepEqual(harness.exportService.submitted.at(-1).request, { format: 'mp4', range: { startMs: 0, endMs: 5000 } })

  // R4 multi-segment + video options.
  const segments = [{ startMs: 0, endMs: 1200 }, { startMs: 1800, endMs: 4000 }]
  const video = { longEdge: 720, quality: 'standard', fps: 'source' }
  const multi = await harness.controller.editorExport(harness.eventFor(editor), {
    projectId: 'project-1',
    requestId: 'req-multi',
    request: { format: 'mp4', segments, video }
  })
  assert.equal(multi.status, 'accepted')
  assert.deepEqual(harness.exportService.submitted.at(-1).request, { format: 'mp4', segments, video })
})

test('R4: editorExport rejects an unknown format before any dialog or task', async () => {
  const harness = createProjectHarness()
  harness.projectService.projects.set('project-1', makeProject({ id: 'project-1', state: 'ready' }))
  await harness.domain.openEditor('project-1')
  const editor = harness.editorWindow()
  const answer = await harness.controller.editorExport(harness.eventFor(editor), {
    projectId: 'project-1',
    requestId: 'req-mov',
    request: { format: 'mov', range: { startMs: 0, endMs: 1000 } }
  })
  assert.deepEqual(answer, { status: 'failed', code: 'unsupported-format' })
  assert.equal(harness.saveDialogs.length, 0, 'no save dialog for an unsupported format')
  assert.equal(harness.exportService.submitted.length, 0)
})

// --------------------------------------------------------------------------------------------
// R5 (docs/plans/2026-11-03-recording-r5-contracts.md §2): event track capture, main-process half.
// The pointer-track-service unit tests cover the host lifecycle; these tests cover the domain:
// gating, wall-clock -> media-time mapping (pause exclusion), coordinate normalization, atomic
// write, discard paths and the editor IPC.
// --------------------------------------------------------------------------------------------

function finishTimingPayload(mediaStartedAtWall, pausedIntervals = []) {
  return { mediaStartedAtWall, pausedIntervals }
}

test('R5: demoEnhance + display mode starts the pointer track and writes events.json on finish', async () => {
  const harness = createProjectHarness({
    pointerResults: {
      sampledAtHz: 20,
      pointer: [
        { x: 400, y: 300, at: 1_001_000 },
        { x: 410, y: 310, at: 1_001_050 }
      ],
      clicks: [{ x: 410, y: 310, button: 0, at: 1_001_100 }],
      truncated: false
    }
  })
  const control = await harness.domain.createRecordWindow({
    mode: 'display',
    capture: { frameRate: 30, demoEnhance: true }
  })
  assert.equal(control._recordCaptureConfig.demoEnhance, true, 'the session-only switch is stored on the window config')
  const session = await harness.controller.startSession(harness.eventFor(control))
  assert.deepEqual(harness.pointerCalls, ['start'], 'collection starts with the capture session')

  const finished = await harness.controller.finishSession(
    harness.eventFor(control),
    { sessionId: session.id, ...finishTimingPayload(1_000_000, []) }
  )
  assert.equal(finished.ok, true)
  assert.deepEqual(harness.pointerCalls, ['start', 'stop'])

  const write = harness.projectService.calls.find(([name]) => name === 'writeEventTrack')
  assert.ok(write, 'the track is persisted after the probe gives the media duration')
  assert.equal(write[1], 'project-1')
  const track = write[2]
  assert.equal(track.schemaVersion, 1)
  assert.equal(track.durationMs, 5000, 'duration comes from the probe, not the renderer clock')
  assert.equal(track.sampledAtHz, 20)
  assert.deepEqual(track.pointer, [
    { tMs: 1000, x: 0.5, y: 0.5 },
    { tMs: 1050, x: 0.513, y: 0.517 }
  ])
  assert.deepEqual(track.clicks, [{ tMs: 1100, x: 0.513, y: 0.517, button: 0 }])
  assert.equal(track.truncated, false)

  // The editor can read the same track through the owner-checked IPC.
  const editor = harness.editorWindow()
  assert.ok(editor)
  const answer = await harness.controller.editorEvents(harness.eventFor(editor), { projectId: 'project-1' })
  assert.equal(answer.ok, true)
  assert.deepEqual(answer.track, track)
})

test('R5: no event track without demoEnhance or in window mode', async () => {
  // Default off.
  const off = createProjectHarness()
  const offControl = await off.domain.createRecordWindow({ mode: 'display' })
  const offSession = await off.controller.startSession(off.eventFor(offControl))
  await off.controller.finishSession(off.eventFor(offControl), { sessionId: offSession.id, ...finishTimingPayload(Date.now()) })
  assert.deepEqual(off.pointerCalls, [], 'no hook process when the switch is off')
  assert.equal(off.projectService.calls.some(([name]) => name === 'writeEventTrack'), false)

  // Window mode never collects (contract §2.2/§7.1): window sources have no stable screen bounds.
  const windowHarness = createProjectHarness({ windowSources: [windowSource('window:901', 'Target', 1280, 720)] })
  const token = (await windowHarness.controller.workbenchWindows()).windows[0].token
  await windowHarness.controller.workbenchStart(null, {
    mode: 'window',
    windowToken: token,
    config: { demoEnhance: true }
  })
  const windowControl = windowHarness.controlWindow()
  assert.equal(windowControl._recordCaptureConfig.demoEnhance, true, 'the switch reaches the config even for window mode')
  const windowSession = await windowHarness.controller.startSession(windowHarness.eventFor(windowControl))
  await windowHarness.controller.finishSession(windowHarness.eventFor(windowControl), { sessionId: windowSession.id, ...finishTimingPayload(Date.now()) })
  assert.deepEqual(windowHarness.pointerCalls, [], 'window recordings never start the pointer track')
  assert.equal(windowHarness.projectService.calls.some(([name]) => name === 'writeEventTrack'), false)
})

test('R5: wall clock maps to media time and paused intervals are excluded', async () => {
  const base = 2_000_000
  const harness = createProjectHarness({
    pointerResults: {
      sampledAtHz: 20,
      pointer: [
        { x: 400, y: 300, at: base + 1000 },
        // During the pause: media time is frozen at the pause start.
        { x: 410, y: 310, at: base + 3000 },
        { x: 420, y: 320, at: base + 5000 },
        { x: 430, y: 330, at: base - 500 },
        { x: 440, y: 340, at: base + 9000 },
        { x: 500, y: 400, at: base + 5050 }
      ],
      clicks: [
        { x: 400, y: 300, button: 0, at: base + 1500 },
        { x: 400, y: 300, button: 5, at: base + 1600 }
      ],
      truncated: false
    }
  })
  const control = await harness.domain.createRecordWindow({ mode: 'display', capture: { demoEnhance: true } })
  const session = await harness.controller.startSession(harness.eventFor(control))
  await harness.controller.finishSession(harness.eventFor(control), {
    sessionId: session.id,
    ...finishTimingPayload(base, [{ startWall: base + 2000, endWall: base + 4000 }])
  })
  const track = harness.projectService.calls.find(([name]) => name === 'writeEventTrack')[2]
  // base-500 is before the media start -> dropped; base+9000 maps to 7000ms > probed 5000 -> dropped.
  assert.deepEqual(track.pointer.map((entry) => entry.tMs), [1000, 2000, 3000, 3050])
  assert.deepEqual(track.pointer[1], { tMs: 2000, x: 0.513, y: 0.517 }, 'the paused-time event freezes at the pause start')
  assert.deepEqual(track.clicks, [{ tMs: 1500, x: 0.5, y: 0.5, button: 0 }], 'button 5 is not a legal click button')
})

test('R5: pointer coordinates normalize to the captured content region and outside points drop', async () => {
  const base = 3_000_000
  const harness = createProjectHarness({
    pointerResults: {
      sampledAtHz: 20,
      pointer: [
        { x: 100, y: 50, at: base + 100 },   // display bounds 0,0,800x600
        { x: 100, y: 50, at: base + 150 },   // consecutive duplicate coordinate -> deduped
        { x: 800, y: 600, at: base + 200 },  // exact bottom-right edge clamps to 1,1
        { x: 900, y: 300, at: base + 300 },  // outside the content region -> dropped
        { x: 790, y: 590, at: base + 500 }
      ],
      clicks: [],
      truncated: false
    }
  })
  const control = await harness.domain.createRecordWindow({ mode: 'display', capture: { demoEnhance: true } })
  const session = await harness.controller.startSession(harness.eventFor(control))
  await harness.controller.finishSession(harness.eventFor(control), { sessionId: session.id, ...finishTimingPayload(base) })
  const track = harness.projectService.calls.find(([name]) => name === 'writeEventTrack')[2]
  assert.deepEqual(track.pointer, [
    { tMs: 100, x: 0.125, y: 0.083 },
    { tMs: 200, x: 1, y: 1 },
    { tMs: 500, x: 0.988, y: 0.983 }
  ])
})

test('R5: region recordings normalize against the selection rectangle', async () => {
  const base = 4_000_000
  const harness = createProjectHarness({
    pointerResults: {
      sampledAtHz: 20,
      pointer: [
        { x: 300, y: 200, at: base + 100 },
        { x: 50, y: 50, at: base + 200 }
      ],
      clicks: [],
      truncated: false
    }
  })
  const control = await harness.domain.createRecordWindow({
    mode: 'region',
    display: harness.display,
    selectionBounds: { x: 100, y: 50, width: 400, height: 300 },
    capture: { demoEnhance: true }
  })
  const session = await harness.controller.startSession(harness.eventFor(control))
  await harness.controller.finishSession(harness.eventFor(control), { sessionId: session.id, ...finishTimingPayload(base) })
  const track = harness.projectService.calls.find(([name]) => name === 'writeEventTrack')[2]
  assert.deepEqual(track.pointer, [{ tMs: 100, x: 0.5, y: 0.5 }], 'outside-selection points are dropped')
})

test('R5: without screenToDipPoint the scaleFactor fallback converts physical pixels', async () => {
  const base = 5_000_000
  const harness = createProjectHarness({
    screenToDipPoint: null,
    displayScaleFactor: 2,
    pointerResults: {
      sampledAtHz: 20,
      pointer: [{ x: 800, y: 600, at: base + 100 }],
      clicks: [],
      truncated: false
    }
  })
  const control = await harness.domain.createRecordWindow({ mode: 'display', capture: { demoEnhance: true } })
  const session = await harness.controller.startSession(harness.eventFor(control))
  await harness.controller.finishSession(harness.eventFor(control), { sessionId: session.id, ...finishTimingPayload(base) })
  const track = harness.projectService.calls.find(([name]) => name === 'writeEventTrack')[2]
  assert.deepEqual(track.pointer, [{ tMs: 100, x: 0.5, y: 0.5 }], 'physical 800x600 at 200% maps to DIP 400x300')
})

test('R5: abandon/close stops collection; a write failure never fails the recording', async () => {
  // Cancel discards without writing.
  const cancelling = createProjectHarness()
  const cancelControl = await cancelling.domain.createRecordWindow({ mode: 'display', capture: { demoEnhance: true } })
  const cancelSession = await cancelling.controller.startSession(cancelling.eventFor(cancelControl))
  await cancelling.controller.cancelSession(cancelling.eventFor(cancelControl), { sessionId: cancelSession.id })
  assert.deepEqual(cancelling.pointerCalls, ['start', 'stop'])
  assert.equal(cancelling.projectService.calls.some(([name]) => name === 'writeEventTrack'), false)

  // Closing the control bar stops the host too.
  const closing = createProjectHarness()
  const closeControl = await closing.domain.createRecordWindow({ mode: 'display', capture: { demoEnhance: true } })
  await closing.controller.startSession(closing.eventFor(closeControl))
  closeControl.close()
  await closing.tick()
  assert.ok(closing.pointerCalls.includes('stop'), 'a closed bar releases the hook process')

  // A failing events.json write is logged only: the take finishes and the editor opens.
  const failing = createProjectHarness({
    projectService: {
      ...createProjectServiceStub(),
      writeEventTrack: async () => { throw new Error('disk full') }
    }
  })
  const failControl = await failing.domain.createRecordWindow({ mode: 'display', capture: { demoEnhance: true } })
  const failSession = await failing.controller.startSession(failing.eventFor(failControl))
  const finished = await failing.controller.finishSession(failing.eventFor(failControl), { sessionId: failSession.id, ...finishTimingPayload(Date.now()) })
  assert.equal(finished.ok, true)
  assert.ok(failing.editorWindow(), 'the editor still opens after a track write failure')
})

test('R5: record-editor:events is owner-checked and degrades to track null / not-found', async () => {
  const harness = createProjectHarness()
  harness.projectService.projects.set('project-1', makeProject({ id: 'project-1', state: 'ready' }))
  await harness.domain.openEditor('project-1')
  const editor = harness.editorWindow()

  // No events.json for this project -> null, not an error (manual zoom only).
  assert.deepEqual(await harness.controller.editorEvents(harness.eventFor(editor), { projectId: 'project-1' }), { ok: true, track: null })

  // A stored track is returned as data only.
  const track = {
    schemaVersion: 1,
    durationMs: 5000,
    sampledAtHz: 20,
    pointer: [{ tMs: 100, x: 0.5, y: 0.5 }],
    clicks: [{ tMs: 200, x: 0.5, y: 0.5, button: 0 }],
    truncated: false
  }
  await harness.projectService.writeEventTrack('project-1', track)
  const answer = await harness.controller.editorEvents(harness.eventFor(editor), { projectId: 'project-1' })
  assert.equal(answer.ok, true)
  assert.deepEqual(answer.track, track)
  assert.doesNotMatch(JSON.stringify(answer), /recordings[\\/]/, 'no path in the answer')

  // A project this editor window does not own is refused before any read.
  await assert.rejects(
    () => harness.controller.editorEvents(harness.eventFor(editor), { projectId: 'project-other' }),
    /does not belong/
  )

  // A deleted manifest under an open editor answers the frozen code.
  harness.projectService.projects.delete('project-1')
  assert.deepEqual(await harness.controller.editorEvents(harness.eventFor(editor), { projectId: 'project-1' }), { ok: false, code: 'not-found' })

  // An older persistence service without a reader degrades to track null.
  const legacy = createProjectHarness({
    projectService: {
      ...createProjectServiceStub(),
      readEventTrack: undefined
    }
  })
  legacy.projectService.projects.set('project-2', makeProject({ id: 'project-2', state: 'ready' }))
  await legacy.domain.openEditor('project-2')
  assert.deepEqual(
    await legacy.controller.editorEvents(legacy.eventFor(legacy.editorWindow()), { projectId: 'project-2' }),
    { ok: true, track: null }
  )
})

test('R5: editorExport forwards the demo look/camera plan verbatim (W12 normalizes it)', async () => {
  const harness = createProjectHarness()
  harness.projectService.projects.set('project-1', makeProject({ id: 'project-1', state: 'ready', name: 'Demo' }))
  await harness.domain.openEditor('project-1')
  const editor = harness.editorWindow()
  harness.setDialogResult({ canceled: false, filePath: path.resolve('tmp', 'demo.mp4') })
  const demo = {
    style: { enabled: true, background: '#0f1115', padding: 0.08, radius: 12, shadow: true, ripples: true },
    zooms: [{ id: 'zoom-1', startMs: 0, endMs: 1200, scale: 2, focusX: 0.5, focusY: 0.5, easing: 'ease-in-out' }],
    clicks: [{ tMs: 400, x: 0.5, y: 0.5, button: 0 }]
  }
  const answer = await harness.controller.editorExport(harness.eventFor(editor), {
    projectId: 'project-1',
    requestId: 'req-demo',
    request: { format: 'mp4', segments: [{ startMs: 0, endMs: 5000 }], demo }
  })
  assert.equal(answer.status, 'accepted')
  assert.deepEqual(harness.exportService.submitted.at(-1).request, {
    format: 'mp4',
    segments: [{ startMs: 0, endMs: 5000 }],
    demo
  })

  // A request without demo stays byte-identical to R4 (the service renders the plain path).
  const plain = await harness.controller.editorExport(harness.eventFor(editor), {
    projectId: 'project-1',
    requestId: 'req-plain',
    request: { format: 'mp4', range: { startMs: 0, endMs: 5000 } }
  })
  assert.equal(plain.status, 'accepted')
  assert.deepEqual(harness.exportService.submitted.at(-1).request, { format: 'mp4', range: { startMs: 0, endMs: 5000 } })
})

test('R5: the draft CAS keeps the webm format and forwards style/zoomSegments (source-time)', async () => {
  const harness = createProjectHarness()
  harness.projectService.projects.set('project-1', makeProject({ id: 'project-1', state: 'ready' }))
  await harness.domain.openEditor('project-1')
  const editor = harness.editorWindow()
  const style = { enabled: true, background: '#1e1e1e', padding: 0.12, radius: 20, shadow: true, ripples: true }
  const zooms = Array.from({ length: 10 }, (_, index) => ({
    id: `zoom-${index + 1}`,
    startMs: index * 1000,
    endMs: index * 1000 + 800,
    scale: 2,
    focusX: 0.5,
    focusY: 0.5,
    easing: 'ease-in-out'
  }))
  const saved = await harness.controller.editorSaveDraft(harness.eventFor(editor), {
    projectId: 'project-1',
    expectedRevision: 1,
    edit: {
      revision: 99, // a renderer-supplied revision must never win over CAS
      format: 'webm',
      keepRanges: [{ id: 'keep-1', startMs: 100, endMs: 900 }],
      gif: { edge: 1280, fps: 15 },
      style,
      zoomSegments: zooms,
      extra: 'stripped'
    }
  })
  assert.deepEqual(saved, { ok: true, revision: 2 })
  const update = harness.projectService.calls.find(([name]) => name === 'updateDraft')
  const edit = update[2].edit
  assert.equal(edit.format, 'webm', 'a webm selection survives the CAS write (R4 regression)')
  assert.deepEqual(edit.style, style)
  assert.equal(edit.zoomSegments.length, 8, 'the frozen 8-segment maximum is enforced at the boundary')
  assert.equal(edit.zoomSegments[0].startMs, 0)
  assert.equal(edit.revision, undefined, 'the renderer never supplies the revision')
  assert.equal(edit.extra, undefined, 'unknown fields are stripped')

  // The saved draft is what a reload sees: webm format + demo parameters survive the round-trip.
  const reloaded = await harness.controller.editorReload(harness.eventFor(editor), { projectId: 'project-1' })
  assert.equal(reloaded.ok, true)
  assert.equal(reloaded.project.edit.format, 'webm')
  assert.deepEqual(reloaded.project.edit.style, style)
  assert.equal(reloaded.project.edit.zoomSegments.length, 8)
})

// ---------------------------------------------------------------------------------------------
// d4993a2 delivery re-review (P1-01/P1-02): the creation transaction.
//
// Baseline d4993a2 published the frame/control windows as recordWindow BEFORE their pages loaded.
// A frame-page rejection then escaped the load cleanup: the withdrawn workbench request kept a
// live control bar, the next quick entry only FOCUSED it, and startSession() on it created a
// project carrying the cancelled request's microphone/shortcut authorization. A concurrent
// fullscreen entry could also publish first, record a chunk, and then lose recordWindow to a
// slower region request ("无效的录制窗口" on the next append).
// ---------------------------------------------------------------------------------------------

test('P1-01 delivery re-review: a frame-page load failure publishes no region take and the next entry gets its own config', async () => {
  const frameLoading = Promise.withResolvers()
  let frameLoadStarted = false
  let frameLoads = 0
  const harness = createProjectHarness({
    loadFile(pagePath) {
      if (!String(pagePath).endsWith('frame.html')) return Promise.resolve()
      frameLoads += 1
      if (frameLoads > 1) return Promise.resolve()
      frameLoadStarted = true
      return frameLoading.promise
    }
  })
  const startPromise = harness.controller.workbenchStart(null, {
    mode: 'region',
    config: { demoKeystrokes: true, audioMicrophone: true, quality: 'ultra' }
  })
  await harness.tick()
  const creation = harness.domain.createRecordWindow({
    regionRequestId: harness.regionSelections[0].regionRequestId,
    display: harness.display,
    selectionBounds: { x: 10, y: 10, width: 100, height: 100 }
  })
  await waitForCondition(() => frameLoadStarted, 'the region frame page load must start')
  const stagedControl = harness.controlWindow()
  const stagedFrame = harness.windows.find((win) => win.role === 'record-frame')
  assert.ok(stagedControl && stagedFrame, 'the region frame/control pair exists while loading')
  assert.equal(harness.domain.isTaskActive(), false, 'a loading creation is not an active take')
  assert.equal(stagedControl.shown, 0, 'the loading control bar is never shown')
  assert.equal(stagedControl.displayMediaHandler, undefined, 'no shared-session media handler is installed before publish')

  // The frame page rejects while the request is still live: a creation failure, not a cancel. The
  // workbench gets the cancelled receipt and no window survives.
  frameLoading.reject(new Error('frame load failed'))
  await assert.rejects(creation, /frame load failed/)
  assert.deepEqual(await startPromise, { ok: true, created: false })
  assert.equal(harness.domain.isTaskActive(), false, 'the failed creation published no take')
  assert.equal(stagedControl.destroyed, true, 'the failed control window is torn down')
  assert.equal(stagedFrame.destroyed, true, 'the failed frame window is torn down')
  assert.equal(stagedControl.displayMediaHandler, undefined, 'the loser never owns the shared media handler')
  // The abandoned control bar can never start a project: it is not recordWindow.
  await assert.rejects(harness.controller.startSession(harness.eventFor(stagedControl)), /无效的录制窗口/)

  // The very next entry is a fresh display take with exactly its own configuration.
  assert.deepEqual(
    await harness.controller.workbenchStart(null, { mode: 'display', config: { demoKeystrokes: false, audioMicrophone: false } }),
    { ok: true }
  )
  const control = harness.controlWindow()
  assert.notEqual(control, stagedControl)
  assert.equal(harness.domain.isTaskActive(), true)
  assert.equal(control._recordCaptureConfig.demoKeystrokes, false, 'the revoked region opt-in never authorizes the next take')
  assert.equal(control._recordInit.audio.microphone, false, 'the next take keeps its explicit microphone-off choice')
  const session = await harness.controller.startSession(harness.eventFor(control))
  const ack = await harness.controller.appendChunk(harness.eventFor(control), {
    sessionId: session.id,
    sequence: 1,
    arrayBuffer: Buffer.from([1, 2, 3])
  })
  assert.equal(ack.committedBytes, 3, 'the fresh take records normally')
})

test('P1-01 delivery re-review: a control-page load failure cleans both windows and reports no take', async () => {
  const controlLoading = Promise.withResolvers()
  let controlLoadStarted = false
  let controlLoads = 0
  const harness = createProjectHarness({
    loadFile(pagePath) {
      if (!String(pagePath).endsWith('record.html')) return Promise.resolve()
      controlLoads += 1
      if (controlLoads > 1) return Promise.resolve()
      controlLoadStarted = true
      return controlLoading.promise
    }
  })
  const startPromise = harness.controller.workbenchStart(null, {
    mode: 'region',
    config: { demoKeystrokes: true, audioMicrophone: true }
  })
  await harness.tick()
  const creation = harness.domain.createRecordWindow({
    regionRequestId: harness.regionSelections[0].regionRequestId,
    display: harness.display,
    selectionBounds: { x: 20, y: 20, width: 120, height: 90 }
  })
  await waitForCondition(() => controlLoadStarted, 'the region control page load must start')
  const stagedControl = harness.controlWindow()
  const stagedFrame = harness.windows.find((win) => win.role === 'record-frame')
  assert.equal(harness.domain.isTaskActive(), false)
  controlLoading.reject(new Error('control load failed'))
  await assert.rejects(creation, /control load failed/)
  assert.deepEqual(await startPromise, { ok: true, created: false })
  assert.equal(stagedControl.destroyed, true)
  assert.equal(stagedFrame.destroyed, true)
  assert.equal(harness.domain.isTaskActive(), false)
  await assert.rejects(harness.controller.startSession(harness.eventFor(stagedControl)), /无效的录制窗口/)
  assert.deepEqual(
    await harness.controller.workbenchStart(null, { mode: 'display', config: { demoKeystrokes: false, audioMicrophone: false } }),
    { ok: true }
  )
  assert.equal(harness.domain.isTaskActive(), true)
})

test('P1-01 delivery re-review: cancelling a loading region request tears it down immediately and an immediate retry starts its own take', async () => {
  const frameLoading = Promise.withResolvers()
  let frameLoadStarted = false
  let frameLoads = 0
  const harness = createProjectHarness({
    loadFile(pagePath) {
      if (!String(pagePath).endsWith('frame.html')) return Promise.resolve()
      frameLoads += 1
      if (frameLoads > 1) return Promise.resolve()
      frameLoadStarted = true
      return frameLoading.promise
    }
  })
  const startPromise = harness.controller.workbenchStart(null, {
    mode: 'region',
    config: { demoKeystrokes: true, audioMicrophone: true }
  })
  await harness.tick()
  const creation = harness.domain.createRecordWindow({
    regionRequestId: harness.regionSelections[0].regionRequestId,
    display: harness.display,
    selectionBounds: { x: 30, y: 30, width: 100, height: 80 }
  })
  await waitForCondition(() => frameLoadStarted, 'the region frame page load must start')
  const stagedControl = harness.controlWindow()
  const stagedFrame = harness.windows.find((win) => win.role === 'record-frame')
  // Esc on the still-interactive overlay: the receipt settles AND the staged windows are released
  // even though the frame's load promise has not settled yet.
  harness.regionOverlays[0].emitClosed()
  assert.deepEqual(await startPromise, { ok: true, created: false })
  assert.equal(stagedControl.destroyed, true, 'the cancelled control window is released without waiting for the load')
  assert.equal(stagedFrame.destroyed, true, 'the cancelled frame window is released without waiting for the load')
  assert.equal(harness.domain.isTaskActive(), false)
  // Retry immediately, before the old load settles: it must create and show its OWN take.
  assert.deepEqual(
    await harness.controller.workbenchStart(null, { mode: 'display', config: { demoKeystrokes: false, audioMicrophone: false } }),
    { ok: true }
  )
  const retried = harness.controlWindow()
  assert.notEqual(retried, stagedControl)
  assert.equal(harness.domain.isTaskActive(), true)
  assert.equal(retried.shown > 0, true, 'the retried take is shown')
  // Releasing the abandoned load afterwards must not disturb the running take.
  frameLoading.resolve()
  assert.equal(await creation, null)
  assert.equal(harness.domain.isTaskActive(), true, 'the stale creation cannot clear the newer take')
  assert.equal(harness.controlWindow(), retried)
  assert.equal(retried.destroyed, false)
})

test('P1-02 delivery re-review: a fullscreen take that publishes first keeps ownership and keeps writing', async () => {
  const sources = Promise.withResolvers()
  let enumerationStarted = false
  let screenCalls = 0
  const harness = createProjectHarness({
    deferScreenSources() {
      screenCalls += 1
      if (screenCalls > 1) return Promise.resolve()
      enumerationStarted = true
      return sources.promise
    }
  })
  // Region A reaches the desktop-source enumeration first and is held there.
  const regionStart = harness.controller.workbenchStart(null, {
    mode: 'region',
    config: { demoKeystrokes: true, audioMicrophone: true, quality: 'ultra' }
  })
  await harness.tick()
  const createA = harness.domain.createRecordWindow({
    regionRequestId: harness.regionSelections[0].regionRequestId,
    display: harness.display,
    selectionBounds: { x: 30, y: 20, width: 120, height: 80 }
  })
  await waitForCondition(() => enumerationStarted, 'region A must reach the desktop-source enumeration')
  // The quick fullscreen entry B starts while A is still waiting and finishes first.
  const controlB = await harness.domain.createRecordWindow({
    display: harness.display,
    mode: 'display',
    capture: { demoKeystrokes: false, audioMicrophone: false }
  })
  assert.ok(controlB)
  assert.equal(harness.domain.ownsControlWindow(controlB), true)
  const session = await harness.controller.startSession(harness.eventFor(controlB))
  const first = await harness.controller.appendChunk(harness.eventFor(controlB), {
    sessionId: session.id,
    sequence: 1,
    arrayBuffer: Buffer.from([1, 2, 3])
  })
  assert.deepEqual(first, { committedBytes: 3, sequence: 1, lastChunkSequence: 1 })
  // A resumes: it must back off with a cancelled receipt, create no windows, and never take the
  // write route away from B.
  sources.resolve()
  assert.equal(await createA, null, 'the slower region request creates no take')
  assert.deepEqual(await regionStart, { ok: true, created: false })
  assert.equal(harness.domain.ownsControlWindow(controlB), true, 'the recording window keeps ownership')
  assert.equal(
    harness.windows.filter((win) => win.role === 'record-control' || win.role === 'record-frame').length,
    2,
    'no second frame/control pair survives the raced region creation'
  )
  const second = await harness.controller.appendChunk(harness.eventFor(controlB), {
    sessionId: session.id,
    sequence: 2,
    arrayBuffer: Buffer.from([4, 5, 6])
  })
  assert.deepEqual(second, { committedBytes: 6, sequence: 2, lastChunkSequence: 2 }, 'the recording window keeps writing')
  const finished = await harness.controller.finishSession(harness.eventFor(controlB), { sessionId: session.id })
  assert.equal(finished.ok, true, 'the granted take also finishes cleanly')
})

test('P1-02 delivery re-review: a second confirm of the same region request joins the in-flight creation', async () => {
  const frameLoading = Promise.withResolvers()
  let frameLoadStarted = false
  let frameLoads = 0
  const harness = createProjectHarness({
    loadFile(pagePath) {
      if (!String(pagePath).endsWith('frame.html')) return Promise.resolve()
      frameLoads += 1
      if (frameLoads > 1) return Promise.resolve()
      frameLoadStarted = true
      return frameLoading.promise
    }
  })
  const startPromise = harness.controller.workbenchStart(null, {
    mode: 'region',
    config: { demoKeystrokes: true, audioMicrophone: true, quality: 'ultra' }
  })
  await harness.tick()
  const requestId = harness.regionSelections[0].regionRequestId
  const args = { regionRequestId: requestId, display: harness.display, selectionBounds: { x: 5, y: 5, width: 100, height: 100 } }
  const first = harness.domain.createRecordWindow(args)
  await waitForCondition(() => frameLoadStarted, 'the first creation must start loading the frame page')
  const second = harness.domain.createRecordWindow(args)
  assert.equal(
    harness.windows.filter((win) => win.role === 'record-control' || win.role === 'record-frame').length,
    2,
    'the second confirm creates no second window pair'
  )
  // Neither call may revoke the shared request: the workbench receipt is a created take.
  frameLoading.resolve()
  const [firstControl, secondControl] = await Promise.all([first, second])
  assert.ok(firstControl, 'the first confirm creates the take')
  assert.equal(secondControl, firstControl, 'both confirms share the same control window')
  assert.deepEqual(await startPromise, { ok: true, created: true })
  assert.equal(harness.domain.ownsControlWindow(firstControl), true)
  assert.equal(firstControl._recordCaptureConfig.demoKeystrokes, true, 'the take keeps the request config')
  const session = await harness.controller.startSession(harness.eventFor(firstControl))
  const ack = await harness.controller.appendChunk(harness.eventFor(firstControl), {
    sessionId: session.id,
    sequence: 1,
    arrayBuffer: Buffer.from([1, 2, 3])
  })
  assert.equal(ack.committedBytes, 3, 'the single take records normally')
})

test('P1-02 delivery re-review: the earlier region request that publishes first is focused, not replaced, by a slower fullscreen entry', async () => {
  const resolvers = []
  let screenCalls = 0
  const harness = createProjectHarness({
    deferScreenSources() {
      screenCalls += 1
      const pending = Promise.withResolvers()
      resolvers.push(pending)
      return pending.promise
    }
  })
  const regionStart = harness.controller.workbenchStart(null, {
    mode: 'region',
    config: { demoKeystrokes: true, audioMicrophone: true, quality: 'ultra' }
  })
  await harness.tick()
  const createA = harness.domain.createRecordWindow({
    regionRequestId: harness.regionSelections[0].regionRequestId,
    display: harness.display,
    selectionBounds: { x: 10, y: 10, width: 100, height: 80 }
  })
  await waitForCondition(() => resolvers.length === 1, 'region A must reach the enumeration')
  // B is a later fullscreen entry; its own enumeration is held too, so A can finish first.
  const createB = harness.domain.createRecordWindow({
    display: harness.display,
    mode: 'display',
    capture: { demoKeystrokes: false, audioMicrophone: false }
  })
  await waitForCondition(() => resolvers.length === 2, 'the fullscreen entry must reach its enumeration')
  resolvers[0].resolve()
  const controlA = await createA
  assert.ok(controlA, 'the earlier region request publishes its take')
  assert.deepEqual(await regionStart, { ok: true, created: true })
  assert.equal(harness.domain.ownsControlWindow(controlA), true)
  // The slower entry now resumes: it must NOT replace the live take; it focuses it and reports no
  // separate take of its own.
  resolvers[1].resolve()
  const focused = await createB
  assert.equal(focused, controlA, 'the slower entry returns the running control bar')
  assert.equal(harness.domain.ownsControlWindow(controlA), true)
  assert.equal(controlA.focused > 0, true, 'the running bar is brought forward')
  assert.equal(
    harness.windows.filter((win) => win.role === 'record-control' || win.role === 'record-frame').length,
    2,
    'the slower entry creates no second frame/control pair'
  )
  assert.equal(harness.domain.isTaskActive(), true)
})

test('P1-01 delivery re-review: a staged window closed during load aborts the creation and reports no take', async () => {
  const frameLoading = Promise.withResolvers()
  let frameLoadStarted = false
  const harness = createProjectHarness({
    loadFile(pagePath) {
      if (!String(pagePath).endsWith('frame.html')) return Promise.resolve()
      frameLoadStarted = true
      return frameLoading.promise
    }
  })
  const startPromise = harness.controller.workbenchStart(null, {
    mode: 'region',
    config: { demoKeystrokes: true, audioMicrophone: true }
  })
  await harness.tick()
  const creation = harness.domain.createRecordWindow({
    regionRequestId: harness.regionSelections[0].regionRequestId,
    display: harness.display,
    selectionBounds: { x: 40, y: 40, width: 90, height: 70 }
  })
  await waitForCondition(() => frameLoadStarted, 'the frame load must start')
  const stagedControl = harness.controlWindow()
  const stagedFrame = harness.windows.find((win) => win.role === 'record-frame')
  assert.equal(harness.domain.isTaskActive(), false)
  // The OS/user closes the (still hidden) staged control window before the pages finish.
  stagedControl.close()
  assert.equal(stagedFrame.destroyed, true, 'closing the staged control releases its frame too')
  frameLoading.resolve()
  assert.equal(await creation, null, 'the aborted creation reports no take')
  assert.deepEqual(await startPromise, { ok: true, created: false })
  assert.equal(harness.domain.isTaskActive(), false)
  assert.equal(stagedControl.shown, 0, 'an aborted staged bar is never shown')
  await assert.rejects(harness.controller.startSession(harness.eventFor(stagedControl)), /无效的录制窗口/)
})

// Independent-verifier follow-up (S6): the earlier "take epoch" gate refused to publish when a
// racing take had been published AND closed while this request was still enumerating. That race
// left a user-confirmed region request with zero windows (silent no-take). Only a LIVE take may
// block publishing; a take that already closed no longer owns the write route.
test('P1-02 delivery re-review: a racing take that already closed does not strand the slower region creation', async () => {
  const sources = Promise.withResolvers()
  let enumerationStarted = false
  let screenCalls = 0
  const harness = createProjectHarness({
    deferScreenSources() {
      screenCalls += 1
      if (screenCalls > 1) return Promise.resolve()
      enumerationStarted = true
      return sources.promise
    }
  })
  const regionStart = harness.controller.workbenchStart(null, {
    mode: 'region',
    config: { demoKeystrokes: true, audioMicrophone: true }
  })
  await harness.tick()
  const createA = harness.domain.createRecordWindow({
    regionRequestId: harness.regionSelections[0].regionRequestId,
    display: harness.display,
    selectionBounds: { x: 30, y: 20, width: 120, height: 80 }
  })
  await waitForCondition(() => enumerationStarted, 'the region creation must reach the enumeration')
  // The racing fullscreen take publishes, records a chunk, and is closed by the user - all while
  // the region creation is still waiting for the desktop source.
  const controlB = await harness.domain.createRecordWindow({ display: harness.display, mode: 'display' })
  const sessionB = await harness.controller.startSession(harness.eventFor(controlB))
  await harness.controller.appendChunk(harness.eventFor(controlB), {
    sessionId: sessionB.id,
    sequence: 1,
    arrayBuffer: Buffer.from([1, 2, 3])
  })
  controlB.close()
  await harness.tick()
  assert.equal(harness.domain.isTaskActive(), false, 'the racing take is gone')
  // The region request resumes with no live take: it must publish its own take instead of being
  // silently dropped.
  sources.resolve()
  const controlA = await createA
  assert.ok(controlA, 'the slower region creation still publishes after the racing take closed')
  assert.equal(harness.domain.ownsControlWindow(controlA), true)
  assert.deepEqual(await regionStart, { ok: true, created: true })
  assert.equal(controlA._recordCaptureConfig.demoKeystrokes, true, 'the region request keeps its own config')
  assert.equal(harness.domain.isTaskActive(), true)
  const sessionA = await harness.controller.startSession(harness.eventFor(controlA))
  const ack = await harness.controller.appendChunk(harness.eventFor(controlA), {
    sessionId: sessionA.id,
    sequence: 1,
    arrayBuffer: Buffer.from([7, 8, 9])
  })
  assert.equal(ack.committedBytes, 3, 'the recovered take records normally')
})

// ------------------------------------------------------------------------------------------------
// T-002 (roadmap §4.1): the record domain tells the main-window reclaimer when a take has actually
// finished cleaning up, carrying the monotonically increasing take generation. The notification is
// sent AFTER cleanup, at most once per take, and never for an unpublished or shutting-down take.
// ------------------------------------------------------------------------------------------------

const settleDeferred = async () => {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setImmediate(resolve))
}

test('T-002: a normal finish notifies the reclaimer exactly once after the take released its session', async () => {
  const harness = createProjectHarness()
  const control = await harness.domain.createRecordWindow({ mode: 'display' })
  const generation = control._recordGeneration
  assert.equal(Number.isInteger(generation) && generation > 0, true, 'publishing a take assigns a positive generation')

  const session = await harness.controller.startSession(harness.eventFor(control))
  await harness.controller.appendChunk(harness.eventFor(control), {
    sessionId: session.id,
    sequence: 1,
    arrayBuffer: Buffer.from('frame')
  })
  const finished = await harness.controller.finishSession(harness.eventFor(control), { sessionId: session.id })
  assert.equal(finished.ok, true)
  await settleDeferred()

  assert.equal(harness.recordingEnded.length, 1)
  assert.equal(harness.recordingEnded[0].generation, generation)
  assert.equal(harness.recordingEnded[0].reason, 'finished')
  assert.equal(harness.recordingEnded[0].cleanupCallsAtNotify >= 1, true, 'the session was released before the notification')
  assert.equal(harness.domain.isTaskActive(), false)

  // A repeated cleanup/close of the same take stays silent.
  await harness.domain.closeRecordFlow(null, true)
  await settleDeferred()
  assert.equal(harness.recordingEnded.length, 1, 'one notification per take')
})

test('T-002: the record:close path notifies once; a cancelled take notifies on the same close', async () => {
  const harness = createProjectHarness()
  const control = await harness.domain.createRecordWindow({ mode: 'display' })
  const session = await harness.controller.startSession(harness.eventFor(control))
  await harness.controller.cancelSession(harness.eventFor(control), { sessionId: session.id })
  assert.equal(harness.recordingEnded.length, 0, 'cancelling the session alone does not end the take')

  harness.controller.close(harness.eventFor(control))
  harness.controller.close(harness.eventFor(control))
  await settleDeferred()

  assert.equal(harness.recordingEnded.length, 1)
  assert.equal(harness.recordingEnded[0].generation, control._recordGeneration)
  assert.equal(harness.recordingEnded[0].reason, 'closed')
  assert.equal(harness.recordingEnded[0].destroyedAtNotify, 1, 'the control window is closed before the notification')
  assert.equal(harness.domain.isTaskActive(), false)
})

test('T-002: an unexpected control-window close notifies once after its cleanup settles', async () => {
  const harness = createProjectHarness()
  const control = await harness.domain.createRecordWindow({ mode: 'display' })
  const session = await harness.controller.startSession(harness.eventFor(control))
  assert.equal(harness.recordingEnded.length, 0)

  // Alt-F4 / OS teardown: no record:close IPC, only the window's own closed event.
  control.close()
  await settleDeferred()

  assert.equal(harness.recordingEnded.length, 1)
  assert.equal(harness.recordingEnded[0].generation, control._recordGeneration)
  assert.equal(harness.recordingEnded[0].reason, 'control-closed')
  assert.equal(
    harness.recordingService.calls.some(([name, id]) => name === 'cleanupSession' && id === session.id),
    true,
    'the session cleanup settled before the notification'
  )
})

test('T-002: unpublished, failed-load and shutdown cleanups never notify', async () => {
  const failed = createProjectHarness({
    loadFile: (pagePath) => (String(pagePath).endsWith('frame.html')
      ? Promise.reject(new Error('frame load failed'))
      : Promise.resolve())
  })
  await assert.rejects(
    failed.domain.createRecordWindow({ mode: 'display', selectionBounds: { x: 0, y: 0, width: 100, height: 100 } }),
    /frame load failed/
  )
  await settleDeferred()
  const stagedControl = failed.controlWindow()
  assert.equal(stagedControl?.destroyed, true, 'the failed creation is torn down')
  assert.equal(stagedControl?._recordGeneration, undefined, 'an unpublished take is never assigned a generation')
  assert.equal(failed.recordingEnded.length, 0, 'a failed creation has no published generation')

  const startupFailed = createProjectHarness({ displayMediaHandlerError: true })
  await assert.rejects(startupFailed.domain.createRecordWindow({ mode: 'display' }), /handler install failed/)
  await settleDeferred()
  assert.equal(startupFailed.domain.isTaskActive(), false, 'the published-but-unset take is rolled back')
  assert.equal(startupFailed.recordingEnded.length, 0, 'a failed post-publish setup never notifies')

  const shutting = createProjectHarness()
  const control = await shutting.domain.createRecordWindow({ mode: 'display' })
  await shutting.controller.startSession(shutting.eventFor(control))
  await shutting.domain.shutdown()
  await settleDeferred()
  assert.equal(shutting.recordingEnded.length, 0, 'the exit path suppresses the notification')
  assert.equal(control.destroyed, true, 'the existing shutdown cleanup still closes the bar')
})

test('T-002: consecutive takes get increasing generations and the newer notification wins', async () => {
  const harness = createProjectHarness()
  const first = await harness.domain.createRecordWindow({ mode: 'display' })
  const firstGeneration = first._recordGeneration
  await harness.domain.closeRecordFlow(null, true)
  await settleDeferred()

  const second = await harness.domain.createRecordWindow({ mode: 'display' })
  const secondGeneration = second._recordGeneration
  assert.equal(secondGeneration > firstGeneration, true, 'the generation is monotonic across takes')
  await harness.domain.closeRecordFlow(null, true)
  await settleDeferred()

  assert.deepEqual(
    harness.recordingEnded.map((entry) => entry.generation),
    [firstGeneration, secondGeneration]
  )
  assert.deepEqual(
    harness.recordingEnded.map((entry) => entry.reason),
    ['closed', 'closed']
  )
})

test('T-002: main.js wires notifyRecordingEnded through the workbench resolver only', () => {
  assert.match(recordDomainSource, /workbench\.notifyRecordingEnded/)
  assert.match(recordDomainSource, /_recordGeneration/)
  assert.match(main, /notifyRecordingEnded: \(\.\.\.args\) => mainWindowReclaim\.notifyRecordingEnded\(\.\.\.args\)/)
  assert.doesNotMatch(main, /function notifyRecordingEnded\(/)
})

// ------------------------------------------------------------------------------------------------
// T-002 revision (ProjectLeader review of PR #6): two takes can finish interleaved. Take A's
// cleanup can complete while a NEWER take B is still cleaning up (or while B is still the active
// take). A's old generation must never arm the reclaim just because A's own cleanup finished:
// the domain reports the latest published generation and counts any in-flight cleanup as busy.
// ------------------------------------------------------------------------------------------------

const MINUTE = 60 * 1000

function createVirtualClock() {
  let time = 0
  const timers = []
  return {
    setTimer(fn, ms) {
      const timer = { fn, at: time + ms, cleared: false }
      timers.push(timer)
      return timer
    },
    clearTimer(timer) {
      if (timer) timer.cleared = true
    },
    now: () => time,
    advance(ms) {
      time += ms
      for (const timer of timers.slice()) {
        if (!timer.cleared && timer.at <= time) {
          timer.cleared = true
          timer.fn()
        }
      }
    }
  }
}

function createMainWindowDouble() {
  const win = {
    visible: false,
    destroyed: false,
    destroyCount: 0,
    webContents: { id: 'main-web-contents' },
    isDestroyed() { return win.destroyed },
    isVisible() { return win.visible },
    destroy() { win.destroyed = true; win.destroyCount += 1 }
  }
  return win
}

function createCleanupGates() {
  const gates = new Map()
  return {
    gate(sessionId) {
      const id = String(sessionId)
      if (!gates.has(id)) gates.set(id, Promise.withResolvers())
      return gates.get(id).promise
    },
    release(sessionId) {
      gates.get(String(sessionId))?.resolve()
    }
  }
}

function createReclaimIntegration(cleanupGate) {
  const clock = createVirtualClock()
  const state = createRendererWindowState({ now: clock.now })
  const win = createMainWindowDouble()
  let domain = null
  const reclaimer = createMainWindowReclaimer({
    getWindow: () => win,
    state,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    now: clock.now,
    isBusy: () => (domain ? domain.isTaskActive() || domain.isRecordingDraining() : false)
  })
  const harness = createProjectHarness({
    recordingServiceOverrides: { cleanupGate },
    onRecordingEnded: (payload) => { reclaimer.notifyRecordingEnded(payload) }
  })
  domain = harness.domain
  return { clock, state, win, reclaimer, harness }
}

test('T-002 revision: an older take finishing while a newer take cleans up never arms the reclaim', async () => {
  const gates = createCleanupGates()
  const { clock, state, win, reclaimer, harness } = createReclaimIntegration(gates.gate)

  const controlA = await harness.domain.createRecordWindow({ mode: 'display' })
  const sessionA = await harness.controller.startSession(harness.eventFor(controlA))
  const closingA = harness.domain.closeRecordFlow(null, false, 'closed')
  await waitForCondition(
    () => harness.recordingService.calls.some(([name, id]) => name === 'cleanupSession' && id === sessionA.id),
    'A cleanup must start and stay pending'
  )
  assert.equal(harness.domain.isRecordingDraining(), true, 'A cleanup counts as draining')

  const controlB = await harness.domain.createRecordWindow({ mode: 'display' })
  const sessionB = await harness.controller.startSession(harness.eventFor(controlB))
  assert.equal(controlA._recordGeneration, 1)
  assert.equal(controlB._recordGeneration, 2)

  state.set({ route: 'home', dirty: false })
  reclaimer.arm()
  clock.advance(5 * MINUTE)
  assert.equal(reclaimer.getLastOutcome(), 'skipped', 'B is active when the timer fires')
  assert.equal(reclaimer.isArmed(), false)
  assert.equal(win.destroyCount, 0)

  const closingB = harness.domain.closeRecordFlow(null, false, 'closed')
  await waitForCondition(
    () => harness.recordingService.calls.some(([name, id]) => name === 'cleanupSession' && id === sessionB.id),
    'B cleanup must start and stay pending'
  )
  assert.equal(harness.domain.isTaskActive(), false, 'both bars are clearing')
  assert.equal(harness.domain.isRecordingDraining(), true, 'two cleanups are in flight')

  // A finishes first, but B is already published (generation 2) and still draining: A's
  // notification is parked (the last drain replays the newest pending take) and nothing arms.
  gates.release(sessionA.id)
  await closingA
  await settleDeferred()
  assert.equal(harness.recordingEnded.length, 0, 'the older notification waits for the last cleanup')
  assert.equal(reclaimer.isArmed(), false, 'the old take must not arm while the newer one is unreleased')
  clock.advance(5 * MINUTE)
  assert.equal(win.destroyCount, 0, 'no early destroy during the interleaving')

  // B finishes last: the flush replays A (rejected as outdated) and B's own notification arms once.
  gates.release(sessionB.id)
  await closingB
  await settleDeferred()
  assert.equal(harness.domain.isRecordingDraining(), false)
  assert.equal(harness.recordingEnded.length, 2)
  assert.equal(harness.recordingEnded[0].generation, 1)
  assert.equal(harness.recordingEnded[0].latestGeneration, 2)
  assert.equal(harness.recordingEnded[1].generation, 2)
  assert.equal(harness.recordingEnded[1].latestGeneration, 2)
  assert.equal(reclaimer.isArmed(), true)
  clock.advance(5 * MINUTE)
  assert.equal(win.destroyCount, 1)
})

test('T-002 revision: an unexpectedly closed newer take guards the older take cleanup the same way', async () => {
  const gates = createCleanupGates()
  const { clock, state, win, reclaimer, harness } = createReclaimIntegration(gates.gate)

  const controlA = await harness.domain.createRecordWindow({ mode: 'display' })
  const sessionA = await harness.controller.startSession(harness.eventFor(controlA))
  const closingA = harness.domain.closeRecordFlow(null, false, 'closed')
  await waitForCondition(
    () => harness.recordingService.calls.some(([name, id]) => name === 'cleanupSession' && id === sessionA.id),
    'A cleanup must start and stay pending'
  )

  const controlB = await harness.domain.createRecordWindow({ mode: 'display' })
  const sessionB = await harness.controller.startSession(harness.eventFor(controlB))
  state.set({ route: 'home', dirty: false })
  reclaimer.arm()
  clock.advance(5 * MINUTE)
  assert.equal(reclaimer.getLastOutcome(), 'skipped')
  assert.equal(reclaimer.isArmed(), false)

  // Alt-F4 / OS teardown of B while its cleanup stays pending.
  controlB.close()
  await waitForCondition(
    () => harness.recordingService.calls.some(([name, id]) => name === 'cleanupSession' && id === sessionB.id),
    'the unexpected-close cleanup must start'
  )
  assert.equal(harness.domain.isRecordingDraining(), true)

  gates.release(sessionA.id)
  await closingA
  await settleDeferred()
  assert.equal(harness.recordingEnded.length, 0, 'the older notification waits for the last cleanup')
  assert.equal(reclaimer.isArmed(), false)
  clock.advance(5 * MINUTE)
  assert.equal(win.destroyCount, 0)

  gates.release(sessionB.id)
  await waitForCondition(() => harness.recordingEnded.length === 2, 'the newer take notifies after its cleanup settles')
  await settleDeferred()
  assert.equal(harness.recordingEnded[0].generation, 1)
  assert.equal(harness.recordingEnded[0].latestGeneration, 2)
  assert.equal(harness.recordingEnded[1].generation, 2)
  assert.equal(harness.recordingEnded[1].reason, 'control-closed')
  assert.equal(harness.recordingEnded[1].latestGeneration, 2)
  assert.equal(harness.domain.isRecordingDraining(), false)
  assert.equal(reclaimer.isArmed(), true)
  clock.advance(5 * MINUTE)
  assert.equal(win.destroyCount, 1)
})

test('T-002 revision: an idle closeRecordFlow reports no drain and the reclaim timer still fires', async () => {
  const { clock, state, win, reclaimer, harness } = createReclaimIntegration(() => null)

  // createRecordWindowInternal() calls this before every new take. With no control window it must
  // stay a no-op busy-wise, even while its awaits are still pending.
  const closing = harness.domain.closeRecordFlow(null, false, 'closed')
  assert.equal(harness.domain.isRecordingDraining(), false, 'a close without a take never drains')

  state.set({ route: 'home', dirty: false })
  reclaimer.arm()
  clock.advance(5 * MINUTE)
  assert.equal(reclaimer.getLastOutcome(), 'fired', 'the timer must not fake a main-busy skip')
  assert.equal(win.destroyCount, 1)

  await closing
  assert.equal(harness.domain.isRecordingDraining(), false)
  assert.equal(harness.recordingEnded.length, 0, 'there is no take to notify')
})

// ------------------------------------------------------------------------------------------------
// T-002 revision 2 (PR #6 review, B->A release order): the NEWER take can finish first. Its
// notification is deferred by the older drain, so the domain must keep it pending and replay the
// newest valid take once the LAST cleanup ends; otherwise the older generation is suppressed by
// the already-consumed newer one and the missed reclaim is never rescheduled.
// ------------------------------------------------------------------------------------------------

test('T-002 revision 2: a newer take finishing first still arms when the older cleanup ends last', async () => {
  const gates = createCleanupGates()
  const { clock, state, win, reclaimer, harness } = createReclaimIntegration(gates.gate)

  const controlA = await harness.domain.createRecordWindow({ mode: 'display' })
  const sessionA = await harness.controller.startSession(harness.eventFor(controlA))
  const closingA = harness.domain.closeRecordFlow(null, false, 'closed')
  await waitForCondition(
    () => harness.recordingService.calls.some(([name, id]) => name === 'cleanupSession' && id === sessionA.id),
    'A cleanup must start and stay pending'
  )

  const controlB = await harness.domain.createRecordWindow({ mode: 'display' })
  const sessionB = await harness.controller.startSession(harness.eventFor(controlB))
  state.set({ route: 'history', dirty: false })
  reclaimer.arm()
  clock.advance(5 * MINUTE)
  assert.equal(reclaimer.getLastOutcome(), 'skipped')
  assert.equal(reclaimer.isArmed(), false)

  // Release order is B first, A last.
  const closingB = harness.domain.closeRecordFlow(null, false, 'closed')
  await waitForCondition(
    () => harness.recordingService.calls.some(([name, id]) => name === 'cleanupSession' && id === sessionB.id),
    'B cleanup must start and stay pending'
  )
  gates.release(sessionB.id)
  await closingB
  await settleDeferred()
  assert.equal(harness.domain.isRecordingDraining(), true, 'A is still draining')
  assert.equal(reclaimer.isArmed(), false, 'the newer notification is deferred, not lost')
  assert.equal(harness.recordingEnded.length, 0, 'the newer notification waits for the last cleanup')

  gates.release(sessionA.id)
  await closingA
  await settleDeferred()
  assert.equal(harness.domain.isRecordingDraining(), false)
  assert.equal(harness.recordingEnded.length, 1)
  assert.equal(harness.recordingEnded[0].generation, 2, 'the pending newer take is replayed')
  assert.equal(harness.recordingEnded[0].latestGeneration, 2)
  assert.equal(reclaimer.isArmed(), true, 'the last cleanup arms exactly once')
  clock.advance(5 * MINUTE)
  assert.equal(win.destroyCount, 1)
  assert.equal(reclaimer.peekPendingRoute(), 'history')
  assert.equal(reclaimer.resolveInitialRoute('home'), 'history')
  assert.equal(reclaimer.resolveInitialRoute('home'), 'home', 'the route is restored exactly once')
})

test('T-002 revision 2: a newer take closed unexpectedly first still arms when the older cleanup ends last', async () => {
  const gates = createCleanupGates()
  const { clock, state, win, reclaimer, harness } = createReclaimIntegration(gates.gate)

  const controlA = await harness.domain.createRecordWindow({ mode: 'display' })
  const sessionA = await harness.controller.startSession(harness.eventFor(controlA))
  const closingA = harness.domain.closeRecordFlow(null, false, 'closed')
  await waitForCondition(
    () => harness.recordingService.calls.some(([name, id]) => name === 'cleanupSession' && id === sessionA.id),
    'A cleanup must start and stay pending'
  )

  const controlB = await harness.domain.createRecordWindow({ mode: 'display' })
  const sessionB = await harness.controller.startSession(harness.eventFor(controlB))
  state.set({ route: 'usage', dirty: false })
  reclaimer.arm()
  clock.advance(5 * MINUTE)
  assert.equal(reclaimer.getLastOutcome(), 'skipped')
  assert.equal(reclaimer.isArmed(), false)

  // B ends through the unexpected-close handler (Alt-F4 / OS teardown), not record:close.
  controlB.close()
  await waitForCondition(
    () => harness.recordingService.calls.some(([name, id]) => name === 'cleanupSession' && id === sessionB.id),
    'the unexpected-close cleanup must start'
  )
  gates.release(sessionB.id)
  await waitForCondition(() => harness.domain.isRecordingDraining() === true, 'A is still draining')
  await settleDeferred()
  assert.equal(reclaimer.isArmed(), false)
  assert.equal(harness.recordingEnded.length, 0, 'the newer notification waits for the last cleanup')

  gates.release(sessionA.id)
  await closingA
  await waitForCondition(() => harness.recordingEnded.length === 1, 'the pending newer take is replayed')
  await settleDeferred()
  assert.equal(harness.recordingEnded[0].generation, 2)
  assert.equal(harness.recordingEnded[0].reason, 'control-closed')
  assert.equal(harness.recordingEnded[0].latestGeneration, 2)
  assert.equal(harness.domain.isRecordingDraining(), false)
  assert.equal(reclaimer.isArmed(), true)
  clock.advance(5 * MINUTE)
  assert.equal(win.destroyCount, 1)
  assert.equal(reclaimer.peekPendingRoute(), 'usage')
})

test('T-002 revision 2: a pending notification is re-evaluated against a take published after it queued', async () => {
  const gates = createCleanupGates()
  const { clock, state, win, reclaimer, harness } = createReclaimIntegration(gates.gate)

  const controlA = await harness.domain.createRecordWindow({ mode: 'display' })
  const sessionA = await harness.controller.startSession(harness.eventFor(controlA))
  const closingA = harness.domain.closeRecordFlow(null, false, 'closed')
  await waitForCondition(
    () => harness.recordingService.calls.some(([name, id]) => name === 'cleanupSession' && id === sessionA.id),
    'A cleanup must start and stay pending'
  )

  const controlB = await harness.domain.createRecordWindow({ mode: 'display' })
  const sessionB = await harness.controller.startSession(harness.eventFor(controlB))
  state.set({ route: 'home', dirty: false })
  reclaimer.arm()
  clock.advance(5 * MINUTE)
  assert.equal(reclaimer.getLastOutcome(), 'skipped')

  const closingB = harness.domain.closeRecordFlow(null, false, 'closed')
  await waitForCondition(
    () => harness.recordingService.calls.some(([name, id]) => name === 'cleanupSession' && id === sessionB.id),
    'B cleanup must start and stay pending'
  )

  // C publishes while A and B are still draining: the queued B notification is now outdated.
  const controlC = await harness.domain.createRecordWindow({ mode: 'display' })
  const sessionC = await harness.controller.startSession(harness.eventFor(controlC))
  assert.equal(controlC._recordGeneration, 3)

  gates.release(sessionB.id)
  await closingB
  await settleDeferred()
  assert.equal(harness.recordingEnded.length, 0, 'B waits for the last drain')

  gates.release(sessionA.id)
  await closingA
  await settleDeferred()
  assert.equal(harness.recordingEnded.length, 1)
  assert.equal(harness.recordingEnded[0].generation, 2)
  assert.equal(harness.recordingEnded[0].latestGeneration, 3, 'flush uses the current latest published take')
  assert.equal(reclaimer.isArmed(), false, 'the outdated pending take cannot arm')
  clock.advance(30 * MINUTE)
  assert.equal(win.destroyCount, 0)

  const closingC = harness.domain.closeRecordFlow(null, false, 'closed')
  await waitForCondition(
    () => harness.recordingService.calls.some(([name, id]) => name === 'cleanupSession' && id === sessionC.id),
    'C cleanup must start'
  )
  gates.release(sessionC.id)
  await closingC
  await settleDeferred()
  assert.equal(harness.recordingEnded.length, 2)
  assert.equal(harness.recordingEnded[1].generation, 3)
  assert.equal(harness.recordingEnded[1].latestGeneration, 3)
  assert.equal(reclaimer.isArmed(), true)
  clock.advance(5 * MINUTE)
  assert.equal(win.destroyCount, 1)
})
