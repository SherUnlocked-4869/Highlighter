'use strict'

// A/B benchmark for the 划词工具栏 (selection toolbar) presentation path.
//
// Runs the two implementations on the same desktop session and machine, with an
// identical 4-action / 359 DIP strip:
//   * legacy: the real production SelectionWindowManager + Electron
//     BrowserWindow + toolbar.html renderer (scripts/probe-selection-toolbar-baseline.js)
//   * native: HighlighterSelectionHost.exe --benchmark-toolbar (layered
//     Direct2D window, cached surface)
//
// Metrics (see the delivery report for the definitions):
//   * warm show pipeline: trigger -> the implementation's "show" call returned
//     (Electron: setBounds + showInactive + webContents.send; native: paint when
//     needed + SetWindowPos/UpdateLayeredWindow + ShowWindow);
//   * warm presented: until the compositor confirmed the frame (Electron: the
//     renderer's second animation frame; native: DwmFlush);
//   * cold: the same show starting from no window at all (Electron: create +
//     load; native: ToolbarWindow::create + first paint, which the real host
//     pays once at startup, never per selection).
//
// Usage: node scripts/benchmark-selection-toolbar.js [--samples 150] [--output <json>]
// Requires a real desktop session for the Electron half; the native half also
// needs a built sidecar (node scripts/build-selection-host.js).

const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const TMP = path.join(ROOT, '.tmp-rust-selection')
const ELECTRON_PROBE = path.join(ROOT, 'scripts', 'probe-selection-toolbar-baseline.js')
const ELECTRON_BASELINE = path.join(TMP, 'baseline-electron.json')
const HOST_EXE = path.join(ROOT, 'native', 'selection-host', 'bin', 'HighlighterSelectionHost.exe')
const DEFAULT_OUTPUT = path.join(ROOT, 'docs', 'performance', '2026-12-08-selection-toolbar-benchmark.json')

// A locked session switches the input desktop to Winlogon: DwmFlush then blocks
// on a composition the probe's desktop never receives, which would make the
// native "presented" number meaningless. Refuse to compare in that state.
function inputDesktopName() {
  const script = [
    'Add-Type -TypeDefinition @"',
    'using System; using System.Runtime.InteropServices;',
    'public class DshDeskCheck {',
    '  [DllImport("user32.dll", SetLastError=true)] static extern IntPtr OpenInputDesktop(uint f, bool i, uint a);',
    '  [DllImport("user32.dll", SetLastError=true)] static extern bool CloseDesktop(IntPtr h);',
    '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr h, int i, System.Text.StringBuilder s, uint n, out uint need);',
    '  public static string Name() { IntPtr h = OpenInputDesktop(0, false, 0x0100); if (h == IntPtr.Zero) return "ERR"; try { var s = new System.Text.StringBuilder(256); uint need; return GetUserObjectInformation(h, 2, s, 512, out need) ? s.ToString() : "ERR"; } finally { CloseDesktop(h); } }',
    '}',
    '"@',
    '[DshDeskCheck]::Name()'
  ].join('\n')
  try {
    const result = spawnSync('pwsh', ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 20000 })
    return (result.stdout || '').trim()
  } catch {
    return 'ERR'
  }
}

function argument(name, fallback) {
  const index = process.argv.indexOf(name)
  if (index < 0) return fallback
  const value = process.argv[index + 1]
  return value === undefined ? fallback : value
}

function runElectronBaseline() {
  const electron = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')
  if (!fs.existsSync(electron) || !fs.existsSync(ELECTRON_PROBE)) return null
  fs.mkdirSync(TMP, { recursive: true })
  fs.rmSync(ELECTRON_BASELINE, { force: true })
  const env = { ...process.env }
  // AGENTS.md: this variable makes electron.exe run as plain Node.
  delete env.ELECTRON_RUN_AS_NODE
  env.TMP = path.join(ROOT, '.tmp-test')
  env.TEMP = env.TMP
  const result = spawnSync(electron, [
    '--no-sandbox',
    `--user-data-dir=${path.join(ROOT, '.tmp-test', 'benchmark-userdata')}`,
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    ELECTRON_PROBE
  ], { cwd: ROOT, env, timeout: 180000, windowsHide: true })
  if (!fs.existsSync(ELECTRON_BASELINE)) {
    if (result.error) process.stderr.write(`electron baseline failed: ${result.error.message}\n`)
    return null
  }
  return JSON.parse(fs.readFileSync(ELECTRON_BASELINE, 'utf8'))
}

function runNativeBenchmark(samples) {
  if (!fs.existsSync(HOST_EXE)) return null
  const result = spawnSync(HOST_EXE, ['--benchmark-toolbar', '--samples', String(samples)], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true
  })
  if (result.status !== 0 || !result.stdout) {
    process.stderr.write(`native benchmark failed: ${result.stderr || result.error?.message || 'no output'}\n`)
    return null
  }
  const start = result.stdout.indexOf('{')
  return JSON.parse(start >= 0 ? result.stdout.slice(start) : result.stdout)
}

function ratio(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null
  return Math.round((numerator / denominator) * 100) / 100
}

function main() {
  const samples = Number.parseInt(argument('--samples', '150'), 10) || 150
  const output = path.resolve(argument('--output', DEFAULT_OUTPUT))
  const desktop = inputDesktopName()
  const desktopInteractive = desktop === 'Default'
  if (!desktopInteractive) {
    process.stderr.write(`WARNING: the input desktop is '${desktop}', not 'Default' (session locked?). Presented-latency numbers are meaningless in this state; pipeline numbers are still valid.\n`)
  }
  const electron = desktopInteractive ? runElectronBaseline() : null
  const native = runNativeBenchmark(samples)
  const presentedComparable = native ? native.presentedComparable !== false : false
  const report = {
    generatedAt: new Date().toISOString(),
    desktop: { name: desktop, interactive: desktopInteractive },
    machine: {
      platform: process.platform,
      arch: process.arch,
      node: process.versions.node,
      electron: electron?.host || null,
      nativeHostBuilt: Boolean(native)
    },
    definitions: {
      warmPipeline: 'trigger -> show call returned (no compositor wait)',
      warmPresented: 'trigger -> compositor confirmed the frame (Electron: 2nd rAF, native: DwmFlush)',
      cold: 'trigger -> first presented frame starting from no window (Electron: create+load; native: window create+first paint only)'
    },
    electron,
    native,
    comparison: {
      // Presented numbers are only meaningful when the display is on and the
      // session is interactive; the native report says which state it measured.
      presentedComparable,
      warmPresentedP50: presentedComparable ? ratio(electron?.warm?.stats?.p50, native?.warm?.presentedMicros?.p50 / 1000) : null,
      warmPresentedP95: presentedComparable ? ratio(electron?.warm?.stats?.p95, native?.warm?.presentedMicros?.p95 / 1000) : null,
      warmPipelineP50: ratio(electron?.warm?.sendToPresented?.p50, native?.warm?.showMicros?.p50 / 1000),
      warmPipelineP95: ratio(electron?.warm?.sendToPresented?.p95, native?.warm?.showMicros?.p95 / 1000),
      coldP50: ratio(electron?.cold?.stats?.p50, 0),
      coldPipelineP50: ratio(electron?.cold?.stats?.p50, native?.warm?.showMicros?.p50 / 1000)
    }
  }
  fs.mkdirSync(path.dirname(output), { recursive: true })
  fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`)
  process.stdout.write(`${JSON.stringify(report.comparison, null, 2)}\n`)
  process.stdout.write(`\nElectron warm presented p50/p95: ${electron?.warm?.stats?.p50 ?? 'n/a'} / ${electron?.warm?.stats?.p95 ?? 'n/a'} ms\n`)
  process.stdout.write(`Electron cold p50/p95: ${electron?.cold?.stats?.p50 ?? 'n/a'} / ${electron?.cold?.stats?.p95 ?? 'n/a'} ms\n`)
  process.stdout.write(`Native warm show p50/p95: ${native ? native.warm.showMicros.p50 / 1000 : 'n/a'} / ${native ? native.warm.showMicros.p95 / 1000 : 'n/a'} ms\n`)
  process.stdout.write(`Native warm presented p50/p95: ${native ? native.warm.presentedMicros.p50 / 1000 : 'n/a'} / ${native ? native.warm.presentedMicros.p95 / 1000 : 'n/a'} ms\n`)
  process.stdout.write(`Native cold (one-time host window init): ${native ? native.coldMicros.p50 / 1000 : 'n/a'} ms\n`)
  process.stdout.write(`Wrote ${path.relative(ROOT, output)}\n`)
}

main()
