'use strict'

// Product-path A/B benchmark for the clipboard coordination handshake, run
// inside Electron:
//   * legacy: SelectionHookService -> utility process -> C++ addon -> HLC1 pipe
//   * native: SelectionHookService -> JSONL -> Rust host lease worker -> HLC1 pipe
// Both drive the same real clipboard sidecar, so the measured operation is
// exactly `configureClipboardCoordinator()` in the product.
//
// Run:
//   env -u ELECTRON_RUN_AS_NODE node_modules/electron/dist/electron.exe \
//     --no-sandbox scripts/benchmark-host-coordination.js --samples 100 --output file.json

const fs = require('node:fs')
const path = require('node:path')
const { app, utilityProcess } = require('electron')

const { SelectionHookService } = require('../main/services/selection-hook-service')
const { createSelectionRustHost } = require('../main/services/selection-rust-host')
const { probe } = require('./probe-clipboard-native')

const ROOT = path.resolve(__dirname, '..')
const LEGACY_HOST_PATH = path.join(ROOT, 'main', 'services', 'selection-hook-host.js')
const RUST_HOST_EXECUTABLE = path.join(
  ROOT,
  'native',
  'selection-host',
  'bin',
  'HighlighterSelectionHost.exe'
)

function parseArguments() {
  const args = process.argv.slice(2)
  const samplesIndex = args.indexOf('--samples')
  const outputIndex = args.indexOf('--output')
  return {
    samples: samplesIndex >= 0 ? Number(args[samplesIndex + 1]) : 100,
    output: outputIndex >= 0 ? path.resolve(args[outputIndex + 1]) : null
  }
}

function summarise(samples) {
  const sorted = [...samples].sort((left, right) => left - right)
  const at = (fraction) =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))]
  const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length
  return {
    count: sorted.length,
    meanMicros: Number(mean.toFixed(1)),
    p50Micros: Number(at(0.5).toFixed(1)),
    p90Micros: Number(at(0.9).toFixed(1)),
    p95Micros: Number(at(0.95).toFixed(1)),
    minMicros: Number(sorted[0].toFixed(1)),
    maxMicros: Number(sorted[sorted.length - 1].toFixed(1))
  }
}

async function waitForRunning(service, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (service.isRunning()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('selection hook host did not start in time')
}

async function measureHost(label, createHost, samples) {
  const service = new SelectionHookService({
    createHost,
    handlers: {},
    log: () => {},
    startOptions: { debug: false, enableClipboard: true, clipboardCoordinationRequired: true }
  })
  let result = null
  try {
    service.start('benchmark')
    await waitForRunning(service)
    const hostPid = service.getDiagnostics().hostPid
    if (!Number.isInteger(hostPid) || hostPid <= 0) throw new Error(`${label}: host pid unavailable`)
    await probe({
      timeoutMs: 120000,
      observe: async (_sidecarPid, initial, request) => {
        const started = await request('coordination.start', { hostPid })
        if (!started.ok) throw new Error(`${label}: coordination.start ${started.error?.code}`)
        const endpoint = started.result
        const configure = async () => {
          const begin = process.hrtime.bigint()
          const reply = await service.configureClipboardCoordinator(endpoint)
          const elapsed = Number(process.hrtime.bigint() - begin) / 1000
          if (!reply.ok) throw new Error(`${label}: configure failed ${reply.code}`)
          return elapsed
        }
        for (let index = 0; index < 5; index++) await configure()
        const times = []
        for (let index = 0; index < samples; index++) times.push(await configure())
        result = {
          host: label,
          sidecarBuildId: initial.nativeBuildId,
          hostPid,
          samples: summarise(times)
        }
        if (!(await request('coordination.stop')).ok) throw new Error(`${label}: coordination.stop failed`)
      }
    })
    return result
  } finally {
    service.dispose()
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

async function main() {
  const { samples, output } = parseArguments()
  if (!Number.isInteger(samples) || samples < 10) throw new Error('--samples must be an integer >= 10')
  await app.whenReady()
  const legacyFactory = SelectionHookService.createUtilityProcessHostFactory({
    utilityProcess,
    hostPath: LEGACY_HOST_PATH
  })
  const nativeFactory = createSelectionRustHost({ executablePath: RUST_HOST_EXECUTABLE, log: () => {} })
  const legacy = await measureHost('legacy-utility-process', legacyFactory, samples)
  const native = await measureHost('native-rust-host', nativeFactory, samples)
  const speedup = {
    p50: Number((legacy.samples.p50Micros / native.samples.p50Micros).toFixed(2)),
    p95: Number((legacy.samples.p95Micros / native.samples.p95Micros).toFixed(2)),
    mean: Number((legacy.samples.meanMicros / native.samples.meanMicros).toFixed(2))
  }
  const report = {
    kind: 'selection-coordination-product-path',
    measuredAt: new Date().toISOString(),
    samples,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    legacy,
    native,
    speedup,
    note: 'Measured operation is SelectionHookService.configureClipboardCoordinator(): set endpoint + one authenticated HLC1 lease round trip, including the production transport (utility-process message port for the legacy host, JSONL stdin/stdout for the native host).'
  }
  if (output) {
    fs.mkdirSync(path.dirname(output), { recursive: true })
    fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`)
  }
  process.stdout.write(`${JSON.stringify(report)}\n`)
  app.quit()
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`)
  app.exit(1)
})
