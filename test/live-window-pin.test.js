'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createLiveWindowPins } = require('../main/services/live-window-pin')

function fixture(overrides = {}) {
  const streams = []
  const messages = []
  const live = createLiveWindowPins({
    sourcePaths: () => ({}),
    send(win, channel, payload) { messages.push({ win, channel, payload }); return true },
    confirmCrop: async () => true,
    startFrames(_paths, region, options) {
      const stream = { region, options, stopped: false }
      streams.push(stream)
      return { stop: () => { stream.stopped = true } }
    },
    ...overrides
  })
  const makeWindow = () => ({ isDestroyed: () => false, isVisible: () => true, isMinimized: () => false })
  return { live, streams, messages, makeWindow }
}

const bounds = [10, 20, 50, 60]
const source = (hwnd) => ({ hwnd, pid: 15, client: [0, 0, 100, 100], crop: bounds, dpi: 96 })
const frame = (sequence, value) => ({ sequence, png: Buffer.from([value]) })

test('simultaneous pins acknowledge only their own generation and freeze their last displayed bytes', () => {
  const { live, streams, messages, makeWindow } = fixture()
  const a = makeWindow()
  const b = makeWindow()
  live.start(a, bounds)
  live.start(b, bounds)
  streams[1].options.onSource(source('222'))
  streams[1].options.onFrame(frame(1, 22))
  streams[0].options.onSource(source('111'))
  streams[0].options.onFrame(frame(1, 11))
  streams[0].options.onFrame(frame(2, 12))
  streams[0].options.onFrame(frame(3, 13))
  assert.equal(messages.filter(({ channel }) => channel === 'pin:live-frame').length, 2)
  assert.equal(live.command(a, { action: 'shown', generation: 0, sequence: 1 }), false)
  const generation = live.get(a).generation
  assert.equal(live.command(a, { action: 'shown', generation, sequence: 1 }), true)
  assert.equal(messages.at(-1).payload.sequence, 3)
  assert.deepEqual(live.dispose(a), Buffer.from([11]))
  assert.equal(streams[0].stopped, true)
  assert.equal(streams[1].stopped, false)
  assert.equal(live.get(b).source.hwnd, '222')
  const prior = live.get(b).source
  const priorGeneration = live.get(b).generation
  live.start(b, bounds, prior)
  streams[2].options.onFrame(frame(1, 25))
  assert.equal(streams[2].options.source.hwnd, '222')
  assert.equal(live.command(b, { action: 'shown', generation: priorGeneration, sequence: 1 }), false)
  assert.equal(live.command(b, { action: 'shown', generation: live.get(b).generation, sequence: 1 }), true)
  live.dispose(b)
})

test('pause resumes against the bound window and terminal failure frees a slot', () => {
  const { live, streams, makeWindow } = fixture()
  const a = makeWindow()
  const b = makeWindow()
  const c = makeWindow()
  live.start(a, bounds)
  live.start(b, bounds)
  live.start(c, bounds)
  assert.equal(live.get(c).state, 'unavailable')
  streams[0].options.onSource(source('111'))
  live.command(a, { action: 'pause' })
  assert.equal(streams[0].stopped, true)
  live.command(a, { action: 'rate', rate: 1 })
  assert.equal(streams[2].options.source.hwnd, '111')
  assert.equal(streams[2].options.interval, 1000)
  streams[2].options.onEnd('source-closed')
  assert.equal(live.get(a).state, 'unavailable')
  assert.equal(live.command(a, { action: 'resume' }), false)
  assert.equal(live.command(c, { action: 'resume' }), true)
  live.dispose(b)
  live.dispose(c)
})

function nativeFixture(overrides = {}) {
  const captures = []
  const hosts = []
  const records = fixture({
    captureFrame(_paths, _selection, options) {
      return new Promise((resolve) => captures.push({ resolve, signal: options.signal }))
    },
    startPresentation(_paths, _window, options) {
      const host = { options, stopped: false, stop() { this.stopped = true } }
      hosts.push(host)
      return host
    },
    ...overrides
  })
  return { ...records, captures, hosts }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

test('a temporary crop failure leaves the native host available for restore and retry', async () => {
  const { live, captures, hosts, makeWindow } = nativeFixture()
  const win = makeWindow()
  live.start(win, bounds, null, 'native')
  await flush()
  captures[0].resolve({ source: source('301'), frame: frame(1, 11) })
  await flush()
  hosts[0].options.onState('visible', true)
  const copying = live.snapshot(win)
  await flush()
  captures[1].resolve({ reason: 'client-no-intersection' })
  assert.equal(await copying, null)
  assert.equal(hosts[0].stopped, false)
  hosts[0].options.onState('source-crop-unavailable')
  hosts[0].options.onState('visible', true)
  assert.equal(live.get(win).state, 'live')
  const retry = live.snapshot(win)
  await flush()
  captures[2].resolve({ frame: frame(1, 23) })
  assert.deepEqual(await retry, Buffer.from([23]))
  live.dispose(win)
})

test('a display option requiring frame mode preserves a paused session', async () => {
  let supported = true
  const { live, captures, hosts, streams, makeWindow } = nativeFixture({ allowNative: () => supported })
  const win = makeWindow()
  live.start(win, bounds, null, 'native')
  await flush()
  captures[0].resolve({ source: source('301'), frame: frame(1, 11) })
  await flush()
  assert.equal(live.pause(win), true)
  supported = false
  live.updateOutput(win)
  assert.equal(live.get(win).state, 'paused')
  assert.equal(streams.length, 0)
  assert.equal(hosts[0].stopped, true)
  assert.equal(live.command(win, { action: 'resume' }), true)
  assert.equal(streams[0].options.source.hwnd, '301')
  live.dispose(win)
})

test('live pins default to native presentation without ongoing frames and freeze the acknowledged snapshot', async () => {
  const { live, captures, hosts, streams, messages, makeWindow } = nativeFixture()
  const win = makeWindow()
  live.start(win, bounds)
  assert.equal(live.get(win).mode, 'native')
  await flush()
  captures[0].resolve({ source: source('301'), frame: frame(1, 11) })
  await flush()
  assert.equal(hosts.length, 1)
  hosts[0].options.onState('visible', false)
  assert.equal(live.get(win).state, 'live')
  assert.equal(messages.at(-1).payload.nativeRounded, false)
  assert.equal(streams.length, 0)
  assert.equal(messages.some(({ channel }) => channel === 'pin:live-frame'), false)

  const copy = live.snapshot(win)
  const paused = live.pause(win)
  await flush()
  assert.equal(captures.length, 2)
  captures[1].resolve({ source: source('301'), frame: frame(1, 23) })
  assert.deepEqual(await copy, Buffer.from([23]))
  await flush()
  const { payload } = messages.at(-1)
  assert.equal(payload.handoff, true)
  assert.equal(hosts[0].stopped, false)
  assert.equal(live.command(win, { action: 'staged', generation: payload.generation - 1, sequence: payload.sequence }), false)
  assert.equal(live.command(win, { action: 'staged', generation: payload.generation, sequence: payload.sequence }), true)
  assert.equal(await paused, true)
  assert.equal(hosts[0].stopped, true)
  assert.equal(live.get(win).state, 'paused')
  assert.deepEqual(await live.snapshot(win), Buffer.from([23]))
})

test('protecting a live source cancels a snapshot and clears retained pixels without capture fallback', async () => {
  const { live, captures, hosts, streams, makeWindow } = nativeFixture()
  const win = makeWindow()
  live.start(win, bounds, null, 'native')
  await flush()
  captures[0].resolve({ source: source('301'), frame: frame(1, 11) })
  await flush()
  hosts[0].options.onState('visible')
  const copying = live.snapshot(win)
  await flush()
  hosts[0].options.onEnd('source-protected')
  assert.equal(captures[1].signal.aborted, true)
  captures[1].resolve({ source: source('301'), frame: frame(1, 23) })
  assert.equal(await copying, null)
  assert.equal(await live.snapshot(win), null)
  assert.equal(live.get(win).state, 'unavailable')
  assert.equal(streams.length, 0)
})

test('locking stops native presentation and only reopens the authorized source once unlocked', async () => {
  const { live, captures, hosts, makeWindow } = nativeFixture()
  const win = makeWindow()
  live.start(win, bounds, null, 'native')
  await flush()
  captures[0].resolve({ source: source('301'), frame: frame(1, 11) })
  await flush()
  hosts[0].options.onState('visible')
  live.lock(true)
  const lockedGeneration = live.get(win).generation
  live.lock(true)
  assert.equal(live.get(win).generation, lockedGeneration)
  assert.equal(hosts[0].stopped, true)
  assert.equal(await live.snapshot(win), null)
  live.lock(false)
  live.lock(false)
  await flush()
  assert.equal(captures.length, 2)
  assert.equal(live.get(win).source.hwnd, '301')
  captures[1].resolve({ frame: frame(1, 23) })
  await flush()
  assert.equal(hosts[1].options.source.hwnd, '301')
  live.dispose(win)
})

test('a failed DWM host switches only the authorized pin to the 5 fps path', async () => {
  const { live, captures, hosts, streams, messages, makeWindow } = nativeFixture()
  const win = makeWindow()
  live.start(win, bounds)
  await flush()
  captures[0].resolve({ source: source('301'), frame: frame(1, 11) })
  await flush()
  hosts[0].options.onEnd('present-failed')
  assert.equal(hosts[0].stopped, true)
  assert.equal(streams[0].options.interval, 200)
  assert.equal(streams[0].options.source.hwnd, '301')
  assert.equal(messages.at(-1).payload.reason, 'native-unavailable')
  live.dispose(win)
})
