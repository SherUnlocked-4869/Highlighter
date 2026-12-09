const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const {
  DEFAULT_SELECTION_TOOLBAR,
  DEFAULT_TOOLBAR_THINKING,
  TOOLBAR_ACTION_ORDER
} = require('../toolbar/toolbar-utils')
const { createDefaultAssignments, createDefaultProviders } = require('../main/services/ai-providers')
const { createSelectionDomain } = require('../main/domains/selection')
const { getNativeAiFetch, setNativeAiFetch } = require('../main/services/ai')

const ROOT = path.join(__dirname, '..')

function createFakeWindow(pagePath, options = {}) {
  const win = {
    pagePath,
    options,
    destroyed: false,
    visible: false,
    bounds: { x: options.x || 0, y: options.y || 0, width: options.width || 0, height: options.height || 0 },
    webContents: {
      sent: [],
      once() {},
      send(channel, payload) { this.sent.push([channel, payload]) },
      isDestroyed: () => false,
      isCrashed: () => false
    },
    isDestroyed: () => win.destroyed,
    isVisible: () => win.visible,
    loadFile: () => Promise.resolve(),
    on() { return win },
    setVisibleOnAllWorkspaces() {},
    setAlwaysOnTop() {},
    setResizable() {},
    setSize(width, height) { win.bounds.width = width; win.bounds.height = height },
    getSize: () => [win.bounds.width, win.bounds.height],
    setPosition(x, y) { win.bounds.x = x; win.bounds.y = y },
    setBounds(bounds) { win.bounds = { ...bounds } },
    getBounds: () => ({ ...win.bounds }),
    getContentSize: () => [win.bounds.width, win.bounds.height],
    show() { win.visible = true },
    showInactive() { win.visible = true },
    hide() { win.visible = false },
    focus() {},
    destroy() { win.destroyed = true }
  }
  return win
}

// A minimal stand-in for SelectionHookService: captures the options the domain
// passes at creation, the update patches, and every message the domain posts to
// the host channel.
function createFakeHookService() {
  const services = []
  function createHookService(options) {
    const service = {
      options,
      handlers: options.handlers,
      startOptions: { ...options.startOptions },
      started: [],
      suspended: [],
      disposed: false,
      updatePatches: [],
      messages: [],
      lifecycleListeners: [],
      // Overridable host feature flags / pid (the ready frame normally sets these).
      features: { aiTransport: false },
      hostPid: null,
      host: {
        postMessage: (message) => { service.messages.push(message); return true }
      },
      start(reason = 'startup') { service.started.push(reason); return true },
      suspend(reason) { service.suspended.push(reason); return true },
      dispose() { service.disposed = true },
      onLifecycle(listener) {
        service.lifecycleListeners.push(listener)
        return () => {
          const index = service.lifecycleListeners.indexOf(listener)
          if (index >= 0) service.lifecycleListeners.splice(index, 1)
        }
      },
      emitLifecycle() {
        for (const listener of [...service.lifecycleListeners]) listener(service.getDiagnostics())
      },
      getHostFeatures() { return { ...service.features } },
      updateStartOptions(patch, reason) {
        service.updatePatches.push({ patch, reason })
        service.startOptions = { ...service.startOptions, ...patch }
        return true
      },
      getDiagnostics() { return { running: true, hostPid: service.hostPid } }
    }
    services.push(service)
    return service
  }
  return { services, createHookService }
}

function createHarness(overrides = {}) {
  const providers = createDefaultProviders()
  const state = {
    settings: {
      apiKey: '',
      providers,
      selectionToolbar: {
        ...DEFAULT_SELECTION_TOOLBAR,
        order: [...TOOLBAR_ACTION_ORDER],
        conversation: { enabled: true, persist: false }
      },
      toolbarThinking: { ...DEFAULT_TOOLBAR_THINKING },
      system: { gameMode: false },
      theme: 'light',
      mainColor: '#e5a44c',
      borderRadius: 13,
      ai: { assignments: createDefaultAssignments(providers), targetLanguage: '中文' }
    },
    clipboardWrites: [],
    windows: [],
    logs: []
  }
  let backend = { backend: 'rust', reason: 'test', executablePath: 'C:/fake/HighlighterSelectionHost.exe' }
  let clipboardNeedsHook = false
  const hook = createFakeHookService()
  const domain = createSelectionDomain({
    BrowserWindow: { fromWebContents: () => null },
    clipboard: { writeText: (text) => state.clipboardWrites.push(text) },
    shell: { openExternal: () => Promise.resolve() },
    nativeTheme: { shouldUseDarkColors: false },
    screen: {
      getCursorScreenPoint: () => ({ x: 400, y: 300 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
      screenToDipPoint: (point) => point,
      dipToScreenRect: (_source, rect) => rect,
      on() {}
    },
    powerMonitor: { on() {}, removeListener() {} },
    utilityProcess: {},
    createLocalWindow: (pagePath, options) => {
      const win = createFakeWindow(pagePath, options)
      state.windows.push(win)
      return win
    },
    rootDirectory: ROOT,
    isWin: true,
    getSettings: () => state.settings,
    updateSettings: (patch) => Object.assign(state.settings, patch),
    createTrayIcon: () => {},
    createMainWindow: () => {},
    getPinDomain: () => ({ releasePinnedSlot: () => {}, canPinMore: () => true, acquirePinnedSlot: () => true, MAX_PINNED: 20 }),
    isGameModeEnabled: () => state.settings.system.gameMode === true,
    shouldFilterApp: () => false,
    conversationsDirectory: path.join(ROOT, '.tmp-test', 'native-backend-conversations'),
    log: (...args) => state.logs.push(args),
    createHookService: hook.createHookService,
    clipboardNeedsSelectionHook: () => clipboardNeedsHook,
    enableNativeSelectionBackend: true,
    // Mirrors services/selection-backend.js: only a forced/missing host moves
    // the hook back to the legacy path; clipboard configurations stay native.
    resolveSelectionBackend: () => backend,
    ...overrides
  })
  return {
    domain,
    state,
    services: hook.services,
    setBackend(next) { backend = next },
    setClipboardNeedsHook(value) { clipboardNeedsHook = value }
  }
}

test('the native backend is chosen at start and gets the complete toolbar policy', () => {
  const { domain, services } = createHarness()
  assert.equal(domain.initSelectionHook('test'), true)
  assert.equal(services.length, 1)
  assert.equal(domain.isNativeToolbarActive(), true)
  const options = services[0].options
  assert.equal(typeof options.createHost, 'function')
  assert.ok(options.startOptions.toolbar, 'the presentation policy rides along with start')
  assert.equal(options.startOptions.toolbar.enabled, true)
  assert.equal(options.startOptions.toolbar.actions.length, 4)
  assert.equal(typeof options.handlers.toolbarAction, 'function', 'click frames have a handler')
  // No Electron toolbar window is created for a native start.
  assert.equal(domain.createToolbarWindow(), null)
  assert.equal(services[0].started.length, 1)
})

test('native selections are observed, not re-presented', () => {
  const { domain, state, services } = createHarness()
  domain.initSelectionHook('test')
  state.windows.length = 0
  const handled = domain.handleTextSelection({
    text: 'selected text',
    programName: 'notepad.exe',
    presentedByNative: true,
    posLevel: 3,
    showMicros: 1500,
    trigger: 'drag',
    toolbar: { x: 100, y: 200, width: 359, height: 40 }
  })
  assert.equal(handled, true)
  assert.equal(state.windows.length, 0, 'the domain never opens the Electron toolbar for a native show')
  const report = domain.getToolbarPresentationReport()
  assert.equal(report.ok, true)
  assert.equal(report.reason, 'native')
  assert.deepEqual(report.actualSize, [359, 40])
  // The host is asked for its current policy only when it changed; the first
  // sync after start is a no-op because start already carried the same config.
  assert.equal(services[0].updatePatches.length, 0)
})

test('native toolbar clicks run the shared action implementation', async () => {
  const { domain, state, services } = createHarness()
  domain.initSelectionHook('test')
  await services[0].handlers.toolbarAction({ action: 'copy', text: 'hello' })
  assert.deepEqual(state.clipboardWrites, ['hello'])
  // Hiding flows through the same visibility frame the legacy host consumed.
  assert.ok(services[0].messages.some((message) => message.type === 'toolbar-visibility' && message.visible === false))
  // Unknown or hidden actions are ignored.
  await services[0].handlers.toolbarAction({ action: 'not-an-action', text: 'hello' })
  assert.deepEqual(state.clipboardWrites, ['hello'])
  assert.equal(await domain.performToolbarAction({ action: 'copy', text: '' }), false)
})

test('settings changes push a new policy and are deduped', () => {
  const { domain, state, services } = createHarness()
  domain.initSelectionHook('test')
  assert.equal(domain.syncNativeToolbarConfig('unchanged'), false, 'same snapshot is not re-sent')
  state.settings.selectionToolbar = { ...state.settings.selectionToolbar, buttons: { copy: true, search: false, translate: true, explain: true } }
  assert.equal(domain.syncNativeToolbarConfig('buttons'), true)
  const patch = services[0].updatePatches.at(-1)
  assert.ok(patch.patch.toolbar)
  assert.deepEqual(patch.patch.toolbar.actions.map((action) => action.id), ['copy', 'translate', 'explain'])
  assert.equal(domain.syncNativeToolbarConfig('again'), false)
  state.settings.system.gameMode = true
  assert.equal(domain.syncNativeToolbarConfig('game-mode'), true)
  assert.equal(services[0].updatePatches.at(-1).patch.toolbar.gameMode, true)
})

test('clipboard history and the copy fallback stay on the native host', () => {
  const { domain, state, services, setClipboardNeedsHook } = createHarness()
  state.settings.clipboard = { enabled: true, excludedApps: [] }
  state.settings.selectionToolbar = { ...state.settings.selectionToolbar, clipboardFallback: true }
  setClipboardNeedsHook(true)
  domain.initSelectionHook('test')
  assert.equal(domain.isNativeToolbarActive(), true)
  assert.equal(services.length, 1)
  assert.equal(services[0].options.startOptions.enableClipboard, true)
  assert.equal(services[0].options.startOptions.clipboardCoordinationRequired, true)
  // The native host receives the copy-protection list so its fallback can never
  // synthesize Ctrl+C for a terminal or a user-excluded application.
  assert.ok(Array.isArray(services[0].options.startOptions.clipboardExcludedApps))
  assert.ok(services[0].options.startOptions.clipboardExcludedApps.includes('windowsterminal.exe'))
  // Flipping the setting no longer disposes the host; the settings effect pushes
  // the new `enableClipboard` value over the existing channel.
  state.settings.selectionToolbar = { ...state.settings.selectionToolbar, clipboardFallback: false }
  assert.equal(domain.refreshSelectionBackend('clipboard-flipped'), false)
  assert.equal(services.length, 1, 'the native host is kept')
  assert.equal(domain.isNativeToolbarActive(), true)
})

test('a native backend whose executable disappears falls back on the next start', () => {
  const { domain, services, setBackend } = createHarness()
  domain.initSelectionHook('test')
  setBackend({ backend: 'legacy', reason: 'host-missing', executablePath: null })
  assert.equal(domain.refreshSelectionBackend('binary-removed'), true)
  assert.equal(domain.isNativeToolbarActive(), false)
  assert.equal(services.length, 2)
})

test('the feature stays opt-in so tests and CI keep the legacy host', () => {
  const { domain, services } = createHarness({ enableNativeSelectionBackend: false, resolveSelectionBackend: undefined })
  domain.initSelectionHook('test')
  assert.equal(domain.isNativeToolbarActive(), false)
  assert.equal(services[0].options.startOptions.toolbar, undefined)
  assert.notEqual(domain.createToolbarWindow(), null, 'the legacy path still creates its Electron strip')
})

test('the native AI fetch is installed only while the host advertises the transport', () => {
  const { domain, services } = createHarness()
  domain.initSelectionHook('test')
  const service = services[0]
  service.hostPid = 4242
  service.features = { aiTransport: true }
  service.emitLifecycle()
  assert.equal(typeof getNativeAiFetch(), 'function', 'ready frame installs the transport')
  service.features = { aiTransport: false }
  service.emitLifecycle()
  assert.equal(getNativeAiFetch(), null, 'a host without the capability clears it')
  setNativeAiFetch(null)
})

test('HIGHLIGHTER_SELECTION_AI_TRANSPORT=legacy keeps the SDK network stack', (t) => {
  const previous = process.env.HIGHLIGHTER_SELECTION_AI_TRANSPORT
  process.env.HIGHLIGHTER_SELECTION_AI_TRANSPORT = 'legacy'
  t.after(() => {
    if (previous === undefined) delete process.env.HIGHLIGHTER_SELECTION_AI_TRANSPORT
    else process.env.HIGHLIGHTER_SELECTION_AI_TRANSPORT = previous
    setNativeAiFetch(null)
  })
  const { domain, services } = createHarness()
  domain.initSelectionHook('test')
  services[0].hostPid = 4242
  services[0].features = { aiTransport: true }
  services[0].emitLifecycle()
  assert.equal(getNativeAiFetch(), null, 'the escape hatch wins over the host capability')
})

test('a restarted native host fails in-flight AI requests instead of hanging them', async () => {
  const { domain, services } = createHarness()
  domain.initSelectionHook('test')
  const service = services[0]
  service.hostPid = 1111
  service.features = { aiTransport: true }
  service.emitLifecycle()
  const fetchImpl = getNativeAiFetch()
  assert.equal(typeof fetchImpl, 'function')

  const pending = fetchImpl('https://provider.invalid/v1/chat/completions', { method: 'POST', body: '{}' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(service.messages.some((message) => message.type === 'ai-request'), 'request reached the host pipe')

  // The supervisor replaced the host: the old pipe cannot answer the request.
  service.hostPid = 2222
  service.emitLifecycle()
  await assert.rejects(pending, /host restarted/)
  setNativeAiFetch(null)
})
