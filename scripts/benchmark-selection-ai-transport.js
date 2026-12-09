'use strict'

// Measures the AI transport that now lives in the Rust selection host:
//   * time to response headers for the first request (includes DNS/TCP/TLS),
//   * the same for a second request on the reused WinHTTP session,
//   * the same after a gap longer than the openai SDK's 4 s free-socket window.
//
// The target is a real provider endpoint with a deliberately invalid key: the
// connection/TLS work is what is being measured, and a 401 still proves the
// round trip. No credentials are read or sent.
//
// Usage: node scripts/benchmark-selection-ai-transport.js [--url <endpoint>]

const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const { createSelectionRustHost, resolveSelectionHostExecutable } = require('../main/services/selection-rust-host')

const ROOT = path.resolve(__dirname, '..')
const OUT = path.join(ROOT, 'docs', 'performance', '2026-12-09-selection-ai-transport.json')
const DEFAULT_URL = 'https://api.deepseek.com/models'

function argument(name, fallback) {
  const index = process.argv.indexOf(name)
  if (index < 0) return fallback
  return process.argv[index + 1] ?? fallback
}

function waitFor(host, predicate, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { unsubscribe(); reject(new Error('timeout waiting for host frame')) }, timeoutMs)
    const unsubscribe = host.onMessage((message) => {
      if (!predicate(message)) return
      clearTimeout(timer)
      unsubscribe()
      resolve(message)
    })
  })
}

function timeRequest(host, requestId, url) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint()
    let headersAt = 0
    let status = null
    const unsubscribe = host.onMessage((message) => {
      if (message.requestId !== requestId) return
      if (message.type === 'ai-headers' && !headersAt) {
        headersAt = Number(process.hrtime.bigint() - started) / 1e6
        status = message.status ?? null
      }
      if (message.type === 'ai-done' || message.type === 'ai-error') {
        unsubscribe()
        resolve({ headersMs: headersAt, doneMs: Number(process.hrtime.bigint() - started) / 1e6, status, error: message.message ?? null })
      }
    })
    host.postMessage({
      type: 'ai-request',
      requestId,
      url,
      method: 'GET',
      headers: [['accept', 'application/json'], ['authorization', 'Bearer invalid-transport-benchmark-key']],
      body: ''
    })
  })
}

async function main() {
  const url = argument('--url', DEFAULT_URL)
  const hostInfo = resolveSelectionHostExecutable({ rootDirectory: ROOT })
  if (!hostInfo.available) {
    process.stderr.write('selection host binary missing: run node scripts/build-selection-host.js\n')
    process.exit(1)
  }
  const host = createSelectionRustHost({ executablePath: hostInfo.path, log: () => {} })()
  const report = { url, rounds: [], note: 'invalid bearer token: measures connection/TLS, not completion' }
  try {
    await waitFor(host, (message) => message.type === 'ready', 8000)
    const first = await timeRequest(host, 1, url)
    report.rounds.push({ label: 'first (cold DNS/TCP/TLS)', ...first })
    const second = await timeRequest(host, 2, url)
    report.rounds.push({ label: 'second (reused WinHTTP session)', ...second })
    await new Promise((resolve) => setTimeout(resolve, 6000))
    const afterIdle = await timeRequest(host, 3, url)
    report.rounds.push({ label: 'third (after 6 s idle, SDK window is 4 s)', ...afterIdle })
    report.reusedSessionSavesMs = [Math.round(first.doneMs - second.doneMs), Math.round(first.headersMs - second.headersMs)]
  } finally {
    try { host.kill() } catch {}
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true })
  fs.writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`)
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
}

main().catch((error) => {
  process.stderr.write(`AI transport benchmark failed: ${error.message}\n`)
  process.exit(1)
})

