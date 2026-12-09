'use strict'

// Hide the main window for the duration of a real screen capture.
//
// The capture domain owns the moment a frame is about to be grabbed, but the
// main window belongs to the assembly layer. This gate bridges the two without
// putting window code back into main.js:
//   * `hide(token)` is called before desktopCapturer/native capture runs, so the
//     app's own window is not frozen into the background and cannot cover the
//     target the user is selecting;
//   * `restore(token)` is called when the capture window closes. The token is the
//     capture's create sequence: a superseded capture can never show the window
//     while its replacement is still on screen;
//   * a watchdog restores the window if window creation failed before a `closed`
//     event could ever fire. Hiding the main window must never strand the user.
//
// The settle delay is two 60 Hz composition frames plus margin: BrowserWindow.hide()
// is synchronous, but DWM can still composite the old frame for one frame, and
// desktopCapturer would then capture it.
const DEFAULT_SETTLE_MS = 50
const DEFAULT_WATCHDOG_MS = 15000
// A capture can hand its pixels to a long-capture or region-recording session,
// which closes the capture window while its own overlay/controller stay open.
// Re-check the continuation at this cadence instead of showing the window too
// early.
const DEFAULT_DEFER_MS = 250

function createCaptureMainWindowGate({
  getMainWindow,
  shouldHide = () => true,
  // Optional continuation guard (long capture / region recording): while it
  // returns true the restore is deferred instead of showing the window
  // mid-session.
  shouldHold = null,
  settleMs = DEFAULT_SETTLE_MS,
  watchdogMs = DEFAULT_WATCHDOG_MS,
  deferMs = DEFAULT_DEFER_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  log = () => {}
} = {}) {
  if (typeof getMainWindow !== 'function') {
    throw new TypeError('A capture main-window gate requires getMainWindow')
  }

  // { window, wasFocused, latestToken } while the window is hidden by a capture.
  let held = null
  let watchdog = null
  let deferTimer = null

  function destroyed(win) {
    try {
      return typeof win?.isDestroyed === 'function' && win.isDestroyed() === true
    } catch {
      return true
    }
  }

  function usableWindow(win) {
    if (!win || destroyed(win)) return false
    try {
      if (typeof win.isVisible === 'function' && win.isVisible() !== true) return false
      if (typeof win.isMinimized === 'function' && win.isMinimized() === true) return false
    } catch {
      return false
    }
    return true
  }

  function focused(win) {
    try {
      return typeof win.isFocused === 'function' && win.isFocused() === true
    } catch {
      return false
    }
  }

  function clearWatchdog() {
    if (watchdog === null) return
    try {
      clearTimeoutFn(watchdog)
    } finally {
      watchdog = null
    }
  }

  function clearDeferTimer() {
    if (deferTimer === null) return
    try {
      clearTimeoutFn(deferTimer)
    } finally {
      deferTimer = null
    }
  }

  function holdForContinuation() {
    if (typeof shouldHold !== 'function') return false
    try {
      return shouldHold() === true
    } catch (error) {
      log('capture-main-window-hold-check-failed', { error: error?.message || String(error) })
      return false
    }
  }

  function scheduleDeferredRestore(token) {
    if (deferTimer !== null) return
    const wait = Number(deferMs)
    if (!(wait > 0)) return
    deferTimer = setTimeoutFn(() => {
      deferTimer = null
      if (!held) return
      restore(token)
    }, wait)
    if (deferTimer && typeof deferTimer.unref === 'function') deferTimer.unref()
  }

  function armWatchdog() {
    const timeout = Number(watchdogMs)
    if (!(timeout > 0)) return
    clearWatchdog()
    watchdog = setTimeoutFn(() => {
      watchdog = null
      if (!held) return
      log('capture-main-window-watchdog-restore', { token: held.latestToken })
      restore()
    }, timeout)
    if (watchdog && typeof watchdog.unref === 'function') watchdog.unref()
  }

  function hideWindow(win) {
    try {
      win.hide()
      return true
    } catch (error) {
      log('capture-main-window-hide-failed', { error: error?.message || String(error) })
      return false
    }
  }

  function delay() {
    const wait = Number(settleMs)
    if (!(wait > 0)) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeoutFn(resolve, wait)
      if (timer && typeof timer.unref === 'function') timer.unref()
    })
  }

  function shouldHideNow() {
    try {
      return shouldHide() === true
    } catch (error) {
      log('capture-main-window-setting-failed', { error: error?.message || String(error) })
      return false
    }
  }

  // Returns true when this call owns (or joins) a hidden window. A false result
  // means there is nothing to restore later.
  async function hide(token) {
    if (!shouldHideNow()) return false
    // A new capture supersedes any pending long-capture re-check: the window
    // must stay hidden and the new token owns it.
    clearDeferTimer()

    if (held) {
      const win = held.window
      if (!win || destroyed(win)) {
        held = null
        clearWatchdog()
      } else {
        held.latestToken = token
        // Another path may have shown the window between two captures; hide it
        // again so the newer frame cannot include it.
        if (usableWindow(win)) {
          const wasFocused = focused(win)
          if (hideWindow(win)) {
            held.wasFocused = wasFocused
            armWatchdog()
            await delay()
          }
        } else {
          armWatchdog()
        }
        return true
      }
    }

    let win = null
    try {
      win = getMainWindow()
    } catch (error) {
      log('capture-main-window-lookup-failed', { error: error?.message || String(error) })
      return false
    }
    if (!usableWindow(win)) return false

    const wasFocused = focused(win)
    if (!hideWindow(win)) return false
    held = { window: win, wasFocused, latestToken: token }
    armWatchdog()
    await delay()
    return true
  }

  // `token` may be omitted for the watchdog. A stale token deliberately leaves
  // the window hidden: a newer capture is still using it.
  function restore(token) {
    if (!held) return false
    if (token !== undefined && token !== null && held.latestToken !== token) return false
    // A long-capture or region-recording session closes the capture window
    // before its own overlay/controller; keep the main window hidden until that
    // session is gone.
    if (holdForContinuation()) {
      scheduleDeferredRestore(token)
      return false
    }
    const { window: win, wasFocused } = held
    held = null
    clearWatchdog()
    clearDeferTimer()
    if (!win || destroyed(win)) return false
    try {
      if (wasFocused && typeof win.show === 'function') {
        win.show()
        if (typeof win.focus === 'function') win.focus()
      } else if (typeof win.showInactive === 'function') {
        win.showInactive()
      } else if (typeof win.show === 'function') {
        win.show()
      }
      return true
    } catch (error) {
      log('capture-main-window-restore-failed', { error: error?.message || String(error) })
      return false
    }
  }

  // Called once the capture window exists, so the watchdog no longer treats a
  // slow creation as a failure. The `closed` event owns the real restore.
  function markWindowCreated(token) {
    if (held && (token === undefined || held.latestToken === token)) clearWatchdog()
  }

  return {
    hide,
    restore,
    markWindowCreated,
    isHolding: () => held !== null
  }
}

module.exports = {
  createCaptureMainWindowGate,
  DEFAULT_SETTLE_MS,
  DEFAULT_WATCHDOG_MS,
  DEFAULT_DEFER_MS
}
