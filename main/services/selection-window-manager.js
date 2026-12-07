const path = require('path')
const { createIdleReclaimer } = require('./idle-reclaimer')
const { windowBackdropColor, trackWindowBackdrop } = require('./window-backdrop')

class SelectionWindowManager {
  constructor({
    createWindow,
    rootDirectory,
    isWindows,
    nativeTheme,
    getSettings,
    updateSettings,
    toolbarWidth,
    toolbarHeight,
    actionMinWidth,
    actionMinHeight,
    sizeSaveDelayMs,
    onActionWindowClosed = () => {},
    onActionWindowBlur = () => {},
    // F02 (docs/reviews/2026-11-26-code-review-and-optimization-report.md §3.2):
    // mirrors toolbar visibility to the selection hook host, which stops forwarding
    // key/wheel/click events while the toolbar is off screen. Deduped transitions
    // only: a report per input event would replace the IPC storm with another one.
    onToolbarVisibilityChange = () => {},
    toolbarReleaseMs = 300000,
    // M2/W7: the unpinned action window is only hidden on blur, so without a
    // reclaimer its renderer lives until the app quits. After this long hidden it
    // is destroyed; 0 keeps the pre-M2 "hide and keep warm" behaviour. The domain
    // hooks below let it preserve the conversation first and veto a reclaim while
    // something still owns the window (a streaming round).
    actionWindowReleaseMs = 120000,
    isActionWindowReclaimable = () => true,
    onActionWindowReclaim = () => {},
    log = () => {},
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    now = () => Date.now(),
    // A presentation check that fails twice in a row must not rebuild twice:
    // one selection may legitimately arrive while a rebuild is still settling.
    toolbarRebuildCooldownMs = 5000,
    // T-004: a mixed-DPI first show can read a stale native size immediately
    // after showInactive() (444x40 requested, 445x46 read) even though the
    // window settles on the next layout pass. Give the target display one short,
    // single-shot chance to settle before treating the mismatch as persistent.
    // This is a review, not a poll: at most one timer per show.
    toolbarReviewDelayMs = 32
  }) {
    if (typeof createWindow !== 'function') throw new TypeError('Selection windows require a window factory')
    if (typeof rootDirectory !== 'string' || !path.isAbsolute(rootDirectory)) {
      throw new TypeError('Selection windows require an absolute application root')
    }
    this.createWindow = createWindow
    this.rootDirectory = rootDirectory
    this.isWindows = isWindows
    this.nativeTheme = nativeTheme
    this.getSettings = getSettings
    this.updateSettings = updateSettings
    this.toolbarWidth = toolbarWidth
    this.toolbarHeight = toolbarHeight
    this.actionMinWidth = actionMinWidth
    this.actionMinHeight = actionMinHeight
    this.sizeSaveDelayMs = sizeSaveDelayMs
    this.onActionWindowClosed = onActionWindowClosed
    this.onActionWindowBlur = onActionWindowBlur
    this.onToolbarVisibilityChange = onToolbarVisibilityChange
    this.actionWindowReleaseMs = Number(actionWindowReleaseMs) > 0 ? Number(actionWindowReleaseMs) : 0
    this.isActionWindowReclaimable = isActionWindowReclaimable
    this.onActionWindowReclaim = onActionWindowReclaim
    this.actionReclaimers = new Map()
    this.log = log
    this.setTimer = setTimer
    this.clearTimer = clearTimer
    this.now = now
    this.toolbarRebuildCooldownMs = toolbarRebuildCooldownMs
    this.toolbarReviewDelayMs = Number.isFinite(toolbarReviewDelayMs) && toolbarReviewDelayMs >= 0
      ? toolbarReviewDelayMs
      : 32
    this.toolbarShowGeneration = 0
    this.pendingToolbarReview = null
    // A toolbar that has already presented successfully is a warm surface: a
    // later size-only mismatch is not enough to destroy it (the real T-004 warm
    // failure destroyed a clickable HWND 6.8 ms after the probe found it ready).
    // First-show/unproven windows still get the delayed review; invisibility and
    // renderer crashes always recover.
    this.toolbarPresented = false
    this.toolbarWindow = null
    this.toolbarVisible = false
    this.actionWindow = null
    this.actionWindows = []
    this.lastToolbarPosition = null
    this.toolbarCreatedAt = 0
    this.lastToolbarRebuildAt = null
    this.lastPresentationFailureLogAt = null
    this.toolbarPresentationReport = null
    this.toolbarReclaimer = createIdleReclaimer({
      name: 'selection-toolbar',
      timeoutMs: toolbarReleaseMs,
      shouldReclaim: () => this.isWindowHealthy(this.toolbarWindow) && !this.toolbarWindow.isVisible(),
      onReclaim: () => this.recycleToolbarWindow('idle'),
      setTimer,
      clearTimer,
      now,
      log
    })
  }

  isWindowHealthy(win) {
    if (!win || win.isDestroyed()) return false
    const contents = win.webContents
    if (!contents) return false
    try {
      if (typeof contents.isDestroyed === 'function' && contents.isDestroyed()) return false
      if (typeof contents.isCrashed === 'function' && contents.isCrashed()) return false
    } catch {
      return false
    }
    return true
  }

  // A probe, not a health check: a window whose isVisible cannot be read is
  // reported as not visible, which keeps the host suppressing input rather than
  // waking the main process for a surface that may not be on screen.
  probeToolbarVisible(win) {
    try {
      return !!win && typeof win.isVisible === 'function' && win.isVisible() === true
    } catch {
      return false
    }
  }

  // F02: notify the selection-hook host once per real transition. The domain
  // forwards this over its private utility-process channel; a listener that throws
  // must never break a show/hide path.
  reportToolbarVisibility(visible) {
    const next = visible === true
    if (next === this.toolbarVisible) return false
    this.toolbarVisible = next
    try {
      this.onToolbarVisibilityChange(next)
    } catch (error) {
      this.log('Selection toolbar visibility change handler failed:', error.message || String(error))
    }
    return true
  }

  isToolbarVisible() {
    return this.toolbarVisible === true
  }

  // T-004: a review belongs to exactly one show generation. Any newer show,
  // hide, recycle, close, display change, disable or quit clears it; a callback
  // that still fires afterwards sees a different token and does nothing.
  cancelPendingToolbarReview() {
    const pending = this.pendingToolbarReview
    if (!pending) return false
    this.pendingToolbarReview = null
    this.clearTimer(pending.timer)
    return true
  }

  destroyUnavailableWindow(win, kind, reason) {
    if (!win || win.isDestroyed()) return false
    this.log(`Selection ${kind} window unavailable; recreating:`, reason)
    try {
      win.destroy()
      return true
    } catch (error) {
      this.log(`Failed to destroy selection ${kind} window:`, error.message || String(error))
      return false
    }
  }

  loadWindow(win, pagePath, kind) {
    let loadPromise
    try {
      loadPromise = win.loadFile(pagePath)
    } catch (error) {
      this.destroyUnavailableWindow(win, kind, `load failed: ${error.message || String(error)}`)
      return
    }
    Promise.resolve(loadPromise).catch((error) => {
      this.destroyUnavailableWindow(win, kind, `load failed: ${error.message || String(error)}`)
    })
  }

  handleRendererGone(win, details = {}) {
    const kind = this.ownsToolbarWindow(win)
      ? 'toolbar'
      : this.ownsActionWindow(win) ? 'action' : ''
    if (!kind) return false
    if (kind === 'toolbar') this.reportToolbarVisibility(false)
    const reason = details.reason || 'unknown'
    const exitCode = Number.isInteger(details.exitCode) ? ` (${details.exitCode})` : ''
    this.destroyUnavailableWindow(win, kind, `renderer ${reason}${exitCode}`)
    return true
  }

  createToolbarWindow() {
    if (this.isWindowHealthy(this.toolbarWindow)) return this.toolbarWindow
    if (this.toolbarWindow) this.destroyUnavailableWindow(this.toolbarWindow, 'toolbar', 'failed health check')
    const pagePath = path.join(this.rootDirectory, 'toolbar', 'toolbar.html')
    const win = this.createWindow(pagePath, {
      role: 'selection-toolbar',
      width: this.toolbarWidth,
      height: this.toolbarHeight,
      frame: false,
      transparent: true,
      hasShadow: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: !this.isWindows,
      show: false,
      resizable: false,
      webPreferences: { preload: path.join(this.rootDirectory, 'preload-toolbar.js') }
    })
    this.toolbarWindow = win
    this.toolbarCreatedAt = this.now()
    this.toolbarPresented = false
    this.toolbarPresentationReport = null
    win._toolbarRendererReady = false
    win._pendingToolbarSelection = null
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    win.setAlwaysOnTop(true, 'screen-saver')
    win.webContents.once('did-finish-load', () => {
      if (this.toolbarWindow !== win || !this.isWindowHealthy(win)) return
      win._toolbarRendererReady = true
      win.webContents.send('toolbar:appearance', this.getAppearance())
      const pending = win._pendingToolbarSelection
      win._pendingToolbarSelection = null
      if (pending) win.webContents.send('selection:text', pending)
    })
    win.on('closed', () => {
      if (this.toolbarWindow !== win) return
      this.cancelPendingToolbarReview()
      this.toolbarReclaimer.disarm('closed')
      this.toolbarWindow = null
      this.toolbarCreatedAt = 0
      this.toolbarPresentationReport = null
      this.reportToolbarVisibility(false)
    })
    this.toolbarReclaimer.arm()
    this.loadWindow(win, pagePath, 'toolbar')
    return win
  }

  // The predicates are re-checked when the timer fires, not when it is armed: a
  // window that became visible/pinned again, crashed, or is still owned by the
  // domain must never be destroyed by a stale timer.
  shouldReclaimActionWindow(win) {
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return false
    if (win._isPinned === true) return false
    if (typeof win.isVisible === 'function' && win.isVisible() === true) return false
    if (!this.isWindowHealthy(win)) return false
    try {
      return this.isActionWindowReclaimable(win) === true
    } catch (error) {
      this.log('Selection action window reclaim predicate failed:', error.message || String(error))
      return false
    }
  }

  // The domain gets the last chance to preserve state (the conversation snapshot)
  // BEFORE the window is destroyed; `false` means "not now" and the timer is
  // disarmed so the window is kept and a later blur can arm it again.
  reclaimActionWindow(win) {
    const reclaimer = this.actionReclaimers.get(win)
    let allowed = false
    try {
      allowed = this.onActionWindowReclaim(win) !== false
    } catch (error) {
      this.log('Selection action window reclaim handler failed:', error.message || String(error))
      allowed = false
    }
    if (!allowed) {
      reclaimer?.disarm('reclaim-refused')
      return false
    }
    this.log('Selection action window reclaimed after idle; destroying it:', {
      pinned: win._isPinned === true,
      releaseMs: this.actionWindowReleaseMs
    })
    try {
      win.destroy()
      return true
    } catch (error) {
      this.log('Failed to reclaim selection action window:', error.message || String(error))
      reclaimer?.disarm('destroy-failed')
      return false
    }
  }

  armActionWindowReclaim(win) {
    return this.actionReclaimers.get(win)?.arm() || false
  }

  disarmActionWindowReclaim(win, reason = 'manual') {
    return this.actionReclaimers.get(win)?.disarm(reason) || false
  }

  disposeActionWindowReclaim(win) {
    const reclaimer = this.actionReclaimers.get(win)
    if (!reclaimer) return false
    reclaimer.dispose()
    this.actionReclaimers.delete(win)
    return true
  }

  createActionWindow() {
    const size = this.getSettings().selectionToolbar.resultWindow
    const pagePath = path.join(this.rootDirectory, 'action', 'action.html')
    const win = this.createWindow(pagePath, {
      role: `selection-result:${this.actionWindows.length + 1}`,
      width: size.width,
      height: size.height,
      minWidth: this.actionMinWidth,
      minHeight: this.actionMinHeight,
      title: 'Highlighter',
      autoHideMenuBar: true,
      // The shared --bg token rather than a literal: this window is shown over
      // arbitrary content, and the pre-Nightshift values (#121316 / #f5f5f5) were
      // one step off the ladder.
      backgroundColor: windowBackdropColor(this.getSettings(), this.nativeTheme),
      webPreferences: { preload: path.join(this.rootDirectory, 'preload-action.js') }
    })
    // Opted in before any appearance broadcast can run: the registry is what the
    // global theme-change repaint walks, so an untracked window would keep the
    // previous theme's backdrop.
    trackWindowBackdrop(win)
    win._isPinned = false
    win._actionRendererReady = false
    win._pendingActionMessages = []
    this.actionReclaimers.set(win, createIdleReclaimer({
      name: `selection-action-window:${this.actionWindows.length + 1}`,
      timeoutMs: this.actionWindowReleaseMs,
      shouldReclaim: () => this.shouldReclaimActionWindow(win),
      onReclaim: () => this.reclaimActionWindow(win),
      setTimer: this.setTimer,
      clearTimer: this.clearTimer,
      now: this.now,
      log: (...args) => this.log(...args)
    }))
    win.webContents.once('did-finish-load', () => this.flushActionMessages(win))
    win.on('resize', () => this.scheduleActionWindowSizeSave(win))
    win.on('close', () => this.flushActionWindowSizeSave(win))
    this.actionWindows.push(win)
    win.on('closed', () => {
      this.disposeActionWindowReclaim(win)
      this.clearTimer(win._actionWindowSizeSaveTimer)
      win._actionWindowSizeSaveTimer = null
      const index = this.actionWindows.indexOf(win)
      if (index >= 0) this.actionWindows.splice(index, 1)
      if (this.actionWindow === win) this.actionWindow = null
      this.onActionWindowClosed(win, { wasPinned: win._isPinned === true })
    })
    win.on('blur', () => {
      if (win._isPinned || win.isDestroyed()) return
      this.onActionWindowBlur(win)
      this.flushActionWindowSizeSave(win)
      win.hide()
      // Only a hidden, unpinned window is reclaimable; show/focus disarm below.
      this.armActionWindowReclaim(win)
    })
    const disarmReclaim = () => this.disarmActionWindowReclaim(win, 'shown')
    win.on('show', disarmReclaim)
    win.on('focus', disarmReclaim)
    this.actionWindow = win
    this.loadWindow(win, pagePath, 'action')
    return win
  }

  getOrCreateActionWindow() {
    if (this.actionWindow) {
      if (!this.isWindowHealthy(this.actionWindow)) {
        this.destroyUnavailableWindow(this.actionWindow, 'action', 'failed health check')
      } else if (!this.actionWindow._isPinned) {
        return this.actionWindow
      }
    }
    return this.createActionWindow()
  }

  // Unlike getOrCreateActionWindow this never opens a new window: the tray entry
  // that brings a hidden conversation back must not create an empty one.
  getActionWindow() {
    if (!this.actionWindow) return null
    return this.isWindowHealthy(this.actionWindow) ? this.actionWindow : null
  }

  showActionWindow() {
    const win = this.getActionWindow()
    if (!win) return false
    win.show()
    win.focus()
    return true
  }

  queueActionMessage(win, channel, payload) {
    if (!win || win.isDestroyed()) return
    if (win._actionRendererReady) {
      win.webContents.send(channel, payload)
      return
    }
    win._pendingActionMessages.push([channel, payload])
  }

  flushActionMessages(win) {
    if (!win || win.isDestroyed()) return
    win._actionRendererReady = true
    const pending = win._pendingActionMessages
    win._pendingActionMessages = []
    for (const [channel, payload] of pending) win.webContents.send(channel, payload)
  }

  queueToolbarSelection(win, payload) {
    if (!win || win.isDestroyed()) return
    if (win._toolbarRendererReady) {
      win.webContents.send('selection:text', payload)
      return
    }
    win._pendingToolbarSelection = payload
  }

  persistActionWindowSize(win) {
    if (!win || win.isDestroyed()) return
    const [width, height] = win.getSize()
    const current = this.getSettings().selectionToolbar.resultWindow
    if (width === current.width && height === current.height) return
    try {
      this.updateSettings({ selectionToolbar: { resultWindow: { width, height } } })
    } catch (error) {
      this.log('Failed to save selection result window size:', error.message || String(error))
    }
  }

  scheduleActionWindowSizeSave(win) {
    this.clearTimer(win._actionWindowSizeSaveTimer)
    win._actionWindowSizeSaveTimer = this.setTimer(() => {
      win._actionWindowSizeSaveTimer = null
      this.persistActionWindowSize(win)
    }, this.sizeSaveDelayMs)
  }

  flushActionWindowSizeSave(win) {
    this.clearTimer(win?._actionWindowSizeSaveTimer)
    if (win) win._actionWindowSizeSaveTimer = null
    this.persistActionWindowSize(win)
  }

  getAppearance(settings = this.getSettings()) {
    const theme = ['light', 'dark'].includes(settings.theme) ? settings.theme : 'system'
    const resolvedTheme = theme === 'system'
      ? (this.nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
      : theme
    const mainColor = /^#[0-9a-f]{6}$/i.test(settings.mainColor || '')
      ? settings.mainColor
      : '#e5a44c'
    return { theme, resolvedTheme, mainColor }
  }

  broadcastAppearance(settings = this.getSettings()) {
    const appearance = this.getAppearance(settings)
    if (this.isWindowHealthy(this.toolbarWindow)) {
      this.toolbarWindow.webContents.send('toolbar:appearance', appearance)
    }
    for (const win of this.actionWindows) {
      if (this.isWindowHealthy(win)) win.webContents.send('action:appearance', appearance)
    }
  }

  showToolbarSelection({ text, actions, position, width }) {
    const payload = { text, actions, appearance: this.getAppearance() }
    this.cancelPendingToolbarReview()
    const generation = ++this.toolbarShowGeneration
    let win = this.createToolbarWindow()
    this.toolbarReclaimer.disarm('show')
    this.applyToolbarGeometry(win, position, width)
    win.showInactive()
    this.queueToolbarSelection(win, payload)
    const report = this.inspectToolbarPresentation(win, { width, height: this.toolbarHeight })
    this.toolbarPresentationReport = report
    if (report.ok) this.toolbarPresented = true
    if (!report.ok) {
      this.logPresentationFailure(report)
      // T-004: a mixed-DPI first show can read a stale native size before the
      // target display has laid the window out. Size mismatch on an UNPROVEN
      // window gets one short, single-shot review. A window that has already
      // presented successfully is warm and is kept on a size-only mismatch; it
      // was interactive before this show, so destroying it would replace the
      // HWND under the user's click. Invisibility and renderer crashes always
      // use the existing recovery path.
      const acceptedWarmMismatch = report.reason === 'size-mismatch' &&
        this.toolbarPresented === true && report.visible !== false && report.crashed !== true
      if (acceptedWarmMismatch) {
        this.toolbarPresentationReport = { ...report, reviewed: false, reused: true, accepted: true }
      } else if (report.reason === 'size-mismatch') {
        this.scheduleToolbarReview(generation, win, { position, width, payload })
      } else if (this.canRebuildToolbar()) {
        // One rebuild per show, and never two rebuilds inside the cooldown: a
        // window that still fails afterwards is reported rather than recreated
        // in a loop.
        win = this.rebuildToolbarForShow({
          reason: `presentation:${report.reason}`,
          position,
          width,
          payload
        })
        this.toolbarPresentationReport = { ...report, rebuilt: true }
      }
    }
    // Only a window that really reported visible re-opens the host's input gate;
    // a failed show keeps it closed, so a surface that never reached the display
    // cannot reintroduce the per-keystroke wakeups.
    this.reportToolbarVisibility(this.probeToolbarVisible(win))
    return win
  }

  scheduleToolbarReview(generation, win, { position, width, payload }) {
    const review = { generation, win, position, width, payload, timer: null }
    this.pendingToolbarReview = review
    review.timer = this.setTimer(() => this.handleToolbarReview(review), this.toolbarReviewDelayMs)
    return review
  }

  handleToolbarReview(review) {
    // A fired timer is already gone on a real event loop; a late or cancelled
    // callback must never act on a newer selection or another window.
    if (this.pendingToolbarReview !== review) return false
    this.pendingToolbarReview = null
    if (review.generation !== this.toolbarShowGeneration) return false
    if (review.win !== this.toolbarWindow) return false

    const { win, position, width, payload } = review
    const report = this.inspectToolbarPresentation(win, { width, height: this.toolbarHeight })
    let shown = win
    if (report.ok) {
      this.toolbarPresented = true
      this.toolbarPresentationReport = { ...report, reviewed: true }
    } else {
      this.logPresentationFailure(report)
      this.toolbarPresentationReport = { ...report, reviewed: true }
      // Persistent failure: one rebuild, still bounded by the existing cooldown.
      // A failure discovered late (window gone or renderer crashed) uses the
      // same recovery path the immediate check used to take.
      if (this.canRebuildToolbar()) {
        shown = this.rebuildToolbarForShow({
          reason: `presentation:${report.reason}`,
          position,
          width,
          payload
        })
        this.toolbarPresentationReport = { ...report, reviewed: true, rebuilt: true }
      }
    }
    this.reportToolbarVisibility(this.probeToolbarVisible(shown))
    return true
  }

  rebuildToolbarForShow({ reason, position, width, payload }) {
    const win = this.rebuildToolbarWindow(reason)
    this.toolbarReclaimer.disarm('show')
    this.applyToolbarGeometry(win, position, width)
    win.showInactive()
    this.queueToolbarSelection(win, payload)
    return win
  }

  applyToolbarGeometry(win, position, width) {
    this.lastToolbarPosition = position
    if (typeof win.setBounds === 'function') {
      // One native transition for position and size. Two back-to-back calls let
      // a mixed-DPI window be read between them, which is what made the first
      // post-show size check see a stale frame.
      win.setBounds({ x: position.x, y: position.y, width, height: this.toolbarHeight })
      return
    }
    // Fallback for window fakes that only implement the older pair; position
    // first so a size change cannot briefly move the window at the old origin.
    win.setPosition(position.x, position.y)
    win.setSize(width, this.toolbarHeight)
  }

  /**
   * Best-effort presentation check.
   *
   * The failure this guards against (2026-10-07) cannot be detected directly:
   * the window was WS_VISIBLE, TOPMOST, uncloaked and its renderer painted, yet
   * nothing reached the display. What it *did* expose was a native size that no
   * longer matched what the code set, so the size is compared here too. Every
   * signal is optional: an unknown signal (a fake window in tests, a method that
   * is missing) must not report a failure it cannot prove.
   */
  inspectToolbarPresentation(win, { width, height, tolerance = 2 } = {}) {
    const report = {
      ok: true,
      reason: '',
      requestedSize: [width, height],
      actualSize: null,
      contentSize: null,
      visible: null,
      crashed: false,
      ageMs: this.toolbarCreatedAt ? Math.max(0, this.now() - this.toolbarCreatedAt) : 0,
      rebuilt: false
    }
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) {
      return { ...report, ok: false, reason: 'destroyed' }
    }
    try {
      if (typeof win.isVisible === 'function') report.visible = win.isVisible() === true
    } catch {
      report.visible = null
    }
    try {
      if (typeof win.webContents?.isCrashed === 'function') report.crashed = win.webContents.isCrashed() === true
    } catch {
      report.crashed = false
    }
    try {
      if (typeof win.getSize === 'function') {
        const size = win.getSize()
        if (Array.isArray(size) && size.length === 2 && size.every(Number.isFinite)) report.actualSize = [size[0], size[1]]
      }
    } catch {
      report.actualSize = null
    }
    // T-004 review: the requested width/height are CONTENT dimensions. On a
    // mixed-DPI transparent toolbar Windows may add a small non-client frame, so
    // getSize() can be 445x46 while the visible content is the requested 444x40.
    // Compare the content size first; a fake/stale window without it keeps the
    // old outer-size check. A real content mismatch, invisibility or renderer
    // crash still takes the existing recovery path.
    try {
      if (typeof win.getContentSize === 'function') {
        const content = win.getContentSize()
        if (Array.isArray(content) && content.length === 2 && content.every(Number.isFinite)) {
          report.contentSize = [content[0], content[1]]
        }
      }
    } catch {
      report.contentSize = null
    }
    if (report.visible === false) return { ...report, ok: false, reason: 'not-visible' }
    if (report.crashed) return { ...report, ok: false, reason: 'renderer-crashed' }
    const measuredSize = report.contentSize || report.actualSize
    // The real mixed-DPI toolbar reads contentSize 444x45 for a requested
    // 444x40: the transparent window's client area carries a 5 DIP native
    // shadow/minimum while the `.toolbar` element itself is still 40 DIP. That
    // extra transparent height is not a failed presentation (the window is
    // visible and WindowFromPoint hits both ends). Accept only this known
    // content-height extra, only on the content-size signal; width and all other
    // height differences stay under the old tolerance, and the 2026-10-07
    // width/height failure still rebuilds.
    const CONTENT_HEIGHT_ALLOWANCE = 5
    const widthOk = measuredSize && Math.abs(measuredSize[0] - width) <= tolerance
    const heightDelta = measuredSize ? measuredSize[1] - height : 0
    const heightOk = measuredSize && (
      Math.abs(heightDelta) <= tolerance ||
      (report.contentSize !== null && heightDelta >= 0 && heightDelta <= CONTENT_HEIGHT_ALLOWANCE)
    )
    if (measuredSize && (!widthOk || !heightOk)) {
      return { ...report, ok: false, reason: 'size-mismatch' }
    }
    return report
  }

  logPresentationFailure(report) {
    if (this.lastPresentationFailureLogAt !== null
      && this.now() - this.lastPresentationFailureLogAt < this.toolbarRebuildCooldownMs) return
    this.lastPresentationFailureLogAt = this.now()
    this.log('Selection toolbar presentation check failed:', report)
  }

  canRebuildToolbar() {
    if (this.lastToolbarRebuildAt === null) return true
    return this.now() - this.lastToolbarRebuildAt >= this.toolbarRebuildCooldownMs
  }

  rebuildToolbarWindow(reason) {
    this.lastToolbarRebuildAt = this.now()
    this.destroyUnavailableWindow(this.toolbarWindow, 'toolbar', reason)
    return this.createToolbarWindow()
  }

  /**
   * Drop the cached toolbar window without waiting for a crash.
   *
   * The window is reused while it is active. Events that can invalidate its
   * compositor surface (session unlock, display changes, a restarted GPU
   * process) also recycle it so
   * the next selection builds a fresh one. `lastToolbarPosition` is kept: the
   * rebuilt window still belongs at the last anchor.
   */
  recycleToolbarWindow(reason = 'recycle') {
    this.cancelPendingToolbarReview()
    const win = this.toolbarWindow
    this.toolbarReclaimer.disarm(reason)
    this.toolbarWindow = null
    this.toolbarCreatedAt = 0
    this.toolbarPresentationReport = null
    // A recycled (destroyed or replaced) window cannot be on screen any more.
    this.reportToolbarVisibility(false)
    if (!win) return false
    this.log('Selection toolbar window recycled:', reason)
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return true
    try {
      win.destroy()
    } catch (error) {
      this.log('Failed to recycle selection toolbar window:', error.message || String(error))
    }
    return true
  }

  getToolbarPresentationReport() {
    return this.toolbarPresentationReport
  }

  positionActionWindow(win, screen) {
    if (!this.lastToolbarPosition) return false
    const workArea = screen.getDisplayNearestPoint(this.lastToolbarPosition).workArea
    const [width, height] = win.getSize()
    const x = Math.round(Math.max(
      workArea.x,
      Math.min(this.lastToolbarPosition.x - width / 2, workArea.x + workArea.width - width)
    ))
    let y = this.lastToolbarPosition.y + 48
    if (y + height > workArea.y + workArea.height) y = this.lastToolbarPosition.y - height - 12
    win.setPosition(x, Math.round(Math.max(workArea.y, y)))
    return true
  }

  hideToolbar() {
    this.cancelPendingToolbarReview()
    const win = this.toolbarWindow
    const healthy = this.isWindowHealthy(win)
    // F02: typing and scrolling used to reach this method per event and hide an
    // already hidden window (one win.hide() + compositor round-trip per keystroke).
    // The host now suppresses those events, and this guard makes the main-process
    // half of the contract explicit: only a visible, healthy window gets hidden.
    const wasVisible = healthy && this.probeToolbarVisible(win)
    if (healthy) win._pendingToolbarSelection = null
    if (wasVisible) win.hide()
    this.reportToolbarVisibility(false)
    if (healthy && !this.toolbarReclaimer.isArmed()) this.toolbarReclaimer.arm()
    return wasVisible
  }

  getToolbarWindow() {
    return this.toolbarWindow
  }

  ownsToolbarWindow(win) {
    return !!win && win === this.toolbarWindow
  }

  ownsActionWindow(win) {
    return this.actionWindows.includes(win)
  }
}

module.exports = { SelectionWindowManager }
