'use strict'

// Baseline probe for the 划词 RESULT window (the action/answer window).
//
// Measures, with the real production SelectionWindowManager + action.html:
//   * cold: create + load + show + first committed frame (what a session pays on
//     its first AI action today);
//   * warm: hide, queue an action payload, show again + first committed frame
//     (every later round while the window is kept warm).
//
// The window is parked off-screen so this probe never flashes over the desktop.
// Run:
//   node_modules\electron\dist\electron.exe --no-sandbox \
//     --disable-backgrounding-occluded-windows --disable-renderer-backgrounding \
//     scripts\probe-result-window-baseline.js
// Results: .tmp-rust-selection/baseline-result-window.json

const { app, BrowserWindow, ipcMain, nativeTheme, screen } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const OUT_DIR = path.join(ROOT, '.tmp-rust-selection')
const OUT = path.join(OUT_DIR, 'baseline-result-window.json')
const WARM_ROUNDS = 20
const COLD_ROUNDS = 8

fs.mkdirSync(OUT_DIR, { recursive: true })
app.on('window-all-closed', () => {})

function fail(stage, error) {
  const message = `${stage}: ${error && error.stack ? error.stack : String(error)}\n`
  try { fs.writeFileSync(path.join(OUT_DIR, 'baseline-result-window-error.log'), message) } catch {}
  process.stderr.write(message)
  app.exit(1)
}

function actionPayload(streamId) {
  return {
    type: 'translate',
    label: '翻译',
    icon: 'translate',
    text: '基线取样：这是一段用于测量结果窗口首次呈现延迟的选区文本。',
    streamId,
    appearance: { theme: 'system', resolvedTheme: 'light', mainColor: '#e5a44c' },
    followUp: { enabled: true, disabledReason: '', maxTurns: 10, questionMaxLength: 2000 }
  }
}

function nextPresentedFrame(win) {
  const script = `new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve({
      t: performance.timeOrigin + performance.now(),
      body: !!document.body,
      textLength: (document.body && document.body.textContent || '').length
    })))
  })`
  return win.webContents.executeJavaScript(script, true)
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]
  return {
    count: sorted.length,
    min: Number(sorted[0]?.toFixed(2)),
    p50: Number(at(0.5)?.toFixed(2)),
    p90: Number(at(0.9)?.toFixed(2)),
    p95: Number(at(0.95)?.toFixed(2)),
    max: Number(sorted[sorted.length - 1]?.toFixed(2))
  }
}

async function run() {
  const { SelectionWindowManager } = require('../main/services/selection-window-manager')
  const settings = { theme: 'light', mainColor: '#e5a44c', selectionToolbar: { resultWindow: { width: 550, height: 560 } } }
  const manager = new SelectionWindowManager({
    createWindow: (pagePath, options) => {
      const { role, feature, webPreferences = {}, ...rest } = options
      return new BrowserWindow({ ...rest, show: false, webPreferences })
    },
    rootDirectory: ROOT,
    isWindows: true,
    nativeTheme,
    getSettings: () => settings,
    updateSettings: () => {},
    toolbarWidth: 444,
    toolbarHeight: 40,
    actionMinWidth: 380,
    actionMinHeight: 340,
    sizeSaveDelayMs: 180,
    toolbarReleaseMs: 0,
    actionWindowReleaseMs: 0
  })
  const { workArea } = screen.getPrimaryDisplay()
  const park = { x: workArea.x + workArea.width + 400, y: workArea.y + 40 }

  let streamId = 0
  const cold = []
  for (let round = 0; round < COLD_ROUNDS; round += 1) {
    const started = Date.now()
    const win = manager.createActionWindow()
    streamId += 1
    manager.queueActionMessage(win, 'action:start', actionPayload(streamId))
    await new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
    win.setPosition(park.x, park.y)
    win.show()
    const frame = await nextPresentedFrame(win)
    cold.push({ totalMs: frame.t - started, ...frame })
    manager.closeActionWindow ? manager.closeActionWindow(win) : win.destroy()
    await new Promise((resolve) => setTimeout(resolve, 60))
  }

  const win = manager.createActionWindow()
  await new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
  win.setPosition(park.x, park.y)
  await new Promise((resolve) => setTimeout(resolve, 200))
  const warm = []
  for (let round = 0; round < WARM_ROUNDS; round += 1) {
    win.hide()
    await new Promise((resolve) => setTimeout(resolve, 30))
    streamId += 1
    const started = Date.now()
    manager.queueActionMessage(win, 'action:start', actionPayload(streamId))
    win.show()
    const frame = await nextPresentedFrame(win)
    warm.push({ totalMs: frame.t - started, ...frame })
  }
  const result = {
    generatedAt: new Date().toISOString(),
    host: { electron: process.versions.electron, chrome: process.versions.chrome, displays: screen.getAllDisplays().length },
    cold: { stats: stats(cold.map((sample) => sample.totalMs)) },
    warm: { stats: stats(warm.map((sample) => sample.totalMs)) },
    note: 'result window parked off-screen; latency is main-process call -> renderer second animation frame'
  }
  fs.writeFileSync(OUT, `${JSON.stringify(result, null, 2)}\n`)
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  manager.recycleToolbarWindow?.('probe-done')
  setTimeout(() => app.quit(), 100)
}

app.whenReady().then(() => {
  ipcMain.on('toolbar:action', () => {})
  run().catch((error) => fail('run', error))
})
