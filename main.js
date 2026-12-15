const { performance } = require('node:perf_hooks')
const mainModuleStartedAt = performance.now()
const {
  app,
  BrowserWindow,
  clipboard,
  crashReporter,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  powerMonitor,
  safeStorage,
  screen,
  shell,
  Tray,
  utilityProcess, protocol, session
} = require('electron')
const fs = require('fs')
const path = require('path')
const { prepareDataRoot, removeProvisionalRoot } = require('./main/services/data-root-bootstrap')
const { configureE2eEnvironment } = require('./main/services/e2e-bootstrap')
const { relaunchApplication } = require('./main/services/relaunch-application')
const {
  rollbackPendingMigration,
  verifyAndFinalizeMigration
} = require('./main/services/data-root-migration')
const { ManagedWriterCoordinator } = require('./main/services/managed-writer-coordinator')
const { createAppLogger } = require('./main/services/app-logger')
const { createMainWindowReclaim } = require('./main/services/main-window-reclaimer')
const { PerformanceMonitor } = require('./main/services/performance-monitor')
const { DiagnosticsService } = require('./main/services/diagnostics-service')
const {
  createComponentLister,
  createInstallTypeResolver,
  createSensitiveValueCollector
} = require('./main/services/diagnostics-bootstrap')
const { SettingsService } = require('./main/services/settings-service')
const { DEFAULT_SETTINGS } = require('./main/services/settings-defaults')
const { HistoryService } = require('./main/services/history-service')
const { createCaptureDocumentService } = require('./main/services/capture-document-service')
const { ensureDirectory: ensureDirectorySync } = require('./main/services/fs-utils')
const imageBufferUtils = require('./main/services/image-buffer')
const captureNaming = require('./main/services/capture-naming')
const { CAPTURE_PREFIX } = captureNaming
const { ShortcutService } = require('./main/services/shortcut-service')
const { createShortcutDomain } = require('./main/domains/shortcuts')
const { createProxyBridgeController } = require('./main/services/proxy-bridge-controller')
// Feature A (docs/plans/2026-10-25-snow-apps-feature-development-plan.md §4): every produced file
// is registered once and afterwards addressed by resultId, so "open / copy address / reveal" never
// becomes a generic open-any-path primitive. Feature B (§5): the region/preset channels; the
// remembered-region *write* stays a domain-internal action, so there is no channel for it.
const {
  createExportResultForApp,
  createRecordingExportRef,
  createRecordingMediaProbe,
  createRegionPreferencesForApp
} = require('./main/services/feature-services-bootstrap')
const { registerAllIpc } = require('./main/ipc')
const { createTrayController } = require('./main/domains/tray')
const { createOcrIpcController } = require('./main/ipc/ocr-ipc')
const { getParagraphNativeSession } = require('./main/services/paragraph-native-session')
// R2/R3 (docs/plans/2026-11-03-recording-r1-r3-contracts.md §8/§9): the workbench/records channels
// (main role) and the standalone editor channels (record-editor role).
const { createUpdateDomain } = require('./main/domains/update')
const { createSecureIpcMain } = require('./main/services/ipc-security')
const { createLocalWindowFactory } = require('./main/services/window-security')
const { windowBackdropColor, trackWindowBackdrop, applyWindowBackdropToTracked } = require('./main/services/window-backdrop')
const { name: applicationName } = require('./package.json')
protocol.registerSchemesAsPrivileged([{ scheme: 'highlighter-clipboard', privileges: { standard: true, secure: true, supportFetchAPI: false } }])
const e2eContext = configureE2eEnvironment({ app })
const dataRootContext = prepareDataRoot({ app, applicationName })
const activePaths = dataRootContext.paths
const { execFile, spawn } = require('child_process')
const crypto = require('node:crypto')
const Store = require('electron-store')
const { OcrService } = require('./main/services/ocr-service')
const { EverythingService } = require('./main/services/everything-service')
const { createEverythingServiceGetter } = require('./main/services/everything-service-getter')
const { createFakeEverythingQuery } = require('./main/services/e2e-fake-everything')
const { RecordingService } = require('./main/services/recording-service')
const { LongCaptureSession } = require('./main/services/long-capture-session')
const { findNativeDisplay, getNativeDisplayBounds, readPngSize } = require('./main/services/capture-geometry')
const { listNativeDisplays } = require('./main/services/native-display-list'); const { createNativeCapture } = require('./main/services/native-capture')
const { buildTableFromOcr } = require('./capture/recognition-utils')
const { createPinDomain } = require('./main/domains/pin')
const { createCaptureDomain, nativeCaptureCanvasEnabled } = require('./main/domains/capture')
const { createLongCaptureDomain, nativeLongControllerTakeoverEnabled } = require('./main/domains/long-capture')
const { createRecordDomain, createRecordingProjectRef } = require('./main/domains/record')
const { createRecognitionDomain } = require('./main/domains/recognition')
const { createSearchDomain } = require('./main/domains/search')
const { createClipboardDomain } = require('./main/domains/clipboard')
const { createFileIconLookup } = require('./main/services/file-icon-lookup')
const { createSelectionDomain } = require('./main/domains/selection')
const { createDataRootDomain } = require('./main/domains/data-root')
const { createSettingsEffects } = require('./main/domains/settings-effects')
const aiClient = require('./main/services/ai')
const { createFunctionRouter } = require('./main/services/function-router')
const { createSettingsNormalizer } = require('./main/services/settings-normalize')
const { createFfmpegPathResolver } = require('./main/services/ffmpeg-path')
const { createImageFileSaver } = require('./main/services/image-file-save')
const { createWindowActions } = require('./main/services/window-actions')
const { createCursorProvider } = require('./main/services/cursor-provider')
// P0-1-T6：主进程文案的 i18n 入口（加载 shared/locales/*.js 并提供 t/setLanguage）。
const { setLanguage, t } = require('./main/services/i18n-bootstrap')
const {
  migrateAiSettings,
  resolveAiAssignment
} = require('./main/services/ai-providers')
const { migrateAppearanceSettings } = require('./main/services/appearance-migration')
const { migrateShortcutSettings } = require('./main/services/shortcut-migration')
const defaultHistoryDirectory = activePaths?.history || path.join(app.getPath('userData'), 'capture-history')
const normalizeSettings = createSettingsNormalizer({ defaultHistoryDirectory })
const resolveFfmpegPath = createFfmpegPathResolver({ log, isPackaged: () => app.isPackaged })
const conversationsDirectory = activePaths?.conversations || path.join(app.getPath('userData'), 'conversations')
const logFile = activePaths ? path.join(activePaths.logs, 'app.log') : path.join(app.getPath('userData'), 'app.log')
const applicationSessionId = crypto.randomUUID()
const crashDumpsPath = activePaths
  ? path.join(activePaths.runtime, 'crash-dumps')
  : path.join(app.getPath('userData'), 'runtime', 'crash-dumps')
fs.mkdirSync(crashDumpsPath, { recursive: true })
app.setPath('crashDumps', crashDumpsPath)
crashReporter.start({
  productName: 'Highlighter',
  uploadToServer: false,
  globalExtra: { sessionId: applicationSessionId }
})
let store = null
let settingsService = null
let historyService = null, captureDocumentService = null
let diagnosticsService = null
let updateDomain = null
let sessionExitRecorded = false
let backgroundShutdown = 'idle'
let proxyBridgeController = null
// Feature A/B singletons. Both are created after the settings store exists (they read settings) and
// are read lazily by the domains through the accessors below, so a capture window created during
// startup cannot see a half-built service.
let exportResultService = null
let regionPreferences = null

function initializeStore() {
  if (store) return store
  const storeOptions = {
    defaults: {
      settings: DEFAULT_SETTINGS,
      captureHistory: []
    }
  }
  if (activePaths) storeOptions.cwd = activePaths.config
  store = new Store(storeOptions)
  settingsService = new SettingsService({
    store,
    safeStorage,
    defaults: DEFAULT_SETTINGS,
    migrateSettings: (settings, context) => {
      const ai = migrateAiSettings(settings, context)
      const appearance = migrateAppearanceSettings(ai.settings)
      const shortcuts = migrateShortcutSettings(appearance.settings, { log })
      return {
        settings: shortcuts.settings,
        changed: ai.changed || appearance.changed || shortcuts.changed
      }
    },
    normalizeSettings,
    onCredentialError: (error) => console.warn('Unable to access encrypted credentials:', error.message || String(error))
  })
  historyService = new HistoryService({
    store,
    nativeImage,
    sharp: (...args) => require('sharp')(...args),
    getSettings,
    assertWritable: assertManagedDataWritable,
    defaultHistoryDirectory,
    makeCaptureName,
    onChanged: (detail) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('history:changed', detail)
    },
    log
  })
  captureDocumentService = createCaptureDocumentService({ historyService, getSettings, assertWritable: assertManagedDataWritable, log })
  // Feature A/B services: construction lives in main/services/feature-services-bootstrap.js so the
  // assembly layer stays within its line ceiling (see the module header for the two decisions that
  // actually matter - the crypto preset id and the injected display provider).
  exportResultService = createExportResultForApp({ path, fs, shell, clipboard, log })
  regionPreferences = createRegionPreferencesForApp({ getSettings, settingsService, log, screen })
  selectionDomain.ensureConversationStore()
  return store
}
let mainWindow = null
let firstMainWindowReady = true
let ocrService = null
let recordingService = null
const getSearchFileIcon = createFileIconLookup({ app, log })
const managedRecordingWriters = new ManagedWriterCoordinator()
let dataRootMigrationInProgress = false
let pinDomain = null
let captureDomain = null
let cursorProvider = null
let longCaptureDomain = null
let recordDomain = null
let recognitionDomain = null
let searchDomain = null
let clipboardDomain = null
let selectionDomain = null
let dataRootDomain = null
let functionRouter = null
let settingsEffects = null
const isWin = process.platform === 'win32'

// Shared mutable service handles. The refs let domains that need to stop or
// replace a lazily created service without main.js owning the call.
const ocrServiceRef = {
  get: () => ocrService,
  set: (value) => { ocrService = value }
}
const recordingServiceRef = {
  get: () => recordingService,
  set: (value) => { recordingService = value }
}
const dataRootMigrationState = {
  get: () => dataRootMigrationInProgress,
  set: (value) => { dataRootMigrationInProgress = value }
}
function shouldFilterApp(programName) {
  const value = String(programName || '').toLowerCase()
  return value.includes('highlighter') || value.includes('划词助手') || value.includes('huacizhushou')
}
function getOcrService() {
  if (backgroundShutdown !== 'idle') throw new Error('OCR 引擎正在退出')
  if (dataRootMigrationInProgress) throw new Error('数据目录正在迁移，请稍候')
  if (ocrService) return ocrService
  const resourceRoot = app.isPackaged ? process.resourcesPath : __dirname
  const ocrSettings = getSettings().ocr || {}
  ocrService = new OcrService({
    sidecarPath: path.join(resourceRoot, 'native', 'ocr', 'HighlighterOcrSidecar.exe'),
    modelDir: path.join(resourceRoot, 'ocr', 'models', 'ppocr-v4-ch'),
    tempDir: activePaths?.ocrCache || path.join(app.getPath('temp'), 'Highlighter', 'ocr'),
    idleTimeoutMs: ocrSettings.idleTimeoutMs,
    isArenaReclaimAllowed: () => !dataRootMigrationInProgress && backgroundShutdown === 'idle' && !isHistoryOcrBusy(),
    log
  })
  return ocrService
}
async function recognizeWithPerformance(imageBuffer, options, source) {
  const token = performanceMonitor.begin('ocr.recognize', {
    source: String(source || 'unknown'),
    inputBytes: Buffer.isBuffer(imageBuffer) ? imageBuffer.length : Number(imageBuffer?.byteLength) || 0
  })
  try {
    const result = await getOcrService().recognize(imageBuffer, options)
    performanceMonitor.finish(token, {
      outcome: 'success',
      cached: result?.cached === true,
      engineDurationMs: Number(result?.durationMs) || 0
    })
    return result
  } catch (error) {
    performanceMonitor.finish(token, { outcome: 'error', errorName: error?.name || 'Error' })
    throw error
  }
}

function getRecordingService() {
  if (dataRootMigrationInProgress) throw new Error('数据目录正在迁移，请稍候')
  if (recordingService) return recordingService
  recordingService = new RecordingService({
    tempRoot: activePaths?.recordingCache || path.join(app.getPath('userData'), 'temp', 'recordings'),
    ffmpegPath: resolveFfmpegPath(),
    // The trim UI's ONLY source of truth for the recording's length. Without a probe the service
    // reports `probe-unavailable` for every recording, the trim panel shows 00:00.0 and the export
    // button never enables - while "Save MP4" keeps working, because it uses transcode() and never
    // probes. That asymmetry ("I can save but not export") was the real-device report; the probe was
    // only ever wired into the export queue, never into this service.
    probe: createRecordingMediaProbe({ getFfmpegPath: resolveFfmpegPath, log }),
    log
  })
  return recordingService
}

// Feature E (plan §8.1/§8.3): lazy export queue handle; both collaborators are created later.
const recordingExportRef = createRecordingExportRef({
  getRecordingService: () => getRecordingService(),
  getFfmpegPath: resolveFfmpegPath,
  writerCoordinator: managedRecordingWriters,
  getExportResultService: () => exportResultService,
  log
})
// R1 (contracts §6/§7): lazy handle for the persistent recording-project service. Its root is the
// managed `recordings/` directory (never a cache); the domain degrades to a code if it is unavailable.
const recordingProjectRef = createRecordingProjectRef({ root: activePaths?.recordings || path.join(app.getPath('userData'), 'recordings'), log })

function getSettings() {
  return settingsService.getSettings()
}

function isGameModeEnabled(settings = null) {
  const currentSettings = settings || (settingsService ? getSettings() : null)
  return currentSettings?.system?.gameMode === true
}

function assertGameModeDisabled() {
  if (isGameModeEnabled()) {
    throw new Error('游戏模式已开启，请先通过托盘菜单关闭游戏模式')
  }
}

function persistSettings(settings, options) {
  return settingsService.persistSettings(settings, options)
}

function assertManagedDataWritable() {
  if (dataRootMigrationInProgress) throw new Error('数据目录正在迁移，请稍候')
}

const writeAppLog = createAppLogger({
  filePath: logFile,
  // F01: reads the cached settings snapshot instead of the store. This predicate runs for EVERY
  // log line and a raw store.get() re-reads and re-parses config.json each time. It is only the
  // startup migration window (before the service is assigned) that has no snapshot yet.
  isEnabled: () => !dataRootMigrationInProgress && !!store && settingsService?.getSettings().system?.runLog !== false,
  sessionId: applicationSessionId,
  version: app.getVersion(),
  consoleLike: app.isPackaged ? null : console
})

const performanceMonitor = new PerformanceMonitor({
  logger: writeAppLog,
  getAppMetrics: () => app.getAppMetrics()
})

function log(...args) {
  writeAppLog(...args)
}

const collectDiagnosticSensitiveValues = createSensitiveValueCollector({
  getStore: () => store,
  getSettings: () => getSettings()
})

const getInstallType = createInstallTypeResolver({
  app,
  path,
  isPortable: () => dataRootContext.portable
})

function getUpdateInstallReadiness() {
  if (dataRootMigrationInProgress) return { ok: false, reason: '数据目录正在迁移，请完成后重试。' }
  if (captureDomain?.isTaskActive()) return { ok: false, reason: '截图任务仍在进行，请完成或关闭后重试。' }
  if (longCaptureDomain?.isTaskActive()) return { ok: false, reason: '长截图任务仍在进行，请完成或关闭后重试。' }
  if (recordDomain?.isTaskActive()) return { ok: false, reason: '录屏任务仍在进行，请完成或关闭后重试。' }
  if (ocrService?.inFlight?.size) return { ok: false, reason: 'OCR 正在识别，请完成后重试。' }
  if (managedRecordingWriters.inFlight.size) return { ok: false, reason: '媒体文件仍在写入，请完成后重试。' }
  if (selectionDomain?.isProcessing()) return { ok: false, reason: '划词处理任务仍在进行，请完成后重试。' }
  return { ok: true }
}

// D01/D06: the updater's lifecycle lives in main/domains/update; this factory call is
// the only assembly left here. It stays lazy so a default (offline) install never
// requires electron-updater at all.
function getUpdateDomain() {
  if (!updateDomain) {
    updateDomain = createUpdateDomain({
      app,
      getSettings,
      getInstallType,
      openDownloadPage: () => shell.openExternal('https://github.com/SherUnlocked-4869/Highlighter/releases'),
      canInstall: async () => getUpdateInstallReadiness(),
      prepareInstall: async () => {
        await managedRecordingWriters.waitForIdle()
        const readiness = getUpdateInstallReadiness()
        if (!readiness.ok) throw new Error(readiness.reason)
        markSessionClean('update-install')
      },
      notify: (snapshot) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update:status', snapshot)
      },
      log
    })
  }
  return updateDomain
}

function resolveUpdateService() {
  return getUpdateDomain().resolve()
}

const getDiagnosticComponents = createComponentLister({
  app,
  path,
  // Packaged builds carry the native sidecars beside process.resourcesPath; a
  // development tree resolves them from the checkout, exactly as before.
  getResourceRoot: () => (app.isPackaged ? process.resourcesPath : __dirname),
  resolveFfmpegPath
})

function initializeDiagnostics() {
  if (diagnosticsService) return diagnosticsService
  const dataRoot = activePaths?.root || app.getPath('userData')
  diagnosticsService = new DiagnosticsService({
    sessionId: applicationSessionId,
    version: app.getVersion(),
    paths: {
      dataRoot,
      logs: activePaths?.logs || path.dirname(logFile),
      logFile,
      runtime: activePaths?.runtime || path.join(dataRoot, 'runtime'),
      crashDumps: crashDumpsPath,
      userProfile: app.getPath('home'),
      temp: app.getPath('temp'),
      resources: process.resourcesPath,
      appRoot: app.getAppPath()
    },
    screen,
    getAppInfo: () => ({
      name: app.getName(),
      version: app.getVersion(),
      packaged: app.isPackaged,
      installType: getInstallType()
    }),
    getComponents: getDiagnosticComponents,
    getSensitiveValues: collectDiagnosticSensitiveValues,
    getUpdateStatus: () => getUpdateDomain().getStatus(),
    log
  })
  const session = diagnosticsService.startSession()
  writeAppLog.event('session-start', {
    previousExit: session.previousExit,
    installType: getInstallType(),
    crashUploadEnabled: false
  })
  return diagnosticsService
}

function markSessionClean(exitType = 'clean') {
  if (!diagnosticsService || sessionExitRecorded) return false
  try {
    writeAppLog.event('session-end', { exitType })
    sessionExitRecorded = diagnosticsService.markClean(exitType)
  } catch (error) {
    log('Unable to mark diagnostics session clean:', error.message || String(error))
    return false
  }
  return sessionExitRecorded
}

function authorizeIpcRole(role, win) {
  if (role === 'main') return win === mainWindow
  if (role === 'toolbar') return selectionDomain?.ownsToolbarWindow(win) === true
  if (role === 'action') return selectionDomain?.ownsActionWindow(win) === true
  if (role === 'capture') return captureDomain?.ownsWindow(win) === true
  if (role === 'long-capture') return longCaptureDomain?.ownsControllerWindow(win) === true
  if (role === 'long-overlay') return longCaptureDomain?.ownsOverlayWindow(win) === true
  if (role === 'pin') return pinDomain?.ownsWindow(win) === true
  if (role === 'image-split') return longCaptureDomain?.ownsImageSplitWindow(win) === true
  if (role === 'recognition') return recognitionDomain?.ownsWindow(win) === true
  if (role === 'clipboard') return clipboardDomain?.ownsWindow(win) === true
  if (role === 'search') return searchDomain?.ownsWindow(win) === true
  if (role === 'record') return recordDomain?.ownsControlWindow(win) === true
  if (role === 'record-frame') return recordDomain?.ownsFrameWindow(win) === true
  if (role === 'record-editor') return recordDomain?.ownsEditorWindow(win) === true
  return false
}

const secureIpcMain = createSecureIpcMain({
  ipcMain,
  BrowserWindow,
  rootDirectory: __dirname,
  authorizeRole: authorizeIpcRole,
  onBlocked: ({ channel, reason, role, win }) => {
    log('IPC sender blocked:', { channel, reason, role: role || '' })
    // A superseded capture window can never receive its init payload, so close
    // it right away instead of letting it linger invisibly until the watchdog.
    if (channel === 'capture:ready' && reason === 'window-owner-mismatch' && win && !win.isDestroyed() && !captureDomain?.ownsWindow(win)) {
      win.close()
    }
  }
})

const mainWindowReclaim = createMainWindowReclaim({
  ipcMain: secureIpcMain, app,
  getWindow: () => mainWindow,
  log,
  // A migration, a recording, a capture and a long capture all count as work the reclaimer
  // must not throw away by hiding the main window.
  isBusy: () => dataRootMigrationInProgress === true ||
    recordDomain?.isTaskActive?.() === true || recordDomain?.isRecordingDraining?.() === true ||
    captureDomain?.isTaskActive?.() === true ||
    longCaptureDomain?.isTaskActive?.() === true
})
const deviceBattery = require('./main/services/device-battery-feature').install({
  ipcMain: secureIpcMain,
  app,
  powerMonitor,
  windowState: mainWindowReclaim.getState(),
  getMainWindow: () => mainWindow,
  stateDirectory: dataRootContext.locatorDirectory,
  appRoot: __dirname,
  log,
  e2eContext
})

const shortcutService = new ShortcutService({
  globalShortcut,
  executeFunction: (name) => functionRouter.executeFunction(name),
  log
})

// Thin delegations, declared once: main.js is at a hard line ceiling, and each of
// these used to be a three-line wrapper around the very same function.
const { imageDataToBuffer, dataUrlToBuffer, bufferToDataUrl } = imageBufferUtils
const ensureDirectory = ensureDirectorySync

// The extended signature is a pass-through: `ext` and `nameSettings` are read by
// the module, and callers that omit them keep the legacy `*.png` shape. That is
// how the history and long-capture paths opt into screenshot.nameTemplate while
// the recorder deliberately stays on the legacy format.
function makeCaptureName(prefix = CAPTURE_PREFIX, ext, nameSettings) {
  return captureNaming.makeCaptureName(prefix, ext, nameSettings)
}

function persistHistory(imageData, meta = {}) {
  return typeof imageData === 'string'
    ? historyService.persistDataUrl(imageData, meta)
    : historyService.persistBuffer(imageDataToBuffer(imageData), meta)
}

async function persistHistoryFile(sourcePath, meta = {}) {
  return historyService.persistFile(sourcePath, meta)
}

// M2/W4: the wrapper moved into window-security so every window still goes through the one locked factory.
const createLocalWindow = createLocalWindowFactory({ BrowserWindow, onBlocked: ({ url, reason }) => log(`Window ${reason}:`, url) })

// Shell and window actions that are pure delegation: the module owns the URL
// safety re-check, the display snapshot and the pickers, so main.js only wires
// the Electron handles. The two providers keep main.js's own expressions.
const windowActions = createWindowActions({
  app, shell, screen, desktopCapturer, dialog, isWin, getSettings, log,
  getDataRoot: () => activePaths?.root || app.getPath('userData'),
  isAutomationEnabled: () => e2eContext.enabled
})
const positionAutomationWindow = windowActions.positionAutomationWindow
const ocrController = createOcrIpcController({
  getSettings,
  getOcrService,
  imageDataToBuffer,
  recognizeWithPerformance,
  aiClient,
  resolveAiAssignment,
  nativeSession: getParagraphNativeSession(),
  openNativeParagraph: (payload) => guiHost?.enabled?.() === true && guiHost.openWindow('paragraph-review', payload).ok === true,
  canOpenNativeParagraph: () => guiHost?.enabled?.() === true,
  closeNativeParagraph: () => guiHost?.closeWindow?.('paragraph-review')
})

pinDomain = createPinDomain({
  app, BrowserWindow, openOcrSettings: () => createMainWindow('settings-general'),
  clipboard,
  nativeImage,
  screen,
  Menu,
  path,
  rootDirectory: __dirname,
  createLocalWindow,
  getSettings, getDataRoot: () => activePaths?.root || app.getPath('userData'),
  saveImageBuffer: (buffer) => saveImageBuffer(buffer),
  createRecognitionWindow: (...args) => recognitionDomain.createRecognitionWindow(...args),
  getCreateCaptureWindow: () => (...args) => captureDomain.createCaptureWindow(...args),
  recognizePin: ocrController.recognizePin,
  log,
  // Native pin window: the pin domain owns state, the Rust `--window pin`
  // process draws the picture. Without the native host enabled the WebView
  // path is unchanged.
  getNativePinSession: () => require('./main/services/pin-native-session').getPinNativeSession(),
  canOpenNativePin: () => guiHost?.enabled?.() === true,
  canOpenNativeLivePin: () => guiHost?.enabled?.() === true && process.env.HIGHLIGHTER_NATIVE_PIN_LIVE === '1',
  openNativePin: (payload, hooks) => guiHost?.enabled?.() === true &&
    guiHost.openWindow('pin', payload, { key: payload?.pinId, onExit: hooks?.onExit })?.ok === true,
  closeNativePin: (pinId) => guiHost?.closeWindow?.('pin', pinId),
  // A07/D05 (14/18): a pin layout or retained-pin change rebuilds the tray snapshot.
  ipcMain: secureIpcMain, onPinLayoutChange: () => createTrayIcon(), onRecoverableChange: () => createTrayIcon()
})
// P0-2-T2: lazy cursor-shape provider (no helper process until a capture asks).
cursorProvider = createCursorProvider({ app, spawn, log, rootDirectory: __dirname })
captureDomain = createCaptureDomain({
  app,
  spawn,
  execFile,
  fs,
  path,
  screen,
  BrowserWindow,
  desktopCapturer,
  nativeImage,
  clipboard,
  dialog,
  performance,
  rootDirectory: __dirname,
  isWin,
  createLocalWindow,
  getSettings,
  log,
  assertGameModeDisabled,
  nativeCapture: createNativeCapture({ execFile }),
  listNativeDisplays, findNativeDisplay,
  getNativeDisplayBounds,
  readPngSize,
  shouldFilterApp,
  pinDomain,
  createRecordWindow: (...args) => recordDomain.createRecordWindow(...args),
  createLongCaptureFromSelection: (...args) => longCaptureDomain.createLongCaptureFromSelection(...args),
  isLongCaptureActive: () => longCaptureDomain?.isTaskActive?.() === true, isRecordingActive: () => recordDomain?.getActiveState?.() != null,
  createRecognitionWindow: (...args) => recognitionDomain.createRecognitionWindow(...args),
  persistHistory: (...args) => persistHistory(...args),
  saveImageBuffer: (...args) => saveImageBuffer(...args),
  imageDataToBuffer,
  dataUrlToBuffer,
  bufferToDataUrl,
  performanceMonitor, getMainWindow: () => mainWindow,
  cursorProvider,
  getCaptureDocumentService: () => captureDocumentService,
  // Feature A: export-result registry is created inside initializeStore() after this domain; a resolver keeps order free.
  getExportResultService: () => exportResultService,
  canOpenNativeCaptureToolbar: () => guiHost?.enabled?.() === true, closeNativeCaptureToolbar: () => guiHost?.closeWindow?.('capture-toolbar'),
  openNativeCaptureToolbar: (payload, hooks) => guiHost?.enabled?.() === true &&
    guiHost.openWindow('capture-toolbar', payload, { onExit: hooks?.onExit })?.ok === true,
  canOpenNativeCaptureCanvas: () => guiHost?.enabled?.() === true && nativeCaptureCanvasEnabled(),
  closeNativeCaptureCanvas: () => guiHost?.closeWindow?.('capture-canvas'),
  openNativeCaptureCanvas: (payload, hooks) => guiHost?.enabled?.() === true &&
    guiHost.openWindow('capture-canvas', payload, { onExit: hooks?.onExit })?.ok === true
})
longCaptureDomain = createLongCaptureDomain({
  app,
  desktopCapturer,
  path,
  screen,
  dialog,
  clipboard,
  nativeImage,
  fs,
  rootDirectory: __dirname,
  createLocalWindow,
  getSettings,
  log,
  assertManagedDataWritable,
  isMigrationInProgress: () => dataRootMigrationInProgress,
  LongCaptureSession, getLongCaptureTempRoot: () => activePaths?.longCaptureCache || app.getPath('temp'),
  openNativeImageSplit: (payload) => guiHost?.enabled?.() === true && guiHost.openWindow('image-split', payload).ok === true,
  canOpenNativeImageSplit: () => guiHost?.enabled?.() === true, canOpenNativeLongOverlay: () => guiHost?.enabled?.() === true,
  openNativeLongOverlay: (payload, hooks) => guiHost?.enabled?.() === true &&
    guiHost.openWindow('long-capture-overlay', payload, { onExit: hooks?.onExit })?.ok === true,
  closeNativeLongOverlay: () => guiHost?.closeWindow?.('long-capture-overlay'),
  canOpenNativeLongController: () => guiHost?.enabled?.() === true && nativeLongControllerTakeoverEnabled(),
  openNativeLongController: (p, h) => guiHost?.enabled?.() === true && guiHost.openWindow('long-capture-controller', p, { onExit: h?.onExit })?.ok === true,
  closeNativeLongController: () => guiHost?.closeWindow?.('long-capture-controller'),
  captureDomain,
  pinDomain, persistHistoryFile: (...args) => persistHistoryFile(...args),
  ensureDirectory, makeCaptureName,
  LONG_CAPTURE_PREFIX: captureNaming.LONG_CAPTURE_PREFIX,
  updateSettings: (patch) => settingsService.updateSettings(patch)
})
recordDomain = createRecordDomain({
  app,
  desktopCapturer,
  path,
  screen,
  dialog,
  BrowserWindow,
  pinDomain, rootDirectory: __dirname,
  createLocalWindow,
  getSettings,
  log,
  assertGameModeDisabled,
  assertManagedDataWritable,
  getRecordingService: () => getRecordingService(),
  peekRecordingService: () => recordingService,
  managedRecordingWriters,
  makeCaptureName,
  VIDEO_CAPTURE_PREFIX: captureNaming.VIDEO_CAPTURE_PREFIX,
  performanceMonitor,
  // Feature E (plan §8.1-§8.4): export queue + feature-A registrar for the result bar.
  getRecordingExportService: () => recordingExportRef.get(),
  getExportResultService: () => exportResultService,
  // Feature B (plan §5.1): the record domain remembers its own last region (a domain-internal write,
  // not a channel). Resolver for the same construction-order reason as the other services.
  getRegionPreferences: () => regionPreferences,
  // R1 (contracts §6): persistent projects. Resolver like the export queue: created on first use.
  getRecordingProjectService: () => recordingProjectRef.get(),
  // R2/R3 (contracts §10): the few assembly-side collaborators the workbench/editor need. One
  // resolver keeps main.js under its line ceiling; every member is optional in the domain.
  getRecordingWorkbench: () => ({
    shell,
    updateSettings: (patch) => settingsService.updateSettings(patch),
    createMainWindow: (route) => createMainWindow(route), notifyRecordingEnded: (...args) => mainWindowReclaim.notifyRecordingEnded(...args),
    backdropColor: () => windowBackdropColor(getSettings(), nativeTheme),
    createRegionSelection: (...args) => captureDomain.createCaptureWindow(...args),
    positionAutomationWindow,
    refreshTray: () => createTrayIcon()
  }),
  canOpenNativeRecordControl: () => guiHost?.enabled?.() === true, closeNativeRecordControl: () => guiHost?.closeWindow?.('record-control'),
  openNativeRecordControl: (payload, hooks) => guiHost?.enabled?.() === true &&
    guiHost.openWindow('record-control', payload, { onExit: hooks?.onExit })?.ok === true,
  canOpenNativeEditor: () => guiHost?.enabled?.() === true,
  openNativeEditor: (payload, hooks) => guiHost?.enabled?.() === true && guiHost.openWindow(
    'record-editor', payload, { key: payload?.project?.id, onExit: hooks?.onExit })?.ok === true,
  closeNativeEditor: projectId => guiHost?.closeWindow?.('record-editor', projectId),
  utilityProcess // R5 §2.1: the event-track hook runs in its own utility process (like the selection hook)
})
recognitionDomain = createRecognitionDomain({
  path,
  rootDirectory: __dirname,
  BrowserWindow,
  clipboard,
  createLocalWindow,
  getSettings,
  openNativeRecognition: (payload) => guiHost?.enabled?.() === true && guiHost.openWindow('recognition', payload).ok === true,
  canOpenNativeRecognition: () => guiHost?.enabled?.() === true,
  openNativeDocument: (payload) => guiHost?.enabled?.() === true && guiHost.openWindow('document-recognition', payload).ok === true,
  canOpenNativeDocument: () => guiHost?.enabled?.() === true,
  dataUrlToBuffer,
  recognizeWithPerformance: (...args) => recognizeWithPerformance(...args),
  buildTableFromOcr,
  // Feature A: same lazy resolver as the capture domain (see above).
  getExportResultService: () => exportResultService
})
searchDomain = createSearchDomain({
  path,
  rootDirectory: __dirname,
  screen,
  clipboard,
  nativeTheme,
  shell,
  BrowserWindow,
  createLocalWindow,
  getSettings,
  log,
  assertGameModeDisabled,
  isGameModeEnabled,
  getEverythingService: () => getEverythingService(),
  positionAutomationWindow,
  getSearchFileIcon,
  openNativeSearch: () => guiHost?.enabled?.() === true && guiHost.openWindow('search').ok === true,
  closeNativeSearch: () => guiHost?.closeWindow?.('search'),
  isNativeSearchOpen: () => guiHost?.isWindowRunning?.('search') === true
})
selectionDomain = createSelectionDomain({
  clipboardNeedsSelectionHook: () => clipboardDomain?.requiresSelectionHook(),
  BrowserWindow,
  clipboard,
  screen,
  shell,
  nativeTheme,
  powerMonitor,
  utilityProcess, enableNativeSelectionBackend: !e2eContext.enabled,
  createLocalWindow,
  rootDirectory: __dirname,
  isWin,
  getSettings,
  updateSettings: (patch) => settingsService.updateSettings(patch),
  createTrayIcon,
  createMainWindow,
  getPinDomain: () => pinDomain,
  isGameModeEnabled,
  shouldFilterApp,
  conversationsDirectory,
  openNativeAction: (payload) => guiHost?.enabled?.() === true && guiHost.openWindow('action', payload).ok === true,
  canOpenNativeAction: () => guiHost?.enabled?.() === true,
  log
})
clipboardDomain = createClipboardDomain({
  app, BrowserWindow, screen, nativeTheme, session, dialog, powerMonitor,
  ipcMain: secureIpcMain, rootDirectory: __dirname,
  directory: activePaths?.clipboard || path.join(app.getPath('userData'), 'clipboard'),
  getSettings, updateSettings: (patch) => settingsService.updateSettings(patch),
  getHook: () => selectionDomain.hookService(), createLocalWindow,
  openNativePanel: () => guiHost?.enabled?.() === true && guiHost.openWindow('clipboard').ok === true,
  closeNativePanel: () => guiHost?.closeWindow?.('clipboard'),
  isNativePanelOpen: () => guiHost?.isWindowRunning?.('clipboard') === true,
  positionAutomationWindow, isGameModeEnabled,
  isMigrationInProgress: () => dataRootMigrationState.get(), automation: e2eContext.enabled,
  // N02b: clipboard image actions reuse the pin domain and the shared OCR service.
  getPinDomain: () => pinDomain, getOcrService: () => getOcrService()
})
settingsEffects = createSettingsEffects({
  app,
  registerShortcuts,
  applyGameModeState,
  createTrayIcon,
  // D01: resolve, so enabling "auto check updates" can arm the timer on a session that
  // never constructed the updater; `peekUpdateService` lets the off path avoid that.
  getUpdateService: () => resolveUpdateService(),
  peekUpdateService: () => updateDomain?.peek() || null,
  ocrServiceRef,
  getOcrService,
  // A theme change has to reach every tracked window's native backdrop, not only the main one.
  broadcastActionAppearance: (settings) => { applyWindowBackdropToTracked(settings, nativeTheme); selectionDomain.broadcastActionAppearance(settings) },
  // P0-1-T2：语言切换广播到所有窗口（主→渲染；按方案 §2.2 不登记 IPC_SURFACES）。
  broadcastInterfaceLanguage: (language) => {
    // 主进程自己的文案（托盘/更新/状态）也要跟着切；托盘 label 在构建时求值，
    // 由 settings-effects 的 `language.tray` effect 负责重建。
    setLanguage(language)
    for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.send('i18n:language', language)
  },
  searchDomain,
  selectionHookServiceRef: {
    get: () => selectionDomain.hookService(), refresh: () => selectionDomain.refreshSelectionBackend()
  },
  syncConversationStore: () => selectionDomain.syncConversationStore(),
  applySelectionEnabled: () => { if (!e2eContext.enabled) selectionDomain.applySelectionEnabled() },
  getClipboardDomain: () => clipboardDomain,
  log
})

dataRootDomain = createDataRootDomain({
  app,
  dialog,
  fs,
  path,
  shell,
  dataRootContext,
  getSettings,
  persistSettings,
  isMigrationInProgress: () => dataRootMigrationState.get(),
  setMigrationInProgress: (value) => dataRootMigrationState.set(value),
  ocrServiceRef,
  recordingServiceRef,
  getOcrService,
  recordDomain,
  longCaptureDomain,
  managedRecordingWriters, selectionDomain, getClipboardDomain: () => clipboardDomain,
  removeProvisionalRoot,
  markSessionClean,
  log
})

functionRouter = createFunctionRouter({
  app,
  clipboard,
  dialog,
  nativeImage,
  screen,
  shell,
  captureDomain,
  pinDomain,
  // P0-6-T4: the click-through fallback resolves the pin domain lazily so a
  // recycled delegate cannot hold a stale reference.
  getPinDomain: () => pinDomain,
  // Owned by the tray bridge controller: the shortcut shares the same toggle so
  // both entry points send the user through the same failure copy.
  getProxyBridge: () => proxyBridgeController,
  getClipboardDomain: () => clipboardDomain,
  recordDomain,
  searchDomain,
  selectionDomain,
  getMainWindow: () => mainWindow,
  createMainWindow,
  toggleMainWindow: () => guiHost?.toggle?.() === true,
  getSettings,
  persistHistory,
  assertGameModeDisabled,
  log
})

// The Index-Translate proxy bridge: the tray toggles it, the controller owns the
// failure copy, the tray refresh and the status broadcast.
proxyBridgeController = createProxyBridgeController({
  getSettings,
  log,
  dialog,
  t,
  createTrayIcon,
  getMainWindow: () => mainWindow
})

function createMainWindow(route = 'home') {
  route = mainWindowReclaim.resolveInitialRoute(route)
  // Native entry: the Rust/egui process owns the settings window. Electron keeps
  // the tray, capture, recording and data-root services alive and is the only
  // writer; the bridge routes every mutation back here.
  if (guiHost.enabled()) {
    void guiHost.open(route)
    return null
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    const startedAt = performance.now()
    deviceBattery.beforeNavigate(route)
    // U05: showing the window cancels a pending idle reclaim armed while it was hidden.
    mainWindowReclaim.disarm()
    mainWindow.show()
    mainWindow.focus()
    mainWindow.webContents.send('app:navigate', route)
    performanceMonitor.record('main-window.reopen', performance.now() - startedAt, { route })
    return mainWindow
  }
  const readyToken = performanceMonitor.begin('main-window.ready', {
    route,
    firstWindow: firstMainWindowReady
  })
  const pagePath = path.join(__dirname, 'config', 'config.html')
  // Opaque: a translucent version was built and rejected twice. The prototype's
  // glass face sits over a drawn desk; behind a real window is the user's desktop,
  // which they rejected — see main/services/window-backdrop.js.
  const win = createLocalWindow(pagePath, {
    role: 'main',
    width: 1120,
    height: 760,
    minWidth: 880,
    minHeight: 620,
    show: !e2eContext.enabled,
    frame: false,
    title: 'Highlighter',
    backgroundColor: windowBackdropColor(getSettings(), nativeTheme),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js')
    }
  })
  mainWindow = trackWindowBackdrop(win)
  win.loadFile(pagePath)
  win.once('ready-to-show', () => {
    if (mainWindow !== win || win.isDestroyed()) return
    positionAutomationWindow(win)
    // U05: the first show goes through ready-to-show, so disarm here too.
    mainWindowReclaim.disarm()
    win.show()
    performanceMonitor.finish(readyToken, {
      moduleElapsedMs: Math.round((performance.now() - mainModuleStartedAt) * 100) / 100
    })
    performanceMonitor.snapshot(firstMainWindowReady ? 'startup-main-window' : 'main-window-recreated')
    firstMainWindowReady = false
  })
  win.webContents.once('did-finish-load', () => {
    if (!win.isDestroyed()) win.webContents.send('app:navigate', route)
  })
  win.on('closed', () => { if (mainWindow === win) mainWindow = null })
  return win
}

// H05 (section 2.5): the tray singleton, asset swap and menu live in main/domains/tray. The
// historical name stays as a delegation because the startup sequence and several contract tests
// call it; every collaborator is a resolver, so the construction order is free.
const trayController = createTrayController({
  Tray,
  Menu,
  app,
  path,
  rootDirectory: __dirname,
  nativeImage,
  nativeTheme,
  t,
  log,
  getSettings, updateSettings: (patch) => settingsService.updateSettings(patch),
  isGameModeEnabled,
  createMainWindow,
  executeFunction: (name) => functionRouter.executeFunction(name),
  getProxyBridge: () => proxyBridgeController,
  getPinDomain: () => pinDomain,
  getRecordDomain: () => recordDomain,
  getSelectionDomain: () => selectionDomain,
  getExportResultService: () => exportResultService,
  setGameModeEnabled
})

function createTrayIcon() {
  return trayController.refresh()
}

// The save flow lives in main/services/image-file-save.js, which owns the
// template-aware naming, the fast-path uniqueness probe and the write itself.
const saveImageBuffer = createImageFileSaver({
  dialog,
  getSettings,
  getPicturesDirectory: () => app.getPath('pictures'),
  rememberDirectory: (directory) => settingsService?.updateSettings({ screenshot: { lastSaveDirectory: directory } }),
  log
})

async function saveDataUrl(dataUrl, options = {}) { return saveImageBuffer(dataUrlToBuffer(dataUrl), options) }

// The lazy singleton moved to main/services/everything-service-getter.js; main.js keeps the
// one-line wrapper so the search domain deps and the quit path read the same instance.
const everythingRef = createEverythingServiceGetter({
  app,
  path,
  rootDirectory: __dirname,
  getActivePaths: () => activePaths,
  getSettings,
  getSearchDomain: () => searchDomain,
  e2eContext,
  log,
  EverythingService,
  createFakeEverythingQuery,
  isMigrationInProgress: () => dataRootMigrationInProgress
})
function getEverythingService() { return everythingRef.get() }

// A03: the rebind transaction (trial before persist) lives in main/domains/shortcuts.
const shortcutDomain = createShortcutDomain({ shortcutService, getSettings, isGameModeEnabled, t })
function registerShortcuts() { return shortcutDomain.register() }
function prepareShortcutPatch(patch) { return shortcutDomain.preparePatch(patch) }

function applyGameModeState(enabled, reason = 'state-change') {
  const gameMode = enabled === true
  registerShortcuts()
  selectionDomain.applyGameMode(gameMode)
  clipboardDomain?.applyGameMode(gameMode)
  if (gameMode) searchDomain.hideSearchWindow()
  createTrayIcon()
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:game-mode-changed', gameMode)
  log('Game mode changed:', { enabled: gameMode, reason })
  return gameMode
}

function setGameModeEnabled(enabled, reason = 'tray') {
  const nextEnabled = enabled === true
  if (isGameModeEnabled() !== nextEnabled) {
    settingsService.updateSettings({ system: { gameMode: nextEnabled } })
  }
  return applyGameModeState(nextEnabled, reason)
}
// H05 (section 2.5): every channel registration is aggregated in main/ipc/index.js. main.js hands
// over the live collaborators only; anything created during startApplication (settings,
// history, export results) is passed as a resolver so registration stays order-independent.
const { isHistoryOcrBusy, guiHost, guiBridge } = registerAllIpc({
  ipcMain: secureIpcMain,
  app,
  path,
  fs,
  clipboard,
  nativeImage,
  dialog,
  BrowserWindow,
  log,
  performanceMonitor,
  windowActions,
  getSettings,
  getSettingsService: () => settingsService,
  getHistoryService: () => historyService,
  getDiagnosticsService: () => diagnosticsService,
  getMainWindow: () => mainWindow,
  getPaths: () => activePaths,
  getExportResultService: () => exportResultService,
  getRegionPreferences: () => regionPreferences,
  getProxyBridge: () => proxyBridgeController,
  getInstallType,
  resolveAiAssignment,
  aiClient,
  settingsEffects,
  preparePatch: prepareShortcutPatch,
  assertWritable: assertManagedDataWritable,
  shortcutService,
  dataRootDomain,
  deviceBattery,
  captureDomain,
  longCaptureDomain,
  recognitionDomain,
  recordDomain,
  searchDomain,
  selectionDomain,
  clipboardDomain,
  ocrController,
  ocrServiceRef,
  functionRouter,
  resolveUpdateService
})

// D26: window:minimize / window:close are the two channels the main page preload owns directly,
// and the close path has to arm the reclaimer, so they stay in the assembly file by design.
secureIpcMain.on('window:minimize', (event) => BrowserWindow.fromWebContents(event.sender)?.minimize())
secureIpcMain.on('window:close', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  selectionDomain.cancelStreamForWindow(win, 'window-hidden')
  win?.hide()
  if (win) mainWindowReclaim.arm()
})
secureIpcMain.assertComplete()

async function startApplication() {
  if (dataRootContext.needsSelection) {
    if (dataRootContext.startupError || !dataRootContext.portable) await dataRootDomain.recoverUnavailableDataRoot()
    else await dataRootDomain.chooseInitialDataRoot()
    return
  }

  const startupToken = performanceMonitor.begin('startup.services-ready')

  let finalization = null
  if (activePaths) {
    const hasPendingMigration = fs.existsSync(dataRootContext.pendingPath)
    try {
      finalization = await verifyAndFinalizeMigration({
        pendingPath: dataRootContext.pendingPath,
        activeRoot: activePaths.root
      })
      if (!finalization.finalized && finalization.cleanupErrors.length) {
        console.warn('Data migration cleanup remains pending:', finalization.cleanupErrors.join('; '))
      }
    } catch (startupError) {
      if (!hasPendingMigration) throw startupError
      app.releaseSingleInstanceLock()
      try {
        await rollbackPendingMigration({
          pendingPath: dataRootContext.pendingPath,
          locatorPath: dataRootContext.locatorPath
        })
      } catch (rollbackError) {
        rollbackError.cause = startupError
        throw rollbackError
      }
      dialog.showErrorBox('Highlighter 启动失败', startupError.message || String(startupError))
      relaunchApplication({ app, dataRootContext })
      app.exit(1)
      return
    }
    initializeStore()
  } else {
    initializeStore()
  }

  if (finalization && !finalization.finalized && finalization.cleanupErrors.length) {
    log('Data migration cleanup remains pending:', finalization.cleanupErrors)
  }
  initializeDiagnostics()
  settingsService.persistStartupSettings()
  // P0-1-T6：主进程文案要先按设置里的语言生效，再建托盘（label 在构建时求值）。
  setLanguage(getSettings().language)
  selectionDomain.syncConversationStore()
  const { isStartToTrayLaunch, loginItemSettings } = require('./main/services/tray-only-launch')
  const startToTray = isStartToTrayLaunch(process.argv, { e2e: e2eContext.enabled })
  if (!startToTray) createMainWindow('home')
  if (!e2eContext.enabled) {
    createTrayIcon()
    if (getSettings().selectionToolbar.enabled) selectionDomain.createToolbarWindow()
    registerShortcuts()
    selectionDomain.initSelectionHook()
    selectionDomain.registerSelectionPowerEvents()
    clipboardDomain.start()
    if (getSettings().plugins.ocr && getSettings().ocr.hotStart) getOcrService().ensureStarted().catch((error) => log('OCR hot start failed:', error.message))
    app.setLoginItemSettings(loginItemSettings(getSettings().system.autoStart))
    // Reconcile the tray state first, then honour the opt-in autostart. Neither
    // opens a socket unless the user asked for it, so the default configuration
    // stays quiet.
    if (proxyBridgeController) proxyBridgeController.refresh().finally(() => createTrayIcon())
    proxyBridgeController?.startIfConfigured()
  }
  if (e2eContext.enabled) selectionDomain.createToolbarWindow()
  getUpdateDomain().deferStart()
  performanceMonitor.finish(startupToken, {
    e2e: e2eContext.enabled,
    moduleElapsedMs: Math.round((performance.now() - mainModuleStartedAt) * 100) / 100
  })
}

const gotTheLock = app.requestSingleInstanceLock()
if (!gotTheLock) {
  removeProvisionalRoot(dataRootContext)
  app.quit()
}
else {
  app.on('second-instance', () => { if (store) createMainWindow('home') })
  app.on('render-process-gone', (_event, webContents, details) => {
    diagnosticsService?.recordProcessExit('renderer', {
      reason: details.reason,
      exitCode: details.exitCode,
      url: webContents?.getURL?.() || ''
    })
    log('Renderer process exited:', {
      reason: details.reason,
      exitCode: details.exitCode,
      url: webContents?.getURL?.() || ''
    })
    const win = webContents ? BrowserWindow.fromWebContents(webContents) : null
    selectionDomain?.handleRendererGone(win, details)
  })
  app.on('child-process-gone', (_event, details) => {
    const description = { type: details.type, reason: details.reason, exitCode: details.exitCode, serviceName: details.serviceName || '' }
    diagnosticsService?.recordProcessExit('child', description)
    log('Child process exited:', description)
    // A restarted GPU process invalidates the surfaces of long-lived windows,
    // so the selection toolbar is recycled instead of reused. See
    // main/domains/selection/index.js (handleChildProcessGone).
    selectionDomain?.handleChildProcessGone(details)
  })
  nativeTheme.on('updated', () => {
    if (store) clipboardDomain?.notifyAppearance()
    // The tray bitmap does not follow the OS on its own (Windows never recolours
    // tray images), so a system appearance flip has to repaint it as well.
    if (store && getSettings().theme === 'system') {
      selectionDomain.broadcastActionAppearance()
      applyWindowBackdropToTracked(getSettings(), nativeTheme)
      createTrayIcon()
    }
  })
  process.on('unhandledRejection', (reason) => log('Unhandled promise rejection:', reason))
  app.whenReady().then(startApplication).catch((error) => {
    dialog.showErrorBox('Highlighter 启动失败', error.message || String(error))
    removeProvisionalRoot(dataRootContext)
    app.exit(1)
  })
  app.on('activate', () => { if (store) createMainWindow('home') })
  app.on('window-all-closed', () => {})
  app.on('will-quit', () => {
    void guiHost?.shutdown()
    guiHost?.destroy()
    guiBridge?.stop()
    markSessionClean('quit')
    updateDomain?.dispose()
    shortcutService.dispose()
    cursorProvider?.dispose()
  })
  app.on('before-quit', (event) => {
    if (backgroundShutdown === 'idle') backgroundShutdown = 'preparing'
    if (deviceBattery.shutdownBeforeQuit(event)) return
    if (clipboardDomain && !clipboardDomain.isShutdownComplete()) {
      event.preventDefault()
      clipboardDomain.dispose().catch((error) => log('Clipboard shutdown failed:', error.code || 'SHUTDOWN_FAILED')).finally(() => app.quit())
      return
    }
    if (backgroundShutdown !== 'complete') {
      event.preventDefault()
      if (backgroundShutdown === 'pending') return
      backgroundShutdown = 'pending'
      const recordingStopped = recordDomain.shutdown({ timeoutMs: 3000 })
        .catch((error) => log('Recording shutdown failed:', error.message))
      Promise.allSettled([recordingStopped, ocrService?.stop()]).then(() => {
        recordingService = null
        ocrService = null
        backgroundShutdown = 'complete'
        app.quit()
      })
      return
    }
    longCaptureDomain.closeLongCapture()
    everythingRef.stop()
    selectionDomain.disposeSelectionHook()
    if (proxyBridgeController) { proxyBridgeController.dispose(); proxyBridgeController = null }
    // H05 fixed the stale reference: the tray value lives in the tray controller now. A
    // ReferenceError here aborted before-quit, so the app never actually exited.
    trayController.destroy()
  })
}
