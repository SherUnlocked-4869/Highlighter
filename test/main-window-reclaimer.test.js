'use strict'

// M2/W6b: the main-window reclaimer is the only path that may destroy a hidden
// main window, so these tests pin the conservative half of the contract:
//   - five idle minutes, hidden, CLEAN renderer, SAFE route, no lease, no busy
//     signal - all of them required;
//   - the route is recorded at destruction and restored exactly once;
//   - the renderer report is validated field by field.
// They are pure node tests: no Electron, no timers (both are injected).

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const {
  DEFAULT_TIMEOUT_MS,
  RENDERER_ROUTES,
  SAFE_ROUTES,
  createRendererWindowState,
  createMainWindowReclaimer,
  createMainWindowReclaim
} = require('../main/services/main-window-reclaimer')
const { registerWindowReclaimIpc } = require('../main/ipc/window-reclaim-ipc')

const ROOT = path.join(__dirname, '..')
const MINUTE = 60 * 1000

function createClock() {
  let time = 0
  const timers = []
  return {
    setTimer(fn, ms) {
      const timer = { fn, at: time + ms, cleared: false }
      timers.push(timer)
      return timer
    },
    clearTimer(timer) {
      if (timer) timer.cleared = true
    },
    now: () => time,
    advance(ms) {
      time += ms
      for (const timer of timers.slice()) {
        if (!timer.cleared && timer.at <= time) {
          timer.cleared = true
          timer.fn()
        }
      }
    }
  }
}

function createWindow({ visible = false } = {}) {
  const win = {
    visible,
    destroyed: false,
    destroyCount: 0,
    webContents: { id: 'main-web-contents' },
    isDestroyed() { return win.destroyed },
    isVisible() { return win.visible },
    destroy() { win.destroyed = true; win.destroyCount += 1 }
  }
  return win
}

function createHarness({ state, win, isBusy, shouldReclaim, onReclaim, timeoutMs } = {}) {
  const clock = createClock()
  const windowState = state || createRendererWindowState({ now: clock.now })
  const window = win === undefined ? createWindow() : win
  const reclaimer = createMainWindowReclaimer({
    getWindow: () => window,
    state: windowState,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    now: clock.now,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(isBusy === undefined ? {} : { isBusy }),
    ...(shouldReclaim === undefined ? {} : { shouldReclaim }),
    ...(onReclaim === undefined ? {} : { onReclaim })
  })
  return { clock, state: windowState, win: window, reclaimer }
}

test('a hidden clean main window is reclaimed after five minutes and its route is restored once', () => {
  const { clock, win, reclaimer, state } = createHarness()
  assert.equal(DEFAULT_TIMEOUT_MS, 5 * MINUTE)
  state.set({ route: 'history', dirty: false })

  assert.equal(reclaimer.arm(), true)
  clock.advance(5 * MINUTE - 1)
  assert.equal(win.destroyCount, 0, 'not a moment before the idle timeout')
  assert.equal(reclaimer.getLastOutcome(), null)

  clock.advance(1)
  assert.equal(win.destroyCount, 1)
  assert.equal(reclaimer.getLastOutcome(), 'fired')
  assert.equal(reclaimer.peekPendingRoute(), 'history')
  // The recorded state must not survive into the rebuilt window as "current".
  assert.deepEqual(reclaimer.getState().get(), { route: 'home', dirty: false, dirtyReason: '', updatedAt: 0 })

  assert.equal(reclaimer.resolveInitialRoute('home'), 'history')
  assert.equal(reclaimer.peekPendingRoute(), null)
  assert.equal(reclaimer.resolveInitialRoute('home'), 'home', 'the restored route is consumed exactly once')
})

// Post-recording reschedule harness: the window is mutable so the "replaced main
// window" case can swap the object the reclaimer resolves mid-test.
function createRescheduleHarness({ win, state, isBusy, shouldReclaim } = {}) {
  const clock = createClock()
  const windowState = state || createRendererWindowState({ now: clock.now })
  const holder = { window: win === undefined ? createWindow() : win }
  const reclaimer = createMainWindowReclaimer({
    getWindow: () => holder.window,
    state: windowState,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    now: clock.now,
    ...(isBusy === undefined ? {} : { isBusy }),
    ...(shouldReclaim === undefined ? {} : { shouldReclaim })
  })
  return {
    clock,
    state: windowState,
    reclaimer,
    get win() { return holder.window },
    setWindow: (next) => { holder.window = next }
  }
}

test('a visible or already destroyed window is never reclaimed', () => {
  const visible = createHarness({ win: createWindow({ visible: true }) })
  visible.reclaimer.arm()
  visible.clock.advance(5 * MINUTE)
  assert.equal(visible.win.destroyCount, 0)
  assert.equal(visible.reclaimer.getLastOutcome(), 'skipped')

  const destroyed = createWindow()
  destroyed.destroyed = true
  const gone = createHarness({ win: destroyed })
  gone.reclaimer.arm()
  gone.clock.advance(5 * MINUTE)
  assert.equal(destroyed.destroyCount, 0)
  assert.equal(gone.reclaimer.peekPendingRoute(), null)
})

test('a dirty renderer report blocks the reclaim even on a safe route', () => {
  const { clock, win, reclaimer, state } = createHarness()
  state.set({ route: 'home', dirty: true, dirtyReason: 'local-search-categories' })
  reclaimer.arm()
  clock.advance(5 * MINUTE)
  assert.equal(win.destroyCount, 0)
  assert.equal(reclaimer.getLastOutcome(), 'skipped')
  assert.equal(reclaimer.peekPendingRoute(), null)
})

test('settings-like routes are not reclaimed even when the renderer reports clean', () => {
  const unsafe = RENDERER_ROUTES.filter((route) => !SAFE_ROUTES.includes(route))
  assert.ok(unsafe.length > 0)
  for (const route of ['settings-general', 'models', 'local-search', 'settings-system', 'selection-toolbar', 'clipboard-history', 'recording']) {
    const { clock, win, reclaimer, state } = createHarness()
    state.set({ route, dirty: false })
    reclaimer.arm()
    clock.advance(5 * MINUTE)
    assert.equal(win.destroyCount, 0, `route ${route} must stay warm`)
    assert.equal(reclaimer.getLastOutcome(), 'skipped', `route ${route} must report skipped`)
  }
  for (const route of ['home', 'history', 'usage', 'translation', 'chat', 'about']) {
    assert.ok(SAFE_ROUTES.includes(route))
    assert.ok(RENDERER_ROUTES.includes(route))
  }
})

test('a held lease blocks the reclaim until it is released and the window hides again', () => {
  const { clock, win, reclaimer } = createHarness()
  const release = reclaimer.acquireLease('export')
  reclaimer.arm()
  clock.advance(5 * MINUTE)
  assert.equal(win.destroyCount, 0)
  assert.equal(reclaimer.getLastOutcome(), 'skipped')

  release()
  reclaimer.arm()
  clock.advance(5 * MINUTE)
  assert.equal(win.destroyCount, 1)
})

test('a main-process busy signal (data-root migration / recording) blocks the reclaim', () => {
  const { clock, win, reclaimer } = createHarness({ isBusy: () => true })
  reclaimer.arm()
  clock.advance(5 * MINUTE)
  assert.equal(win.destroyCount, 0)

  // A throwing busy probe counts as busy: safety beats the memory win.
  const throwing = createHarness({ isBusy: () => { throw new Error('store not ready') } })
  throwing.reclaimer.arm()
  throwing.clock.advance(5 * MINUTE)
  assert.equal(throwing.win.destroyCount, 0)
})

test('the reclaim handler receives the recorded route and a throwing handler records nothing', () => {
  const calls = []
  const ok = createHarness({
    onReclaim: (win, details) => { calls.push({ win, details }); win.destroy() }
  })
  ok.state.set({ route: 'usage', dirty: false })
  ok.reclaimer.arm()
  ok.clock.advance(5 * MINUTE)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].details.route, 'usage')
  assert.equal(calls[0].win.destroyCount, 1)
  assert.equal(ok.reclaimer.peekPendingRoute(), 'usage')

  const failing = createHarness({ onReclaim: () => { throw new Error('destroy failed') } })
  failing.state.set({ route: 'chat', dirty: false })
  failing.reclaimer.arm()
  failing.clock.advance(5 * MINUTE)
  assert.equal(failing.reclaimer.peekPendingRoute(), null, 'a failed destroy has no route to restore')
  assert.equal(failing.reclaimer.getState().getRoute(), 'chat', 'state is kept while the window survives')
})

test('an explicit non-home rebuild request wins and leaves the pending route for later', () => {
  const { clock, reclaimer, state } = createHarness()
  state.set({ route: 'history', dirty: false })
  reclaimer.arm()
  clock.advance(5 * MINUTE)
  assert.equal(reclaimer.resolveInitialRoute('usage'), 'usage')
  assert.equal(reclaimer.peekPendingRoute(), 'history')
  assert.equal(reclaimer.resolveInitialRoute('home'), 'history')
  assert.equal(reclaimer.peekPendingRoute(), null)
})

test('renderer window state keeps the route on partial updates, drops a stale reason and clears', () => {
  const clock = createClock()
  const state = createRendererWindowState({ now: clock.now })
  assert.deepEqual(state.get(), { route: 'home', dirty: false, dirtyReason: '', updatedAt: 0 })

  state.set({ route: 'translation', dirty: true, dirtyReason: 'migration' })
  assert.deepEqual(state.get(), { route: 'translation', dirty: true, dirtyReason: 'migration', updatedAt: 0 })
  state.set({ dirty: false })
  assert.deepEqual(state.get(), { route: 'translation', dirty: false, dirtyReason: '', updatedAt: 0 })
  state.set({ route: 42, dirty: false })
  assert.equal(state.get().route, 'translation', 'a non-string route never replaces the last known route')

  state.clear()
  assert.deepEqual(state.get(), { route: 'home', dirty: false, dirtyReason: '', updatedAt: 0 })
})

test('dispose clears the state and disarms the timer', () => {
  const { clock, win, reclaimer, state } = createHarness()
  state.set({ route: 'home', dirty: false })
  reclaimer.arm()
  reclaimer.dispose()
  assert.equal(reclaimer.isDisposed(), true)
  assert.equal(reclaimer.isArmed(), false)
  clock.advance(5 * MINUTE)
  assert.equal(win.destroyCount, 0)
  assert.equal(state.get().route, 'home')
  assert.equal(reclaimer.arm(), false, 'a disposed reclaimer cannot be re-armed')
})

test('the bootstrap wires the IPC listener to the state the reclaimer evaluates', () => {
  const listeners = new Map()
  const ipcMain = { on: (channel, listener) => listeners.set(channel, listener) }
  const win = createWindow()
  const reclaim = createMainWindowReclaim({ ipcMain, getWindow: () => win })

  assert.ok(listeners.has('window:renderer-state'))
  const report = listeners.get('window:renderer-state')
  assert.equal(report({ sender: win.webContents }, { route: 'models', dirty: true, dirtyReason: 'provider-editor' }), true)
  assert.deepEqual(reclaim.getState().get().route, 'models')
  assert.equal(reclaim.getState().isDirty(), true)
  // Safe-route barrier is enforced by the reclaimer itself, not only by the IPC.
  assert.equal(reclaim.arm(), true)
})

test('the renderer route whitelist stays aligned with the config shell dispatch table', () => {
  const shell = fs.readFileSync(path.join(ROOT, 'config', 'config.js'), 'utf8')
  const block = shell.match(/const routes = \{([\s\S]*?)\n\}/)
  assert.ok(block, 'config/config.js must keep a literal routes dispatch table')
  const dispatchRoutes = [...block[1].matchAll(/(?:^|\n)\s+'?([a-z][a-z-]*)'?: \{/g)].map((match) => match[1])
  assert.deepEqual(RENDERER_ROUTES, dispatchRoutes)

  assert.ok(SAFE_ROUTES.every((route) => RENDERER_ROUTES.includes(route)))
  assert.ok(SAFE_ROUTES.length < RENDERER_ROUTES.length)
  for (const unsafe of ['settings-general', 'models', 'local-search', 'settings-system', 'clipboard-history', 'selection-toolbar']) {
    assert.equal(SAFE_ROUTES.includes(unsafe), false, `${unsafe} owns drafts and must not be reclaimable`)
    assert.ok(RENDERER_ROUTES.includes(unsafe))
  }

  // The shell must expose the dirty reporter and the two route files must use it.
  assert.match(shell, /window\.setConfigDirty = setConfigDirty/)
  const localSearch = fs.readFileSync(path.join(ROOT, 'config', 'routes', 'local-search.js'), 'utf8')
  const modelsProvider = fs.readFileSync(path.join(ROOT, 'config', 'routes', 'models-provider.js'), 'utf8')
  assert.match(localSearch, /setConfigDirty\?\.\('local-search-categories', true\)/)
  assert.match(modelsProvider, /setConfigDirty\?\.\('models-provider-editor', true\)/)
  const preload = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8')
  assert.match(preload, /window:renderer-state/)
})

test('main.js arms on hide and consumes the restored route without direct IPC wiring', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
  // H05 expanded the assembly back to multi-line objects.
  assert.match(main, /createMainWindowReclaim\(\{[\s\S]{0,300}?ipcMain: secureIpcMain/)
  assert.match(main, /route = mainWindowReclaim\.resolveInitialRoute\(route\)/)
  assert.match(main, /win\?\.hide\(\)\s*\n\s*if \(win\) mainWindowReclaim\.arm\(\)/)
  assert.doesNotMatch(main, /secureIpcMain\.on\('window:renderer-state'/)
  // U05: both show paths must cancel a pending idle reclaim.
  assert.match(main, /mainWindowReclaim\.disarm\(\)\s*\n\s*mainWindow\.show\(\)/)
  assert.match(main, /mainWindowReclaim\.disarm\(\)\s*\n\s*win\.show\(\)/)
})

// ------------------------------------------------------------------------------------------------
// T-002 (roadmap §4.1): a recording that ends AFTER the hidden window's five-minute timer fired
// while `recordDomain.isTaskActive()` was true must re-arm exactly one reclaim. The notification is
// the only trigger: without it nothing polls, retries or forgets the miss.
// ------------------------------------------------------------------------------------------------

test('a recording-ended notification reschedules one reclaim after a busy miss', () => {
  let busy = true
  const harness = createRescheduleHarness({ isBusy: () => busy })
  harness.state.set({ route: 'history', dirty: false })
  assert.equal(harness.reclaimer.arm(), true)
  harness.clock.advance(5 * MINUTE)
  assert.equal(harness.reclaimer.getLastOutcome(), 'skipped')
  assert.equal(harness.win.destroyCount, 0)

  // The busy block clears, but with no notification nothing is retried: 25 more idle minutes stay
  // exactly where the old one-shot timer left the window.
  busy = false
  harness.clock.advance(25 * MINUTE)
  assert.equal(harness.win.destroyCount, 0)
  assert.equal(harness.reclaimer.isArmed(), false)

  assert.equal(harness.reclaimer.notifyRecordingEnded({ generation: 1, reason: 'finished' }), true)
  assert.equal(harness.reclaimer.isArmed(), true)
  harness.clock.advance(5 * MINUTE - 1)
  assert.equal(harness.win.destroyCount, 0, 'the full five minutes run again, not the remainder')
  harness.clock.advance(1)
  assert.equal(harness.win.destroyCount, 1)
  assert.equal(harness.reclaimer.peekPendingRoute(), 'history')
  assert.equal(harness.reclaimer.resolveInitialRoute('home'), 'history')
  assert.equal(harness.reclaimer.resolveInitialRoute('home'), 'home', 'the route is restored exactly once')
})

test('a notification while the reclaim timer is still armed neither resets nor duplicates it', () => {
  const harness = createRescheduleHarness()
  assert.equal(harness.reclaimer.arm(), true)
  harness.clock.advance(1 * MINUTE)

  assert.equal(harness.reclaimer.notifyRecordingEnded({ generation: 3 }), false)
  assert.equal(harness.reclaimer.isArmed(), true, 'the original timer is untouched')
  harness.clock.advance(4 * MINUTE - 1)
  assert.equal(harness.win.destroyCount, 0)
  harness.clock.advance(1)
  assert.equal(harness.win.destroyCount, 1, 'the original five-minute timer still fires')
  harness.clock.advance(30 * MINUTE)
  assert.equal(harness.win.destroyCount, 1, 'the ignored notification armed no second timer')
})

test('one generation schedules at most one reclaim and older generations are ignored', () => {
  let busy = true
  const harness = createRescheduleHarness({ isBusy: () => busy })
  assert.equal(harness.reclaimer.arm(), true)
  harness.clock.advance(5 * MINUTE)
  assert.equal(harness.reclaimer.isArmed(), false, 'the busy fire consumed the timer')

  busy = false
  assert.equal(harness.reclaimer.notifyRecordingEnded({ generation: 5 }), true)
  assert.equal(harness.reclaimer.notifyRecordingEnded({ generation: 5 }), false, 'same generation again')
  assert.equal(harness.reclaimer.isArmed(), true)

  // The rescheduled fire is busy again: it is skipped once, never retried automatically.
  busy = true
  harness.clock.advance(5 * MINUTE)
  assert.equal(harness.win.destroyCount, 0)
  assert.equal(harness.reclaimer.isArmed(), false)
  harness.clock.advance(60 * MINUTE)
  assert.equal(harness.win.destroyCount, 0, 'a skipped reschedule never loops by itself')

  assert.equal(harness.reclaimer.notifyRecordingEnded({ generation: 4, reason: 'late' }), false, 'older generation')
  assert.equal(harness.reclaimer.notifyRecordingEnded({ generation: 5, reason: 'late' }), false, 'already seen generation')
  assert.equal(harness.reclaimer.isArmed(), false)

  busy = false
  assert.equal(harness.reclaimer.notifyRecordingEnded({ generation: 6, reason: 'next take' }), true)
  harness.clock.advance(5 * MINUTE)
  assert.equal(harness.win.destroyCount, 1)
})

test('a non-positive or non-integer generation is rejected without consuming the miss', () => {
  let busy = true
  const harness = createRescheduleHarness({ isBusy: () => busy })
  harness.reclaimer.arm()
  harness.clock.advance(5 * MINUTE)
  busy = false
  for (const generation of [0, -1, 1.5, '2', undefined, null]) {
    assert.equal(harness.reclaimer.notifyRecordingEnded({ generation }), false, `generation ${String(generation)}`)
  }
  assert.equal(harness.reclaimer.isArmed(), false)
  assert.equal(harness.reclaimer.notifyRecordingEnded({ generation: 1 }), true, 'a valid generation still works')
})

test('a notification older than the latest published take is rejected without consuming its generation', () => {
  // The rejection must not advance the seen generation: the same take can still be evaluated later.
  let busy = true
  const outdated = createRescheduleHarness({ isBusy: () => busy })
  outdated.reclaimer.arm()
  outdated.clock.advance(5 * MINUTE)
  busy = false
  assert.equal(outdated.reclaimer.notifyRecordingEnded({ generation: 1, latestGeneration: 2 }), false)
  assert.equal(outdated.reclaimer.isArmed(), false)
  assert.equal(outdated.reclaimer.notifyRecordingEnded({ generation: 1 }), true, 'the rejected generation was not consumed')

  // The newest published take's own notification arms exactly once.
  let newerBusy = true
  const newest = createRescheduleHarness({ isBusy: () => newerBusy })
  newest.reclaimer.arm()
  newest.clock.advance(5 * MINUTE)
  newerBusy = false
  assert.equal(newest.reclaimer.notifyRecordingEnded({ generation: 1, latestGeneration: 2 }), false)
  assert.equal(newest.reclaimer.isArmed(), false)
  assert.equal(newest.reclaimer.notifyRecordingEnded({ generation: 2, latestGeneration: 2 }), true)
  assert.equal(newest.reclaimer.isArmed(), true)
  newest.clock.advance(5 * MINUTE)
  assert.equal(newest.win.destroyCount, 1)
})

test('the reschedule requires the same hidden clean safe unleased idle window', () => {
  const state = createRendererWindowState({ now: () => 0 })
  let busy = true
  const harness = createRescheduleHarness({ state, isBusy: () => busy })
  harness.reclaimer.arm()
  harness.clock.advance(5 * MINUTE)

  busy = false
  state.set({ route: 'home', dirty: true, dirtyReason: 'draft' })
  assert.equal(harness.reclaimer.notifyRecordingEnded({ generation: 1 }), false, 'dirty renderer')

  state.set({ route: 'models', dirty: false })
  assert.equal(harness.reclaimer.notifyRecordingEnded({ generation: 2 }), false, 'unsafe route')

  state.set({ route: 'history', dirty: false })
  const release = harness.reclaimer.acquireLease('export')
  assert.equal(harness.reclaimer.notifyRecordingEnded({ generation: 3 }), false, 'held lease')
  release()

  busy = true
  assert.equal(harness.reclaimer.notifyRecordingEnded({ generation: 4 }), false, 'still busy')
  busy = false

  harness.win.visible = true
  assert.equal(harness.reclaimer.notifyRecordingEnded({ generation: 5 }), false, 'visible window')
  harness.win.visible = false

  assert.equal(harness.reclaimer.isArmed(), false, 'no ignored notification armed a timer')
  assert.equal(harness.reclaimer.notifyRecordingEnded({ generation: 6 }), true, 'a later generation still re-evaluates')
  harness.clock.advance(5 * MINUTE)
  assert.equal(harness.win.destroyCount, 1)
})

test('a failing custom predicate defers the reschedule to a later generation', () => {
  let busy = true
  let allowed = false
  const harness = createRescheduleHarness({ isBusy: () => busy, shouldReclaim: () => allowed })
  harness.reclaimer.arm()
  harness.clock.advance(5 * MINUTE)

  busy = false
  assert.equal(harness.reclaimer.notifyRecordingEnded({ generation: 1 }), false)
  allowed = true
  assert.equal(harness.reclaimer.notifyRecordingEnded({ generation: 2 }), true)

  const throwing = createRescheduleHarness({
    isBusy: () => {
      if (busy) return true
      throw new Error('store not ready')
    }
  })
  throwing.reclaimer.arm()
  throwing.clock.advance(5 * MINUTE)
  assert.equal(throwing.reclaimer.notifyRecordingEnded({ generation: 1, reason: 'unreadable' }), false)
  assert.equal(throwing.reclaimer.isArmed(), false)
})

test('a replaced or destroyed main window never accepts the notification', () => {
  let busy = true
  const harness = createRescheduleHarness({ isBusy: () => busy })
  harness.reclaimer.arm()
  harness.clock.advance(5 * MINUTE)

  busy = false
  const original = harness.win
  const replacement = createWindow()
  harness.setWindow(replacement)
  assert.equal(harness.reclaimer.notifyRecordingEnded({ generation: 1 }), false, 'different window object')
  assert.equal(replacement.destroyCount, 0)
  assert.equal(harness.reclaimer.isArmed(), false)

  harness.setWindow(original)
  original.destroyed = true
  assert.equal(harness.reclaimer.notifyRecordingEnded({ generation: 2 }), false, 'destroyed window')
  assert.equal(original.destroyCount, 0)
  assert.equal(harness.reclaimer.isArmed(), false)
})

test('disarm (window reopened) and dispose drop a pending missed-busy reschedule', () => {
  let busy = true
  const reopened = createRescheduleHarness({ isBusy: () => busy })
  reopened.reclaimer.arm()
  reopened.clock.advance(5 * MINUTE)
  busy = false
  reopened.reclaimer.disarm('shown')
  assert.equal(reopened.reclaimer.isArmed(), false)
  assert.equal(reopened.reclaimer.notifyRecordingEnded({ generation: 1 }), false)
  reopened.clock.advance(60 * MINUTE)
  assert.equal(reopened.win.destroyCount, 0)

  const disposed = createRescheduleHarness({ isBusy: () => true })
  disposed.reclaimer.arm()
  disposed.clock.advance(5 * MINUTE)
  disposed.reclaimer.dispose()
  assert.equal(disposed.reclaimer.notifyRecordingEnded({ generation: 1 }), false)
  disposed.clock.advance(60 * MINUTE)
  assert.equal(disposed.win.destroyCount, 0)
})

test('main.js wires the recording-ended notification into the record domain', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
  assert.match(main, /notifyRecordingEnded: \(\.\.\.args\) => mainWindowReclaim\.notifyRecordingEnded\(\.\.\.args\)/)
  assert.doesNotMatch(main, /function notifyRecordingEnded\(/)
})

// ------------------------------------------------------------------------------------------------
// T-003 (2026-12-07 resource pass): capture, long capture and data-root migration have no
// notification of their own. main.js sends one generic hint per window close, deferred one tick so
// the owning domain clears its flag first. Only a `main-busy` miss may be revived; every other skip
// still waits for the next hide, exactly as before.
// ------------------------------------------------------------------------------------------------

test('a work-idle hint reschedules a reclaim after a busy miss', () => {
  let busy = true
  const harness = createRescheduleHarness({ isBusy: () => busy })
  harness.state.set({ route: 'history', dirty: false })
  assert.equal(harness.reclaimer.arm(), true)
  harness.clock.advance(5 * MINUTE)
  assert.equal(harness.reclaimer.getLastOutcome(), 'skipped')
  assert.equal(harness.reclaimer.isArmed(), false, 'a skipped fire leaves no timer behind')

  busy = false
  assert.equal(harness.reclaimer.notifyWorkIdle({ source: 'window-closed' }), true)
  assert.equal(harness.reclaimer.isArmed(), true)
  harness.clock.advance(5 * MINUTE - 1)
  assert.equal(harness.win.destroyCount, 0, 'the full five minutes run again')
  harness.clock.advance(1)
  assert.equal(harness.win.destroyCount, 1)
  assert.equal(harness.reclaimer.peekPendingRoute(), 'history')
  assert.equal(harness.reclaimer.resolveInitialRoute('home'), 'history')
})

test('a work-idle hint never revives a skip that was not a busy signal', () => {
  const harness = createRescheduleHarness()
  harness.state.set({ route: 'settings-general', dirty: false })
  assert.equal(harness.reclaimer.arm(), true)
  harness.clock.advance(5 * MINUTE)
  assert.equal(harness.reclaimer.getLastOutcome(), 'skipped')
  assert.equal(harness.reclaimer.notifyWorkIdle({ source: 'window-closed' }), false)
  assert.equal(harness.reclaimer.isArmed(), false)
  harness.clock.advance(60 * MINUTE)
  assert.equal(harness.win.destroyCount, 0, 'an unsafe route is never revived by a window close')

  const dirty = createRescheduleHarness()
  dirty.state.set({ route: 'home', dirty: true, dirtyReason: 'draft' })
  dirty.reclaimer.arm()
  dirty.clock.advance(5 * MINUTE)
  assert.equal(dirty.reclaimer.notifyWorkIdle({ source: 'window-closed' }), false)
  dirty.clock.advance(60 * MINUTE)
  assert.equal(dirty.win.destroyCount, 0, 'a draft is never revived by a window close')
})

test('a work-idle hint without a pending miss never arms a timer', () => {
  const harness = createRescheduleHarness()
  assert.equal(harness.reclaimer.notifyWorkIdle({}), false)
  assert.equal(harness.reclaimer.isArmed(), false)

  assert.equal(harness.reclaimer.arm(), true)
  assert.equal(harness.reclaimer.notifyWorkIdle({}), false, 'an armed timer is never reset or duplicated')
  harness.clock.advance(5 * MINUTE)
  assert.equal(harness.win.destroyCount, 1)
})

test('a work-idle hint is dropped when the missed window changed or was destroyed', () => {
  let busy = true
  const harness = createRescheduleHarness({ isBusy: () => busy })
  harness.reclaimer.arm()
  harness.clock.advance(5 * MINUTE)
  busy = false

  const replacement = createWindow()
  harness.setWindow(replacement)
  assert.equal(harness.reclaimer.notifyWorkIdle({ source: 'window-closed' }), false)
  assert.equal(harness.reclaimer.isArmed(), false)
  assert.equal(replacement.destroyCount, 0)

  const original = harness.win
  harness.setWindow(original)
  original.destroyed = true
  assert.equal(harness.reclaimer.notifyWorkIdle({ source: 'window-closed' }), false)
  assert.equal(harness.reclaimer.isArmed(), false)
})

test('main.js hands the app to the reclaimer so the hide and work-idle hints are installed', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
  // The wiring lives in main/services/main-window-hints.js (main.js has a line ceiling),
  // so main.js only has to pass the app in.
  assert.match(main, /ipcMain: secureIpcMain, app,/)
  assert.doesNotMatch(main, /win\.on\('hide'/)
})

test('the main-window hints arm on hide and send one deferred work-idle hint per close', () => {
  const { installMainWindowHints } = require(path.join(ROOT, 'main/services/main-window-hints'))
  const listeners = new Map()
  const app = {
    on: (event, handler) => listeners.set(event, handler),
    removeListener: (event) => listeners.delete(event)
  }
  const makeWindow = () => {
    const handlers = {}
    return {
      handlers,
      destroyed: false,
      on(name, handler) { handlers[name] = handler },
      once(name, handler) { handlers[name] = handler },
      isDestroyed() { return this.destroyed }
    }
  }
  let mainWindow = makeWindow()
  let armed = 0
  const hints = []
  const uninstall = installMainWindowHints({
    app,
    getMainWindow: () => mainWindow,
    arm: () => { armed += 1 },
    notify: (payload) => hints.push(payload),
    schedule: (callback) => callback(),
    log() {}
  })

  const created = makeWindow()
  listeners.get('browser-window-created')({}, created)
  created.handlers.hide()
  assert.equal(armed, 0, 'another window hiding must never arm the main window reclaim')

  listeners.get('browser-window-created')({}, mainWindow)
  mainWindow.handlers.hide()
  assert.equal(armed, 1)
  mainWindow.destroyed = true
  mainWindow.handlers.hide()
  assert.equal(armed, 1, 'a destroyed window is not armed again')

  mainWindow.handlers.closed()
  assert.deepEqual(hints, [{ source: 'window-closed' }])

  // A throwing arm/notify must never escape into the window lifecycle.
  const failingWindow = makeWindow()
  listeners.get('browser-window-created')({}, failingWindow)
  mainWindow = failingWindow
  const failing = installMainWindowHints({
    app: { on: (event, handler) => listeners.set(`${event}:failing`, handler), removeListener() {} },
    getMainWindow: () => failingWindow,
    arm: () => { throw new Error('arm failed') },
    notify: () => { throw new Error('notify failed') },
    schedule: (callback) => callback(),
    log() {}
  })
  listeners.get('browser-window-created:failing')({}, failingWindow)
  assert.doesNotThrow(() => failingWindow.handlers.hide())
  assert.doesNotThrow(() => failingWindow.handlers.closed())
  failing()
  uninstall()
})
