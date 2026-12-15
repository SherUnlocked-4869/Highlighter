'use strict'

const { capabilities } = require('../../../shared/long-capture-limits')
const { copyExclusive } = require('../../services/long-capture-output')
const { t } = require('../../services/i18n-bootstrap')
const { imageDataToBuffer } = require('../../services/image-buffer')
const { LongCaptureNativeEngine, nativeLongEngineEnabled } = require('../../services/long-capture-native-engine')
const { LongCapturePreviewReporter } = require('../../services/long-capture-preview')

// Bounds for the scaled preview the hidden WebView controller reports for the
// native controller's preview area (`long-capture:state` → controllerSnapshot).
// The renderer throttles its PNG encode and caps its thumbnail edge at 360; the
// domain still refuses oversized payloads because every 200ms poll copies the
// snapshot to the control window.
const CONTROLLER_PREVIEW_MAX_EDGE = 1024
const CONTROLLER_PREVIEW_MAX_BASE64 = 512 * 1024

function normalizeControllerPreview(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const base64 = typeof value.base64 === 'string' ? value.base64.trim() : ''
  const width = Math.round(Number(value.width) || 0)
  const height = Math.round(Number(value.height) || 0)
  if (!base64 || width < 1 || height < 1) return null
  if (width > CONTROLLER_PREVIEW_MAX_EDGE || height > CONTROLLER_PREVIEW_MAX_EDGE) return null
  if (base64.length > CONTROLLER_PREVIEW_MAX_BASE64) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null
  return { base64, width, height }
}

// Native long-capture controller takeover is the default whenever the native GUI
// host is enabled (main.js adds that gate). HIGHLIGHTER_NATIVE_LONG_CONTROLLER=0
// (or false/no/off) is the rollback switch back to the WebView controller.
function nativeLongControllerTakeoverEnabled(env = process.env) {
  const value = String(env?.HIGHLIGHTER_NATIVE_LONG_CONTROLLER ?? '').trim().toLowerCase()
  return !['0', 'false', 'no', 'off'].includes(value)
}

function createLongCaptureDomain(deps) {
  const {
    app,
    desktopCapturer,
    path,
    screen,
    dialog,
    clipboard,
    nativeImage,
    fs,
    rootDirectory,
    createLocalWindow,
    getSettings,
    log,
    assertManagedDataWritable,
    isMigrationInProgress,
    LongCaptureSession,
    getLongCaptureTempRoot,
    openNativeImageSplit = null,
    canOpenNativeImageSplit = null,
    openNativeLongOverlay = null,
    canOpenNativeLongOverlay = null,
    closeNativeLongOverlay = null,
    canOpenNativeLongController = null,
    openNativeLongController = null,
    closeNativeLongController = null,
    captureDomain,
    pinDomain,
    persistHistoryFile,
    ensureDirectory,
    makeCaptureName,
    LONG_CAPTURE_PREFIX,
    updateSettings,
    nativeLongEngineEnv = process.env,
    nativePreviewThrottleMs
  } = deps

  let currentLongCapture = null
  // The split editor is a normal (non-always-on-top) window owned by this domain:
  // it needs the same createLocalWindow/path/rootDirectory/dialog collaborators the
  // long-capture session already holds, and main.js must not grow a second window
  // factory (it is under a 1205-line ceiling).
  let currentImageSplit = null
  // Feature 5: the pin window's right-click split-image entry. The pin domain is
  // constructed before this one, so the opener is installed here instead of growing
  // main.js past its line ceiling.
  if (pinDomain && typeof pinDomain.setImageSplitOpener === 'function') {
    pinDomain.setImageSplitOpener({
      open: (payload) => openImageSplitEditor(payload),
      openFile: () => openImageSplitEditorFromFile()
    })
  }

  function isTaskActive() {
    return !!currentLongCapture
  }

  function getState() {
    return currentLongCapture
  }

  function ownsControllerWindow(win) {
    return win != null && win === currentLongCapture?.controllerWindow
  }

  function ownsOverlayWindow(win) {
    return win != null && win === currentLongCapture?.overlayWindow
  }

  async function getDesktopSourceForDisplay(display) {
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 16, height: 16 } })
    const source = sources.find((item) => String(item.display_id) === String(display.id)) || sources[0]
    if (!source) throw new Error('无法创建长截图屏幕采集源')
    return source
  }

  function placeLongCaptureController(display, selectionBounds, width = 420, height = 570) {
    const area = display.workArea
    const gap = 10
    const candidates = [
      { x: selectionBounds.x + selectionBounds.width + gap, y: selectionBounds.y },
      { x: selectionBounds.x - width - gap, y: selectionBounds.y },
      { x: selectionBounds.x, y: selectionBounds.y + selectionBounds.height + gap },
      { x: selectionBounds.x, y: selectionBounds.y - height - gap }
    ]
    const fits = (bounds) => bounds.x >= area.x && bounds.y >= area.y && bounds.x + width <= area.x + area.width && bounds.y + height <= area.y + area.height
    const candidate = candidates.find(fits)
    if (candidate) return { ...candidate, width, height }
    return {
      x: Math.max(area.x, area.x + area.width - width - gap),
      y: Math.max(area.y, area.y + area.height - height - gap),
      width,
      height
    }
  }

  function closeLongCapture() {
    const state = currentLongCapture
    if (!state || state.closing) return
    state.closing = true
    currentLongCapture = null
    if (state.nativeEngine) {
      try { state.nativeEngine.dispose() } catch {}
    }
    if (state.nativePreview) {
      try { state.nativePreview.dispose() } catch {}
    }
    if (state.nativeOverlay === true && typeof closeNativeLongOverlay === 'function') {
      try { closeNativeLongOverlay() } catch {}
    }
    if (state.nativeController === true && typeof closeNativeLongController === 'function') {
      try { closeNativeLongController() } catch {}
    }
    if (state.overlayWindow && !state.overlayWindow.isDestroyed()) state.overlayWindow.close()
    if (state.controllerWindow && !state.controllerWindow.isDestroyed()) state.controllerWindow.close()
    state.session.cleanup()
  }

  function overlaySnapshot() {
    const state = currentLongCapture
    if (!state) return null
    return {
      displayBounds: state.init.displayBounds,
      selectionBounds: state.init.selectionBounds,
      editing: state.selectionEditing === true,
      lockedAxis: state.overlayLockedAxis || '',
      active: state.overlayActive === true
    }
  }

  // Long-capture selection bounds (screen DIP): the same clamp the WebView overlay
  // message path uses, shared by the native overlay bridge command.
  function applyOverlayBounds(proposed = {}) {
    const state = currentLongCapture
    if (!state || !state.selectionEditing || state.finishing) return null
    const display = state.init.displayBounds
    const previous = state.init.selectionBounds
    let next = {
      x: Math.round(Number(proposed.x) || display.x),
      y: Math.round(Number(proposed.y) || display.y),
      width: Math.max(80, Math.round(Number(proposed.width) || previous.width)),
      height: Math.max(80, Math.round(Number(proposed.height) || previous.height))
    }
    if (state.session.strips.length) {
      if (state.session.axis === 'vertical') next = { ...previous, y: next.y }
      else next = { ...previous, x: next.x }
    }
    next.width = Math.min(display.width, next.width)
    next.height = Math.min(display.height, next.height)
    next.x = Math.max(display.x, Math.min(display.x + display.width - next.width, next.x))
    next.y = Math.max(display.y, Math.min(display.y + display.height - next.height, next.y))
    state.init.selectionBounds = next
    if (!state.controllerWindow.isDestroyed()) state.controllerWindow.webContents.send('long-capture:selection-updated', next)
    return next
  }

  const CONTROLLER_STATUSES = ['preparing', 'ready', 'capturing', 'paused']

  // Native engine state reports reuse the same four controller statuses the WebView
  // page reports through `long-capture:state`; the domain stays the snapshot authority.
  // The engine replacement path (default when the native controller is active;
  // HIGHLIGHTER_NATIVE_LONG_ENGINE=0 rolls back) is described at
  // main/services/long-capture-native-engine.js.
  function applyNativeEngineReport(state, report = {}) {
    if (!state || currentLongCapture !== state || state.closing) return
    if (CONTROLLER_STATUSES.includes(report.status)) state.controllerStatus = report.status
    state.confidence = Math.max(0, Math.min(100, Math.round(Number(report.confidence) || 0)))
    const active = report.capturing === true
    if (state.overlayActive === active) return
    state.overlayActive = active
    if (state.nativeOverlay !== true && state.overlayWindow && !state.overlayWindow.isDestroyed()) {
      state.overlayWindow.webContents.send('long-overlay:active', active)
    }
  }

  function attachNativeLongEngine(state, display) {
    if (!state || state.nativeEngine) return state?.nativeEngine || null
    if (typeof captureDomain?.getDisplayCapture !== 'function') return null
    let engine
    try {
      engine = new LongCaptureNativeEngine({
        session: state.session,
        displayBounds: state.init.displayBounds,
        selectionBounds: state.init.selectionBounds,
        getSelectionBounds: () => state.init.selectionBounds,
        getAxis: () => state.session.axis,
        captureFrame: async () => {
          const capture = await captureDomain.getDisplayCapture(display, () => currentLongCapture === state && !state.closing)
          if (!capture || !capture.imageBuffer) throw new Error('long-capture native capture returned no image')
          return capture.imageBuffer
        },
        onState: (report) => applyNativeEngineReport(state, report),
        onStrip: () => { state.nativePreview?.invalidate() },
        log
      })
    } catch (error) {
      log('Native long-capture engine init failed:', error?.message || error)
      return null
    }
    state.nativeEngine = engine
    state.nativePreview = new LongCapturePreviewReporter({
      session: state.session,
      onPreview: (preview) => {
        if (currentLongCapture === state && !state.closing) state.controllerPreview = preview
      },
      onError: (error) => log('Native long-capture preview failed:', error?.message || error),
      minIntervalMs: nativePreviewThrottleMs
    })
    state.controllerStatus = 'ready'
    state.confidence = 0
    return engine
  }

  // Snapshot polled every ~200ms by the native long-capture controller window.
  // Width/height/strips/trim/axis come from the authoritative session; the WebView
  // renderer contributes status/confidence/preview only while it is the engine.
  // With the native engine those come from applyNativeEngineReport and the
  // main-process LongCapturePreviewReporter.
  function controllerSnapshot() {
    const state = currentLongCapture
    if (!state) return null
    const size = state.session.getSize() || {}
    const strips = Math.max(0, Math.floor(Number(size.strips) || state.session.strips?.length || 0))
    let status = 'preparing'
    if (state.overlayActive === true) status = 'capturing'
    else if (CONTROLLER_STATUSES.includes(state.controllerStatus)) status = state.controllerStatus
    return {
      status,
      axis: state.session.axis === 'horizontal' ? 'horizontal' : 'vertical',
      width: Math.max(0, Math.round(Number(size.width) || 0)),
      height: Math.max(0, Math.round(Number(size.height) || 0)),
      strips,
      confidence: Math.max(0, Math.min(100, Math.round(Number(state.confidence) || 0))),
      hasContent: strips > 0,
      selectionEditing: state.selectionEditing === true,
      trimStart: Math.max(0, Math.round(Number(size.trimStart) || 0)),
      trimEnd: Math.max(0, Math.round(Number(size.trimEnd) || 0)),
      previewBase64: state.controllerPreview?.base64 || '',
      previewWidth: state.controllerPreview?.width || 0,
      previewHeight: state.controllerPreview?.height || 0,
      ...(state.nativeEngine?.error ? { error: state.nativeEngine.error } : {})
    }
  }

  // Main -> WebView controller mirror updates. The capture engine is still the
  // renderer page, so it has to learn about main-owned edits (axis/trim/selection).
  function sendControllerCommand(command) {
    const state = currentLongCapture
    if (!state || !state.controllerWindow || state.controllerWindow.isDestroyed()) return false
    try {
      state.controllerWindow.webContents.send('long-capture:controller-command', command)
      return true
    } catch (error) {
      log('Long capture controller command failed:', error?.message || error)
      return false
    }
  }

  // Native controller action dispatcher (`long-capture.controller-action`).
  // Commands with main-owned state are applied here; the engine commands are
  // forwarded to the WebView controller through `long-capture:controller-command`.
  async function controllerAction(payload = {}) {
    const state = currentLongCapture
    if (!state) return { ok: false, code: 'no-active-capture' }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, code: 'invalid-action' }
    const action = typeof payload.action === 'string' ? payload.action : ''
    if (state.finishing && action !== 'close') return { ok: false, code: 'busy' }
    if (action === 'close') {
      closeLongCapture()
      return { ok: true }
    }
    if (action === 'toggle') {
      if (state.nativeEngine) {
        state.nativeEngine.toggle()
        return { ok: true, action }
      }
      if (sendControllerCommand({ action: 'toggle' }) !== true) return { ok: false, code: 'controller-unavailable' }
      return { ok: true, action }
    }
    if (action === 'set-axis') {
      if (payload.axis !== 'vertical' && payload.axis !== 'horizontal') return { ok: false, code: 'invalid-axis' }
      if (state.session.strips.length > 0) return { ok: false, code: 'has-content' }
      state.session.axis = payload.axis
      try { updateSettings({ screenshot: { longCaptureDirection: payload.axis } }) } catch (error) { log('Long capture direction persist failed:', error?.message || error) }
      if (state.nativeEngine) state.nativeEngine.reset()
      sendControllerCommand({ action: 'set-axis', axis: payload.axis })
      return { ok: true, action, axis: payload.axis }
    }
    if (action === 'adjust-selection') {
      const enabled = state.selectionEditing !== true
      const hasContent = state.session.strips.length > 0
      // The WebView controller pauses a running capture before it lets the overlay
      // be edited; mirror that for the native panel.
      if (enabled && state.overlayActive === true) {
        if (state.nativeEngine) state.nativeEngine.pause()
        else sendControllerCommand({ action: 'set-capturing', active: false })
      }
      if (!setLongOverlayEditing(state, enabled, state.session.axis, hasContent)) return { ok: false, code: 'overlay-unavailable' }
      sendControllerCommand({ action: 'sync-selection', enabled })
      return { ok: true, action, selectionEditing: enabled }
    }
    if (action === 'trim') {
      if (!state.session.strips.length) return { ok: false, code: 'no-content' }
      const start = Math.max(0, Math.round(Number(payload.start) || 0))
      const end = Math.max(0, Math.round(Number(payload.end) || 0))
      try {
        const total = state.session.setTrim(start, end)
        state.nativePreview?.invalidate()
        sendControllerCommand({ action: 'sync-total', total })
        return { ok: true, action, total }
      } catch (error) {
        return { ok: false, code: 'invalid-trim', message: error?.message || String(error) }
      }
    }
    if (action === 'pin' || action === 'save' || action === 'fast-save' || action === 'copy') {
      if (!state.session.strips.length) return { ok: false, code: 'no-content' }
      // Mirror the WebView finish(): leave selection editing first, then stop the
      // engine so no frame lands while the session composes its output.
      if (state.selectionEditing === true) {
        setLongOverlayEditing(state, false, state.session.axis, true)
        sendControllerCommand({ action: 'sync-selection', enabled: false })
      }
      if (state.nativeEngine) state.nativeEngine.pause()
      else sendControllerCommand({ action: 'set-capturing', active: false })
      const finishAction = action === 'fast-save' ? 'save' : action
      return finishLongCapture(finishAction, action === 'fast-save')
    }
    return { ok: false, code: 'unknown-action' }
  }

  function setLongOverlayEditing(state, enabled, axis, hasContent) {
    if (!state || state.overlayWindow.isDestroyed() || state.controllerWindow.isDestroyed()) return false
    if (enabled && state.nativeEngine) state.nativeEngine.pause()
    state.selectionEditing = !!enabled
    state.overlayLockedAxis = state.selectionEditing && hasContent ? (axis === 'horizontal' ? 'horizontal' : 'vertical') : ''
    if (state.nativeOverlay === true) {
      // The native overlay polls the snapshot for editing/lockedAxis; only the
      // controller-order hand-off below still needs the WebView calls.
      if (state.nativeController === true) return true
      if (state.selectionEditing) {
        setImmediate(() => {
          if (!state.controllerWindow.isDestroyed()) state.controllerWindow.moveTop()
        })
      } else if (!state.controllerWindow.isDestroyed()) {
        state.controllerWindow.focus()
      }
      return true
    }
    state.overlayWindow.setFocusable(state.selectionEditing)
    state.overlayWindow.setIgnoreMouseEvents(!state.selectionEditing, { forward: true })
    state.overlayWindow.webContents.send('long-overlay:editing', {
      enabled: state.selectionEditing,
      lockedAxis: state.selectionEditing && hasContent ? (axis === 'horizontal' ? 'horizontal' : 'vertical') : ''
    })
    if (state.selectionEditing) {
      state.overlayWindow.moveTop()
      state.overlayWindow.focus()
      setImmediate(() => {
        if (state.nativeController !== true && !state.controllerWindow.isDestroyed()) state.controllerWindow.moveTop()
      })
    } else if (state.nativeController !== true) {
      state.controllerWindow.focus()
    }
    return true
  }

  async function createLongCaptureFromSelection(captureWindow, payload = {}) {
    if (isMigrationInProgress?.()) throw new Error('数据目录正在迁移，请稍候')
    if (!captureWindow || captureWindow.isDestroyed() || !captureDomain?.ownsWindow(captureWindow)) throw new Error('截图选区已失效')
    const selected = payload.selection || {}
    const captureBounds = captureWindow._captureInit?.captureBounds
    if (!captureBounds) throw new Error('缺少截图显示器信息')
    const selectionBounds = {
      x: Math.round(captureBounds.x + Number(selected.x || 0)),
      y: Math.round(captureBounds.y + Number(selected.y || 0)),
      width: Math.max(1, Math.round(Number(selected.w || 0))),
      height: Math.max(1, Math.round(Number(selected.h || 0)))
    }
    if (selectionBounds.width < 80 || selectionBounds.height < 80) throw new Error('长截图选区至少需要 80 × 80 像素')

    closeLongCapture()
    const display = screen.getDisplayMatching(selectionBounds)
    const source = await getDesktopSourceForDisplay(display)
    assertManagedDataWritable()
    const settings = getSettings()
    const session = new LongCaptureSession({
      tempRoot: getLongCaptureTempRoot(),
      axis: settings.screenshot.longCaptureDirection
    })
    const overlayPagePath = path.join(rootDirectory, 'long-capture', 'overlay.html')
    const controllerPagePath = path.join(rootDirectory, 'long-capture', 'long-capture.html')
    const useNativeOverlay = typeof canOpenNativeLongOverlay === 'function' && canOpenNativeLongOverlay() === true &&
      typeof openNativeLongOverlay === 'function'
    const overlayWindow = createLocalWindow(overlayPagePath, {
      role: 'long-capture-overlay',
      ...display.bounds,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      focusable: false,
      resizable: false,
      movable: false,
      webPreferences: {
        preload: path.join(rootDirectory, 'preload-long-overlay.js'),
        backgroundThrottling: false
      }
    })
    const controllerBounds = placeLongCaptureController(display, selectionBounds)
    const controllerWindow = createLocalWindow(controllerPagePath, {
      role: 'long-capture-controller',
      ...controllerBounds,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      webPreferences: {
        preload: path.join(rootDirectory, 'preload-long-capture.js'),
        backgroundThrottling: false
      }
    })
    const init = {
      sourceId: source.id,
      displayBounds: display.bounds,
      selectionBounds,
      scaleFactor: display.scaleFactor || 1,
      settings
    }
    currentLongCapture = { session, overlayWindow, controllerWindow, init, closing: false, finishing: false, selectionEditing: false, overlayActive: false, overlayLockedAxis: '', controllerStatus: 'preparing', confidence: 0, controllerPreview: null }
    overlayWindow._longCaptureRole = 'overlay'
    controllerWindow._longCaptureRole = 'controller'
    overlayWindow.setIgnoreMouseEvents(true, { forward: true })
    controllerWindow.setContentProtection(true)
    overlayWindow.setAlwaysOnTop(true, 'screen-saver')
    controllerWindow.setAlwaysOnTop(true, 'screen-saver')
    overlayWindow.on('closed', () => {
      if (currentLongCapture?.overlayWindow === overlayWindow) closeLongCapture()
    })
    controllerWindow.on('closed', () => {
      if (currentLongCapture?.controllerWindow === controllerWindow) closeLongCapture()
    })

    try {
      await Promise.all([
        useNativeOverlay ? Promise.resolve() : overlayWindow.loadFile(overlayPagePath),
        controllerWindow.loadFile(controllerPagePath)
      ])
      if (captureWindow.isDestroyed() || currentLongCapture?.controllerWindow !== controllerWindow) throw new Error('长截图窗口初始化已取消')
      captureWindow.close()
      let nativeOverlay = false
      if (useNativeOverlay) {
        try {
          nativeOverlay = openNativeLongOverlay(
            { displayBounds: init.displayBounds, selectionBounds: init.selectionBounds },
            { onExit: () => { if (currentLongCapture?.controllerWindow === controllerWindow) closeLongCapture() } }
          ) === true
        } catch (error) {
          log('Native long-capture overlay open failed:', error.message)
          nativeOverlay = false
        }
        if (nativeOverlay) currentLongCapture.nativeOverlay = true
        else await overlayWindow.loadFile(overlayPagePath)
      }
      if (!nativeOverlay) overlayWindow.showInactive()
      let nativeController = false
      if (typeof canOpenNativeLongController === 'function' && canOpenNativeLongController() === true &&
        typeof openNativeLongController === 'function') {
        try {
          nativeController = openNativeLongController(
            { displayBounds: init.displayBounds, selectionBounds: init.selectionBounds, scaleFactor: init.scaleFactor, windowBounds: controllerBounds },
            { onExit: () => { if (currentLongCapture?.controllerWindow === controllerWindow) closeLongCapture() } }
          ) === true
        } catch (error) {
          log('Native long-capture controller open failed:', error.message)
          nativeController = false
        }
        if (nativeController) currentLongCapture.nativeController = true
      }
      if (nativeController) controllerWindow.hide()
      else { controllerWindow.show(); controllerWindow.focus() }
      if (nativeController && nativeLongEngineEnabled(nativeLongEngineEnv)) {
        if (attachNativeLongEngine(currentLongCapture, display)) sendControllerCommand({ action: 'native-engine' })
      }
      return true
    } catch (error) {
      closeLongCapture()
      throw error
    }
  }

  function closeImageSplit() {
    const state = currentImageSplit
    if (!state || state.closing) return
    state.closing = true
    currentImageSplit = null
    if (state.window && !state.window.isDestroyed()) state.window.close()
  }

  function getImageSplitState() {
    return currentImageSplit
  }

  function ownsImageSplitWindow(win) {
    return win != null && win === currentImageSplit?.window
  }

  function prepareNativeImageSplit({ mode, imageData, filePath, meta } = {}) {
    let sourcePath = ''
    let width = 0
    let height = 0
    let image = null
    if (typeof filePath === 'string' && filePath) {
      sourcePath = path.resolve(filePath)
      if (!fs.existsSync(sourcePath)) throw new Error('The split-image source file was not found')
      image = nativeImage.createFromPath(sourcePath)
    } else {
      const buffer = imageDataToBuffer(imageData)
      if (!buffer.length) throw new Error('The split-image source is empty')
      const directory = path.join(getLongCaptureTempRoot(), 'image-split-native')
      fs.mkdirSync(directory, { recursive: true })
      sourcePath = path.join(directory, `split-${Date.now()}-${Math.random().toString(16).slice(2)}.png`)
      fs.writeFileSync(sourcePath, buffer)
      image = nativeImage.createFromBuffer(buffer)
    }
    if (!image || image.isEmpty()) throw new Error('The split-image source is not a readable image')
    const size = image.getSize()
    width = Number(size.width) || 0
    height = Number(size.height) || 0
    if (!width || !height) throw new Error('The split-image source has no dimensions')
    const maxEdge = 1600
    const scale = Math.min(1, maxEdge / Math.max(width, height))
    const preview = scale < 1
      ? image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) })
      : image
    return {
      filePath: sourcePath,
      width,
      height,
      imageBase64: preview.toPNG().toString('base64'),
      mode: ['smart', 'equal', 'precise'].includes(mode) ? mode : 'smart',
      axis: 'vertical',
      count: 3,
      step: 300,
      positions: [],
      meta: meta && typeof meta === 'object' ? { ...meta } : {}
    }
  }

  // Opens the split editor for one source image. A capture/pin passes the finished
  // pixels as a buffer/data URL; the "Open PNG" path (history, an oversized long
  // capture that could only be saved) passes a file path, which the service then
  // streams block by block instead of decoding the whole image.
  function openImageSplitEditor({ mode, imageData, filePath, meta } = {}) {
    if (typeof canOpenNativeImageSplit === 'function' && canOpenNativeImageSplit() && typeof openNativeImageSplit === 'function') {
      closeImageSplit()
      const payload = prepareNativeImageSplit({ mode, imageData, filePath, meta })
      if (openNativeImageSplit(payload)) {
        currentImageSplit = {
          window: null,
          source: { kind: 'file', filePath: payload.filePath },
          mode: payload.mode,
          meta: payload.meta,
          baseName: meta && typeof meta.baseName === 'string' && meta.baseName ? meta.baseName : 'Highlighter_split',
          exportDirectory: '',
          exportAbort: null,
          exporting: false,
          closing: false,
          info: null,
          native: true
        }
        return { ok: true, mode: payload.mode }
      }
    }
    let source
    if (typeof filePath === 'string' && filePath) {
      const resolved = path.resolve(filePath)
      if (!fs.existsSync(resolved)) throw new Error('The split-image source file was not found')
      source = { kind: 'file', filePath: resolved }
    } else {
      const buffer = imageDataToBuffer(imageData)
      if (!buffer.length) throw new Error('The split-image source is empty')
      source = { kind: 'buffer', buffer: Buffer.from(buffer) }
    }
    closeImageSplit()
    const pagePath = path.join(rootDirectory, 'image-split', 'image-split.html')
    const win = createLocalWindow(pagePath, {
      role: 'image-split',
      width: 1180,
      height: 820,
      minWidth: 720,
      minHeight: 560,
      show: false,
      title: t('image-split.title.window'),
      webPreferences: {
        preload: path.join(rootDirectory, 'preload-image-split.js')
      }
    })
    const session = {
      window: win,
      source,
      mode: ['smart', 'equal', 'precise'].includes(mode) ? mode : 'smart',
      meta: meta && typeof meta === 'object' ? { ...meta } : {},
      baseName: meta && typeof meta.baseName === 'string' && meta.baseName ? meta.baseName : 'Highlighter_split',
      exportDirectory: '',
      exportAbort: null,
      exporting: false,
      closing: false,
      info: null
    }
    currentImageSplit = session
    win.on('closed', () => {
      if (currentImageSplit === session) currentImageSplit = null
    })
    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) win.show()
    })
    win.loadFile(pagePath).catch((error) => {
      log('Image split window load failed:', error?.message || error)
      if (currentImageSplit === session) closeImageSplit()
    })
    return { ok: true, mode: session.mode }
  }

  // "Open PNG": the oversized long-capture branch saves the stitched image and the
  // split editor then reopens it for precise cuts, without ever creating a pin.
  async function openImageSplitEditorFromFile() {
    const settings = getSettings()
    const result = await dialog.showOpenDialog({
      title: t('image-split.action.open'),
      defaultPath: settings?.screenshot?.lastSaveDirectory || settings?.screenshot?.saveDirectory || '',
      properties: ['openFile'],
      filters: [{ name: 'PNG / JPEG / WebP / BMP', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }]
    })
    if (!result || result.canceled || !result.filePaths?.[0]) return { canceled: true }
    return openImageSplitEditor({ filePath: result.filePaths[0], mode: 'precise', meta: { source: 'file' } })
  }

  // Capture-window entry ("More -> Split image"). The secure IPC facade has already
  // verified that the sender is the live capture window; the ownership probe here is
  // the defensive second check for a superseded window.
  function openImageSplitEditorFromCapture(event, payload = {}) {
    const captureWindow = typeof event?.sender?.getOwnerBrowserWindow === 'function'
      ? event.sender.getOwnerBrowserWindow()
      : null
    if (captureWindow && captureDomain && typeof captureDomain.ownsWindow === 'function' && !captureDomain.ownsWindow(captureWindow)) {
      throw new Error('The capture window is no longer available')
    }
    const imageData = payload?.imageData ?? payload?.dataUrl ?? payload?.imageBuffer
    const opened = openImageSplitEditor({
      mode: payload?.mode,
      imageData,
      meta: {
        source: 'capture',
        ...(payload?.meta && typeof payload.meta === 'object' ? payload.meta : {})
      }
    })
    if (opened && captureWindow && !captureWindow.isDestroyed()) captureWindow.close()
    return opened
  }

  async function finishLongCapture(action, fast = false) {
    const state = currentLongCapture
    if (!state || state.finishing) throw new Error('长截图会话不可用')
    if (state.nativeEngine) state.nativeEngine.pause()
    state.finishing = true
    try {
      const size = state.session.getSize()
      // B06: the copy/pin decision is made BEFORE render(), so a capture that can only be
      // saved never pays for a composition it cannot use. The renderer disables the buttons
      // for the same reason; this is the authority.
      const output = capabilities(size)
      if ((action === 'copy' || action === 'pin') && !output[action]) {
        state.finishing = false
        log('Long capture action refused before composition:', { action, width: size.width, height: size.height, reason: output.reason })
        return {
          ok: false,
          code: 'long-capture-too-large',
          reason: output.reason,
          width: size.width,
          height: size.height,
          limits: output.limits,
          saveAvailable: output.save
        }
      }
      const outputPath = await state.session.render()
      const meta = {
        source: 'long-capture',
        action,
        width: size.width,
        height: size.height,
        scaleFactor: state.init.scaleFactor,
        selectionBounds: state.init.selectionBounds,
        longCapture: true,
        axis: state.session.axis
      }
      // B06 (plan item 10): ONE actual output path for the whole completion. The old code
      // declared `filePath` inside the save branch and returned it outside, so a long capture
      // that HAD been written answered a ReferenceError and the caller closed the window as
      // if the save failed. A fast save also renames on collision (copyExclusive), so the
      // requested name is not necessarily the file that exists.
      let finalPath = ''
      let history = 'recorded'
      let historyCode = ''
      if (action === 'save') {
        const settings = getSettings()
        const preferredDirectory = settings.screenshot.saveDirectory
        // A long capture is still a screenshot, so it follows the same naming
        // template as a normal export (P0-7-T1).
        const nameSettings = { template: settings.screenshot.nameTemplate }
        let requestedPath = ''
        if (fast && preferredDirectory) {
          ensureDirectory(preferredDirectory)
          requestedPath = path.join(preferredDirectory, makeCaptureName(LONG_CAPTURE_PREFIX, 'png', nameSettings))
        } else {
          const result = await dialog.showSaveDialog({
            title: '保存长截图',
            defaultPath: path.join(preferredDirectory || app.getPath('pictures'), makeCaptureName(LONG_CAPTURE_PREFIX, 'png', nameSettings)),
            filters: [{ name: 'PNG 图片', extensions: ['png'] }]
          })
          if (result.canceled || !result.filePath) {
            // A cancel keeps the capture on screen: the user asked for the dialog, not for
            // the material to be discarded.
            state.finishing = false
            return { canceled: true }
          }
          requestedPath = result.filePath
        }
        if (fast && preferredDirectory) {
          // B06: a fast save (no dialog, so no overwrite confirmation) gets a NEW name via
          // COPYFILE_EXCL; a dialog save keeps the user's explicit overwrite choice.
          finalPath = await copyExclusive(outputPath, requestedPath)
        } else {
          await fs.promises.copyFile(outputPath, requestedPath)
          finalPath = requestedPath
        }
        // The history row and the receipt both use the file that actually exists.
        try {
          await persistHistoryFile(finalPath, { ...meta, action: 'save' })
        } catch (error) {
          // The file is on disk: report the real path and the history failure instead of
          // throwing away the success. A retry only retries the failed step.
          history = 'failed'
          historyCode = error?.code || 'history-failed'
          log('Long capture history persist failed:', error?.message || error)
        }
      } else {
        if (action === 'copy') {
          const image = nativeImage.createFromPath(outputPath)
          if (image.isEmpty()) throw new Error('长截图图片解码失败')
          clipboard.writeImage(image)
        } else if (action === 'pin') {
          pinDomain.createPinWindow(await fs.promises.readFile(outputPath), meta)
        } else throw new Error('不支持的长截图操作')
        finalPath = outputPath
        try {
          await persistHistoryFile(outputPath, meta)
        } catch (error) {
          history = 'failed'
          historyCode = error?.code || 'history-failed'
          log('Long capture history persist failed:', error?.message || error)
        }
      }
      // Close exactly once, and only after the result is final.
      setImmediate(closeLongCapture)
      return {
        ok: true,
        action,
        savedPath: finalPath,
        history,
        ...(historyCode ? { historyCode } : {})
      }
    } catch (error) {
      state.finishing = false
      throw error
    }
  }

  function createLongCaptureController() {
    return {
      longReady: (event) => {
        const state = currentLongCapture
        if (!state || event.sender !== state.controllerWindow.webContents) return
        event.sender.send('long-capture:init', state.init)
      },
      longOverlayReady: (event) => {
        const state = currentLongCapture
        if (!state || event.sender !== state.overlayWindow.webContents) return
        event.sender.send('long-overlay:init', {
          displayBounds: state.init.displayBounds,
          selectionBounds: state.init.selectionBounds,
          mainColor: state.init.settings.mainColor
        })
      },
      longOverlayActive: (event, active) => {
        const state = currentLongCapture
        if (!state || event.sender !== state.controllerWindow.webContents || state.overlayWindow.isDestroyed()) return
        if (state.nativeEngine) return // the engine report drives overlayActive
        state.overlayActive = !!active
        if (state.nativeOverlay !== true) state.overlayWindow.webContents.send('long-overlay:active', !!active)
      },
      // Renderer -> main state report (`long-capture:state`). The session stays the
      // authority for geometry; only live capture status and match confidence come
      // from the capture engine page.
      longState: (event, snapshot = {}) => {
        const state = currentLongCapture
        if (!state || event.sender !== state.controllerWindow.webContents || state.finishing) return false
        if (state.nativeEngine) return false // the native engine owns status/confidence
        if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return false
        if (CONTROLLER_STATUSES.includes(snapshot.status)) state.controllerStatus = snapshot.status
        state.confidence = Math.max(0, Math.min(100, Math.round(Number(snapshot.confidence) || 0)))
        // The preview is optional: a state report without the key keeps the last
        // thumbnail, an explicit null clears it (e.g. content went away).
        if (Object.hasOwn(snapshot, 'preview')) state.controllerPreview = normalizeControllerPreview(snapshot.preview)
        return true
      },
      longAddStrip: (event, { arrayBuffer, metadata } = {}) => {
        if (isMigrationInProgress?.()) throw new Error('数据目录正在迁移，请稍候')
        const state = currentLongCapture
        if (!state || event.sender !== state.controllerWindow.webContents || state.finishing) throw new Error('长截图会话不可用')
        if (!state.session.strips.length && ['vertical', 'horizontal'].includes(metadata?.axis)) {
          state.session.axis = metadata.axis
          updateSettings({ screenshot: { longCaptureDirection: metadata.axis } })
        }
        const total = state.session.addStrip(Buffer.from(arrayBuffer), metadata)
        state.nativePreview?.invalidate()
        return total
      },
      longSetTrim: (event, { start, end } = {}) => {
        const state = currentLongCapture
        if (!state || event.sender !== state.controllerWindow.webContents || state.finishing) throw new Error('长截图会话不可用')
        const total = state.session.setTrim(start, end)
        state.nativePreview?.invalidate()
        return total
      },
      longSetSelectionEditing: (event, { enabled, axis, hasContent } = {}) => {
        const state = currentLongCapture
        if (!state || event.sender !== state.controllerWindow.webContents || state.finishing) throw new Error('长截图会话不可用')
        return setLongOverlayEditing(state, enabled, axis, hasContent)
      },
      longOverlayBoundsChanged: (event, proposed = {}) => {
        const state = currentLongCapture
        if (!state || event.sender !== state.overlayWindow.webContents || !state.selectionEditing || state.finishing) return
        applyOverlayBounds(proposed)
      },
      longFinish: (event, { action, fast } = {}) => {
        if (isMigrationInProgress?.()) throw new Error('数据目录正在迁移，请稍候')
        const state = currentLongCapture
        if (!state || event.sender !== state.controllerWindow.webContents) throw new Error('长截图会话不可用')
        const finishingPromise = finishLongCapture(action, fast)
        state.finishingPromise = finishingPromise
        return finishingPromise.finally(() => {
          if (state.finishingPromise === finishingPromise) state.finishingPromise = null
        })
      },
      longClose: (event) => {
        const state = currentLongCapture
        if (state && event.sender === state.controllerWindow.webContents) closeLongCapture()
      }
    }
  }

  async function shutdown() {
    closeImageSplit()
    const longCapture = currentLongCapture
    if (longCapture?.finishingPromise) {
      await longCapture.finishingPromise.catch((error) => log('Long capture shutdown failed:', error.message))
    }
    closeLongCapture()
  }

  return {
    isTaskActive,
    getState,
    ownsControllerWindow,
    ownsOverlayWindow,
    closeLongCapture,
    openImageSplitEditor,
    openImageSplitEditorFromFile,
    openImageSplitEditorFromCapture,
    getImageSplitState,
    ownsImageSplitWindow,
    closeImageSplit,
    createLongCaptureFromSelection,
    finishLongCapture,
    createLongCaptureController,
    shutdown,
    setLongOverlayEditing,
    overlaySnapshot,
    applyOverlayBounds,
    controllerSnapshot,
    controllerAction
  }
}

module.exports = {
  createLongCaptureDomain,
  normalizeControllerPreview,
  nativeLongControllerTakeoverEnabled
}
