'use strict'

// Real-device probe for the clipboard copy fallback (copy-fallback configuration).
//
// It spawns `examples/fallback_target.rs` — a window with no accessibility
// provider that implements Ctrl+Insert / Ctrl+C — plus the release selection
// host, injects a real drag, and verifies:
//   * the host retrieved the text through the synthesized copy shortcut
//     (method 99) instead of UIA/MSAA;
//   * the user's clipboard was restored exactly (text + a private format), and
//     the transient copy did not survive;
//   * with clipboard history enabled, the transaction ran under a real HLC1
//     lease and the sidecar recorded outcome `restored`;
//   * an application on the copy-protection list never receives the shortcut and
//     the clipboard is untouched.
//
// Prerequisites:
//   node scripts/build-selection-host.js
//   cargo build --manifest-path native/selection-host/Cargo.toml --example fallback_target
// The probe opens a small window briefly; run it on an unlocked desktop.

const path = require('node:path')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { once } = require('node:events')

const { createHostClient } = require('./lib/selection-host-client')
const { probe: probeClipboardSidecar } = require('./probe-clipboard-native')

const ROOT = path.resolve(__dirname, '..')
const TARGET_EXECUTABLE = path.join(
  ROOT,
  'native',
  'selection-host',
  'target',
  'debug',
  'examples',
  'fallback_target.exe'
)

const TOOLBAR = {
  enabled: true,
  gameMode: false,
  actions: [{ id: 'copy', label: '复制', icon: 'copy', kind: 'local' }],
  width: 120,
  height: 40,
  appearance: { theme: 'light', mainColor: '#e5a44c', radius: 13 },
  filters: ['highlighter'],
  debug: false
}

const DEFAULT_COPY_PROTECTION = [
  'windowsterminal.exe',
  'openconsole.exe',
  'conhost.exe',
  'cmd.exe',
  'powershell.exe',
  'pwsh.exe',
  'mintty.exe',
  'wezterm-gui.exe',
  'alacritty.exe',
  'kitty.exe',
  'hyper.exe',
  'tabby.exe',
  'fluentterminal.exe',
  'terminus.exe',
  'conemu.exe',
  'conemu64.exe',
  'highlighter',
  'huacizhushou'
]

function createTargetClient(executable, selection, initialClipboard) {
  const child = spawn(executable, [selection, initialClipboard], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const events = []
  const waiters = new Set()
  let buffer = ''
  let stderr = ''
  const exited = once(child, 'close')
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      let event
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      let matched = false
      for (const waiter of [...waiters]) {
        if (waiter.name !== event.event) continue
        waiters.delete(waiter)
        clearTimeout(waiter.timer)
        waiter.resolve(event)
        matched = true
        break
      }
      if (!matched) events.push(event)
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  return {
    child,
    exited,
    stderr: () => stderr,
    send(line) {
      child.stdin.write(`${line}\n`)
    },
    waitForEvent(name, timeoutMs = 10000) {
      const index = events.findIndex((event) => event.event === name)
      if (index >= 0) return Promise.resolve(events.splice(index, 1)[0])
      return new Promise((resolve, reject) => {
        const waiter = { name, resolve, timer: null }
        waiter.timer = setTimeout(() => {
          waiters.delete(waiter)
          reject(new Error(`target event ${name} timeout (stderr: ${stderr.trim().slice(-400)})`))
        }, timeoutMs)
        waiters.add(waiter)
      })
    },
    async dispose() {
      try {
        child.stdin.end()
      } catch {}
      try {
        child.kill()
      } catch {}
      await exited.catch(() => {})
    }
  }
}

async function startHost({ coordinatorRequired }) {
  const host = createHostClient({
    env: {
      ...process.env,
      // The probe drives the mouse with SendInput; the host hook must classify
      // injected gestures for this test.
      HIGHLIGHTER_SELECTION_HOST_ALLOW_INJECTED: '1'
    }
  })
  await host.waitFor((message) => message.type === 'ready', 5000, 'host ready')
  host.send({
    type: 'start',
    options: {
      debug: false,
      enableClipboard: true,
      clipboardCoordinationRequired: coordinatorRequired === true,
      clipboardExcludedApps: DEFAULT_COPY_PROTECTION,
      toolbar: TOOLBAR
    }
  })
  await host.waitFor(
    (message) => message.type === 'status' && message.status === 'started',
    5000,
    'host started'
  )
  return host
}

async function textSelectionEvent(host, timeoutMs = 15000) {
  return host.waitFor(
    (message) => message.type === 'event' && message.event === 'text-selection',
    timeoutMs,
    'text-selection event'
  )
}

/// Re-assert the probe target's foreground ownership right before the gesture;
/// this automation desktop also hosts the agent UI, which can take focus while
/// the host process is starting.
async function focusTarget(target) {
  target.send('focus')
  const focused = await target.waitForEvent('focused', 5000)
  if (focused.isForeground !== true) throw new Error('probe target could not take the foreground')
  await new Promise((resolve) => setTimeout(resolve, 80))
}

async function selectAndWait(host, target) {
  target.send('select')
  try {
    return await textSelectionEvent(host)
  } catch {
    // A transient foreground change can make the hook miss one gesture; that
    // attempt left the clipboard untouched, so retry the gesture once.
    target.send('select')
    return textSelectionEvent(host)
  }
}

async function runCoordinatedScenario(selection, initialClipboard) {
  const target = createTargetClient(TARGET_EXECUTABLE, selection, initialClipboard)
  const host = await startHost({ coordinatorRequired: true })
  const evidence = { scenario: 'coordinated', ok: false }
  try {
    await target.waitForEvent('ready', 6000)
    await probeClipboardSidecar({
      timeoutMs: 25000,
      observe: async (sidecarPid, _initial, request) => {
        const started = await request('coordination.start', { hostPid: host.pid })
        assert.equal(started.ok, true, started.error?.code)
        host.send({ type: 'set-clipboard-coordinator', requestId: 7, endpoint: started.result })
        const ack = await host.waitFor(
          (message) => message.type === 'clipboard-coordinator-ack' && message.requestId === 7,
          5000,
          'coordinator ack'
        )
        assert.equal(ack.ok, true, ack.code)
        assert.equal(ack.code, 'APPLIED')

        await focusTarget(target)
    const begun = process.hrtime.bigint()
    const event = await selectAndWait(host, target)
        evidence.fallbackMicros = Number(process.hrtime.bigint() - begun) / 1000
        assert.equal(event.data.text, selection)
        assert.equal(event.data.method, 99, 'the text must come from the clipboard fallback')
        assert.equal(event.data.presentedByNative, true)

        const restore = await target.waitForEvent('restore')
        assert.equal(restore.textMatches, true, `${JSON.stringify(restore)}\nhost stderr:\n${host.stderr()}`)
        assert.equal(restore.customFormatMatches, true, 'private clipboard formats must survive')
        assert.equal(restore.copyMarkerAbsent, true, 'the transient copy must not survive')
        await target.waitForEvent('done', 3000)

        const status = (await request('coordination.status')).result
        if (status.lastCompletion.outcome !== 'restored') {
          throw new Error(
            `coordination outcome ${status.lastCompletion.outcome}: ${JSON.stringify(status.lastCompletion)}\nhostPid=${host.pid} sidecarPid=${sidecarPid} targetPid=${target.child.pid}\ntarget stderr:\n${target.stderr()}\nhost stderr:\n${host.stderr()}`
          )
        }
        assert.equal(status.phase, 'idle')
        assert.ok(Number.isInteger(status.lastCompletion.generation) && status.lastCompletion.generation > 0)
        assert.equal(status.lastCompletion.anchors[4], status.lastCompletion.baseline)
        Object.assign(evidence, {
          ok: true,
          method: event.data.method,
          textLength: event.data.text.length,
          leaseGeneration: status.lastCompletion.generation,
          anchors: status.lastCompletion.anchors,
          baseline: status.lastCompletion.baseline
        })
        assert.equal((await request('coordination.stop')).ok, true)
      }
    })
    return evidence
  } finally {
    await host.dispose()
    await target.dispose()
  }
}

async function runUncoordinatedScenario(selection, initialClipboard) {
  const target = createTargetClient(TARGET_EXECUTABLE, selection, initialClipboard)
  const host = await startHost({ coordinatorRequired: false })
  const evidence = { scenario: 'uncoordinated', ok: false }
  try {
    await target.waitForEvent('ready', 6000)
    await focusTarget(target)
    const begun = process.hrtime.bigint()
    const event = await selectAndWait(host, target)
    evidence.fallbackMicros = Number(process.hrtime.bigint() - begun) / 1000
    assert.equal(event.data.text, selection)
    assert.equal(event.data.method, 99)
    const restore = await target.waitForEvent('restore')
    assert.equal(restore.textMatches, true, `${JSON.stringify(restore)}\nhost stderr:\n${host.stderr()}\ntarget stderr:\n${target.stderr()}`)
    assert.equal(restore.customFormatMatches, true, `${JSON.stringify(restore)}\nhost stderr:\n${host.stderr()}`)
    assert.equal(restore.copyMarkerAbsent, true)
    await target.waitForEvent('done', 3000)
    Object.assign(evidence, { ok: true, method: event.data.method, textLength: event.data.text.length })
    return evidence
  } finally {
    await host.dispose()
    await target.dispose()
  }
}

async function runProtectedScenario(selection, initialClipboard) {
  const target = createTargetClient(TARGET_EXECUTABLE, selection, initialClipboard)
  const host = createHostClient({
    env: { ...process.env, HIGHLIGHTER_SELECTION_HOST_ALLOW_INJECTED: '1' }
  })
  const evidence = { scenario: 'protected-app', ok: false }
  try {
    await host.waitFor((message) => message.type === 'ready', 5000, 'host ready')
    host.send({
      type: 'start',
      options: {
        debug: false,
        enableClipboard: true,
        clipboardCoordinationRequired: false,
        // The probe target's own name is on the exclusion list: the host must
        // never synthesize Ctrl+C for it.
        clipboardExcludedApps: [...DEFAULT_COPY_PROTECTION, 'fallback_target'],
        toolbar: TOOLBAR
      }
    })
    await host.waitFor((message) => message.type === 'status' && message.status === 'started', 5000, 'host started')
    await target.waitForEvent('ready', 6000)
    await focusTarget(target)
    target.send('select')
    const restore = await target.waitForEvent('restore', 12000)
    const timeout = await target.waitForEvent('timeout', 3000)
    assert.equal(timeout.event, 'timeout')
    assert.equal(restore.textMatches, true, 'the clipboard must be untouched')
    assert.equal(restore.customFormatMatches, true)
    assert.equal(restore.copyMarkerAbsent, true)
    // No selection event may have been produced by a rejected fallback.
    const selectionFrames = host
      .pendingFrames()
      .filter((message) => message.type === 'event' && message.event === 'text-selection')
    assert.equal(selectionFrames.length, 0, 'a protected application must not receive a copy shortcut')
    Object.assign(evidence, { ok: true, clipboardUntouched: true })
    return evidence
  } finally {
    await host.dispose()
    await target.dispose()
  }
}

async function main() {
  const selection = 'Highlighter clipboard fallback probe text'
  const initialClipboard = 'original clipboard text'
  const scenarios = (process.env.HIGHLIGHTER_FALLBACK_SCENARIOS || 'uncoordinated,coordinated,protected').split(',')
  const results = []
  if (scenarios.includes('uncoordinated')) results.push(await runUncoordinatedScenario(selection, initialClipboard))
  if (scenarios.includes('coordinated')) results.push(await runCoordinatedScenario(selection, initialClipboard))
  if (scenarios.includes('protected')) results.push(await runProtectedScenario(selection, initialClipboard))
  return { ok: results.every((result) => result.ok), results }
}

if (require.main === module) {
  main()
    .then((evidence) => {
      process.stdout.write(`${JSON.stringify(evidence)}\n`)
    })
    .catch((error) => {
      process.stderr.write(`${error.stack || error.message}\n`)
      process.exitCode = 1
    })
}

module.exports = { main }

