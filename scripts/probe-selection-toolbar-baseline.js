'use strict'

// Baseline probe for the 划词工具栏 (selection toolbar) show path.
//
// Measures, with the REAL production Electron toolbar implementation:
//   - warm show:  showToolbarSelection() on a pre-created, already-loaded window
//   - cold show:  destroy the window, then showToolbarSelection() while the
//                 renderer is still loading (this is the first selection of a
//                 session, or the first one after the idle reclaim)
// The reported latency is wall clock from the main-process show call to the
// renderer's second animation frame, i.e. to a frame Chromium has committed
// after applying the selection payload. Both ends read the same system clock.
// It includes the unavoidable display-refresh floor, exactly like the native
// implementation will.
//
// Run:
//   node_modules\electron\dist\electron.exe --no-sandbox \
//     --disable-backgrounding-occluded-windows --disable-renderer-backgrounding \
//     scripts\probe-selection-toolbar-baseline.js
//
// Results: .tmp-rust-selection/baseline-electron.json (stdout JSON too).
// Set HIGHLIGHTER_PROBE_TRACE=1 to append a stage log next to the result.

const { app, BrowserWindow, ipcMain, nativeTheme, screen } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const OUT_DIR = path.join(ROOT, '.tmp-rust-selection')
const OUT = path.join(OUT_DIR, 'baseline-electron.json')
const TRACE = path.join(OUT_DIR, 'baseline-trace.log')
const TRACE_ENABLED = process.env.HIGHLIGHTER_PROBE_TRACE === '1'

fs.mkdirSync(OUT_DIR, { recursive: true })
function trace(stage, extra) {
  if (!TRACE_ENABLED) return
  try {
    fs.appendFileSync(TRACE, `${new Date().toISOString()} ${stage}${extra === undefined ? '' : ` ${JSON.stringify(extra)}`}\n`)
  } catch {}
}
function fail(stage, error) {
  const message = `${stage}: ${error && error.stack ? error.stack : String(error)}\n`
  try { fs.writeFileSync(path.join(OUT_DIR, 'baseline-error.log'), message) } catch {}
  process.stderr.write(message)
}

process.on('uncaughtException', (error) => { fail('uncaughtException', error); app.exit(1) })
// The toolbar is the probe's only window: destroying it during the cold rounds
// must not end the process (production always has the main window alive).
app.on('window-all-closed', () => {})
process.on('unhandledRejection', (error) => { fail('unhandledRejection', error); app.exit(1) })

const TOOLBAR_W = 444
const TOOLBAR_H = 40
const WARM_ROUNDS = 60
const COLD_ROUNDS = 12
// Park the probe window at the far right of the work area: it must be on a real
// monitor to be composited, but it should not cover the user's work.
function parkedPosition() {
  const { workArea } = screen.getPrimaryDisplay()
  return { x: workArea.x + workArea.width - TOOLBAR_W - 8, y: workArea.y + 8 }
}

let selectionSeq = 0
function selectionPayload() {
  selectionSeq += 1
  return {
    text: `基线取样 ${selectionSeq} baseline sample text for the selection toolbar`,
    actions: [
      { id: 'copy', label: '复制', icon: 'copy' },
      { id: 'search', label: '搜索', icon: 'search' },
      { id: 'translate', label: '翻译', icon: 'translate' },
      { id: 'explain', label: '解释', icon: 'lightbulb' }
    ],
    appearance: { theme: 'system', resolvedTheme: 'light', mainColor: '#e5a44c' }
  }
}

function createWindow(pagePath, options) {
  const { role, feature, webPreferences = {}, ...rest } = options
  return new BrowserWindow({ ...rest, show: false, webPreferences: { ...webPreferences } })
}

async function waitForLoad(win) {
  if (!win.webContents.isLoading()) return
  await new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
}

// Resolve on the second animation frame after the selection payload has been
// applied. Both main and renderer read the same system clock, so the renderer's
// wall-clock timestamp is directly comparable with Date.now() in the main process.
async function nextPresentedFrame(win) {
  const script = `new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve({
      t: performance.timeOrigin + performance.now(),
      buttons: document.querySelectorAll('#toolbar .btn').length
    })))
  })`
  return win.webContents.executeJavaScript(script, true)
}

function round(value) {
  return Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]
  const mean = sorted.reduce((sum, value) => sum + value, 0) / (sorted.length || 1)
  return {
    count: sorted.length,
    min: round(sorted[0]),
    p50: round(at(0.5)),
    p90: round(at(0.9)),
    p95: round(at(0.95)),
    max: round(sorted[sorted.length - 1]),
    mean: round(mean)
  }
}

async function sampleShow(win, position) {
  const t0 = Date.now()
  win.setBounds({ x: position.x, y: position.y, width: TOOLBAR_W, height: TOOLBAR_H })
  const afterBounds = Date.now()
  win.showInactive()
  const tSend = Date.now()
  win.webContents.send('selection:text', selectionPayload())
  const frame = await nextPresentedFrame(win)
  return {
    setBoundsMs: afterBounds - t0,
    showInactiveMs: tSend - afterBounds,
    sendToPresentedMs: frame.t - tSend,
    totalMs: frame.t - t0,
    buttons: frame.buttons
  }
}

async function run() {
  trace('run-start')
  const { SelectionWindowManager } = require('../main/services/selection-window-manager')
  trace('require-done')
  const settings = {
    theme: 'light',
    mainColor: '#e5a44c',
    selectionToolbar: { resultWindow: { width: 550, height: 560 } }
  }
  const manager = new SelectionWindowManager({
    createWindow,
    rootDirectory: ROOT,
    isWindows: true,
    nativeTheme,
    getSettings: () => settings,
    updateSettings: () => {},
    toolbarWidth: TOOLBAR_W,
    toolbarHeight: TOOLBAR_H,
    actionMinWidth: 380,
    actionMinHeight: 340,
    sizeSaveDelayMs: 180,
    // 0 would make the idle reclaimer fire immediately; the probe manages the
    // window itself.
    toolbarReleaseMs: 3600000,
    actionWindowReleaseMs: 0
  })

  // Pre-create + load the toolbar exactly as production does at startup.
  trace('create-window')
  const tCreate0 = Date.now()
  const win = manager.createToolbarWindow()
  trace('create-window-done')
  win.webContents.on('render-process-gone', (_e, details) => trace('renderer-gone', details))
  win.webContents.on('did-fail-load', (_e, code, desc, url) => trace('did-fail-load', { code, desc, url }))
  win.on('closed', () => trace('window-closed'))
  await waitForLoad(win)
  trace('loaded')
  const preCreateMs = Date.now() - tCreate0
  // The warm path is only warm once the initial appearance message was queued.
  await new Promise((resolve) => setTimeout(resolve, 120))

  trace('settled')
  const position = parkedPosition()
  const warm = []
  for (let index = 0; index < WARM_ROUNDS; index += 1) {
    warm.push(await sampleShow(win, position))
  }

  trace('warm-done', stats(warm.map((sample) => sample.totalMs)))
  const cold = []
  for (let index = 0; index < COLD_ROUNDS; index += 1) {
    // Simulate the reclaimed window: destroy and immediately show again, which
    // is what the first selection after the 5-minute idle reclaim does.
    manager.recycleToolbarWindow('probe-cold')
    await new Promise((resolve) => setTimeout(resolve, 40))
    const t0 = Date.now()
    manager.createToolbarWindow()
    const sample = await sampleShow(manager.getToolbarWindow(), position)
    cold.push({ ...sample, totalMs: Date.now() - t0 })
    // Let the window settle before the next sample, then hide it.
    await new Promise((resolve) => setTimeout(resolve, 80))
  }

  const result = {
    generatedAt: new Date().toISOString(),
    host: {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: process.platform,
      displays: screen.getAllDisplays().length
    },
    preCreateMs,
    warm: {
      stats: stats(warm.map((sample) => sample.totalMs)),
      setBounds: stats(warm.map((sample) => sample.setBoundsMs)),
      showInactive: stats(warm.map((sample) => sample.showInactiveMs)),
      sendToPresented: stats(warm.map((sample) => sample.sendToPresentedMs))
    },
    cold: {
      stats: stats(cold.map((sample) => sample.totalMs)),
      sendToPresented: stats(cold.map((sample) => sample.sendToPresentedMs))
    }
  }
  fs.writeFileSync(OUT, `${JSON.stringify(result, null, 2)}\n`)
  trace('result', result)
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  manager.recycleToolbarWindow('probe-done')
  setTimeout(() => app.quit(), 100)
}

app.whenReady().then(() => {
  ipcMain.on('toolbar:action', () => {})
  run().then(() => trace('run-done')).catch((error) => { fail('run', error); app.exit(1) })
})


