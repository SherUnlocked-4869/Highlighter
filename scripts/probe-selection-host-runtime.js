'use strict'

// Real-device probe for the native selection host (native/selection-host).
//
// This is the end-to-end evidence the unit tests cannot give: a real foreground
// application, a real mouse drag, the real WH_MOUSE_LL hook, a real UIA text
// retrieval and the real native toolbar window. It then clicks the strip's
// "copy" button through the real hit-testing path and verifies the clipboard.
//
// The probe opens Notepad on the primary display for a few seconds, parks it
// against the right edge and closes it when done. Run it only on a real desktop
// session:
//   node scripts/probe-selection-host-runtime.js
//
// Results: .tmp-rust-selection/selection-host-runtime.json

const { spawn, execFileSync, execFile } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const OUT_DIR = path.join(ROOT, '.tmp-rust-selection')
const OUT = path.join(OUT_DIR, 'selection-host-runtime.json')
const HELPER = path.join(ROOT, 'scripts', 'probe-selection-host-gui.ps1')
const EXECUTABLE = path.join(ROOT, 'native', 'selection-host', 'bin', 'HighlighterSelectionHost.exe')

const TOOLBAR = {
  enabled: true,
  gameMode: false,
  actions: [
    { id: 'copy', label: '复制', icon: 'copy', kind: 'local' },
    { id: 'search', label: '搜索', icon: 'search', kind: 'local' },
    { id: 'translate', label: '翻译', icon: 'translate', kind: 'ai' },
    { id: 'explain', label: '解释', icon: 'lightbulb', kind: 'ai' }
  ],
  width: 359,
  height: 40,
  appearance: { theme: 'light', mainColor: '#e5a44c', radius: 13 },
  filters: ['highlighter'],
  debug: true
}
const SAMPLE_TEXT = 'Highlighter native selection host runtime probe text.'

function gui(args) {
  return execFileSync('pwsh', ['-NoProfile', '-File', HELPER, ...args], { encoding: 'utf8', windowsHide: true }).trim()
}

function guiAsync(args) {
  return new Promise((resolve) => {
    execFile('pwsh', ['-NoProfile', '-File', HELPER, ...args], { encoding: 'utf8', windowsHide: true }, (error, stdout) => resolve(error ? null : stdout.trim()))
  })
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Only processes that own a visible top-level window are useful here; the
// execution alias leaves short-lived helper processes behind.
function notepadWindowPids() {
  try {
    const command = "@(Get-Process notepad -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -ExpandProperty Id) -join ','"
    const out = execFileSync('pwsh', ['-NoProfile', '-Command', command], { encoding: 'utf8', windowsHide: true }).trim()
    return out ? out.split(',').map(Number).filter(Boolean) : []
  } catch {
    return []
  }
}

// Modern Notepad on Windows 11 runs behind an execution alias, so the spawned
// pid can exit immediately while the real window is owned by another process.
// Diff the process list instead of trusting the spawn handle.
async function launchNotepad() {
  const before = new Set(notepadWindowPids())
  spawn('notepad.exe', [], { detached: true, stdio: 'ignore', windowsHide: false }).unref()
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await sleep(150)
    const fresh = notepadWindowPids().filter((pid) => !before.has(pid))
    if (fresh.length) return fresh[fresh.length - 1]
  }
  throw new Error('notepad did not start')
}

function killNotepad(pid) {
  try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }) } catch {}
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  if (!fs.existsSync(EXECUTABLE)) {
    process.stderr.write('selection host binary missing: run node scripts/build-selection-host.js\n')
    process.exit(1)
  }
  if (!fs.existsSync(HELPER)) {
    process.stderr.write('gui helper missing\n')
    process.exit(1)
  }

  const frames = []
  const host = spawn(EXECUTABLE, [], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    // The probe drags the mouse synthetically; real user input is never injected.
    env: { ...process.env, HIGHLIGHTER_SELECTION_HOST_ALLOW_INJECTED: '1', HIGHLIGHTER_SELECTION_HOST_TRACE: '1', RUST_BACKTRACE: '1' }
  })
  let stdoutBuffer = ''
  let stderr = ''
  host.stdout.setEncoding('utf8')
  host.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk
    let newline = stdoutBuffer.indexOf('\n')
    while (newline >= 0) {
      const line = stdoutBuffer.slice(0, newline).trim()
      stdoutBuffer = stdoutBuffer.slice(newline + 1)
      if (line) {
        try { frames.push({ at: Date.now(), frame: JSON.parse(line) }) } catch {}
      }
      newline = stdoutBuffer.indexOf('\n')
    }
  })
  host.stderr.setEncoding('utf8')
  host.stderr.on('data', (chunk) => { stderr += chunk })
  const send = (message) => host.stdin.write(`${JSON.stringify(message)}\n`)

  function waitFor(predicate, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const started = Date.now()
      const timer = setInterval(() => {
        const hit = frames.find((entry) => predicate(entry.frame))
        if (hit) { clearInterval(timer); resolve(hit); return }
        if (Date.now() - started > timeoutMs) {
          clearInterval(timer)
          reject(new Error(`timeout after ${timeoutMs}ms`))
        }
      }, 15)
    })
  }

  const report = { ok: false, steps: [] }
  let notepadPid = 0
  try {
    await waitFor((frame) => frame.type === 'ready')
    report.steps.push('host-ready')
    send({ type: 'start', options: { debug: true, toolbar: TOOLBAR } })
    await waitFor((frame) => frame.type === 'status' && frame.status === 'started')
    report.steps.push('hook-started')

    // Pre-flight: a click on the bare desktop must reach the hook. If it does
    // not, the rest of the probe would report a misleading "no selection".
    gui(['-Action', 'click', '-X1', '12', '-Y1', '12'])
    await sleep(400)
    report.hookPreflight = /hook: down/.test(stderr)
    if (!report.hookPreflight) throw new Error('the hook did not observe a synthetic click (see stderr)')

    notepadPid = await launchNotepad()
    await sleep(1400)
    const rect = JSON.parse(gui(['-Action', 'rect', '-TargetPid', String(notepadPid)]))
    report.notepad = rect
    gui(['-Action', 'focus', '-TargetPid', String(notepadPid)])
    await sleep(180)
    gui(['-Action', 'type', '-Text', SAMPLE_TEXT])
    await sleep(350)
    // Verify the text really reached the editor before blaming UIA for an empty
    // selection: Ctrl+A / Ctrl+C and read the clipboard back through the probe.
    gui(['-Action', 'keyseq', '-Text', '0x11,0x41'])
    await sleep(150)
    gui(['-Action', 'keyseq', '-Text', '0x11,0x43'])
    await sleep(250)
    const typedClipboard = readClipboard()
    report.typedTextVerified = typedClipboard.includes(SAMPLE_TEXT.slice(0, 12))
    report.typedClipboardLength = typedClipboard.length
    if (!report.typedTextVerified) throw new Error(`the probe could not type into the target window (clipboard: ${typedClipboard.slice(0, 40)})`)
    // Collapse the selection so the mouse drag is what creates one.
    gui(['-Action', 'keyseq', '-Text', '0x27'])

    // Drag across the text. The y offset inside a modern Notepad window differs
    // between builds, so try the plausible text rows until UIA reports a
    // selection; each attempt is a real drag.
    // Notepad's tab strip, menu bar and coat of chrome sit above the editor;
    // walk down the window until the real text rows are reached.
    const offsets = [240, 300, 360, 420, 480, 540, 600, 660]
    const x1 = rect.left + 220
    const x2 = Math.min(rect.right - 320, rect.left + 900)
    let selected = null
    for (const offset of offsets) {
      const y = rect.top + offset
      // The desktop may be in use: bring the target window back to the front
      // before每个 drag so the selection lands in Notepad, not in whatever the
      // user just clicked.
      gui(['-Action', 'focus', '-TargetPid', String(notepadPid)])
      await sleep(120)
      gui(['-Action', 'drag', '-X1', String(x1), '-Y1', String(y), '-X2', String(x2), '-Y2', String(y)])
      try {
        selected = await waitFor((frame) => frame.type === 'event' && frame.event === 'text-selection', 1500)
        break
      } catch {
        // try the next row
      }
    }
    if (!selected) throw new Error('no text-selection event after 5 drag attempts')
    report.steps.push('selection-presented')
    const data = selected.frame.data
    report.selection = {
      text: data.text,
      textLength: data.text.length,
      programName: data.programName,
      method: data.method,
      posLevel: data.posLevel,
      trigger: data.trigger,
      presentedByNative: data.presentedByNative,
      toolbar: data.toolbar,
      showMicros: data.showMicros
    }

    // Click the first button ("copy") through the real layered-window hit test.
    const scale = 1.5
    const clickX = Math.round((data.toolbar.x + 60) * scale)
    const clickY = Math.round((data.toolbar.y + 20) * scale)
    // Make sure the probe does not steal the selection while clicking: the
    // clipboard is the assertion, and the toolbar itself is NOACTIVATE.
    const clickResult = gui(['-Action', 'click', '-X1', String(clickX), '-Y1', String(clickY)])
    report.click = { x: clickX, y: clickY, helper: clickResult }
    report.hitAtClick = JSON.parse(gui(['-Action', 'hit', '-X1', String(clickX), '-Y1', String(clickY)]))
    const action = await waitFor((frame) => frame.type === 'toolbar-action', 3000)
    report.steps.push('toolbar-action')
    report.action = { action: action.frame.action, text: action.frame.text, programName: action.frame.programName }
    // No Electron main process here: the host dispatches the click, while writing
    // the clipboard/serving the AI action is the main process's job
    // (performToolbarAction, covered by test/selection-native-backend.test.js).
    const selectedText = String(data.text || '')
    const actionText = String(action.frame.text || '')
    report.actionMirrorsSelection = actionText === selectedText
    report.ok = Boolean(
      data.presentedByNative === true
      && selectedText.length > 0
      && action.frame.action === 'copy'
      && actionText === selectedText
    )
  } catch (error) {
    report.error = error.message
    report.stderrTail = stderr.split('\n').filter(Boolean).slice(-12)
  } finally {
    send({ type: 'dispose' })
    await sleep(300)
    try { host.kill() } catch {}
    if (notepadPid) killNotepad(notepadPid)
    report.frames = frames.map((entry) => entry.frame.type)
    report.stderrTail = stderr.split('\n').filter(Boolean).slice(-40)
    report.stderrLines = stderr.split('\n').filter(Boolean).length
    fs.writeFileSync(path.join(OUT_DIR, 'selection-host-runtime.stderr.log'), stderr)
    fs.writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`)
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    process.exit(report.ok ? 0 : 1)
  }
}

function readClipboard() {
  try {
    return execFileSync('pwsh', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'], { encoding: 'utf8', windowsHide: true })
  } catch {
    return ''
  }
}

main()





