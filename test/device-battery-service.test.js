'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { EventEmitter } = require('node:events')
const path = require('node:path')
const { createLineReader, createSnapshotDecoder, MAX_LINE_BYTES } = require('../main/services/device-battery-protocol')
const { createDeviceBatteryService, resolveDeviceBatteryExecutable } = require('../main/services/device-battery-service')

const wire = (status = 'ready', overrides = {}) => ({
  schemaVersion: 1, status, system: { state: 'no-battery', percent: 15, acOnline: true }, devices: [], ...overrides
})
const asBuffer = (value) => Buffer.from(JSON.stringify(value))
const mouse = { id: 'mouse-1', name: 'Mouse', kind: 'mouse', source: 'hid', percent: 17 }
const keyboard = { id: 'keyboard-1', name: 'Keyboard', kind: 'keyboard', source: 'bluetooth', percent: 63 }

function harness(options = {}) {
  const calls = []
  const states = []
  const timers = new Map()
  let now = 0
  let nextTimer = 0
  const service = createDeviceBatteryService({
    getExecutable: () => path.resolve('native/device-battery/bin/HighlighterDeviceBattery.exe'),
    getStateDirectory: () => path.resolve('.tmp-device-battery-test'),
    supported: true,
    monotonicNow: () => now,
    now: () => 10_000 + now,
    startTimeoutMs: 500,
    heartbeatTimeoutMs: 600,
    stopTimeoutMs: 200,
    ...options,
    setTimer(callback, timeout) {
      const id = ++nextTimer
      timers.set(id, { callback, due: now + timeout })
      return id
    },
    clearTimer: (id) => timers.delete(id),
    onSnapshot: (snapshot) => states.push(snapshot),
    spawnProcess(executable, args, opts) {
      const child = new EventEmitter()
      child.stdout = new EventEmitter()
      child.stdin = new EventEmitter()
      const commands = []
      let killed = 0
      child.stdin.write = (text) => commands.push(text)
      child.stdin.end = (text) => commands.push(text)
      child.kill = () => { killed++ }
      const run = {
        executable, args, opts, child, commands, killed: () => killed,
        report: (value) => child.stdout.emit('data', Buffer.from(JSON.stringify(value) + '\n')),
        close: () => child.emit('close', 0)
      }
      calls.push(run)
      return child
    }
  })
  function tickTo(next) {
    for (;;) {
      const entry = [...timers].sort(([, a], [, b]) => a.due - b.due)[0]
      if (!entry || entry[1].due > next) break
      const [id, timer] = entry
      now = timer.due
      timers.delete(id)
      timer.callback()
    }
    now = next
  }
  return { service, calls, states, tickTo }
}

test('snapshot decoder keeps zero and parts, sanitizes names and never exposes wire device identifiers', () => {
  const decode = createSnapshotDecoder(Buffer.alloc(32))
  const native = wire()
  native.devices = [
    { id: 'bt:AABBCCDDEEFF', name: '鼠标\u0000 <Mouse>', kind: 'mouse', source: 'logitech', percent: 0, stale: true, address: 'AABBCCDDEEFF' },
    { id: 'usb:serial', name: 'Buds', kind: 'earbuds', source: 'apple', percent: 255, estimated: true, parts: [
      { part: 'left', percent: 24, charging: false }, { part: 'right', percent: -1 }, { part: 'case', percent: 90, charging: true }, { part: 'case', percent: 1 }
    ] },
    { id: 'bt:AABBCCDDEEFF', name: 'duplicate', source: 'gatt' }
  ]
  const result = decode(asBuffer(native))
  assert.deepEqual(result.system, { state: 'no-battery', percent: null, acOnline: true, charging: null })
  assert.equal(result.devices.length, 2)
  assert.equal(result.devices[0].name, '鼠标 <Mouse>')
  assert.equal(result.devices[0].percent, 0)
  assert.equal(result.devices[0].stale, true)
  assert.equal(result.devices[0].charging, null)
  assert.match(result.devices[0].id, /^[0-9a-f]{32}$/)
  assert.equal(result.devices[0].id, decode(asBuffer(native)).devices[0].id)
  assert.doesNotMatch(JSON.stringify(result), /AABBCCDDEEFF|usb:serial/)
  assert.equal(result.devices[1].percent, null)
  assert.equal(result.devices[1].estimated, true)
  assert.deepEqual(result.devices[1].parts, [
    { part: 'left', percent: 24, charging: false }, { part: 'right', percent: null, charging: null }, { part: 'case', percent: 90, charging: true }
  ])
  assert.throws(() => decode(asBuffer({ ...native, schemaVersion: 2 })))
  assert.throws(() => decode(Buffer.from([0xC0, 0xB0])))
  assert.equal(decode(asBuffer({ ...native, devices: [{ id: 'wrong', source: 'error', name: 'ignored' }] })).status, 'partial')
})

test('framing handles split Chinese UTF-8 and bounds unterminated lines', () => {
  const lines = []
  const feed = createLineReader((line) => lines.push(line.toString('utf8')))
  const bytes = Buffer.from('外设\r\n{}\n')
  feed(bytes.subarray(0, 2))
  feed(bytes.subarray(2, 7))
  feed(bytes.subarray(7))
  assert.deepEqual(lines, ['外设\r', '{}'])
  feed(Buffer.alloc(MAX_LINE_BYTES))
  assert.throws(() => feed(Buffer.from('x')), /too-large/)
})

test('does not spawn until demanded and resolves fixed paths inside resources', async () => {
  const { service, calls, states } = harness()
  assert.equal(service.getSnapshot().status, 'paused')
  assert.equal((await service.refresh()).status, 'paused')
  assert.equal(calls.length, 0)
  service.setActive(true)
  service.setActive(true)
  assert.equal(calls.length, 1)
  const [run] = calls
  assert.equal(run.executable, path.resolve('native/device-battery/bin/HighlighterDeviceBattery.exe'))
  assert.deepEqual(run.args, ['--watch', '--state-dir', path.resolve('.tmp-device-battery-test')])
  assert.equal(run.opts.shell, false)
  assert.equal(run.opts.windowsHide, true)
  assert.equal(run.opts.cwd, path.dirname(run.executable))
  // The empty first line of a cold helper: no device and no system reading yet.
  run.report(wire('loading', { system: { state: 'unavailable' } }))
  assert.equal(service.getSnapshot().updatedAt, null)
  run.report(wire())
  assert.equal(service.getSnapshot().updatedAt, 10_000)
  assert.deepEqual(states.map((s) => s.revision), states.map((_s, index) => index + 1))
  assert.equal(resolveDeviceBatteryExecutable({ appRoot: 'unused', resourcesPath: path.resolve('resources'), packaged: true }),
    path.resolve('resources/native/device-battery/HighlighterDeviceBattery.exe'))
  const done = service.dispose()
  assert.deepEqual(run.commands, ['stop\n'])
  run.close()
  await done
})

const ack = (id, status = 'complete', value = wire()) => ({ ...value, refresh: { id, status } })

test('manual refresh waits for its own completion even when a heartbeat or another receipt arrives', async () => {
  const { service, calls, tickTo } = harness({ heartbeatTimeoutMs: 20_000 })
  service.setActive(true)
  const [run] = calls
  run.report(wire('loading'))
  const first = service.refresh()
  assert.equal(service.refresh(), first, 'concurrent IPC requests share one read')
  assert.deepEqual(run.commands, ['refresh 1\n'], 'first click is not silently throttled during startup')
  let completed = false
  void first.then(() => { completed = true })
  tickTo(30)
  run.report(wire())
  run.report(ack(123))
  await Promise.resolve()
  assert.equal(completed, false, 'ordinary pushes and unrelated acknowledgements do not complete the action')

  const mouse = { id: 'm', name: 'Mouse', kind: 'mouse', source: 'hid', percent: 17 }
  tickTo(50)
  run.report(ack(1, 'complete', { ...wire(), devices: [mouse] }))
  const result = await first
  assert.equal(result.status, 'complete')
  assert.equal(result.snapshot.devices[0].percent, 17)
  assert.equal(result.snapshot.updatedAt, 10_050)
  assert.equal(result.snapshot.refresh, undefined, 'wire-only metadata is not a renderer field')

  const second = service.refresh()
  tickTo(4999)
  assert.deepEqual(run.commands, ['refresh 1\n'])
  tickTo(5000)
  assert.deepEqual(run.commands, ['refresh 1\n', 'refresh 2\n'], 'a quick click is queued, not dropped')
  run.report(ack(2, 'partial', { ...wire(), devices: [mouse] }))
  assert.equal((await second).status, 'partial')
  assert.equal(calls.length, 1, 'no restart is needed to refresh the list')
  service.dispose()
  run.close()
})

test('refresh times out without losing data and hidden pages cancel queued work', async () => {
  const { service, calls, tickTo } = harness({ refreshTimeoutMs: 200, heartbeatTimeoutMs: 20_000 })
  service.setActive(true)
  const [run] = calls
  run.report(wire())
  const first = service.refresh()
  const snapshot = service.getSnapshot()
  tickTo(200)
  assert.deepEqual(await first, { status: 'timeout', snapshot })
  const next = service.refresh()
  run.report(ack(1)) // A late completion can update readings, but must not finish this request.
  service.setActive(false)
  assert.deepEqual(await next, { status: 'paused', snapshot: service.getSnapshot() })
  run.close()
  tickTo(5000)
  assert.deepEqual(run.commands, ['refresh 1\n', 'stop\n'])
  assert.equal(calls.length, 1)
})

test('rapid hide/reopen waits for graceful exit and drops superseded output', async () => {
  const { service, calls, tickTo } = harness()
  service.setActive(true)
  const [old] = calls
  service.setActive(false)
  assert.deepEqual(old.commands, ['stop\n'])
  old.report(wire())
  assert.equal(service.getSnapshot().status, 'paused')
  service.setActive(true)
  assert.equal(calls.length, 1)
  tickTo(200)
  assert.equal(old.killed(), 1)
  assert.equal(calls.length, 1)
  old.close()
  assert.equal(calls.length, 2)
  old.report(wire())
  assert.equal(service.getSnapshot().status, 'loading')
  const newRun = calls[1]
  newRun.report(wire('partial'))
  assert.equal(service.getSnapshot().status, 'partial')
  const stop = service.dispose()
  newRun.close()
  await stop
  assert.equal(service.dispose(), null)
})

test('startup timeout, stalled heartbeat and invalid output fail closed without an automatic restart loop', () => {
  for (const cause of ['startup', 'heartbeat', 'invalid']) {
    const { service, calls, tickTo } = harness()
    service.setActive(true)
    const [run] = calls
    if (cause === 'startup') {
      run.report(wire('loading'))
      tickTo(500)
    } else if (cause === 'heartbeat') {
      run.report(wire())
      tickTo(600)
    } else {
      run.child.stdout.emit('data', Buffer.from('garbage\n'))
    }
    assert.equal(service.getSnapshot().status, 'unavailable')
    assert.deepEqual(run.commands, ['stop\n'])
    run.close()
    assert.equal(calls.length, 1)
    tickTo(5000)
    service.refresh()
    assert.equal(calls.length, 2)
    service.dispose()
    calls[1].close()
  }
})

test('leaving the page keeps the last reading with its original timestamp', () => {
  const { service, calls, states, tickTo } = harness()
  service.setActive(true)
  const [run] = calls
  run.report({ ...wire(), devices: [mouse] })
  const ready = service.getSnapshot()
  assert.equal(ready.status, 'ready')
  assert.equal(ready.cached, undefined, 'a live sidecar snapshot is never flagged cached')
  assert.equal(ready.updatedAt, 10_000)
  tickTo(300)
  service.setActive(false)
  const paused = service.getSnapshot()
  assert.equal(paused.status, 'paused')
  assert.equal(paused.cached, true)
  assert.equal(paused.updatedAt, 10_000, 'the replay keeps the time of the last real reading')
  assert.equal(paused.devices.length, 1)
  assert.equal(paused.devices[0].percent, 17)
  assert.deepEqual(paused.system, ready.system)
  assert.ok(paused.revision > ready.revision)
  assert.deepEqual(
    states.map((entry) => entry.revision),
    states.map((_entry, index) => index + 1),
    'every replay also advances the revision'
  )
  service.dispose()
  run.close()
})

test('reopening the page replays the cached reading until a new result arrives', () => {
  const { service, calls, tickTo } = harness()
  service.setActive(true)
  const [first] = calls
  first.report({ ...wire(), devices: [mouse] })
  const ready = service.getSnapshot()
  tickTo(300)
  service.setActive(false)
  const paused = service.getSnapshot()
  service.setActive(true)
  const reopened = service.getSnapshot()
  assert.equal(reopened.status, 'loading')
  assert.equal(reopened.cached, true)
  assert.equal(reopened.updatedAt, ready.updatedAt)
  assert.deepEqual(reopened.devices, paused.devices)
  assert.ok(reopened.revision > paused.revision && paused.revision > ready.revision)
  assert.equal(calls.length, 1, 'the old helper has not exited yet')
  first.close()
  assert.equal(calls.length, 2, 'a fresh helper starts once the old one exits')
  const second = calls[1]
  second.report(wire('loading', { system: { state: 'unavailable' } }))
  const stillCached = service.getSnapshot()
  assert.equal(stillCached.status, 'loading')
  assert.equal(stillCached.cached, true, 'the cold-start loading snapshot does not drop the cache')
  assert.equal(stillCached.updatedAt, ready.updatedAt)
  assert.equal(stillCached.devices.length, 1)
  assert.equal(stillCached.devices[0].percent, 17)
  assert.ok(stillCached.revision > reopened.revision)
  second.report({ ...wire(), devices: [keyboard] })
  const fresh = service.getSnapshot()
  assert.equal(fresh.status, 'ready')
  assert.equal(fresh.cached, undefined)
  assert.equal(fresh.devices.length, 1)
  assert.equal(fresh.devices[0].name, 'Keyboard')
  assert.equal(fresh.updatedAt, 10_300, 'a real result uses the current clock again')
  assert.ok(fresh.revision > stillCached.revision)
  service.dispose()
  second.close()
})

test('a loading snapshot that already carries a reading replaces the cached values', () => {
  const { service, calls, tickTo } = harness()
  const headset = { id: 'headset-1', name: 'Headset', kind: 'headphones', source: 'gatt', percent: 80 }
  const changed = { ...mouse, percent: 41 }
  service.setActive(true)
  const [first] = calls
  first.report({ ...wire(), devices: [mouse, headset] })
  tickTo(300)
  service.setActive(false)
  service.setActive(true)
  assert.equal(service.getSnapshot().cached, true, 're-entry replays the cache first')
  first.close()
  const second = calls[1]

  // The helper lists the mouse with a new reading while it is still settling. That
  // is real progress: publish it instead of holding the cached values back until
  // the slowest source finally reports ready.
  second.report({ ...wire('loading'), devices: [changed] })
  const fresh = service.getSnapshot()
  assert.equal(fresh.status, 'loading')
  assert.equal(fresh.cached, undefined, 'a snapshot carrying a reading is not the cached one')
  assert.equal(fresh.updatedAt, 10_300, 'a reading taken now is timestamped now')
  assert.equal(fresh.devices.length, 2, 'the cached headset stays visible until its source reports')
  assert.equal(fresh.devices[0].percent, 41)
  const carried = fresh.devices.find((device) => device.name === 'Headset')
  assert.equal(carried.stale, true, 'a device not listed again yet is marked stale')
  assert.equal(carried.percent, 80)

  // The system reading alone is progress too: the cached rows stay, all stale.
  second.report({ ...wire('loading'), devices: [] })
  const systemOnly = service.getSnapshot()
  assert.equal(systemOnly.status, 'loading')
  assert.equal(systemOnly.cached, undefined)
  assert.equal(systemOnly.devices.length, 2)
  assert.ok(systemOnly.devices.every((device) => device.stale === true))
  assert.ok(systemOnly.revision > fresh.revision)

  // Ready is authoritative: a device that is really gone disappears.
  second.report({ ...wire(), devices: [changed] })
  const done = service.getSnapshot()
  assert.equal(done.status, 'ready')
  assert.equal(done.cached, undefined)
  assert.equal(done.devices.length, 1)
  assert.equal(done.devices[0].percent, 41)
  assert.ok(done.revision > systemOnly.revision)
  service.dispose()
  second.close()
})

test('a first visit without a cached reading still starts empty and uncached', () => {
  const { service, calls } = harness()
  service.setActive(true)
  const loading = service.getSnapshot()
  assert.equal(loading.status, 'loading')
  assert.equal(loading.cached, undefined)
  assert.deepEqual(loading.devices, [])
  service.setActive(false)
  const paused = service.getSnapshot()
  assert.equal(paused.status, 'paused')
  assert.equal(paused.cached, undefined)
  assert.deepEqual(paused.devices, [])
  assert.equal(paused.updatedAt, null)
  calls[0].close()
})

test('a failed helper keeps the cached reading and flags it as cached', () => {
  for (const cause of ['startup', 'invalid']) {
    const { service, calls, tickTo } = harness()
    service.setActive(true)
    const [first] = calls
    first.report({ ...wire(), devices: [mouse] })
    const ready = service.getSnapshot()
    assert.equal(ready.cached, undefined)
    service.setActive(false)
    service.setActive(true)
    first.close()
    const second = calls[1]
    assert.ok(second, `${cause}: a fresh helper starts after the hide/reopen`)
    if (cause === 'startup') tickTo(500)
    else second.child.stdout.emit('data', Buffer.from('garbage\n'))
    const failed = service.getSnapshot()
    assert.equal(failed.status, 'unavailable')
    assert.equal(failed.cached, true)
    assert.equal(failed.updatedAt, ready.updatedAt, `${cause}: the cached timestamp survives the failure`)
    assert.equal(failed.devices.length, 1)
    assert.equal(failed.devices[0].percent, 17)
    assert.equal(second.commands.at(-1), 'stop\n')
    service.dispose()
    second.close()
  }
})
