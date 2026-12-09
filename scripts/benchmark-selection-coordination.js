'use strict'

// A/B benchmark: one HLC1 clipboard-lease round trip through the legacy C++
// addon (in-process N-API async worker) vs the native Rust selection host
// (JSONL control frame -> worker thread -> private pipe -> clipboard sidecar).
//
// Both clients talk to the same real clipboard sidecar and the same machine, so
// the numbers isolate the client path. The legacy *product* path additionally
// crosses main process -> Electron utility process -> addon, which this script
// deliberately does not include (it would need a full Electron launch); the
// report treats the addon number as the old path's lower bound.
//
// Usage: node scripts/benchmark-selection-coordination.js [--samples 200] [--output file.json]

const fs = require('node:fs')
const path = require('node:path')

const { createHostClient } = require('./lib/selection-host-client')
const { probe } = require('./probe-clipboard-native')

function percentile(sorted, fraction) {
  if (!sorted.length) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))
  return sorted[index]
}

function summarise(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const total = sorted.reduce((sum, value) => sum + value, 0)
  return {
    count: sorted.length,
    meanMicros: Number((total / sorted.length).toFixed(1)),
    p50Micros: Number(percentile(sorted, 0.5).toFixed(1)),
    p90Micros: Number(percentile(sorted, 0.9).toFixed(1)),
    p95Micros: Number(percentile(sorted, 0.95).toFixed(1)),
    minMicros: Number(sorted[0].toFixed(1)),
    maxMicros: Number(sorted[sorted.length - 1].toFixed(1))
  }
}

async function measureLegacyAddon(samples) {
  const Hook = require('selection-hook')
  let result = null
  await probe({
    timeoutMs: 60000,
    observe: async (_sidecarPid, initial, request) => {
      const started = await request('coordination.start', { hostPid: process.pid })
      if (!started.ok) throw new Error(`coordination.start failed: ${started.error?.code}`)
      const hook = new Hook()
      try {
        hook.setClipboardCoordinator(started.result)
        for (let index = 0; index < 5; index++) {
          if (!(await hook.checkClipboardCoordinator())) throw new Error('legacy warmup lease failed')
        }
        const times = []
        for (let index = 0; index < samples; index++) {
          const begin = process.hrtime.bigint()
          const available = await hook.checkClipboardCoordinator()
          const elapsed = Number(process.hrtime.bigint() - begin) / 1000
          if (!available) throw new Error(`legacy lease ${index} failed`)
          times.push(elapsed)
        }
        result = {
          client: 'legacy-cpp-addon',
          transport: 'N-API async worker -> HLC1 named pipe',
          sidecarBuildId: initial.nativeBuildId,
          samples: summarise(times)
        }
      } finally {
        try {
          hook.setClipboardCoordinator(null)
          hook.cleanup()
        } catch {}
      }
      if (!(await request('coordination.stop')).ok) throw new Error('coordination.stop failed')
    }
  })
  return result
}

async function measureRustHost(samples) {
  const host = createHostClient()
  try {
    await host.waitFor((message) => message.type === 'ready', 5000, 'host ready')
    host.send({
      type: 'start',
      options: { debug: false, clipboardCoordinationRequired: true, clipboardExcludedApps: [] }
    })
    await host.waitFor((message) => message.type === 'status' && message.status === 'started', 5000, 'host started')
    let result = null
    await probe({
      timeoutMs: 60000,
      observe: async (_sidecarPid, initial, request) => {
        const started = await request('coordination.start', { hostPid: host.pid })
        if (!started.ok) throw new Error(`coordination.start failed: ${started.error?.code}`)

        let nextRequestId = 1
        const waitAck = async (requestId) => {
          const ack = await host.waitFor(
            (message) => message.type === 'clipboard-coordinator-ack' && message.requestId === requestId,
            5000,
            'coordinator ack'
          )
          if (!ack.ok) throw new Error(`host coordinator ack failed: ${ack.code}`)
          return ack
        }
        const configureBegin = process.hrtime.bigint()
        host.send({ type: 'set-clipboard-coordinator', requestId: nextRequestId, endpoint: started.result })
        await waitAck(nextRequestId++)
        const configureMicros = Number(process.hrtime.bigint() - configureBegin) / 1000

        const checkOnce = async () => {
          const requestId = nextRequestId++
          const begin = process.hrtime.bigint()
          host.send({ type: 'check-clipboard-coordinator', requestId })
          await waitAck(requestId)
          return Number(process.hrtime.bigint() - begin) / 1000
        }
        for (let index = 0; index < 5; index++) await checkOnce()
        const times = []
        for (let index = 0; index < samples; index++) times.push(await checkOnce())
        result = {
          client: 'native-rust-host',
          transport: 'JSONL control frame -> lease worker -> HLC1 named pipe',
          sidecarBuildId: initial.nativeBuildId,
          configureMicros: Number(configureMicros.toFixed(1)),
          samples: summarise(times)
        }
        if (!(await request('coordination.stop')).ok) throw new Error('coordination.stop failed')
      }
    })
    host.send({ type: 'dispose' })
    await host.exited.catch(() => {})
    return result
  } finally {
    await host.dispose()
  }
}

async function main() {
  const args = process.argv.slice(2)
  const samplesArgument = args.indexOf('--samples')
  const samples = samplesArgument >= 0 ? Number(args[samplesArgument + 1]) : 200
  const outputArgument = args.indexOf('--output')
  const output = outputArgument >= 0 ? path.resolve(args[outputArgument + 1]) : null
  if (!Number.isInteger(samples) || samples < 10) throw new Error('--samples must be an integer >= 10')

  const legacy = await measureLegacyAddon(samples)
  const native = await measureRustHost(samples)
  const speedup = {
    p50: Number((legacy.samples.p50Micros / native.samples.p50Micros).toFixed(2)),
    p95: Number((legacy.samples.p95Micros / native.samples.p95Micros).toFixed(2)),
    mean: Number((legacy.samples.meanMicros / native.samples.meanMicros).toFixed(2))
  }
  const report = {
    kind: 'selection-clipboard-coordination',
    measuredAt: new Date().toISOString(),
    machine: {
      platform: process.platform,
      node: process.version
    },
    samples,
    legacy,
    native,
    speedup,
    note: 'The legacy addon number is an in-process lower bound; the legacy product path adds main-process -> utility-process message hops. The native path includes the JSONL control frame, a lease worker thread and the same HLC1 pipe round trip.'
  }
  if (output) {
    fs.mkdirSync(path.dirname(output), { recursive: true })
    fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`)
  }
  process.stdout.write(`${JSON.stringify(report)}\n`)
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`)
    process.exitCode = 1
  })
}

module.exports = { main, summarise }
