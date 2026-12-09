'use strict'

// 2026-12-08 native selection host bridge (main/services/selection-rust-host.js).
//
// The Rust sidecar (native/selection-host) is a line-JSON drop-in for the utility-process
// hook host, so this file pins the transport contract SelectionHookService relies on:
// executable resolution, spawn shape, request framing, stdout reassembly and resilience,
// stderr forwarding, and exit/kill semantics.
//
// The last test drives the real binary. The native build is not part of the JS test job,
// so it skips when native/selection-host/bin/HighlighterSelectionHost.exe is missing.

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  DEFAULT_MAX_LINE_BYTES,
  MAX_LOG_TEXT_CHARS,
  createSelectionRustHost,
  resolveSelectionHostExecutable
} = require('../main/services/selection-rust-host')

const ROOT = path.resolve(__dirname, '..')
const HOST_BINARY = path.join(ROOT, 'native', 'selection-host', 'bin', 'HighlighterSelectionHost.exe')
const HOST_BINARY_BUILT = fs.existsSync(HOST_BINARY)

// The host refuses to start when the executable is missing (that is how the service
// falls back), so fake-spawn tests point at a real file. It is never executed.
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'highlighter-selection-rust-host-'))
const FAKE_EXECUTABLE = path.join(SCRATCH, 'HighlighterSelectionHost.exe')
fs.writeFileSync(FAKE_EXECUTABLE, '')
test.after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }))

const tick = () => new Promise((resolve) => setImmediate(resolve))
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function createLog() {
  const entries = []
  const log = (...args) => entries.push(args)
  return { entries, log }
}

function loggedText(entries) {
  return entries.map((args) => args.map((value) => String(value)).join(' '))
}

// Minimal child_process stand-in: EventEmitter + PassThrough streams, recording writes and
// kill() calls. The result frame writer only needs these members.
function createFakeChild({ pid = 4123, stdinWrite } = {}) {
  const child = new EventEmitter()
  child.pid = pid
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = new PassThrough()
  const writes = []
  child.stdin.write = (chunk) => {
    writes.push(typeof chunk === 'string' ? chunk : String(chunk))
    if (typeof stdinWrite === 'function') return stdinWrite(chunk)
    return true
  }
  child.killCalls = 0
  child.kill = () => {
    child.killCalls += 1
    return true
  }
  return { child, writes }
}

function createHostFor(child, options = {}) {
  const spawned = []
  const spawn = (file, args, spawnOptions) => {
    spawned.push({ file, args, options: spawnOptions })
    return child
  }
  const host = createSelectionRustHost({ executablePath: FAKE_EXECUTABLE, spawn, ...options })()
  return { host, spawned }
}

test('selection-rust-host: resolves the dev and packaged executable layouts', () => {
  const devRoot = path.join(SCRATCH, 'dev-root')
  const devPath = path.join(devRoot, 'native', 'selection-host', 'bin', 'HighlighterSelectionHost.exe')
  fs.mkdirSync(path.dirname(devPath), { recursive: true })
  fs.writeFileSync(devPath, '')
  assert.deepEqual(resolveSelectionHostExecutable({ rootDirectory: devRoot, env: {} }), { path: devPath, available: true })

  const unbuiltRoot = path.join(SCRATCH, 'unbuilt-root')
  assert.deepEqual(resolveSelectionHostExecutable({ rootDirectory: unbuiltRoot, env: {} }), {
    path: path.join(unbuiltRoot, 'native', 'selection-host', 'bin', 'HighlighterSelectionHost.exe'),
    available: false
  })

  const packagedRoot = path.join(SCRATCH, 'packaged-root')
  const packagedPath = path.join(packagedRoot, 'native', 'selection-host', 'HighlighterSelectionHost.exe')
  fs.mkdirSync(path.dirname(packagedPath), { recursive: true })
  fs.writeFileSync(packagedPath, '')
  assert.deepEqual(resolveSelectionHostExecutable({ resourcesPath: packagedRoot, isPackaged: true, env: {} }), {
    path: packagedPath,
    available: true
  })
  // The packaged layout has no `bin` segment; a dev resolver pointed at resources must not
  // silently find the packaged copy.
  assert.equal(resolveSelectionHostExecutable({ rootDirectory: packagedRoot, env: {} }).available, false)
})

test('selection-rust-host: HIGHLIGHTER_SELECTION_HOST overrides every resolved layout', () => {
  const devRoot = path.join(SCRATCH, 'override-dev-root')
  const packagedRoot = path.join(SCRATCH, 'override-packaged-root')
  const override = path.join(SCRATCH, 'custom', 'debug-host.exe')
  fs.mkdirSync(path.dirname(override), { recursive: true })
  fs.writeFileSync(override, '')
  const env = { HIGHLIGHTER_SELECTION_HOST: `  ${override}  ` }
  assert.deepEqual(resolveSelectionHostExecutable({ rootDirectory: devRoot, env }), { path: override, available: true })
  assert.deepEqual(
    resolveSelectionHostExecutable({ resourcesPath: packagedRoot, isPackaged: true, env }),
    { path: override, available: true }
  )

  const unbuiltOverride = path.join(SCRATCH, 'custom', 'not-built.exe')
  assert.deepEqual(
    resolveSelectionHostExecutable({ rootDirectory: devRoot, env: { HIGHLIGHTER_SELECTION_HOST: unbuiltOverride } }),
    { path: unbuiltOverride, available: false }
  )
})

test('selection-rust-host: spawns the executable with line pipes and no window', () => {
  const { child } = createFakeChild()
  const { host, spawned } = createHostFor(child)
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].file, FAKE_EXECUTABLE)
  assert.deepEqual(spawned[0].args, [])
  assert.deepEqual(spawned[0].options, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  assert.equal(host.nativeToolbar, true)
  assert.equal(host.pid, 4123)
  // Drop-in shape for SelectionHookService.createUtilityProcessHostFactory plus the two
  // native-toolbar additions.
  assert.deepEqual(Object.keys(host).sort(), [
    'exited', 'kill', 'nativeToolbar', 'onExit', 'onMessage', 'pid', 'postMessage'
  ])
  host.kill()
})

test('selection-rust-host: request frames serialise as one JSON line each', () => {
  const { child, writes } = createFakeChild()
  const { host } = createHostFor(child)
  const frames = [
    { type: 'start', options: { debug: true, toolbar: { enabled: true, width: 444, actions: [] } } },
    { type: 'update-options', options: { toolbar: { enabled: false } } },
    { type: 'ping' },
    { type: 'stop', reason: 'line\nbreak' },
    { type: 'dispose' }
  ]
  for (const frame of frames) assert.equal(host.postMessage(frame), true)
  assert.equal(writes.length, frames.length)
  assert.deepEqual(writes, frames.map((frame) => `${JSON.stringify(frame)}\n`))
  for (let index = 0; index < writes.length; index += 1) {
    assert.equal(writes[index].split('\n').length, 2, 'a frame must be exactly one newline-terminated line')
    assert.deepEqual(JSON.parse(writes[index]), frames[index], 'requests round-trip as JSON')
  }
  host.kill()
})

test('selection-rust-host: stdout frames dispatch to every onMessage listener', async () => {
  const { child } = createFakeChild()
  const { host } = createHostFor(child)
  const first = []
  const second = []
  const unsubscribeFirst = host.onMessage((message) => first.push(message))
  host.onMessage((message) => second.push(message))

  const ready = { type: 'ready', pid: 77, protocolVersion: 1 }
  const toolbarAction = { type: 'toolbar-action', action: 'copy', text: 'hello', programName: 'notepad.exe' }
  const selection = {
    type: 'event',
    event: 'text-selection',
    data: {
      text: 'hello',
      programName: 'notepad.exe',
      method: 1,
      posLevel: 3,
      startedAt: 0,
      presentedByNative: true,
      toolbar: { x: 10, y: 20, width: 444, height: 40 },
      trigger: 'drag',
      showMicros: 900
    }
  }
  // One chunk: two frames, a blank line and a CRLF line ending.
  child.stdout.write(`${JSON.stringify(ready)}\n${JSON.stringify(toolbarAction)}\n\n${JSON.stringify(selection)}\r\n`)
  await tick()
  assert.deepEqual(first, [ready, toolbarAction, selection])
  assert.deepEqual(second, [ready, toolbarAction, selection])

  unsubscribeFirst()
  child.stdout.write('{"type":"pong","hookRunning":true,"lastInputAt":5,"pid":77,"clipboardCoordinator":null}\n')
  await tick()
  assert.equal(first.length, 3, 'the unsubscribed listener must not receive later frames')
  assert.equal(second.length, 4)
  assert.deepEqual(second.at(-1), { type: 'pong', hookRunning: true, lastInputAt: 5, pid: 77, clipboardCoordinator: null })
  host.kill()
})

test('selection-rust-host: partial stdout lines reassemble across chunks', async () => {
  const { child } = createFakeChild()
  const { host } = createHostFor(child)
  const messages = []
  host.onMessage((message) => messages.push(message))

  child.stdout.write('{"type":"sta')
  await tick()
  assert.equal(messages.length, 0)
  child.stdout.write('tus","status":"started","hookRunn')
  await tick()
  assert.equal(messages.length, 0)
  child.stdout.write('ing":true}\n')
  await tick()
  assert.deepEqual(messages, [{ type: 'status', status: 'started', hookRunning: true }])
  host.kill()
})

test('selection-rust-host: malformed JSON is logged and dropped without throwing', async () => {
  const { entries, log } = createLog()
  const { child } = createFakeChild()
  const { host } = createHostFor(child, { log })
  const messages = []
  host.onMessage((message) => messages.push(message))

  child.stdout.write('{"type":"ready"\n')
  await tick()
  assert.equal(messages.length, 0)
  assert.equal(loggedText(entries).filter((line) => line.includes('invalid JSON')).length, 1)

  child.stdout.write('not json at all\n')
  child.stdout.write('[1,2,3]\n')
  await tick()
  assert.equal(messages.length, 0)
  const logs = loggedText(entries)
  assert.equal(logs.filter((line) => line.includes('invalid JSON')).length, 2)
  assert.ok(logs.some((line) => line.includes('not json at all')), 'the offending frame should be logged')
  assert.ok(logs.some((line) => line.includes('not an object')))

  child.stdout.write('{"type":"ready","pid":9}\n')
  await tick()
  assert.deepEqual(messages, [{ type: 'ready', pid: 9 }], 'parsing continues after bad frames')
  host.kill()
})

test('selection-rust-host: oversized stdout frames are dropped and logged once', async () => {
  assert.equal(DEFAULT_MAX_LINE_BYTES, 1024 * 1024)
  const { entries, log } = createLog()
  const { child } = createFakeChild()
  const { host } = createHostFor(child, { log, maxLineBytes: 64 })
  const messages = []
  host.onMessage((message) => messages.push(message))

  const oversized = JSON.stringify({ type: 'event', event: 'text-selection', data: { text: 'x'.repeat(200) } })
  assert.ok(Buffer.byteLength(oversized, 'utf8') > 64)
  child.stdout.write(`${oversized}\n`)
  await tick()
  assert.equal(messages.length, 0)
  assert.equal(entries.filter((args) => String(args[0]).includes('oversized')).length, 1)

  child.stdout.write('{"type":"ping"}\n')
  await tick()
  assert.deepEqual(messages, [{ type: 'ping' }], 'a frame after the oversized line still parses')
  host.kill()
})

test('selection-rust-host: an oversized partial line is discarded up to its newline', async () => {
  const { entries, log } = createLog()
  const { child } = createFakeChild()
  const { host } = createHostFor(child, { log, maxLineBytes: 32 })
  const messages = []
  host.onMessage((message) => messages.push(message))

  child.stdout.write('x'.repeat(40))
  await tick()
  assert.equal(entries.filter((args) => String(args[0]).includes('oversized')).length, 1)
  child.stdout.write('trailing-remainder\n{"type":"ping"}\n')
  await tick()
  assert.deepEqual(messages, [{ type: 'ping' }])
  assert.equal(entries.filter((args) => String(args[0]).includes('oversized')).length, 1, 'one report per oversized line')
  host.kill()
})

test('selection-rust-host: stderr lines are trimmed, reassembled and capped', async () => {
  const { entries, log } = createLog()
  const { child } = createFakeChild()
  const { host } = createHostFor(child, { log })

  child.stderr.write('  warning: hook install failed  \n')
  await tick()
  assert.deepEqual(entries.at(-1), ['Selection host stderr:', 'warning: hook install failed'])

  child.stderr.write('split ')
  await tick()
  const splitCount = entries.length
  child.stderr.write('diagnostic\n')
  await tick()
  assert.equal(entries.length, splitCount + 1)
  assert.deepEqual(entries.at(-1), ['Selection host stderr:', 'split diagnostic'])

  const emptyCount = entries.length
  child.stderr.write('\n\n')
  await tick()
  assert.equal(entries.length, emptyCount, 'blank stderr lines are ignored')

  const long = 'e'.repeat(MAX_LOG_TEXT_CHARS + 100)
  child.stderr.write(`${long}\n`)
  await tick()
  assert.deepEqual(entries.at(-1), ['Selection host stderr:', `${'e'.repeat(MAX_LOG_TEXT_CHARS)}...`])
  host.kill()
})

test('selection-rust-host: exit settles exited once and notifies onExit with code and signal', async () => {
  const { child } = createFakeChild()
  const { host } = createHostFor(child)
  const exits = []
  host.onExit((info) => exits.push(info))

  child.emit('exit', 3, 'SIGTERM')
  assert.deepEqual(exits, [{ code: 3, signal: 'SIGTERM' }])
  assert.deepEqual(await host.exited, { code: 3, signal: 'SIGTERM' })

  child.emit('exit', 4, null)
  child.emit('error', new Error('late error'))
  assert.equal(exits.length, 1, 'a duplicate exit event must not notify twice')
  assert.deepEqual(await host.exited, { code: 3, signal: 'SIGTERM' })

  const late = []
  host.onExit((info) => late.push(info))
  assert.deepEqual(late, [{ code: 3, signal: 'SIGTERM' }], 'a late onExit still observes the exit')

  host.kill()
  assert.equal(child.killCalls, 0, 'kill after exit is a no-op')
})

test('selection-rust-host: an asynchronous spawn error settles exited without a code', async () => {
  const { entries, log } = createLog()
  const { child } = createFakeChild()
  const { host } = createHostFor(child, { log })
  const exits = []
  host.onExit((info) => exits.push(info))

  child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }))
  assert.deepEqual(exits, [{ code: null, signal: null }])
  assert.deepEqual(await host.exited, { code: null, signal: null })
  assert.ok(loggedText(entries).some((line) => line.includes('EACCES')))

  child.emit('exit', 1, null)
  assert.equal(exits.length, 1)
  assert.deepEqual(await host.exited, { code: null, signal: null })
})

test('selection-rust-host: kill is idempotent and writes after close do not throw', async () => {
  const { entries, log } = createLog()
  const { child, writes } = createFakeChild()
  const { host } = createHostFor(child, { log })

  host.kill()
  host.kill()
  assert.equal(child.killCalls, 1)

  assert.equal(host.postMessage({ type: 'ping' }), false)
  child.emit('exit', 0, null)
  assert.deepEqual(await host.exited, { code: 0, signal: null })
  assert.equal(host.postMessage({ type: 'dispose' }), false)

  assert.equal(writes.length, 0)
  const debugLogs = entries.filter((args) => String(args[0]).includes('debug'))
  assert.equal(debugLogs.length, 1, 'transport failures are logged exactly once per host')
  assert.equal(debugLogs[0][2].type, 'ping')
})

test('selection-rust-host: stdin EPIPE and throwing writes are logged instead of thrown', async () => {
  const { entries, log } = createLog()
  const { child } = createFakeChild()
  const { host } = createHostFor(child, { log })

  child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
  child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
  await tick()
  const debugLogs = entries.filter((args) => String(args[0]).includes('debug'))
  assert.equal(debugLogs.length, 1)
  assert.equal(debugLogs[0][1], 'EPIPE')

  const throwing = createLog()
  const thrownChild = createFakeChild({ stdinWrite: () => { throw Object.assign(new Error('EPIPE'), { code: 'EPIPE' }) } })
  const thrownHost = createHostFor(thrownChild.child, { log: throwing.log }).host
  assert.equal(thrownHost.postMessage({ type: 'ping' }), false, 'a throwing stdin write must not escape postMessage')
  assert.equal(throwing.entries.filter((args) => String(args[0]).includes('debug')).length, 1)
  thrownHost.kill()
  host.kill()
})

test('selection-rust-host: missing executable and throwing spawn fail synchronously', () => {
  const missing = path.join(SCRATCH, 'not-built', 'HighlighterSelectionHost.exe')
  const factory = createSelectionRustHost({ executablePath: missing, spawn: () => { throw new Error('must not spawn') } })
  assert.equal(typeof factory, 'function')
  assert.throws(() => factory(), /Selection host executable missing/)

  const spawnError = Object.assign(new Error('spawn EACCES'), { code: 'EACCES' })
  assert.throws(
    () => createSelectionRustHost({ executablePath: FAKE_EXECUTABLE, spawn: () => { throw spawnError } })(),
    /spawn EACCES/
  )
})

test('selection-rust-host: createSelectionRustHost resolves HIGHLIGHTER_SELECTION_HOST without a path', () => {
  const { child } = createFakeChild()
  const spawned = []
  const host = createSelectionRustHost({
    spawn: (file) => {
      spawned.push(file)
      return child
    },
    env: { HIGHLIGHTER_SELECTION_HOST: FAKE_EXECUTABLE }
  })()
  assert.deepEqual(spawned, [FAKE_EXECUTABLE])
  host.kill()
})

function waitFor(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  return (async () => {
    while (Date.now() < deadline) {
      const value = check()
      if (value) return value
      await delay(10)
    }
    return null
  })()
}

function withTimeout(promise, timeoutMs, message) {
  let timer
  return Promise.race([
    promise,
    new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(message)), timeoutMs) })
  ]).finally(() => clearTimeout(timer))
}

test('selection-rust-host: the real binary emits ready, answers ping and exits on dispose', {
  skip: !HOST_BINARY_BUILT && 'native/selection-host is not built'
}, async () => {
  const { spawn } = require('node:child_process')
  const logs = []
  const messages = []
  const host = createSelectionRustHost({
    executablePath: HOST_BINARY,
    spawn,
    log: (...args) => logs.push(args.map((value) => String(value)).join(' '))
  })()
  host.onMessage((message) => messages.push(message))
  try {
    const ready = await waitFor(() => messages.find((message) => message.type === 'ready'), 10000)
    if (!ready) assert.fail(`selection host never emitted ready; log: ${logs.join(' | ')}`)
    assert.ok(Number.isInteger(ready.pid) && ready.pid > 0)
    assert.equal(ready.protocolVersion, 1)

    host.postMessage({ type: 'ping' })
    const pong = await waitFor(() => messages.find((message) => message.type === 'pong'), 5000)
    if (!pong) assert.fail(`selection host did not answer ping; log: ${logs.join(' | ')}`)
    assert.equal(typeof pong.hookRunning, 'boolean')
    assert.equal(pong.pid, ready.pid)

    host.postMessage({ type: 'dispose' })
    const exit = await withTimeout(host.exited, 10000, 'selection host did not exit after dispose')
    assert.ok(Number.isInteger(exit.code) || typeof exit.signal === 'string', `unexpected exit: ${JSON.stringify(exit)}`)
  } finally {
    host.kill()
  }
})
