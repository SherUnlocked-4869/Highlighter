'use strict'

// T-003 (2026-12-07 resource pass): the two hints the main window needs from the
// rest of the app, kept out of main.js because of its line ceiling.
//
// 1. Every hide must arm the idle reclaimer. `window:close` is not the only way the
//    window disappears: the tray entry and the show/hide shortcut call
//    `mainWindow.hide()` directly, and that path used to leave the reclaimer
//    unarmed, so the hidden renderer (measured 45-52 MiB private) lived for the
//    rest of the session.
// 2. After a reclaim fire is skipped because the app was busy (a capture editor, a
//    long capture, a data-root migration), something has to bring the timer back.
//    Recordings notify the reclaimer themselves (T-002); the other busy sources
//    only clear a flag, and the window that held them alive closes at some point.
//    One deferred hint per close is enough - the reclaimer re-checks every
//    predicate before it arms, so a hint can never destroy anything by itself.
//
// Deferring with setImmediate lets the owning domain clear its task flag in its own
// 'closed' handler before the predicate is evaluated.
function installMainWindowHints({ app, getMainWindow, arm, notify, schedule = setImmediate, log = () => {} } = {}) {
  if (!app || typeof app.on !== 'function') throw new TypeError('installMainWindowHints requires the Electron app')
  if (typeof getMainWindow !== 'function') throw new TypeError('installMainWindowHints requires getMainWindow')
  if (typeof arm !== 'function') throw new TypeError('installMainWindowHints requires arm')
  if (typeof notify !== 'function') throw new TypeError('installMainWindowHints requires notify')

  function onWindowCreated(_event, win) {
    if (!win || typeof win.on !== 'function') return
    win.on('hide', () => {
      if (getMainWindow() !== win) return
      if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return
      try {
        arm()
      } catch (error) {
        log('main-window-hide-arm-failed', { error: error?.message || String(error) })
      }
    })
    win.once('closed', () => {
      schedule(() => {
        try {
          notify({ source: 'window-closed' })
        } catch (error) {
          log('main-window-work-idle-failed', { error: error?.message || String(error) })
        }
      })
    })
  }

  app.on('browser-window-created', onWindowCreated)
  return () => {
    if (typeof app.removeListener === 'function') app.removeListener('browser-window-created', onWindowCreated)
  }
}

module.exports = { installMainWindowHints }
