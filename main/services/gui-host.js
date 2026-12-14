'use strict'

// Lifecycle for the Rust/egui host process.
//
// In native-entry mode Electron no longer creates the settings BrowserWindow:
// the Rust process draws it. Electron still owns the tray, capture, recording,
// hooks and the data root; this module only starts, wakes and stops the GUI.
//
// Rollback is deliberately boring:
//   * HIGHLIGHTER_GUI_MAIN=0 / false / off disables the native entry;
//   * settings.system.nativeGuiMain === false disables it;
//   * a missing executable falls back to the WebView main window (and logs).
//
// In packaged builds the executable is an extraResources entry at
// `resources/native/gui/HighlighterGui.exe`. A development checkout can point
// HIGHLIGHTER_GUI_EXE at a debug/release build.

const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 2500

function parseEnabledFlag(value) {
  if (value === undefined || value === null || value === '') return null
  const normalized = String(value).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on', 'native', 'gui'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off', 'electron', 'webview'].includes(normalized)) return false
  return null
}

function resolveGuiExecutable({ app, rootDirectory, env = process.env, exists = fs.existsSync }) {
  const configured = typeof env.HIGHLIGHTER_GUI_EXE === 'string' ? env.HIGHLIGHTER_GUI_EXE.trim() : ''
  const candidates = []
  if (configured) candidates.push(configured)
  if (app?.isPackaged) {
    candidates.push(path.join(process.resourcesPath, 'native', 'gui', 'HighlighterGui.exe'))
  } else if (rootDirectory) {
    candidates.push(path.join(rootDirectory, 'native', 'gui', 'bin', 'HighlighterGui.exe'))
    candidates.push(path.join(rootDirectory, 'native', 'gui', 'target', 'release', 'highlighter-gui.exe'))
    candidates.push(path.join(rootDirectory, 'native', 'gui', 'target', 'debug', 'highlighter-gui.exe'))
  }
  for (const candidate of candidates) {
    try {
      if (exists(candidate)) return candidate
    } catch (_error) {
      // Keep probing; a permission error on one candidate is not fatal.
    }
  }
  return null
}

function createGuiHost({
  app,
  rootDirectory,
  bridge,
  getSettings = () => ({}),
  getDataRoot = () => null,
  log = () => {},
  env = process.env,
  exists = fs.existsSync,
  spawnProcess = spawn,
  exePath = null
} = {}) {
  if (!app) throw new TypeError('GUI host requires the Electron app')
  if (!bridge) throw new TypeError('GUI host requires the GUI bridge')

  let child = null
  const auxiliaries = new Map()
  let lastRoute = 'home'
  let lastSpawnAt = 0
  let stopping = false
  let resolvedExecutable = exePath || null

  function executable() {
    if (resolvedExecutable) return resolvedExecutable
    resolvedExecutable = resolveGuiExecutable({ app, rootDirectory, env, exists })
    return resolvedExecutable
  }

  function settingEnabled() {
    try {
      const value = getSettings()?.system?.nativeGuiMain
      return value !== false
    } catch (_error) {
      return true
    }
  }

  function enabled() {
    const override = parseEnabledFlag(env.HIGHLIGHTER_GUI_MAIN)
    if (override === false) return false
    if (override === true) return Boolean(executable())
    if (!settingEnabled()) return false
    // Development keeps the WebView entry by default so the existing runtime
    // probes and the electron-builder debugging loop keep working. Packaged
    // builds ship the native host; developers opt in with
    // HIGHLIGHTER_GUI_MAIN=1.
    if (!app?.isPackaged) return false
    return Boolean(executable())
  }

  function running() {
    return Boolean(child && child.exitCode === null && !child.killed)
  }

  function spawnArguments(route) {
    const args = ['--route', route || 'home', '--hide-on-close', '--bridge', bridge.locatorPath]
    const dataRoot = getDataRoot()
    if (typeof dataRoot === 'string' && dataRoot) args.push('--data-root', dataRoot)
    args.push('--parent-pid', String(process.pid))
    return args
  }

  function ensureChild(route) {
    if (running()) return true
    const target = executable()
    if (!target) return false
    const args = spawnArguments(route)
    const now = Date.now()
    // A crashed GUI must not be respawned in a tight loop on every tray click.
    if (now - lastSpawnAt < 1500) return false
    lastSpawnAt = now
    try {
      child = spawnProcess(target, args, {
        cwd: path.dirname(target),
        env: { ...process.env, HIGHLIGHTER_GUI_HOST: '1' },
        stdio: 'ignore',
        windowsHide: false
      })
    } catch (error) {
      log('GUI host: spawn failed:', error?.message || String(error))
      child = null
      return false
    }
    child.once('exit', (code, signal) => {
      log('GUI host: exited', { code, signal })
      child = null
      if (stopping) return
      // The native window can also exit because the user chose Quit from the
      // bridge. The tray keeps Electron alive; the next open spawns again.
    })
    child.once('error', (error) => {
      log('GUI host: process error:', error?.message || String(error))
    })
    child.unref?.()
    log('GUI host: started', { target, route, pid: child.pid || null })
    return true
  }

  async function open(route = 'home') {
    if (!enabled()) return { ok: false, code: 'disabled' }
    lastRoute = route || 'home'
    try {
      await bridge.start()
    } catch (error) {
      log('GUI host: bridge unavailable:', error?.message || String(error))
      return { ok: false, code: 'bridge-unavailable' }
    }
    if (!ensureChild(lastRoute)) return { ok: false, code: 'spawn-failed' }
    // If the process was already running, wake the existing viewport and ask it
    // to navigate. The event is queued by the bridge, so it survives a slow GUI.
    bridge.broadcast('window.open', { route: lastRoute, kind: 'main' })
    return { ok: true, pid: child?.pid || null }
  }

  // `key` gives a kind more than one live window (pins are up to 20 separate
  // processes). Without it the kind itself is the key, which is what every
  // single-window auxiliary has always used.
  function windowKey(kind, key) {
    const targetKind = String(kind || '').trim()
    if (key === undefined || key === null || key === '') return targetKind
    return `${targetKind}:${String(key)}`
  }

  function openWindow(kind, payload = null, options = {}) {
    if (!enabled()) return { ok: false, code: 'disabled' }
    const targetKind = String(kind || '').trim()
    if (!targetKind) return { ok: false, code: 'invalid-kind' }
    const key = windowKey(targetKind, options?.key)
    const existing = auxiliaries.get(key)
    if (existing && existing.exitCode === null) return { ok: true, reused: true }
    const target = executable()
    if (!target) return { ok: false, code: 'spawn-failed' }
    const args = ['--window', targetKind, '--bridge', bridge.locatorPath, '--parent-pid', String(process.pid)]
    let payloadPath = null
    if (payload && typeof payload === 'object') {
      try {
        const directory = path.join(app.getPath('temp'), 'highlighter-gui-payloads')
        fs.mkdirSync(directory, { recursive: true })
        payloadPath = path.join(directory, `${targetKind}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`)
        fs.writeFileSync(payloadPath, JSON.stringify(payload), 'utf8')
        args.push('--payload', payloadPath)
      } catch (error) {
        log('GUI host: payload write failed:', error?.message || String(error))
        payloadPath = null
      }
    }
    const dataRoot = getDataRoot()
    if (typeof dataRoot === 'string' && dataRoot) args.push('--data-root', dataRoot)
    let aux
    try {
      aux = spawnProcess(target, args, {
        cwd: path.dirname(target),
        env: { ...process.env, HIGHLIGHTER_GUI_HOST: '1' },
        stdio: 'ignore',
        windowsHide: false
      })
    } catch (error) {
      log('GUI host: auxiliary spawn failed:', error?.message || String(error))
      return { ok: false, code: 'spawn-failed' }
    }
    auxiliaries.set(key, aux)
    aux.once('exit', () => {
      if (auxiliaries.get(key) === aux) auxiliaries.delete(key)
      if (payloadPath) {
        try { fs.rmSync(payloadPath, { force: true }) } catch (_error) {}
      }
      if (typeof options?.onExit === 'function') {
        try { options.onExit({ code: null, signal: null }) } catch (error) { log('GUI host: onExit failed:', error?.message || String(error)) }
      }
    })
    aux.once('error', (error) => {
      log('GUI host: auxiliary process error:', error?.message || String(error))
    })
    aux.unref?.()
    return { ok: true, pid: aux.pid || null, key }
  }

  function closeWindow(kind, key = null) {
    const resolved = key === null || key === undefined || key === ''
      ? String(kind || '')
      : windowKey(kind, key)
    const aux = auxiliaries.get(resolved)
    if (!aux) return { ok: false, code: 'not-running' }
    try { aux.kill() } catch (_error) {}
    auxiliaries.delete(resolved)
    return { ok: true }
  }

  function isWindowRunning(kind, key = null) {
    const resolved = key === null || key === undefined || key === ''
      ? String(kind || '')
      : windowKey(kind, key)
    const aux = auxiliaries.get(resolved)
    return Boolean(aux && aux.exitCode === null && !aux.killed)
  }

  function focus(route = null) {
    if (!running()) return { ok: false, code: 'not-running' }
    bridge.broadcast('window.focus', route ? { route } : {})
    return { ok: true }
  }

  function toggle() {
    if (!enabled() || !running()) return false
    bridge.broadcast('window.toggle', {})
    return true
  }

  function hide() {
    if (!running()) return { ok: false, code: 'not-running' }
    bridge.broadcast('window.hide', {})
    return { ok: true }
  }

  async function shutdown(timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS) {
    stopping = true
    if (!running()) return { ok: true, wasRunning: false }
    bridge.broadcast('window.quit', {})
    const target = child
    await new Promise((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve()
      }
      const timer = setTimeout(() => {
        try { target?.kill() } catch (_error) {}
        finish()
      }, Math.max(250, timeoutMs))
      timer.unref?.()
      target?.once?.('exit', () => {
        clearTimeout(timer)
        finish()
      })
      // A process that has already exited before the listener was attached.
      if (!running()) {
        clearTimeout(timer)
        finish()
      }
    })
    child = null
    stopping = false
    return { ok: true, wasRunning: true }
  }

  function destroy() {
    stopping = true
    for (const aux of auxiliaries.values()) {
      try { aux.kill() } catch (_error) {}
    }
    auxiliaries.clear()
    if (!running()) return { ok: true, wasRunning: false }
    try { child.kill() } catch (_error) {}
    child = null
    return { ok: true, wasRunning: true }
  }

  return {
    enabled,
    running,
    open,
    openWindow,
    closeWindow,
    isWindowRunning,
    focus,
    toggle,
    hide,
    shutdown,
    destroy,
    get lastRoute() { return lastRoute },
    get executablePath() { return executable() },
    get pid() { return child?.pid || null }
  }
}

module.exports = {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  createGuiHost,
  parseEnabledFlag,
  resolveGuiExecutable
}
