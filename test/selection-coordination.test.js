'use strict'

// 2026-12-09 native clipboard coordination (HLC1) contract.
//
// Drives the real Rust selection host and the real Rust clipboard sidecar: the
// host must authenticate a private endpoint, run a lease round trip, fail closed
// when the endpoint is invalid or the sidecar is gone, and never leak the
// credentials into diagnostics. The native build is not part of the JS test job,
// so this skips when the binaries are missing (same pattern as
// test/clipboard-coordination.test.js).

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const { createHostClient } = require('../scripts/lib/selection-host-client')
const { probe } = require('../scripts/probe-clipboard-native')

const ROOT = path.resolve(__dirname, '..')
const HOST_BINARY = path.join(ROOT, 'native', 'selection-host', 'bin', 'HighlighterSelectionHost.exe')
const SIDECAR_BINARY = path.join(ROOT, 'native', 'clipboard', 'bin', 'HighlighterClipboard.exe')

function available(t) {
  if (process.platform === 'win32' && fs.existsSync(HOST_BINARY) && fs.existsSync(SIDECAR_BINARY)) return true
  if (process.env.HIGHLIGHTER_REQUIRE_CLIPBOARD_NATIVE === '1') {
    assert.fail('Build native/selection-host and native/clipboard before running this test')
  }
  t.skip('native selection host or clipboard sidecar not built')
  return false
}

async function ping(host) {
  host.send({ type: 'ping' })
  return host.waitFor((message) => message.type === 'pong', 4000, 'pong')
}

test('native host authenticates HLC1 leases against the real clipboard sidecar', { timeout: 40000 }, async (t) => {
  if (!available(t)) return
  const host = createHostClient()
  try {
    await host.waitFor((message) => message.type === 'ready', 5000, 'host ready')
    host.send({
      type: 'start',
      options: { debug: false, clipboardCoordinationRequired: true, clipboardExcludedApps: [] }
    })
    await host.waitFor(
      (message) => message.type === 'status' && message.status === 'started',
      5000,
      'host started'
    )
    // Clipboard history enabled without an endpoint must fail closed.
    const before = await ping(host)
    assert.equal(before.clipboardCoordinator.required, true)
    assert.equal(before.clipboardCoordinator.leaseDenied, 0)

    await probe({
      timeoutMs: 25000,
      observe: async (_sidecarPid, initial, request) => {
        const started = await request('coordination.start', { hostPid: host.pid })
        assert.equal(started.ok, true, started.error?.code)
        const endpoint = started.result
        host.send({ type: 'set-clipboard-coordinator', requestId: 7, endpoint })
        const ack = await host.waitFor(
          (message) => message.type === 'clipboard-coordinator-ack' && message.requestId === 7,
          5000,
          'coordinator ack'
        )
        assert.equal(ack.ok, true, ack.code)
        assert.equal(ack.code, 'APPLIED')

        const status = (await request('coordination.status')).result
        assert.equal(status.phase, 'idle')
        assert.equal(status.lastCompletion.outcome, 'interrupted')
        assert.deepEqual(status.lastCompletion.anchors, [0, 0, 0, 0, 0])
        // Credentials never appear in a diagnostic surface.
        const text = JSON.stringify(status)
        assert.ok(!text.includes(endpoint.nonce))
        assert.ok(!text.includes(endpoint.hostEpoch))
        assert.ok(!text.includes(endpoint.pipeName))

        // One explicit health round trip.
        host.send({ type: 'check-clipboard-coordinator', requestId: 8 })
        const health = await host.waitFor(
          (message) => message.type === 'clipboard-coordinator-ack' && message.requestId === 8,
          5000,
          'health ack'
        )
        assert.equal(health.ok, true, health.code)

        // An endpoint bound to another process is rejected and the previous
        // valid configuration stays in force.
        host.send({
          type: 'set-clipboard-coordinator',
          requestId: 9,
          endpoint: { ...endpoint, hostPid: host.pid + 1 }
        })
        const rejected = await host.waitFor(
          (message) => message.type === 'clipboard-coordinator-ack' && message.requestId === 9,
          5000,
          'rejected ack'
        )
        assert.equal(rejected.ok, false)
        assert.equal(rejected.code, 'INVALID_COORDINATOR')

        // Stopping the sidecar makes the next lease fail closed.
        assert.equal((await request('coordination.stop')).ok, true)
        host.send({ type: 'check-clipboard-coordinator', requestId: 10 })
        const unavailable = await host.waitFor(
          (message) => message.type === 'clipboard-coordinator-ack' && message.requestId === 10,
          5000,
          'unavailable ack'
        )
        assert.equal(unavailable.ok, false)
        assert.equal(unavailable.code, 'COORDINATOR_UNAVAILABLE')

        const counters = (await ping(host)).clipboardCoordinator
        assert.equal(counters.required, true)
        for (const key of [
          'leaseDenied',
          'backupRejected',
          'inputInterrupted',
          'ambiguousInterleaving',
          'restored',
          'restoreFailed'
        ]) {
          assert.ok(Number.isInteger(counters[key]) && counters[key] >= 0, key)
        }
        assert.ok(counters.leaseDenied >= 1, 'the failed lease is counted')
        assert.equal(initial.capabilities.coordination, true)
      }
    })

    // Clearing the endpoint releases the fail-closed requirement.
    host.send({ type: 'set-clipboard-coordinator', requestId: 11, endpoint: null })
    const cleared = await host.waitFor(
      (message) => message.type === 'clipboard-coordinator-ack' && message.requestId === 11,
      5000,
      'clear ack'
    )
    assert.equal(cleared.ok, true)
    assert.equal((await ping(host)).clipboardCoordinator.required, false)
  } finally {
    host.send({ type: 'dispose' })
    await host.exited.catch(() => {})
    await host.dispose()
  }
})
