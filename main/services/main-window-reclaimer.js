'use strict'

// M2/W6b (conservative): after the main window is hidden for a while the main
// process may destroy its renderer to give the memory back. Rebuilding goes
// through createMainWindow(), which restores the route recorded at reclaim time.
//
// The rule is "never lose a draft", so the policy is deliberately one-sided:
//   - the renderer is untrusted about *when* to reclaim but trusted to report its
//     own state (route + dirty); a report it never sends leaves the old state in
//     place, and the old state cannot be dirty;
//   - destruction additionally requires a route on SAFE_ROUTES. Settings-like
//     routes (local-search category editor, models provider editor, the settings
//     pages) are NOT reclaimed in v1 even when they report clean - the renderer
//     has no beforeunload hook we could rely on;
//   - a held lease or a main-process busy signal (data-root migration) always
//     wins: the timer fire is skipped, not retried. The caller re-arms on the next
//     hide, and the reclaimer re-checks every predicate when it fires.
//
// T-002 (docs/plans/2026-12-06-highlighter-optimization-roadmap.md §4.1): one busy
// signal is *expected* to clear without a new hide - a recording ends. When a fire
// is skipped because `isBusy()` was true, the reclaimer remembers that miss
// (window + time). The record domain calls `notifyRecordingEnded({ generation,
// reason })` once its cleanup settled, and only that notification re-arms ONE new
// timeout (same five minutes, every predicate re-checked). There is still no
// polling and no automatic retry: a re-armed fire that is busy again is a new miss
// that waits for the next recording generation.
//
// T-003 (2026-12-07 resource pass): the other busy sources have no notification of
// their own - a capture editor, a long capture and a data-root migration simply
// clear their flag. main.js now sends the same kind of hint (`notifyWorkIdle`)
// whenever a window closes, deferred one tick so the owning domain has cleared its
// flag. Without it those misses were permanent, and a hidden main window could keep
// its renderer (45-52 MiB) for the whole session.
const { createIdleReclaimer } = require('./idle-reclaimer')
const { createLeaseTracker } = require('./window-leases')

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000

// Must stay aligned with the dispatch table in config/config.js (`routes` keys);
// test/main-window-reclaimer.test.js diffs the two sources so a new route cannot
// silently become un-restorable (or, worse, implicitly reclaimable).
const RENDERER_ROUTES = Object.freeze([
  'home',
  'translation',
  'chat',
  'history',
  // W4 recording workbench: deliberately NOT on SAFE_ROUTES (the route owns the
  // in-progress capture choices), but it must stay restorable so a hidden window
  // reopens where the user left it instead of silently falling back to home.
  'recording',
  'device-battery',
  'settings-general',
  'models',
  'settings-function',
  'selection-toolbar',
  'local-search',
  'clipboard-history',
  'usage',
  'settings-system',
  'about'
])

// Low-risk pages. Anything with an editor draft or a settings form
// stays warm on purpose; see main/ipc/window-reclaim-ipc.js for the second
// barrier (the route has to be on this list AND the renderer has to be clean).
const SAFE_ROUTES = Object.freeze(['home', 'history', 'usage', 'translation', 'chat', 'about', 'device-battery'])

const MAX_ROUTE_REASON_LENGTH = 120

// The main window's last reported renderer state. `route` is only ever written
// from the IPC validator (route already on RENDERER_ROUTES); `clear()` resets it
// after destruction so a rebuilt window never inherits a stale route as "pending".
function createRendererWindowState({ now = () => Date.now() } = {}) {
  let current = { route: 'home', dirty: false, dirtyReason: '', updatedAt: 0 }
  const listeners = new Set()

  function notify() {
    for (const listener of listeners) listener({ ...current })
  }

  function set(next = {}) {
    const route = typeof next.route === 'string' ? next.route : current.route
    const dirty = next.dirty === true
    current = {
      route,
      dirty,
      dirtyReason: dirty && typeof next.dirtyReason === 'string'
        ? next.dirtyReason.slice(0, MAX_ROUTE_REASON_LENGTH)
        : '',
      updatedAt: now()
    }
    notify()
    return { ...current }
  }

  return {
    set,
    get: () => ({ ...current }),
    isDirty: () => current.dirty === true,
    getRoute: () => current.route,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    clear() {
      current = { route: 'home', dirty: false, dirtyReason: '', updatedAt: 0 }
      notify()
    }
  }
}

function createMainWindowReclaimer({
  timeoutMs = DEFAULT_TIMEOUT_MS,
  getWindow,
  state = createRendererWindowState(),
  leases = createLeaseTracker(),
  isBusy = () => false,
  shouldReclaim,
  onReclaim,
  setTimer,
  clearTimer,
  now = () => Date.now(),
  log = () => {}
} = {}) {
  if (typeof getWindow !== 'function') throw new TypeError('A main window reclaimer requires getWindow')
  if (shouldReclaim !== undefined && typeof shouldReclaim !== 'function') throw new TypeError('shouldReclaim must be a function when provided')
  if (onReclaim !== undefined && typeof onReclaim !== 'function') throw new TypeError('onReclaim must be a function when provided')

  // The route to reopen with, recorded exactly when the window is destroyed and
  // consumed exactly once by createMainWindow(). A second open must not keep
  // replaying a route the user already left.
  let pendingRoute = null

  // T-002: the busy fire that was skipped, bound to the exact window object that
  // was hidden. `notifyRecordingEnded()` only re-arms while this is still the
  // current window (a replaced/rebuilt window must never inherit it).
  let missedBusy = null
  // The highest recording generation the reclaimer has seen. A generation is
  // scheduled at most once and a late notification from an older take is stale.
  let seenRecordingGeneration = 0

  function rememberBusyMiss(decision) {
    if (decision?.reason !== 'main-busy') return
    const win = getWindow()
    missedBusy = { window: win || null, at: now() }
    log('main-window-reclaim-missed-busy', { at: missedBusy.at })
  }

  // A `main-busy` miss is the one skip that is expected to clear without a new
  // hide: a capture editor closes, a long capture finishes, a recording settles, a
  // data-root migration ends. Two things bring the timer back - the recording
  // notification below (T-002) and a generic work-idle notification (T-003) that
  // main.js sends when a window closes. Without one of them the window used to stay
  // alive for the rest of the session (measured: still present at 30 minutes).
  // Neither is a poll loop: no timer is created unless a fire was already skipped
  // for `main-busy`, and every predicate is re-checked before arming.
  function notifyWorkIdle({ source = 'work', reason } = {}) {
    if (idle.isDisposed()) return false
    // An armed timer means nothing was missed: never reset or duplicate it.
    if (idle.isArmed()) {
      log('main-window-work-idle-armed', { source })
      return false
    }
    if (!missedBusy) {
      log('main-window-work-idle-no-miss', { source })
      return false
    }
    const win = getWindow()
    if (!win || win !== missedBusy.window) {
      missedBusy = null
      log('main-window-work-idle-window-changed', { source })
      return false
    }
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) {
      missedBusy = null
      log('main-window-work-idle-window-destroyed', { source })
      return false
    }
    const decision = evaluate()
    if (!decision.reclaim) {
      // Keep the miss: a later window close may find the busy source gone.
      log('main-window-work-idle-deferred', { source, reason: decision.reason })
      return false
    }
    missedBusy = null
    const armed = idle.arm()
    if (!armed) {
      log('main-window-work-idle-arm-failed', { source })
      return false
    }
    log('main-window-reclaim-rescheduled', {
      source: String(source || 'work'),
      reason: String(reason || 'work-idle'),
      route: decision.route,
      timeoutMs: idle.getTimeoutMs()
    })
    return true
  }

  // Recording-ended path (T-002). Every check is deliberately identical to the
  // timer's own predicate: a notification may only bring the timer back, never
  // destroy anything itself.
  function notifyRecordingEnded({ generation, latestGeneration, reason } = {}) {
    if (idle.isDisposed()) return false
    const gen = generation
    if (typeof gen !== 'number' || !Number.isInteger(gen) || gen <= 0) {
      log('main-window-recording-ended-invalid', { generation: String(generation) })
      return false
    }
    if (gen <= seenRecordingGeneration) {
      log('main-window-recording-ended-stale', { generation: gen, seenGeneration: seenRecordingGeneration })
      return false
    }
    // T-002 revision (PR #6 review): a newer take was published after this notification's take.
    // Its cleanup may still be in flight, so the old take must not arm. Reject BEFORE touching the
    // seen generation: the newer take's own notification is still the one that may schedule.
    const latest = latestGeneration === undefined ? gen : latestGeneration
    if (typeof latest === 'number' && Number.isInteger(latest) && latest > gen) {
      log('main-window-recording-ended-outdated', { generation: gen, latestGeneration: latest })
      return false
    }
    seenRecordingGeneration = gen
    // An armed timer means nothing was missed (or the notification already
    // re-armed): never reset or duplicate the pending fire.
    if (idle.isArmed()) {
      log('main-window-recording-ended-armed', { generation: gen })
      return false
    }
    if (!missedBusy) {
      log('main-window-recording-ended-no-miss', { generation: gen })
      return false
    }
    const win = getWindow()
    if (!win || win !== missedBusy.window) {
      // The recorded window is gone/replaced; this miss can never apply again.
      missedBusy = null
      log('main-window-recording-ended-window-changed', { generation: gen })
      return false
    }
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) {
      missedBusy = null
      log('main-window-recording-ended-window-destroyed', { generation: gen })
      return false
    }
    // Same predicate as a timer fire. A refusal keeps the miss so a LATER
    // generation (the next finished recording) can re-evaluate it; the same
    // generation is never retried.
    const decision = evaluate()
    if (!decision.reclaim) {
      log('main-window-recording-ended-deferred', { generation: gen, reason: decision.reason })
      return false
    }
    missedBusy = null
    const armed = idle.arm()
    if (!armed) {
      log('main-window-recording-ended-arm-failed', { generation: gen })
      return false
    }
    log('main-window-reclaim-rescheduled', {
      generation: gen,
      reason: String(reason || 'recording-ended'),
      route: decision.route,
      timeoutMs: idle.getTimeoutMs()
    })
    return true
  }

  function evaluate() {
    const win = getWindow()
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) {
      return { reclaim: false, reason: 'no-window' }
    }
    // Hidden is the whole premise of this reclaimer; a visible window is never
    // touched even if a stale timer manages to fire.
    if (typeof win.isVisible === 'function' && win.isVisible()) {
      return { reclaim: false, reason: 'visible' }
    }
    if (state.isDirty()) return { reclaim: false, reason: 'renderer-dirty' }
    const route = state.getRoute()
    if (!SAFE_ROUTES.includes(route)) return { reclaim: false, reason: 'route-unsafe', route }
    if (!leases.isIdle()) return { reclaim: false, reason: 'lease-held', leases: leases.heldReasons() }
    let busy = true
    try {
      busy = isBusy() === true
    } catch (error) {
      // An unreadable busy signal counts as busy: safety over memory.
      log('main-window-busy-check-failed', { error: error?.message || String(error) })
    }
    if (busy) return { reclaim: false, reason: 'main-busy' }
    if (shouldReclaim) {
      let extra = false
      try {
        extra = shouldReclaim() === true
      } catch (error) {
        log('main-window-reclaim-predicate-failed', { error: error?.message || String(error) })
        return { reclaim: false, reason: 'predicate-failed' }
      }
      if (!extra) return { reclaim: false, reason: 'custom-predicate' }
    }
    return { reclaim: true, reason: 'clean', route }
  }

  const idle = createIdleReclaimer({
    name: 'main-window',
    timeoutMs,
    shouldReclaim: () => {
      const decision = evaluate()
      if (decision.reclaim !== true) rememberBusyMiss(decision)
      return decision.reclaim === true
    },
    // The idle reclaimer checked the predicate a moment ago; re-check here so a
    // state report that raced with the timer still wins. The route is recorded
    // BEFORE anything is destroyed - if the destroy throws, the window is still
    // there and the recorded route is cleared again.
    onReclaim: ({ idleForMs }) => {
      const decision = evaluate()
      if (!decision.reclaim) {
        rememberBusyMiss(decision)
        log('main-window-reclaim-aborted', { reason: decision.reason, idleForMs })
        return
      }
      missedBusy = null
      pendingRoute = RENDERER_ROUTES.includes(decision.route) ? decision.route : null
      log('main-window-route-recorded', { route: pendingRoute, idleForMs })
      const win = getWindow()
      try {
        if (onReclaim) onReclaim(win, { route: pendingRoute, idleForMs })
        else if (win && typeof win.destroy === 'function') win.destroy()
      } catch (error) {
        pendingRoute = null
        log('main-window-reclaim-failed', { error: error?.message || String(error) })
        return
      }
      state.clear()
      log('main-window-reclaimed', { route: pendingRoute, idleForMs })
    },
    setTimer,
    clearTimer,
    now,
    log
  })

  // Rebuild entry point: createMainWindow('home') is the tray/activate path, so a
  // reclaimed route wins over the default 'home'. An explicit non-home request
  // (tray "open history") is honoured and leaves the pending route for the next
  // default open.
  function resolveInitialRoute(requested = 'home') {
    if (requested !== 'home' || !pendingRoute) return requested
    const route = pendingRoute
    pendingRoute = null
    log('main-window-route-restored', { route })
    return route
  }

  return {
    arm: () => idle.arm(),
    disarm: (reason = 'manual') => {
      // A reopened window has no pending miss; a late recording notification for
      // the previous hide must not bring back a timer the user cancelled.
      missedBusy = null
      return idle.disarm(reason)
    },
    isArmed: () => idle.isArmed(),
    isDisposed: () => idle.isDisposed(),
    getTimeoutMs: () => idle.getTimeoutMs(),
    getLastOutcome: () => idle.getLastOutcome(),
    getState: () => state,
    acquireLease: (reason = 'main-window-busy') => leases.acquire(reason),
    resolveInitialRoute,
    peekPendingRoute: () => pendingRoute,
    notifyRecordingEnded,
    notifyWorkIdle,
    dispose() {
      missedBusy = null
      idle.dispose()
      leases.dispose()
      state.clear()
    }
  }
}

// Assembly used by main.js: one call wires the state store, the lease tracker,
// the reclaimer and the renderer-report IPC together. main.js is at a hard line
// ceiling, so this hides every line of the wiring behind a single require + one
// const; the pieces above stay separately unit-testable.
function createMainWindowReclaim({ ipcMain, app = null, getWindow, timeoutMs = DEFAULT_TIMEOUT_MS, isBusy, log = () => {} } = {}) {
  // Required lazily: main/ipc/window-reclaim-ipc.js requires this module for
  // RENDERER_ROUTES, and a top-level require here would be a load-time cycle.
  const { registerWindowReclaimIpc } = require('../ipc/window-reclaim-ipc')
  const { installMainWindowHints } = require('./main-window-hints')
  const state = createRendererWindowState()
  const leases = createLeaseTracker({ log })
  const reclaimer = createMainWindowReclaimer({ timeoutMs, getWindow, state, leases, isBusy, log })
  const ipc = registerWindowReclaimIpc({ ipcMain, state, getMainWindow: getWindow, log })
  // T-003: hide-arms-reclaim and the window-close work-idle hint live in their own
  // module so main.js stays under its line ceiling.
  const hints = app
    ? installMainWindowHints({ app, getMainWindow: getWindow, arm: reclaimer.arm, notify: reclaimer.notifyWorkIdle, log })
    : null
  return {
    arm: reclaimer.arm,
    disarm: reclaimer.disarm,
    resolveInitialRoute: reclaimer.resolveInitialRoute,
    getState: reclaimer.getState,
    acquireLease: reclaimer.acquireLease,
    notifyRecordingEnded: (payload) => reclaimer.notifyRecordingEnded(payload),
    notifyWorkIdle: (payload) => reclaimer.notifyWorkIdle(payload),
    dispose() {
      if (typeof hints === 'function') hints()
      reclaimer.dispose()
    },
    reclaimer,
    ipc
  }
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  RENDERER_ROUTES,
  SAFE_ROUTES,
  createRendererWindowState,
  createMainWindowReclaimer,
  createMainWindowReclaim
}
