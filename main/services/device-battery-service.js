'use strict'

const { spawn } = require('node:child_process')
const path = require('node:path')
const { createLineReader, createSnapshotDecoder, normalizeSystem } = require('./device-battery-protocol')

const EXE = 'HighlighterDeviceBattery.exe'
// The Octans cold poll enumerates HID and queries every matched vendor protocol once;
// on slow 2.4G receivers it can exceed 15s before the first ready snapshot.
const START_TIMEOUT = 30_000
const HEARTBEAT_TIMEOUT = 45_000 // The native worker polls every 15s and publishes an unchanged snapshot too.
const STOP_TIMEOUT = 2_800 // A hardware poll cannot be cancelled; the helper exits after a 2s drain window.
const REFRESH_INTERVAL = 5_000
const REFRESH_TIMEOUT = 17_000 // Includes the cooldown and the helper's bounded read round.

function resolveDeviceBatteryExecutable({ appRoot, resourcesPath, packaged }) {
  return packaged
    ? path.join(resourcesPath, 'native', 'device-battery', EXE)
    : path.join(appRoot, 'native', 'device-battery', 'bin', EXE)
}

function createDeviceBatteryService({
  getExecutable,
  getStateDirectory,
  spawnProcess = spawn,
  supported = process.platform === 'win32' && process.arch === 'x64',
  onSnapshot = () => {},
  log = () => {},
  now = () => Date.now(),
  monotonicNow = () => performance.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  startTimeoutMs = START_TIMEOUT,
  heartbeatTimeoutMs = HEARTBEAT_TIMEOUT,
  stopTimeoutMs = STOP_TIMEOUT,
  refreshTimeoutMs = REFRESH_TIMEOUT
} = {}) {
  let active = false
  let disposed = false
  let processRun = null
  let pendingRefresh = null
  let refreshId = 0
  let revision = 0
  let lastRefresh = -Infinity
  let lastStart = -Infinity
  const decode = createSnapshotDecoder()
  const empty = (status) => ({ status, system: normalizeSystem(), devices: [] })
  let snapshot = { ...empty('paused'), updatedAt: null, revision }
  // Last real reading, replayed on page re-entry so the panel never flashes empty.
  let lastReading = null

  // The native helper settles every source before it reports ready, but it lists
  // the devices it has found while its status is still 'loading'. Those snapshots
  // are real readings, not a cold start: treating them like the empty first line
  // kept the cached values (and the "updating" marker) on screen for as long as
  // the slowest source took to enumerate.
  function carriesReading(next) {
    return next.devices.length > 0 || next.system.state !== 'unavailable'
  }

  function publish(next, { updatedAt } = {}) {
    const reading = next.status === 'ready' || next.status === 'partial' || carriesReading(next)
    const at = updatedAt !== undefined ? updatedAt : reading ? now() : null
    if (reading) {
      lastReading = { system: next.system, devices: next.devices, updatedAt: at }
    }
    snapshot = { ...next, updatedAt: at, revision: ++revision }
    onSnapshot(snapshot)
  }

  // Sources report one after another, so a settling snapshot can list only part of
  // the cached devices. Keep the rows it has not listed again yet, flagged stale,
  // rather than dropping devices the page was already showing.
  function withCachedDevices(next) {
    if (!lastReading) return next
    const listed = new Set(next.devices.map((device) => device.id))
    const carried = lastReading.devices
      .filter((device) => !listed.has(device.id))
      .map((device) => ({ ...device, stale: true }))
    return carried.length ? { ...next, devices: [...next.devices, ...carried] } : next
  }

  // Republish the last real reading, flagged so the renderer can mark it cached.
  function replay(status) {
    if (!lastReading) {
      publish(empty(status))
      return
    }
    publish(
      { status, system: lastReading.system, devices: lastReading.devices, cached: true },
      { updatedAt: lastReading.updatedAt }
    )
  }

  function finishRefresh(status) {
    const request = pendingRefresh
    if (!request) return
    pendingRefresh = null
    clearTimer(request.deadline)
    clearTimer(request.dispatchTimer)
    request.resolve({ status, snapshot })
  }

  function stop(run, reason = 'cancelled') {
    if (!run || run.stopping) return
    run.stopping = reason
    clearTimer(run.watchdog)
    // An ended pipe also tells the sidecar to stop if Electron exits abruptly.
    // Drop late stdout immediately, but keep draining so the child can exit.
    run.stopTimer = setTimer(() => {
      if (processRun !== run) return
      try { run.child.kill() } catch { /* close/error might already be queued */ }
    }, stopTimeoutMs)
    try { run.child.stdin?.end('stop\n') } catch { /* bounded by stopTimer */ }
  }

  function fail(run, reason) {
    if (run && (processRun !== run || run.stopping)) return
    log('device-battery-helper', { reason })
    stop(run, 'failed')
    if (active) replay('unavailable')
    finishRefresh('unavailable')
  }

  function start() {
    if (!active || disposed || processRun) return
    if (!supported) { replay('unavailable'); return }
    lastStart = monotonicNow()
    let child
    try {
      const executable = getExecutable()
      const stateDirectory = getStateDirectory()
      if (!path.isAbsolute(executable) || !path.isAbsolute(stateDirectory)) throw new Error('battery-path-not-absolute')
      child = spawnProcess(executable, ['--watch', '--state-dir', stateDirectory], {
        cwd: path.dirname(executable),
        windowsHide: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'ignore']
      })
    } catch {
      fail(null, 'launch-failed')
      return
    }
    let resolveExit
    const exited = new Promise((resolve) => { resolveExit = resolve })
    const run = { child, exited, stopping: null, restartOnClose: false, sawResult: false, watchdog: null, stopTimer: null }
    processRun = run

    const read = createLineReader((line) => {
      if (processRun !== run || run.stopping || !active) return false
      const { refresh: receipt, ...next } = decode(line)
      if (next.status !== 'loading') {
        clearTimer(run.watchdog)
        run.sawResult = true
        run.watchdog = setTimer(() => fail(run, 'heartbeat-timeout'), heartbeatTimeoutMs)
      } else if (run.sawResult) {
        throw new Error('battery-loading-after-result')
      }
      // A cold-starting helper first reports an empty loading snapshot; keep showing
      // the cached reading instead of flashing an empty panel. As soon as it reports
      // a reading, publish that (keeping the cached devices it has not listed again
      // yet) so the page stops presenting the old values as "still updating".
      if (next.status === 'loading' && !carriesReading(next) && lastReading) replay('loading')
      else publish(next.status === 'loading' ? withCachedDevices(next) : next)
      if (receipt && pendingRefresh?.run === run && pendingRefresh.id === receipt.id) {
        finishRefresh(next.status === 'partial' ? 'partial' : receipt.status)
      }
    })
    child.stdout.on('data', (data) => {
      if (!active || processRun !== run || run.stopping) return
      try { read(data) } catch { fail(run, 'invalid-output') }
    })
    child.stdout.on('error', () => fail(run, 'output-failed'))
    child.stdin.on('error', () => fail(run, 'command-pipe-closed'))
    child.on('error', () => fail(run, 'launch-or-process-failed'))
    child.once('close', () => {
      clearTimer(run.watchdog)
      clearTimer(run.stopTimer)
      resolveExit()
      if (processRun !== run) return
      processRun = null
      if (!active || disposed) return
      if (!run.stopping) {
        fail(null, 'unexpected-exit')
        return
      }
      if (run.stopping === 'cancelled' || run.restartOnClose) start()
      dispatchRefresh()
    })
    run.watchdog = setTimer(() => fail(run, 'startup-timeout'), startTimeoutMs)
  }

  function setActive(value) {
    if (disposed || active === Boolean(value)) return
    active = Boolean(value)
    if (active) {
      replay('loading')
      if (processRun?.stopping) processRun.restartOnClose = true
      else start()
    } else {
      stop(processRun)
      replay('paused')
      finishRefresh('paused')
    }
  }

  function dispatchRefresh() {
    const request = pendingRefresh
    if (!request || request.run) return
    clearTimer(request.dispatchTimer)
    if (processRun?.stopping) return // Its close handler will retry, with the same deadline.
    const instant = monotonicNow()
    const last = processRun ? lastRefresh : Math.max(lastRefresh, lastStart)
    const wait = REFRESH_INTERVAL - (instant - last)
    if (wait > 0) {
      request.dispatchTimer = setTimer(dispatchRefresh, Math.ceil(wait))
      return
    }
    if (!processRun) {
      replay('loading')
      start()
    }
    const run = processRun
    if (!run || pendingRefresh !== request || run.stopping) return
    request.run = run
    lastRefresh = instant
    try {
      run.child.stdin.write(`refresh ${request.id}\n`)
    } catch {
      fail(run, 'command-pipe-closed')
    }
  }

  function refresh() {
    if (!active || disposed) return Promise.resolve({ status: 'paused', snapshot })
    if (!supported) return Promise.resolve({ status: 'unavailable', snapshot })
    if (pendingRefresh) return pendingRefresh.promise
    // A heartbeat or unsolicited device change must not finish a manual read.
    // Keep one request across IPC callers and defer (rather than drop) a click
    // inside the native-read cooldown.
    refreshId = refreshId === 0x7fffffff ? 1 : refreshId + 1
    let resolve
    const promise = new Promise((done) => { resolve = done })
    pendingRefresh = {
      id: refreshId, promise, resolve, run: null, dispatchTimer: null,
      deadline: setTimer(() => finishRefresh('timeout'), refreshTimeoutMs)
    }
    dispatchRefresh()
    return promise
  }

  function dispose() {
    if (disposed) return processRun?.exited || null
    setActive(false)
    disposed = true
    return processRun?.exited || null
  }

  return { setActive, refresh, dispose, getSnapshot: () => snapshot }
}

module.exports = { createDeviceBatteryService, resolveDeviceBatteryExecutable }
