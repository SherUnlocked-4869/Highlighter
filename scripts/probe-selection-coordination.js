'use strict'

// Real-process probe for the native selection host's HLC1 clipboard coordinator.
//
// Spawns the release selection host (native/selection-host/bin) and the real
// clipboard sidecar (native/clipboard/bin), registers the sidecar's private
// endpoint with the host over the JSONL control channel, and verifies the full
// lease handshake. This is the evidence that "clipboard history users stay on
// the Rust host" is a working path, not just a removed branch in JS.
//
// Usage: node scripts/probe-selection-coordination.js [--json]

const path = require('node:path')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { probe } = require('./probe-clipboard-native')

const ROOT = path.resolve(__dirname, '..')
const HOST_EXECUTABLE = path.join(ROOT, 'native', 'selection-host', 'bin', 'HighlighterSelectionHost.exe')

function createHostClient(executable) {
  const child = spawn(executable, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const frames = []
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
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      for (const waiter of [...waiters]) {
        if (!waiter.predicate(message)) continue
        waiters.delete(waiter)
        clearTimeout(waiter.timer)
        waiter.resolve(message)
        return
      }
      frames.push(message)
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { stderr += chunk })

  function waitFor(predicate, timeoutMs = 4000, label = 'frame') {
    const index = frames.findIndex(predicate)
    if (index >= 0) return Promise.resolve(frames.splice(index, 1)[0])
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, timer: null }
      waiter.timer = setTimeout(() => {
        waiters.delete(waiter)
        reject(new Error(`${label} timeout (frames: ${JSON.stringify(frames).slice(0, 600)}; stderr: ${stderr.trim().slice(-400)})`))
      }, timeoutMs)
      waiters.add(waiter)
    })
  }

  return {
    child,
    pid: child.pid,
    exited,
    stderr: () => stderr,
    send(message) {
      child.stdin.write(`${JSON.stringify(message)}\n`)
    },
    waitFor,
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

async function main() {
  const host = createHostClient(HOST_EXECUTABLE)
  const evidence = { ok: false }
  try {
    const ready = await host.waitFor((message) => message.type === 'ready')
    assert.equal(ready.protocolVersion, 1, ready)

    host.send({
      type: 'start',
      options: {
        debug: false,
        // Clipboard history enabled: the host must fail closed until the parent
        // registers the sidecar endpoint.
        clipboardCoordinationRequired: true,
        clipboardExcludedApps: ['windowsterminal.exe', 'cmd.exe']
      }
    })
    await host.waitFor((message) => message.type === 'status' && message.status === 'started')

    const pongBefore = await (async () => {
      host.send({ type: 'ping' })
      return host.waitFor((message) => message.type === 'pong')
    })()
    assert.equal(pongBefore.clipboardCoordinator.required, true)
    assert.equal(pongBefore.clipboardCoordinator.leaseDenied, 0)

    await probe({
      timeoutMs: 20000,
      observe: async (sidecarPid, initial, request) => {
        const started = await request('coordination.start', { hostPid: host.pid })
        assert.equal(started.ok, true, started.error?.code)
        const endpoint = started.result

        const begun = process.hrtime.bigint()
        host.send({ type: 'set-clipboard-coordinator', requestId: 41, endpoint })
        const ack = await host.waitFor((message) => message.type === 'clipboard-coordinator-ack' && message.requestId === 41)
        const ackMicros = Number(process.hrtime.bigint() - begun) / 1000
        assert.equal(ack.ok, true, ack.code)
        assert.equal(ack.code, 'APPLIED')

        const status = (await request('coordination.status')).result
        assert.equal(status.phase, 'idle')
        assert.equal(status.lastCompletion.outcome, 'interrupted')
        assert.deepEqual(status.lastCompletion.anchors, [0, 0, 0, 0, 0])
        // The credentials must never appear in any diagnostic surface.
        const statusText = JSON.stringify(status)
        assert.ok(!statusText.includes(endpoint.nonce))
        assert.ok(!statusText.includes(endpoint.hostEpoch))
        assert.ok(!statusText.includes(endpoint.pipeName))

        host.send({ type: 'ping' })
        const pongConfigured = await host.waitFor((message) => message.type === 'pong')
        assert.equal(pongConfigured.clipboardCoordinator.required, true)
        for (const key of ['leaseDenied', 'backupRejected', 'inputInterrupted', 'ambiguousInterleaving', 'restored', 'restoreFailed']) {
          assert.equal(typeof pongConfigured.clipboardCoordinator[key], 'number', key)
        }

        // Clearing the endpoint releases the fail-closed requirement.
        host.send({ type: 'set-clipboard-coordinator', requestId: 42, endpoint: null })
        const cleared = await host.waitFor((message) => message.type === 'clipboard-coordinator-ack' && message.requestId === 42)
        assert.equal(cleared.ok, true)
        host.send({ type: 'ping' })
        const pongCleared = await host.waitFor((message) => message.type === 'pong')
        assert.equal(pongCleared.clipboardCoordinator.required, false)

        // Invalid endpoints are rejected without changing the configuration.
        host.send({
          type: 'set-clipboard-coordinator',
          requestId: 43,
          endpoint: { ...endpoint, hostPid: host.pid + 1 }
        })
        const rejected = await host.waitFor((message) => message.type === 'clipboard-coordinator-ack' && message.requestId === 43)
        assert.equal(rejected.ok, false)
        assert.equal(rejected.code, 'INVALID_COORDINATOR')

        assert.equal((await request('coordination.stop')).ok, true)
        Object.assign(evidence, {
          ok: true,
          sidecarPid,
          hostPid: host.pid,
          ackMicros: Number(ackMicros.toFixed(1)),
          sidecarBuildId: initial.nativeBuildId
        })
      }
    })

    host.send({ type: 'dispose' })
    const [code] = await host.exited
    assert.equal(code, 0)
    evidence.exitCode = code
    return evidence
  } finally {
    await host.dispose()
  }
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
