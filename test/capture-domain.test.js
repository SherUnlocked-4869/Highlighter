const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8')
const captureDomainSource = fs.readFileSync(path.join(root, 'main/domains/capture/index.js'), 'utf8')
const smartSelectSource = fs.readFileSync(path.join(root, 'main/domains/capture/smart-select.js'), 'utf8')

test('main.js delegates capture domain instead of inlining window factories and smart-select', () => {
  assert.match(main, /require\('\.\/main\/domains\/capture'\)/)
  assert.match(main, /createCaptureDomain\(\{/)
  assert.match(main, /captureDomain\s*=\s*createCaptureDomain/)
  assert.doesNotMatch(main, /function createCaptureWindow\(/)
  assert.doesNotMatch(main, /function sendCaptureInit\(/)
  assert.doesNotMatch(main, /function revealCaptureWindow\(/)
  assert.doesNotMatch(main, /class SmartSelectSession/)
  assert.doesNotMatch(main, /function createSmartSelectSession\(/)
  assert.doesNotMatch(main, /function convertSmartSelectRects\(/)
  assert.doesNotMatch(main, /const currentCaptureWindow = null/)
  assert.doesNotMatch(main, /let captureCreateSeq = 0/)
})

test('main.js routes capture ownership and task checks through the domain', () => {
  const ipcIndex = fs.readFileSync(path.join(root, 'main', 'ipc', 'index.js'), 'utf8')
  assert.match(main, /captureDomain\?\.ownsWindow\(win\)/)
  assert.match(main, /captureDomain\?\.isTaskActive\(\)/)
  assert.match(main, /captureDomain\.createCaptureWindow\(/)
  // H05: the channels are registered by the aggregated IPC module now.
  assert.match(ipcIndex, /\.\.\.captureDomain\.createCaptureController\(\)/)
})

test('capture domain owns window lifecycle and smart-select helpers', () => {
  assert.match(captureDomainSource, /function createCaptureWindow/)
  assert.match(captureDomainSource, /function sendCaptureInit/)
  assert.match(captureDomainSource, /function revealCaptureWindow/)
  assert.match(captureDomainSource, /function createCaptureController/)
  assert.match(captureDomainSource, /capture\.interactive/)
  assert.match(smartSelectSource, /class SmartSelectSession/)
  assert.match(smartSelectSource, /function convertSmartSelectRects/)
})

test('a real capture hides the main window and restores it when the editor closes', () => {
  assert.match(captureDomainSource, /createCaptureMainWindowGate/)
  assert.match(captureDomainSource, /const realScreenCapture = !suppliedImageBuffer && mode !== 'canvas'/)
  assert.match(captureDomainSource, /captureMainWindow\?\.hide\(createSeq\)/)
  assert.match(captureDomainSource, /captureMainWindow\?\.markWindowCreated\(createSeq\)/)
  assert.match(captureDomainSource, /captureMainWindow\?\.restore\(createSeq\)/)
  assert.match(captureDomainSource, /shouldHold: \(\) => isLongCaptureActive\?\.\(\) === true \|\| isRecordingActive\?\.\(\) === true/)
  assert.match(main, /isLongCaptureActive: \(\) => longCaptureDomain\?\.isTaskActive\?\.\(\) === true/)
  assert.match(main, /isRecordingActive: \(\) => recordDomain\?\.getActiveState\?\.\(\) != null/)
  // A visible main window must be hidden before the frame is grabbed, not after.
  const hideIndex = captureDomainSource.indexOf('captureMainWindow?.hide(createSeq)')
  const captureIndex = captureDomainSource.indexOf('const rawCapturePromise')
  assert.ok(hideIndex >= 0 && captureIndex > hideIndex)
})

test('capture domain factory tracks the current window and create sequence', () => {
  const handlers = {}
  const created = []
  const { createCaptureDomain } = require('../main/domains/capture')
  const domain = createCaptureDomain({
    app: { isPackaged: false },
    spawn: () => ({ stdout: { setEncoding: () => {}, on: () => {} }, stderr: { setEncoding: () => {}, on: () => {} }, once: () => {}, stdin: { write: () => {}, end: () => {} }, kill: () => {} }),
    fs: { existsSync: () => false },
    path,
    screen: {
      getDisplayMatching: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }),
      getDisplayNearestPoint: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }),
      getCursorScreenPoint: () => ({ x: 10, y: 10 }),
      dipToScreenRect: (_display, bounds) => bounds
    },
    BrowserWindow: { fromWebContents: () => created[created.length - 1] || null },
    nativeImage: { createFromBuffer: () => ({}) },
    clipboard: { writeImage: () => {} },
    dialog: { showErrorBox: () => {} },
    performance: { now: () => 0 },
    rootDirectory: root,
    isWin: false,
    createLocalWindow: () => {
      const win = {
        isDestroyed: () => false,
        setAlwaysOnTop: () => {},
        setPosition: () => {},
        setBounds: () => {},
        setResizable: () => {},
        setOpacity: () => {},
        showInactive: () => {},
        focus: () => {},
        close: () => { win._closed = true; clearTimeout(win._renderTimeout) },
        loadFile: () => Promise.resolve(),
        on: (event, cb) => { if (event === 'closed') win._onClosed = cb },
        getContentBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
        getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
        webContents: { send: () => {} }
      }
      created.push(win)
      return win
    },
    getSettings: () => ({ screenshot: {} }),
    log: () => {},
    assertGameModeDisabled: () => {},
    getDisplayCapture: async () => ({ imageBuffer: Buffer.from([1]), sourceId: 's', scaleFactor: 1 }),
    pinDomain: { bringPinToFront: () => {}, pinFromCapture: () => ({}) },
    createRecordWindow: async () => {},
    createLongCaptureFromSelection: async () => {},
    createRecognitionWindow: () => {},
    persistHistory: () => {},
    saveImageBuffer: async () => '',
    imageDataToBuffer: (value) => Buffer.isBuffer(value) ? value : Buffer.from(String(value || '')),
    dataUrlToBuffer: () => Buffer.from([1]),
    bufferToDataUrl: () => 'data:image/png;base64,AA==',
    performanceMonitor: { record: () => {}, snapshot: () => {} }
  })

  assert.equal(domain.ownsWindow(null), false)
  assert.equal(domain.isTaskActive(), false)

  return domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) }).then((win) => {
    assert.ok(win)
    assert.equal(domain.ownsWindow(win), true)
    assert.equal(domain.isTaskActive(), true)
    assert.equal(domain.getCurrentWindow(), win)
    // Closing clears the 8s render-timeout guard, so the test file does not have
    // to stay alive for the full timeout window.
    win.close()
  })
})

// Shared harness for the Wave-2 (S9a) init-payload contracts. Every collaborator
// is a fake so the factory can run under plain node. `cursorProvider` stays optional:
// the P0-2 gate must treat "not injected" exactly like "switch off".
function createHarness({ screenshot = {}, cursorProvider = null, configureWindow = () => {}, ...deps } = {}) {
  const created = []
  const calls = { windows: [], saved: [], persisted: [] }
  const settings = { screenshot }
  const { createCaptureDomain } = require('../main/domains/capture')
  const domain = createCaptureDomain({
    app: { isPackaged: false },
    spawn: () => ({ stdout: { setEncoding: () => {}, on: () => {} }, stderr: { setEncoding: () => {}, on: () => {} }, once: () => {}, stdin: { write: () => {}, end: () => {} }, kill: () => {} }),
    fs: { existsSync: () => false },
    path,
    screen: {
      getDisplayMatching: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }),
      getDisplayNearestPoint: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }),
      getCursorScreenPoint: () => ({ x: 10, y: 10 }),
      dipToScreenRect: (_display, bounds) => bounds
    },
    BrowserWindow: { fromWebContents: () => created[created.length - 1] || null },
    nativeImage: { createFromBuffer: () => ({}) },
    clipboard: { writeImage: () => {} },
    dialog: { showErrorBox: () => {} },
    performance: { now: () => 0 },
    rootDirectory: root,
    isWin: false,
    createLocalWindow: (pagePath, options) => {
      calls.windows.push({ pagePath, options })
      const win = Object.assign(new EventEmitter(), {
        isDestroyed: () => win._closed === true,
        setAlwaysOnTop: () => {},
        setPosition: () => {},
        setBounds: () => {},
        setResizable: () => {},
        setOpacity: () => {},
        showInactive: () => {},
        focus: () => {},
        close: () => {
          if (win._closed) return
          win.emit('close')
          win._closed = true
          win.emit('closed')
        },
        loadFile: () => Promise.resolve(),
        getContentBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
        getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
        webContents: { send: () => {} }
      })
      configureWindow(win)
      created.push(win)
      return win
    },
    getSettings: () => settings,
    log: () => {},
    assertGameModeDisabled: () => {},
    getDisplayCapture: async () => ({ imageBuffer: Buffer.from([1]), sourceId: 's', scaleFactor: 1 }),
    pinDomain: { bringPinToFront: () => {}, pinFromCapture: () => ({}) },
    createRecordWindow: async () => {},
    createLongCaptureFromSelection: async () => {},
    createRecognitionWindow: () => {},
    persistHistory: (_image, meta) => { calls.persisted.push(meta) },
    saveImageBuffer: async (_buffer, options) => { calls.saved.push(options || {}); return '' },
    imageDataToBuffer: (value) => Buffer.isBuffer(value) ? value : Buffer.from(String(value || '')),
    dataUrlToBuffer: () => Buffer.from([1]),
    bufferToDataUrl: () => 'data:image/png;base64,AA==',
    performanceMonitor: { record: () => {}, snapshot: () => {} },
    cursorProvider,
    // 允许单个用例追加/覆盖 deps（例如光标 mode 门要跑真正的抓屏分支）。
    ...deps
  })
  return { domain, created, calls, settings }
}

function createHistoryEditorHarness(options = {}) {
  const { CaptureDocumentService } = require('../main/services/capture-document-service')
  const { readPngSize } = require('../main/services/capture-geometry')
  const item = { id: 'history-fixture', filePath: path.join(root, 'assets', 'icon.png') }
  const documentService = new CaptureDocumentService({
    historyService: { readHistory: () => [item] },
    getSettings: () => ({})
  })
  const harness = createHarness({ fs, readPngSize, getCaptureDocumentService: () => documentService, ...options })
  return { ...harness, documentService, edit: () => harness.domain.editHistoryDocument(item) }
}

test('100 history editor open and close cycles return sessions to their starting count', async () => {
  const { domain, documentService, edit } = createHistoryEditorHarness()
  const before = documentService._sessions.size
  for (let index = 0; index < 100; index += 1) {
    assert.deepEqual(await edit(), { ok: true })
    const win = domain.getCurrentWindow()
    assert.ok(documentService.getSession(win._captureInit.documentEditor.sessionId))
    win.close()
    assert.equal(documentService._sessions.size, before, `editor ${index + 1}`)
  }
})

test('releasing a replaced history editor leaves the current editor session active', async () => {
  const { domain, documentService, edit } = createHistoryEditorHarness()
  assert.deepEqual(await edit(), { ok: true })
  const first = domain.getCurrentWindow()
  const firstSession = first._captureInit.documentEditor.sessionId
  const finishClosing = first.close
  first.close = () => {}
  try {
    assert.deepEqual(await edit(), { ok: true })
    const second = domain.getCurrentWindow()
    const secondSession = second._captureInit.documentEditor.sessionId
    assert.notEqual(firstSession, secondSession)
    assert.equal(documentService._sessions.size, 2)

    finishClosing()
    finishClosing()
    assert.equal(documentService.getSession(firstSession), null)
    assert.ok(documentService.getSession(secondSession))
    assert.equal(domain.getCurrentWindow(), second)
  } finally {
    finishClosing()
    domain.getCurrentWindow()?.close()
  }
  assert.equal(documentService._sessions.size, 0)
})

test('closing a history editor during load releases the session before load settles', async () => {
  const started = Promise.withResolvers()
  const load = Promise.withResolvers()
  const { documentService, edit } = createHistoryEditorHarness({
    configureWindow: (win) => {
      win.loadFile = () => {
        started.resolve(win)
        return load.promise
      }
    }
  })
  const opening = edit()
  const win = await started.promise
  assert.equal(documentService._sessions.size, 1)
  win.close()
  assert.equal(documentService._sessions.size, 0)
  load.reject(new Error('navigation cancelled when the window closed'))
  assert.deepEqual(await opening, { ok: false, code: 'superseded' })
})

test('a cancelled history editor navigation can settle before the native close completes', async () => {
  const started = Promise.withResolvers()
  const load = Promise.withResolvers()
  const { documentService, edit } = createHistoryEditorHarness({
    configureWindow: (win) => {
      win.loadFile = () => {
        started.resolve(win)
        return load.promise
      }
    }
  })
  const opening = edit()
  const win = await started.promise
  try {
    win.emit('close')
    load.reject(new Error('navigation cancelled before the closed event'))
    assert.deepEqual(await opening, { ok: false, code: 'superseded' })
    assert.equal(documentService._sessions.size, 1)
  } finally {
    win.close()
  }
  assert.equal(documentService._sessions.size, 0)
})

test('history editor failures before and after window creation both release the session', async () => {
  const factoryFailure = createHistoryEditorHarness({
    createLocalWindow: () => { throw new Error('factory failed') }
  })
  assert.equal((await factoryFailure.edit()).code, 'edit-failed')
  assert.equal(factoryFailure.documentService._sessions.size, 0)

  const setupFailure = createHistoryEditorHarness({
    configureWindow: (win) => { win.setBounds = () => { throw new Error('setup failed') } }
  })
  assert.equal((await setupFailure.edit()).code, 'edit-failed')
  assert.equal(setupFailure.documentService._sessions.size, 0)
  assert.equal(setupFailure.domain.getCurrentWindow(), null)

  const loadFailure = createHistoryEditorHarness({
    configureWindow: (win) => {
      const error = Object.assign(new Error('capture page missing'), { code: 'ERR_FILE_NOT_FOUND' })
      win.loadFile = () => Promise.reject(error)
    }
  })
  assert.equal((await loadFailure.edit()).code, 'ERR_FILE_NOT_FOUND')
  assert.equal(loadFailure.documentService._sessions.size, 0)
  assert.equal(loadFailure.domain.getCurrentWindow(), null)
})

test('capture sends one shown receipt after revealing the window', async () => {
  const performanceEvents = []
  const harness = createHarness({
    performanceMonitor: {
      record: (name, _duration, details) => performanceEvents.push({ name, ...details }),
      snapshot: () => {}
    }
  })
  const win = await harness.domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) })
  const events = []
  win.setOpacity = value => events.push(['opacity', value])
  win.showInactive = () => events.push(['show'])
  win.webContents.send = channel => events.push(['send', channel])
  const controller = harness.domain.createCaptureController()
  try {
    const event = { sender: { getOSProcessId: () => 123 } }
    controller.renderReady(event)
    controller.renderReady(event)
    assert.deepEqual(events, [['opacity', 1], ['show'], ['send', 'capture:shown']])
    win.close()
    assert.deepEqual(performanceEvents.map(({ name }) => name), [
      'capture.started', 'capture.acquired', 'capture.interactive', 'capture.closed'
    ])
    assert.deepEqual(performanceEvents.map(({ captureId }) => captureId), [1, 1, 1, 1])
    assert.equal(performanceEvents[1].backend, 'supplied-image')
    assert.equal(performanceEvents[2].rendererPid, 123)
    assert.equal(performanceEvents[3].rendererPid, 123)
  } finally {
    win.close()
  }
})

test('capture records an unmatched native display when Electron takes over', async () => {
  const imageBuffer = Buffer.from([1, 2, 3])
  const thumbnail = {
    isEmpty: () => false,
    getSize: () => ({ width: 800, height: 600 }),
    resize: () => ({ toBitmap: () => Buffer.from([255, 255, 255, 255]) }),
    toPNG: () => imageBuffer
  }
  const { domain } = createHarness({
    isWin: true,
    screenshotDesktop: {},
    listNativeDisplays: async () => [],
    findNativeDisplay: () => null,
    desktopCapturer: { getSources: async () => [{ id: 'screen:1', display_id: '1', thumbnail }] }
  })
  const result = await domain.getDisplayCapture({ id: 1, scaleFactor: 1, bounds: { width: 800, height: 600 } })
  assert.deepEqual(result, {
    imageBuffer,
    sourceId: 'screen:1',
    scaleFactor: 1,
    backend: 'electron',
    fallbackReason: 'native-display-unmatched'
  })
})

test('focused capture returns native bytes without asking Electron for thumbnails', async () => {
  const png = Buffer.from([1, 2, 3])
  const thumbnail = {
    isEmpty: () => false,
    getSize: () => ({ width: 100, height: 100 }),
    resize: () => ({ toBitmap: () => Buffer.from([4, 8, 16, 255]) })
  }
  const { domain } = createHarness({
    isWin: true,
    nativeImage: { createFromBuffer: () => thumbnail },
    execFile: (_exe, _args, options, finish) => {
      assert.equal(options.encoding, 'buffer')
      finish(null, Buffer.concat([Buffer.from('123 window\r\n'), png]))
    },
    desktopCapturer: { getSources: () => assert.fail('native success must skip enumeration') }
  })
  assert.deepEqual(await domain.captureFocusedWindow(), png)
})

test('focused capture fallback keeps the original HWND and rejects protected or vanished windows', async () => {
  let stdout = '123 window\r\n'
  let hasTarget = true
  let enumerations = 0
  const thumbnail = (byte) => ({ isEmpty: () => false, toPNG: () => Buffer.from([byte]) })
  const { domain } = createHarness({
    isWin: true,
    execFile: (_exe, _args, _options, finish) => finish(new Error('timeout'), Buffer.from(stdout)),
    desktopCapturer: {
      getSources: async () => {
        enumerations += 1
        return [
          { id: 'window:1234:0', name: 'Same title', thumbnail: thumbnail(1) },
          ...(hasTarget ? [{ id: 'window:123:0', name: 'Same title', thumbnail: thumbnail(2) }] : [])
        ]
      }
    }
  })
  assert.deepEqual(await domain.captureFocusedWindow(), Buffer.from([2]))
  hasTarget = false
  await assert.rejects(domain.captureFocusedWindow(), /无法捕获焦点窗口/)
  stdout = '123 protected\r\n'
  await assert.rejects(domain.captureFocusedWindow(), /无法捕获焦点窗口/)
  assert.equal(enumerations, 2)
})

test('Windows shutter playback is bounded, honors the setting and falls back on helper failure', async () => {
  const launches = []
  const harness = createHarness({
    isWin: true,
    fs: { existsSync: (file) => path.basename(file) === 'HighlighterShutterSound.exe' },
    execFile: (file, args, options, complete) => launches.push({ file, args, options, complete })
  })
  const controller = harness.domain.createCaptureController()
  const receipts = []
  async function reveal() {
    const win = await harness.domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) })
    win.webContents.send = (channel, playInRenderer) => {
      if (channel === 'capture:shown') receipts.push(playInRenderer)
    }
    controller.renderReady({ sender: {} })
    return win
  }

  const first = await reveal()
  assert.equal(launches.length, 1)
  assert.equal(path.basename(launches[0].file), 'HighlighterShutterSound.exe')
  assert.deepEqual(launches[0].args, [])
  assert.equal(launches[0].options.windowsHide, true)
  assert.ok(launches[0].options.timeout > 0)
  assert.deepEqual(receipts, [false])

  launches[0].complete(new Error('No audio endpoint'))
  assert.deepEqual(receipts, [false, true])
  const previous = await reveal()
  await reveal()
  assert.equal(launches.length, 2, 'rapid captures must share one in-flight helper')
  previous.webContents.send = () => assert.fail('fallback must go to the latest capture')
  launches[1].complete(new Error('Audio device disconnected'))

  harness.settings.screenshot.shutterSound = false
  const silent = await reveal()
  assert.equal(launches.length, 2)
  assert.deepEqual(receipts, [false, true, false, false, true, true])
  silent.close()
  first.close()
})

test('capture init payload carries saveMode, the serial start value and the autoplay policy (P0-7-T4/T5/T7)', async () => {
  const harness = createHarness()

  const first = await harness.domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]), saveMode: 'fast' })
  assert.equal(first._captureInit.saveMode, 'fast')
  assert.equal(first._captureInit.serialNumber, 1, 'the serial resets to 1 on every capture by default')
  assert.equal(harness.calls.windows[0].pagePath, path.join(root, 'capture', 'capture.html'))
  assert.equal(harness.calls.windows[0].options.webPreferences.preload, path.join(root, 'preload-capture.js'))
  assert.equal(harness.calls.windows[0].options.webPreferences.autoplayPolicy, 'no-user-gesture-required')
  assert.equal(harness.calls.windows[0].options.webPreferences.backgroundThrottling, false)

  // No saveMode from the caller (a plain toolbar save) must stay empty so the
  // renderer falls back to the screenshot.fastSave setting.
  const second = await harness.domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) })
  assert.equal(second._captureInit.saveMode, '')
  assert.equal(second._captureInit.serialNumber, 1)

  // screenshot.keepSerialAcrossCaptures is the only thing that continues the count.
  harness.settings.screenshot.keepSerialAcrossCaptures = true
  const third = await harness.domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) })
  const fourth = await harness.domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) })
  assert.equal(third._captureInit.serialNumber, 1, 'the first kept capture still starts at 1')
  assert.equal(
    fourth._captureInit.serialNumber,
    1,
    'without a renderer report the main process cannot know a serial was used, so it repeats 1 instead of guessing'
  )
  assert.equal(second._captureInit.serialNumber, 1, 'earlier captures keep the reset value')
  fourth.close()
})

// 2026-10-10 真机验收抓到的缺陷：旧实现按"第 N 次截图从 N 开始"接续，一张图里落 3 个序号后，
// 下一张仍从 3 开始（重复）。修正后主进程只记"上一张实际用掉的最后一个序号"，由渲染层回报。
test('a kept serial continues from the last number the previous capture actually used (P0-7-T7)', async () => {
  const harness = createHarness({ screenshot: { keepSerialAcrossCaptures: true } })
  const controller = harness.domain.createCaptureController()

  const first = await harness.domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) })
  assert.equal(first._captureInit.serialNumber, 1)

  // 渲染层落了 3 个序号 → 计数走到 4，保存时随 meta 回报（capture:save 通道）。
  controller.save({ sender: {} }, { imageBuffer: Buffer.from([1]), meta: { serialNumber: 4 } })
  assert.equal(first._captureInit.serialNumber, 1, 'the already-sent init payload is untouched')

  const second = await harness.domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) })
  assert.equal(second._captureInit.serialNumber, 4, 'the next capture starts after the last used serial')

  // ✕ / Esc 关窗同样回报（capture:close 通道）：落过就推进。
  controller.close({ sender: {} }, { serialNumber: 7 })
  const third = await harness.domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) })
  assert.equal(third._captureInit.serialNumber, 7)

  // 只前进：重复或过期的回报不得把计数推回去或推过头。
  controller.save({ sender: {} }, { imageBuffer: Buffer.from([1]), meta: { serialNumber: 5 } })
  const fourth = await harness.domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) })
  assert.equal(fourth._captureInit.serialNumber, 7, 'a stale report must not rewind the counter')
  assert.equal(second._captureInit.serialNumber, 4, 'earlier captures keep the value they were sent')
  fourth.close()
})

// OCR 评审修复（High）：复制是最常用的完成动作（Enter 走的就是 performAction('copy')），
// 而 capture:copy 是 7 个 handler 里唯一漏了 reportCaptureSerial 的 —— 落过序号再复制，
// 下一张仍从 1 开始，正是序号接续缺陷本身。录制/长截图同理（渲染层提前 return）。
test('every output path that consumes serials advances the counter, including copy and recording (P0-7-T7)', async () => {
  const harness = createHarness({ screenshot: { keepSerialAcrossCaptures: true } })
  const controller = harness.domain.createCaptureController()

  controller.copy({ sender: {} }, { imageBuffer: Buffer.from([1]), meta: { serialNumber: 5 } })
  const afterCopy = await harness.domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) })
  assert.equal(afterCopy._captureInit.serialNumber, 5, 'copy (the Enter path) must advance the serial')

  controller.startRegionRecording({ sender: {} }, { selectionBounds: { x: 0, y: 0, width: 32, height: 32 }, serialNumber: 9 })
    .catch(() => {})
  await new Promise((resolve) => setImmediate(resolve))
  const afterRecord = await harness.domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) })
  assert.equal(afterRecord._captureInit.serialNumber, 9, 'the recording entry returns before meta, so its payload carries the serial')

  controller.startLong({ sender: {} }, { selection: { x: 0, y: 0, w: 32, h: 32 }, serialNumber: 12 })
  const afterLong = await harness.domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) })
  assert.equal(afterLong._captureInit.serialNumber, 12, 'the long-capture entry carries the serial too')

  afterCopy.close()
  afterRecord.close()
  afterLong.close()
})

// P1-01 review: the region overlay must hand the workbench's capture request id to the record
// domain, so the record domain can bind (and later consume) the one-shot workbench config to the
// exact overlay that produced the rectangle. The quick entry carries no request id.
test('the region recording entry forwards the overlay capture request id (P1-01 review)', async () => {
  const recorded = []
  const harness = createHarness({
    createRecordWindow: async (options) => { recorded.push(options) }
  })
  const win = await harness.domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]), regionRequestId: 'region-request-7' })
  assert.equal(win._recordRegionRequestId, 'region-request-7')
  const controller = harness.domain.createCaptureController()
  await controller.startRegionRecording(
    { sender: {} },
    { selectionBounds: { x: 5, y: 6, width: 70, height: 80 }, serialNumber: 3 }
  )
  assert.equal(recorded.length, 1)
  assert.equal(recorded[0].regionRequestId, 'region-request-7')
  assert.deepEqual(recorded[0].selectionBounds, { x: 5, y: 6, width: 70, height: 80 })

  // A quick-entry overlay (no workbench request) forwards the empty id, never a stale one.
  const quick = await harness.domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) })
  assert.equal(quick._recordRegionRequestId, '')
  await controller.startRegionRecording({ sender: {} }, { selectionBounds: { x: 0, y: 0, width: 10, height: 10 } })
  assert.equal(recorded.length, 2)
  assert.equal(recorded[1].regionRequestId, '')
})

// OCR 评审修复：开关关闭时不推进计数，否则"先关后开"时首张启用截图不再从 1 开始。
test('a report while keepSerialAcrossCaptures is off does not advance the counter (P0-7-T7)', async () => {
  const harness = createHarness({ screenshot: { keepSerialAcrossCaptures: false } })
  const controller = harness.domain.createCaptureController()

  controller.save({ sender: {} }, { imageBuffer: Buffer.from([1]), meta: { serialNumber: 40 } })
  harness.settings.screenshot.keepSerialAcrossCaptures = true
  const first = await harness.domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) })
  assert.equal(first._captureInit.serialNumber, 1, 'turning the setting on starts fresh at 1, as the old implementation did')
  first.close()
})

test('capture domain auto-saves on copy when only the remembered directory exists (§17.6)', async () => {
  const harness = createHarness({ screenshot: { autoSaveOnCopy: true, saveDirectory: '', lastSaveDirectory: '  E:/shots  ' } })
  const controller = harness.domain.createCaptureController()

  // The copy handler awaits the clipboard publication (plan items 05/12), so the caller has
  // to wait for it before the delayed auto-save can be observed.
  await controller.copy({ sender: {} }, { imageBuffer: Buffer.from([1, 2, 3]) })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(harness.calls.saved, [{ fast: true }], 'a remembered directory alone is enough to trigger the save')
  assert.equal(harness.calls.persisted.length, 1)

  // Whitespace-only memory is still "no directory" (the saver trims it the same way).
  harness.settings.screenshot.lastSaveDirectory = '   '
  await controller.copy({ sender: {} }, { imageBuffer: Buffer.from([1, 2, 3]) })
  assert.equal(harness.calls.saved.length, 1, 'a blank memory must not trigger the save')

  // The toggle still wins over any directory.
  harness.settings.screenshot.autoSaveOnCopy = false
  harness.settings.screenshot.lastSaveDirectory = 'E:/shots'
  await controller.copy({ sender: {} }, { imageBuffer: Buffer.from([1, 2, 3]) })
  assert.equal(harness.calls.saved.length, 1)
})

test('capture domain reads the save directory through image-file-save (§17.6 single source)', () => {
  assert.match(captureDomainSource, /require\('\.\.\/\.\.\/services\/image-file-save'\)/)
  assert.match(captureDomainSource, /autoSaveOnCopy && resolveSaveDirectory\(settings\)/)
  assert.doesNotMatch(captureDomainSource, /autoSaveOnCopy && getSettings\(\)\.screenshot\.saveDirectory/)
})

test('the exported PDF default name follows screenshot.nameTemplate (§17.5, decided by S9a)', () => {
  // The wiring lives in the domain; the name composition is pure, so it can be
  // checked without an Electron round trip.
  assert.match(
    captureDomainSource,
    /makeName: \(prefix, ext\) => makeCaptureName\(prefix, ext, \{ template: getSettings\(\)\?\.screenshot\?\.nameTemplate \}\)/
  )
  const { createDefaultPdfName } = require('../main/services/pdf-export')
  const { makeCaptureName } = require('../main/services/capture-naming')

  const legacy = createDefaultPdfName((prefix, ext) => makeCaptureName(prefix, ext, { template: '' }))
  assert.match(legacy, /^Highlighter_\d{4}-\d{2}-\d{2}_[\d-]+\.pdf$/, 'an empty template keeps the legacy name')

  const templated = createDefaultPdfName((prefix, ext) => makeCaptureName(prefix, ext, { template: '{app}-{date}_{time}' }))
  assert.match(
    templated,
    /^Highlighter_\d{4}-\d{2}-\d{2}_[\d-]+_Highlighter-\d{4}-\d{2}-\d{2}_[\d-]+\.pdf$/,
    'a non-empty template is rendered into the PDF name'
  )
})

// ---------------------------------------------------------------------------
// P0-2 / S9b: the captureCursor switch is the only thing that starts the cursor
// helper, and its absence/failure must never disturb the screenshot itself.
// ---------------------------------------------------------------------------

// mode:'region' 会走真正的抓屏分支（这正是"只有抓屏路径才查光标"要覆盖的路径），
// 所以补上 desktopCapturer 与能通过 isBlankCapture 的 nativeImage（thumbnail 与 nativeImage 同形）。
function regionCaptureDeps () {
  const thumbnail = {
    isEmpty: () => false,
    getSize: () => ({ width: 1, height: 1 }),
    resize: () => ({ toBitmap: () => Buffer.from([1, 2, 3, 4]) }),
    toPNG: () => Buffer.from([137, 80, 78, 71])
  }
  return {
    desktopCapturer: { getSources: async () => [{ id: 'screen:1', display_id: 1, thumbnail }] },
    nativeImage: {
      createFromBuffer: () => ({
        isEmpty: () => false,
        getSize: () => ({ width: 1, height: 1 }),
        resize: () => ({ toBitmap: () => Buffer.from([1, 2, 3, 4]) })
      })
    }
  }
}

function createCursorHarness (options = {}) {
  const queries = []
  const provider = {
    query: (queryOptions) => {
      queries.push(queryOptions)
      return Promise.resolve({
        showing: true,
        png: 'AAAA',
        dataUrl: 'data:image/png;base64,AAAA',
        width: 32,
        height: 32,
        hotspot: { x: 3, y: 9 },
        physicalPoint: { x: 320, y: 240 },
        at: 1,
        cached: false
      })
    },
    isAvailable: () => true,
    dispose: () => {}
  }
  const harness = createHarness({
    screenshot: options.screenshot || {},
    cursorProvider: provider,
    ...regionCaptureDeps()
  })
  harness.provider = provider
  harness.queries = queries
  return harness
}

test('the cursor is only queried when screenshot.captureCursor is on, and only as a fresh read (P0-2/S9b)', async () => {
  const offHarness = createCursorHarness()
  const off = await offHarness.domain.createCaptureWindow({ mode: 'region' })
  assert.equal(off._captureInit.cursor, null, 'the switch defaults to off, so the payload stays null')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(
    offHarness.queries.length,
    0,
    'switch off must not query the provider at all: query() is the only entry point that could spawn the helper'
  )

  const onHarness = createCursorHarness({ screenshot: { captureCursor: true } })
  const on = await onHarness.domain.createCaptureWindow({ mode: 'region' })
  assert.equal(onHarness.queries.length, 1, 'switch on queries exactly once, in parallel with the screen grab')
  assert.deepEqual(onHarness.queries[0], { fresh: true }, 'fresh:true is required or the provider replays a 250ms-old position')
  assert.deepEqual(on._captureInit.cursor, {
    png: 'AAAA',
    dataUrl: 'data:image/png;base64,AAAA',
    width: 32,
    height: 32,
    hotspot: { x: 3, y: 9 },
    physicalPoint: { x: 320, y: 240 }
  })

  // OCR 评审修复：只有"真的抓了屏幕"的路径才查光标。mode:'image'（贴图重新标注）与
  // mode:'canvas'（空白画布）的画面不是本次屏幕内容，贴此刻光标是杂散像素，且它们的
  // scaleFactor 是图像/编辑器比例而非显示缩放，落点无意义。
  for (const mode of ['image', 'canvas']) {
    const gatedHarness = createCursorHarness({ screenshot: { captureCursor: true } })
    const gated = await gatedHarness.domain.createCaptureWindow({ mode, imageBuffer: Buffer.from([1]) })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(gated._captureInit.cursor, null, `${mode} must not receive a cursor payload`)
    assert.equal(gatedHarness.queries.length, 0, `${mode} must not query the provider`)
    gated.close()
  }

  // An injected provider without the setting is still a no-op; and no provider with the
  // setting on must not throw.
  const noProvider = createHarness({ screenshot: { captureCursor: true }, ...regionCaptureDeps() })
  const noProviderWindow = await noProvider.domain.createCaptureWindow({ mode: 'region' })
  assert.equal(noProviderWindow._captureInit.cursor, null)

  off.close()
  on.close()
  noProviderWindow.close()
})

test('a region capture hides the visible main window and restores it when the window closes', async () => {
  const calls = []
  const mainWindow = {
    visible: true,
    focused: true,
    isDestroyed: () => false,
    isVisible () { return this.visible },
    isMinimized: () => false,
    isFocused () { return this.focused },
    hide () { this.visible = false; calls.push('hide') },
    show () { this.visible = true; calls.push('show') },
    showInactive () { this.visible = true; calls.push('showInactive') },
    focus () { calls.push('focus') }
  }
  const harness = createHarness({
    screenshot: { hideMainWindowOnCapture: true },
    getMainWindow: () => mainWindow,
    ...regionCaptureDeps()
  })

  const win = await harness.domain.createCaptureWindow({ mode: 'region' })
  assert.deepEqual(calls, ['hide'], 'the frame must be grabbed only after the main window is gone')
  assert.equal(mainWindow.visible, false)

  win.close()
  assert.deepEqual(calls, ['hide', 'show', 'focus'])
  assert.equal(mainWindow.visible, true)
})

test('a capture with supplied pixels or a canvas never touches the main window', async () => {
  const calls = []
  const mainWindow = {
    visible: true,
    focused: true,
    isDestroyed: () => false,
    isVisible () { return this.visible },
    isMinimized: () => false,
    isFocused () { return this.focused },
    hide () { calls.push('hide') },
    show () { calls.push('show') },
    showInactive () { calls.push('showInactive') },
    focus () { calls.push('focus') }
  }
  const harness = createHarness({
    screenshot: { hideMainWindowOnCapture: true },
    getMainWindow: () => mainWindow
  })

  const image = await harness.domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) })
  const canvas = await harness.domain.createCaptureWindow({ mode: 'canvas' })
  assert.deepEqual(calls, [])
  image.close()
  canvas.close()
  assert.deepEqual(calls, [])
})

test('a window-creation failure restores the main window before surfacing the error', async () => {
  const calls = []
  const mainWindow = {
    visible: true,
    isDestroyed: () => false,
    isVisible () { return this.visible },
    isMinimized: () => false,
    isFocused: () => false,
    hide () { this.visible = false; calls.push('hide') },
    show () { this.visible = true; calls.push('show') },
    showInactive () { this.visible = true; calls.push('showInactive') },
    focus () { calls.push('focus') }
  }
  const harness = createHarness({
    screenshot: { hideMainWindowOnCapture: true },
    getMainWindow: () => mainWindow,
    createLocalWindow: () => { throw new Error('no window') },
    ...regionCaptureDeps()
  })

  await assert.rejects(harness.domain.createCaptureWindow({ mode: 'region' }), /no window/)
  assert.deepEqual(calls, ['hide', 'showInactive'])
  assert.equal(mainWindow.visible, true)
})

test('turning the capture auto-hide switch off keeps the main window visible', async () => {
  const calls = []
  const mainWindow = {
    visible: true,
    isDestroyed: () => false,
    isVisible () { return this.visible },
    isMinimized: () => false,
    isFocused: () => true,
    hide () { calls.push('hide') },
    show () { calls.push('show') },
    showInactive () { calls.push('showInactive') },
    focus () { calls.push('focus') }
  }
  const harness = createHarness({
    screenshot: { hideMainWindowOnCapture: false },
    getMainWindow: () => mainWindow,
    ...regionCaptureDeps()
  })

  const win = await harness.domain.createCaptureWindow({ mode: 'region' })
  assert.deepEqual(calls, [])
  assert.equal(mainWindow.visible, true)
  win.close()
  assert.deepEqual(calls, [])
})

test('a cursor failure or timeout degrades to a null cursor without breaking the capture (P0-2/S9b)', async () => {
  const captureWith = async (provider) => {
    const harness = createHarness({ screenshot: { captureCursor: true }, cursorProvider: provider })
    const win = await harness.domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) })
    assert.equal(win._captureInit.cursor, null)
    assert.equal(Buffer.isBuffer(win._captureInit.imageBuffer), true, 'the screenshot payload is untouched')
    assert.equal(win._captureInit.imageBuffer.length, 1)
    assert.ok(win._captureInit.settings, 'the rest of the init payload still ships')
    win.close()
  }

  await captureWith({ query: () => { throw new Error('helper boom') } })
  await captureWith({ query: () => Promise.reject(new Error('helper boom')) })
  await captureWith({ query: () => Promise.resolve(null) })
  await captureWith(null)

  // A provider that never answers must be cut off by the ~120ms budget, not hold the window.
  const startedAt = Date.now()
  await captureWith({ query: () => new Promise(() => {}) })
  assert.ok(Date.now() - startedAt < 2000, 'the cursor budget must not hold the capture window hostage')
})
