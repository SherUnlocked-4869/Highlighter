'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createCaptureMainWindowGate } = require('../main/services/capture-main-window')

function createWindow({ visible = true, focused = false, minimized = false, destroyed = false } = {}) {
  const calls = []
  return {
    calls,
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isMinimized: () => minimized,
    isFocused: () => focused,
    hide: () => { visible = false; calls.push('hide') },
    show: () => { visible = true; calls.push('show') },
    showInactive: () => { visible = true; calls.push('showInactive') },
    focus: () => calls.push('focus'),
    setVisible(value) { visible = value }
  }
}

function createScheduler() {
  const timers = []
  const setTimeoutFn = (fn, ms) => {
    const timer = { fn, ms, cleared: false, unref() {} }
    timers.push(timer)
    return timer
  }
  const clearTimeoutFn = (timer) => { timer.cleared = true }
  return { timers, setTimeoutFn, clearTimeoutFn }
}

test('a real capture hides the visible main window and restores it with focus', async () => {
  const win = createWindow({ focused: true })
  const gate = createCaptureMainWindowGate({ getMainWindow: () => win, settleMs: 0, watchdogMs: 0 })

  assert.equal(await gate.hide(1), true)
  assert.equal(win.isVisible(), false)
  assert.deepEqual(win.calls, ['hide'])

  assert.equal(gate.restore(1), true)
  assert.equal(win.isVisible(), true)
  assert.deepEqual(win.calls, ['hide', 'show', 'focus'])
  assert.equal(gate.isHolding(), false)
})

test('an unfocused main window comes back without taking focus', async () => {
  const win = createWindow({ focused: false })
  const gate = createCaptureMainWindowGate({ getMainWindow: () => win, settleMs: 0, watchdogMs: 0 })

  await gate.hide(1)
  assert.equal(gate.restore(1), true)
  assert.deepEqual(win.calls, ['hide', 'showInactive'])
})

test('a hidden, minimized or destroyed main window is left alone', async () => {
  for (const win of [
    createWindow({ visible: false }),
    createWindow({ minimized: true }),
    createWindow({ destroyed: true })
  ]) {
    const gate = createCaptureMainWindowGate({ getMainWindow: () => win, settleMs: 0, watchdogMs: 0 })
    assert.equal(await gate.hide(1), false)
    assert.equal(gate.restore(1), false)
    assert.deepEqual(win.calls, [])
  }
})

test('the setting can disable the hide without affecting a capture already holding it', async () => {
  const win = createWindow()
  let enabled = false
  const gate = createCaptureMainWindowGate({
    getMainWindow: () => win,
    shouldHide: () => enabled,
    settleMs: 0,
    watchdogMs: 0
  })

  assert.equal(await gate.hide(1), false)
  assert.deepEqual(win.calls, [])

  enabled = true
  await gate.hide(2)
  enabled = false
  assert.equal(gate.restore(2), true, 'the capture that hid it still restores it')
  assert.deepEqual(win.calls, ['hide', 'showInactive'])
})

test('a superseded capture cannot restore the window its replacement is still using', async () => {
  const win = createWindow()
  const gate = createCaptureMainWindowGate({ getMainWindow: () => win, settleMs: 0, watchdogMs: 0 })

  await gate.hide(1)
  await gate.hide(2)
  assert.equal(gate.restore(1), false)
  assert.equal(win.isVisible(), false)
  assert.equal(gate.isHolding(), true)

  assert.equal(gate.restore(2), true)
  assert.equal(win.isVisible(), true)
  assert.deepEqual(win.calls, ['hide', 'showInactive'])
})

test('the watchdog restores a window whose capture never created a window', async () => {
  const scheduler = createScheduler()
  const win = createWindow()
  const gate = createCaptureMainWindowGate({
    getMainWindow: () => win,
    settleMs: 0,
    watchdogMs: 100,
    setTimeoutFn: scheduler.setTimeoutFn,
    clearTimeoutFn: scheduler.clearTimeoutFn
  })

  await gate.hide(1)
  assert.equal(scheduler.timers.length, 1)
  assert.equal(win.isVisible(), false)

  scheduler.timers[0].fn()
  assert.equal(win.isVisible(), true)
  assert.equal(gate.isHolding(), false)
  assert.deepEqual(win.calls, ['hide', 'showInactive'])
})

test('markWindowCreated cancels the watchdog, and a stale token cannot cancel it', async () => {
  const scheduler = createScheduler()
  const win = createWindow()
  const gate = createCaptureMainWindowGate({
    getMainWindow: () => win,
    settleMs: 0,
    watchdogMs: 100,
    setTimeoutFn: scheduler.setTimeoutFn,
    clearTimeoutFn: scheduler.clearTimeoutFn
  })

  await gate.hide(7)
  const watchdog = scheduler.timers[0]
  gate.markWindowCreated(6)
  assert.equal(watchdog.cleared, false, 'a stale creation must not cancel the current watchdog')
  gate.markWindowCreated(7)
  assert.equal(watchdog.cleared, true)
  assert.equal(gate.isHolding(), true)
})

test('a long-capture continuation defers the restore until that session ends', async () => {
  const scheduler = createScheduler()
  const win = createWindow()
  let hold = true
  const gate = createCaptureMainWindowGate({
    getMainWindow: () => win,
    shouldHold: () => hold,
    settleMs: 0,
    watchdogMs: 0,
    deferMs: 100,
    setTimeoutFn: scheduler.setTimeoutFn,
    clearTimeoutFn: scheduler.clearTimeoutFn
  })

  await gate.hide(1)
  assert.equal(gate.restore(1), false, 'the capture window closed, but long capture is still live')
  assert.equal(win.isVisible(), false)
  assert.equal(gate.isHolding(), true)
  assert.equal(scheduler.timers.length, 1)

  hold = false
  scheduler.timers[0].fn()
  assert.equal(win.isVisible(), true)
  assert.equal(gate.isHolding(), false)
  assert.deepEqual(win.calls, ['hide', 'showInactive'])
})

test('a new capture cancels a deferred long-capture restore', async () => {
  const scheduler = createScheduler()
  const win = createWindow()
  let hold = true
  const gate = createCaptureMainWindowGate({
    getMainWindow: () => win,
    shouldHold: () => hold,
    settleMs: 0,
    watchdogMs: 0,
    deferMs: 100,
    setTimeoutFn: scheduler.setTimeoutFn,
    clearTimeoutFn: scheduler.clearTimeoutFn
  })

  await gate.hide(1)
  gate.restore(1)
  const deferred = scheduler.timers[0]
  assert.equal(deferred.cleared, false)

  await gate.hide(2)
  assert.equal(deferred.cleared, true, 'the newer capture owns the window now')
  hold = false
  assert.equal(gate.restore(2), true)
  assert.equal(win.isVisible(), true)
})

test('the gate tolerates a main-window lookup or hide failure without wedging the capture', async () => {
  const logs = []
  const gate = createCaptureMainWindowGate({
    getMainWindow: () => { throw new Error('gone') },
    settleMs: 0,
    watchdogMs: 0,
    log: (message) => logs.push(message)
  })
  assert.equal(await gate.hide(1), false)
  assert.equal(gate.restore(1), false)
  assert.ok(logs.includes('capture-main-window-lookup-failed'))

  const win = createWindow()
  win.hide = () => { throw new Error('denied') }
  const failing = createCaptureMainWindowGate({
    getMainWindow: () => win,
    settleMs: 0,
    watchdogMs: 0,
    log: (message) => logs.push(message)
  })
  assert.equal(await failing.hide(1), false)
  assert.ok(logs.includes('capture-main-window-hide-failed'))
})
