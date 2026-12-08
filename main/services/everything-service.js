const fs = require('fs')
const path = require('path')
const { execFile, spawn } = require('child_process')
const { StringDecoder } = require('node:string_decoder')

// P0-1-T6: `status.message` is rendered by the local-search window
// (search/search.js), so it is UI copy and resolves through the shared runtime.
// Everything passes through a `new Error(...)` instead (sidecar missing / failed
// to start / query failed) is diagnostic text: plan §10.5-5 keeps log and
// diagnostic strings verbatim, and decision D6 keeps every main-process `throw`
// out of this release, so those messages stay exactly as they were.
//
// P0-1-T7 (status hot-switch): every status that carries UI copy now also
// carries the key it was resolved from (`messageKey`). `message` stays exactly
// as before — it is the sentence in the main-process language at publish time,
// which is stale the moment the user switches language. The search window keeps
// the last payload and re-resolves `messageKey` through its own `t()`, so the
// key is what makes the language switch visible without another round trip.
const { t } = require('./i18n-bootstrap')

const SIDECAR_START_TIMEOUT_MS = 15000
const READY_TIMEOUT_MS = 30000
const QUERY_TIMEOUT_MS = 8000
const STATUS_TIMEOUT_MS = 5000
const READY_CACHE_MS = 2000
const STATUS_REFRESH_MIN_INTERVAL_MS = 5000
const DEFAULT_CACHE_LIMIT = 24
const DEFAULT_IDLE_TIMEOUT_MS = 120000
// F04: a process-path round trip is a single sub-millisecond QueryFullProcessImageNameW
// inside the sidecar; the timeout only guards against a wedged sidecar.
const PROCESS_PROBE_TIMEOUT_MS = 2000
const SORT_MODES = new Set([
  'modified-desc', 'modified-asc',
  'name-asc', 'name-desc',
  'path-asc', 'path-desc',
  'size-asc', 'size-desc'
])
const EVERYTHING_DOWNLOAD_URL = 'https://www.voidtools.com/zh-cn/downloads/'

function clampInteger(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

// P2-03: the one readiness predicate every JS entry point shares. The Rust status
// protocol reports whether *this round's* query probe answered (`queryAnswered`);
// the display snapshot can keep `dbLoaded: true` for a live instance whose query
// channel went silent, so `running && dbLoaded` is not enough. A snapshot that
// lacks the field (an older sidecar) fails closed — the sidecar ships with the app.
function snapshotIsReady(snapshot) {
  return snapshot?.running === true && snapshot?.dbLoaded === true && snapshot?.queryAnswered === true
}

class EverythingService {
  constructor(options = {}) {
    this.sidecarPath = options.sidecarPath
    if (!this.sidecarPath) throw new Error('Everything 组件路径不能为空')
    this.bundledEverythingPath = options.bundledEverythingPath || ''
    this.runtimeEverythingDir = options.runtimeEverythingDir || ''
    this.log = options.log || (() => {})
    this.onStatusChange = typeof options.onStatusChange === 'function' ? options.onStatusChange : null
    this.getUseBundledEverything = options.getUseBundledEverything || (() => true)
    this.processProbe = options.processProbe || ((pid) => this.probeProcessImagePath(pid))
    this.runCommand = options.runCommand || ((file, args) => new Promise((resolve, reject) => {
      execFile(file, args, { windowsHide: true }, (error) => (error ? reject(error) : resolve()))
    }))
    this.spawn = options.spawn || spawn
    // E2E-only: replaces the whole sidecar round-trip with a deterministic
    // result producer so renderer specs do not depend on a host index.
    this.e2eQuery = typeof options.e2eQuery === 'function' ? options.e2eQuery : null
    this.process = null
    this.startPromise = null
    this.ensureReadyPromise = null
    this.refreshPromise = null
    this.lastStatusProbeAt = 0
    this.ready = false
    this.stopping = false
    this.stdoutBuffer = ''
    this.stdoutDecoder = new StringDecoder('utf8')
    this.pending = new Map()
    this.inFlight = new Map()
    this.resultCache = new Map()
    this.cacheLimit = DEFAULT_CACHE_LIMIT
    this.idleTimeoutMs = Number.isFinite(Number(options.idleTimeoutMs)) ? Number(options.idleTimeoutMs) : DEFAULT_IDLE_TIMEOUT_MS
    this.idleTimer = null
    this.managedEverything = null
    this.status = {
      phase: 'idle',
      message: '',
      messageKey: '',
      running: false,
      dbLoaded: false,
      queryAnswered: false,
      version: null,
      managedByHighlighter: false,
      available: fs.existsSync(this.sidecarPath)
    }
  }

  getStatus() {
    if (this.e2eQuery) return this.getFakeStatus()
    return { ...this.status, available: fs.existsSync(this.sidecarPath) }
  }

  // The fake query path never starts the sidecar, so readiness and status must
  // be answered locally or the search window would wait on a process that is
  // deliberately absent.
  getFakeStatus() {
    return {
      phase: 'ready',
      message: t('main.everything.ready'),
      messageKey: 'main.everything.ready',
      running: true,
      dbLoaded: true,
      queryAnswered: true,
      version: 'e2e',
      probeTotal: 1,
      managedByHighlighter: false,
      available: true
    }
  }

  // Passive status reads never probe, so surfaces like the settings page would
  // otherwise show a stale `running:false` until a search window opens. Probe
  // on demand here — lightweight status only, never spawning the bundled
  // Everything (that stays a search-window behavior).
  //
  // P2-5: only the 5 s throttle may reuse the last published snapshot. A live
  // bridge sidecar is NOT a fresh sample: the Everything instance behind it can
  // go query-silent (or recover) without the sidecar process exiting, so a
  // refresh past the interval must ask the sidecar again. Treating
  // `sidecarActive` as sufficient used to pin `ready/queryAnswered:true` (or a
  // stale `waiting`) until some unrelated entry point happened to re-probe.
  async refreshStatus() {
    if (this.e2eQuery) return this.getFakeStatus()
    if (this.refreshPromise) return this.refreshPromise
    const probedRecently = Date.now() - (this.lastStatusProbeAt || 0) < STATUS_REFRESH_MIN_INTERVAL_MS
    if (probedRecently) return this.getStatus()
    this.refreshPromise = (async () => {
      try {
        // Reuse the live sidecar when there is one; a cold caller still starts
        // the JSON-lines bridge (never the bundled Everything.exe).
        await this.ensureStarted()
        const snapshot = await this.request({ action: 'status' }, STATUS_TIMEOUT_MS)
        this.lastStatusProbeAt = Date.now()
        const running = !!snapshot?.running
        // P2-03: the shared readiness predicate. An index-loaded but query-silent
        // instance keeps `running && dbLoaded` yet must stay in "waiting" (and never
        // seed the ready cache) until a round answers on the query channel.
        const ready = snapshotIsReady(snapshot)
        this.applySidecarStatus(snapshot, {
          managedByHighlighter: !!this.managedEverything,
          phase: ready ? 'ready' : (running ? 'waiting' : 'idle'),
          message: ready ? t('main.everything.ready') : (running ? t('main.everything.index-pending') : ''),
          messageKey: ready ? 'main.everything.ready' : (running ? 'main.everything.index-pending' : '')
        })
        this.scheduleIdleStop()
      } catch (error) {
        this.log('Everything status refresh failed:', error.message)
      }
      return this.getStatus()
    })().finally(() => {
      this.refreshPromise = null
    })
    return this.refreshPromise
  }

  setStatus(patch) {
    this.status = { ...this.status, ...patch, available: fs.existsSync(this.sidecarPath) }
    if (this.onStatusChange) {
      try { this.onStatusChange(this.getStatus()) } catch (error) {
        this.log('Everything status listener failed:', error.message)
      }
    }
    return this.status
  }

  clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  scheduleIdleStop() {
    this.clearIdleTimer()
    if (this.idleTimeoutMs <= 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.pending.size === 0 && this.inFlight.size === 0) this.stopSidecar()
    }, this.idleTimeoutMs)
    this.idleTimer.unref?.()
  }

  async ensureStarted() {
    this.clearIdleTimer()
    if (this.process && !this.process.killed && this.ready) return
    if (this.startPromise) return this.startPromise
    this.startPromise = this.start()
    try {
      await this.startPromise
    } finally {
      this.startPromise = null
    }
  }

  start() {
    if (!fs.existsSync(this.sidecarPath)) {
      return Promise.reject(new Error(`Everything 组件不存在：${this.sidecarPath}`))
    }
    this.stopping = false
    this.ready = false
    this.stdoutBuffer = ''
    // A fresh stream needs a fresh decoder: bytes still buffered from the
    // previous sidecar must never leak into the new one's first line.
    this.stdoutDecoder = new StringDecoder('utf8')
    return new Promise((resolve, reject) => {
      const child = this.spawn(this.sidecarPath, [], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      })
      this.process = child
      let settled = false
      const startupTimer = setTimeout(() => {
        if (settled) return
        settled = true
        child.kill()
        reject(new Error('Everything 组件启动超时'))
      }, SIDECAR_START_TIMEOUT_MS)

      const failStart = (error) => {
        if (settled) return
        settled = true
        clearTimeout(startupTimer)
        reject(error)
      }

      child.stdout.on('data', (chunk) => {
        this.handleStdout(chunk, (message) => {
          if (message.type !== 'ready' || settled) return
          settled = true
          clearTimeout(startupTimer)
          this.ready = true
          this.log('Everything sidecar ready')
          resolve()
        })
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        const message = chunk.trim()
        if (message) this.log('Everything sidecar:', message)
      })
      child.on('error', (error) => {
        failStart(new Error(`无法启动 Everything 组件：${error.message}`))
        this.handleExit(child, error)
      })
      child.on('exit', (code) => {
        const error = new Error(this.stopping ? 'Everything 组件已停止' : `Everything 组件异常退出（${code ?? 'unknown'}）`)
        failStart(error)
        this.handleExit(child, error)
      })
    })
  }

  handleStdout(chunk, onMessage) {
    // Pipe chunks arrive as raw Buffers and a 3-byte UTF-8 Chinese character
    // can straddle the boundary between two of them. Decoding each chunk on its
    // own (chunk.toString('utf8')) emits U+FFFD for both halves, which still
    // parses as JSON and silently corrupts 600 Chinese paths. One StringDecoder
    // per stream keeps the unfinished bytes until the next chunk completes
    // them. String chunks (when an encoding is already set upstream) pass
    // through unchanged.
    this.stdoutBuffer += typeof chunk === 'string' ? chunk : this.stdoutDecoder.write(chunk)
    let newline = this.stdoutBuffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim()
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1)
      if (line) {
        try {
          const message = JSON.parse(line)
          onMessage(message)
          if (message.id !== undefined && message.id !== null) {
            const pending = this.pending.get(message.id)
            if (pending) {
              this.pending.delete(message.id)
              clearTimeout(pending.timer)
              if (message.ok) pending.resolve(message.result)
              else {
                const error = new Error(message.error?.message || 'Everything 查询失败')
                error.code = message.error?.code || 'internal'
                pending.reject(error)
              }
            }
          }
        } catch (error) {
          this.log('Invalid Everything response:', error.message)
        }
      }
      newline = this.stdoutBuffer.indexOf('\n')
    }
  }

  handleExit(child, error) {
    if (this.process !== child) return
    this.process = null
    this.ready = false
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    this.clearIdleTimer()
  }

  request(payload, timeoutMs = QUERY_TIMEOUT_MS) {
    if (!this.process || this.process.killed || !this.ready) {
      return Promise.reject(new Error('Everything 组件尚未就绪'))
    }
    const id = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        const error = new Error('Everything 请求超时')
        error.code = 'timeout'
        reject(error)
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.process.stdin.write(`${JSON.stringify({ id, ...payload })}\n`, (error) => {
        if (!error) return
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      })
    })
  }

  applySidecarStatus(status, patch = {}) {
    return this.setStatus({
      running: !!status?.running,
      dbLoaded: !!status?.dbLoaded,
      // P2-03: copy this round's query-channel answer into the published status.
      // Unknown/missing means "not answered" so readiness can never be inferred
      // from a display snapshot alone.
      queryAnswered: status?.queryAnswered === true,
      version: status?.version ?? null,
      ...patch
    })
  }

  async waitReady(timeoutMs = READY_TIMEOUT_MS) {
    const result = await this.request({ action: 'wait-ready', timeoutMs }, timeoutMs + 10000)
    this.applySidecarStatus(result?.status, { managedByHighlighter: !!this.managedEverything })
    // P2-03: accept the sidecar's ready flag only together with the shared JS
    // predicate, so a sidecar that predates `queryAnswered` fails closed instead of
    // reporting ready from `dbLoaded` alone.
    return result?.ready === true && snapshotIsReady(this.status)
  }

  async spawnBundledEverything() {
    if (!this.bundledEverythingPath || !fs.existsSync(this.bundledEverythingPath)) {
      throw new Error('内置 Everything 不存在')
    }
    const targetDir = this.runtimeEverythingDir || path.dirname(this.bundledEverythingPath)
    fs.mkdirSync(targetDir, { recursive: true })
    const targetExe = path.join(targetDir, 'Everything.exe')
    const targetIni = path.join(targetDir, 'Everything.ini')
    const sourceDir = path.dirname(this.bundledEverythingPath)
    if (!fs.existsSync(targetExe)) fs.copyFileSync(this.bundledEverythingPath, targetExe)
    const sourceIni = path.join(sourceDir, 'Everything.ini')
    if (!fs.existsSync(targetIni) && fs.existsSync(sourceIni)) fs.copyFileSync(sourceIni, targetIni)
    const child = this.spawn(targetExe, ['-startup', '-config', targetIni], {
      cwd: targetDir,
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    })
    child.once('exit', () => {
      if (this.managedEverything?.pid === child.pid) this.managedEverything = null
    })
    child.unref()
    this.managedEverything = { pid: child.pid, exePath: targetExe }
    this.log('Started bundled Everything:', targetExe, 'pid', child.pid)
    this.setStatus({ managedByHighlighter: true })
    return child.pid
  }

  async ensureReady(options = {}) {
    if (this.e2eQuery) return this.getFakeStatus()
    if (this.ensureReadyPromise) return this.ensureReadyPromise
    this.ensureReadyPromise = this.ensureReadyInternal(options).finally(() => {
      this.ensureReadyPromise = null
    })
    return this.ensureReadyPromise
  }

  async ensureReadyInternal(options = {}) {
    const timeoutMs = clampInteger(options.timeoutMs, 3000, 120000, READY_TIMEOUT_MS)
    // P2-03: the 2 s ready cache is only a shortcut for a state the shared predicate
    // already blessed; re-check it so a stale phase cannot bypass the round answer.
    if (this.status.phase === 'ready' && snapshotIsReady(this.status) && Date.now() - (this.lastReadyAt || 0) < READY_CACHE_MS) {
      return this.getStatus()
    }
    await this.ensureStarted()
    this.setStatus({
      phase: 'checking',
      message: t('main.everything.checking'),
      messageKey: 'main.everything.checking'
    })
    const snapshot = await this.request({ action: 'status' }, STATUS_TIMEOUT_MS).catch((error) => {
      this.log('Everything status check failed:', error.message)
      return null
    })
    if (!snapshot) {
      this.setStatus({
        phase: 'error',
        message: t('main.everything.unavailable'),
        messageKey: 'main.everything.unavailable'
      })
      throw new Error('Everything 组件不可用')
    }
    this.applySidecarStatus(snapshot, { managedByHighlighter: !!this.managedEverything })

    if (snapshot.running && !snapshot.dbLoaded && snapshot.ipcAvailable === false) {
      // The IPC window class matched but both probe channels stayed silent —
      // typically an integrity-level mismatch. Fail fast instead of waiting
      // 30s or shadowing the user's instance with the bundled copy.
      const message = '检测到 Everything，但无法与之通信（可能正在加载索引或权限不一致），请尝试以相同权限运行 Highlighter 与 Everything'
      this.setStatus({
        phase: 'error',
        message: t('main.everything.ipc-mismatch'),
        messageKey: 'main.everything.ipc-mismatch'
      })
      throw new Error(message)
    }

    // P2-03: the same shared predicate as refreshStatus. A query-silent but
    // index-loaded instance keeps `running:true, dbLoaded:true` in the display
    // snapshot but is not ready: it must land in "waiting" (never set `lastReadyAt`)
    // and fall through to wait-ready, whose Rust predicate re-selects an instance
    // that answers the query channel. An answering instance with an empty index is
    // ready (`probeTotal: 0` is not a blocker).
    if (snapshotIsReady(snapshot)) {
      this.lastReadyAt = Date.now()
      this.setStatus({ phase: 'ready', message: t('main.everything.ready'), messageKey: 'main.everything.ready' })
      return this.getStatus()
    }

    if (snapshot.running) {
      this.setStatus({ phase: 'waiting', message: t('main.everything.waiting'), messageKey: 'main.everything.waiting' })
    } else if (this.getUseBundledEverything()) {
      this.setStatus({ phase: 'starting', message: t('main.everything.starting'), messageKey: 'main.everything.starting' })
      await this.spawnBundledEverything()
    } else {
      const message = '未检测到 Everything，请安装并启动 Everything 后重试'
      this.setStatus({
        phase: 'error',
        message: t('main.everything.not-installed'),
        messageKey: 'main.everything.not-installed',
        downloadUrl: EVERYTHING_DOWNLOAD_URL
      })
      throw new Error(message)
    }

    const ready = await this.waitReady(timeoutMs).catch((error) => {
      this.log('Everything wait-ready failed:', error.message)
      return false
    })
    if (ready) {
      this.lastReadyAt = Date.now()
      this.setStatus({ phase: 'ready', message: t('main.everything.ready'), messageKey: 'main.everything.ready' })
      return this.getStatus()
    }
    const message = snapshot.running
      ? 'Everything 初始化超时，索引尚未就绪'
      : 'Everything 初始化超时，请确认 Everything 可正常启动（NTFS 索引需要管理员权限或 Everything 服务）'
    this.setStatus({
      phase: 'error',
      message: snapshot.running ? t('main.everything.timeout-index') : t('main.everything.timeout-start'),
      messageKey: snapshot.running ? 'main.everything.timeout-index' : 'main.everything.timeout-start'
    })
    throw new Error(message)
  }

  async query(params) {
    const normalized = {
      search: String(params?.search ?? ''),
      maxResults: clampInteger(params?.maxResults, 1, 2000, 600),
      sortMode: SORT_MODES.has(params?.sortMode) ? params.sortMode : 'modified-desc',
      matchPath: !!params?.matchPath
    }
    if (this.e2eQuery) return this.e2eQuery(normalized)
    const cacheKey = JSON.stringify(normalized)
    const cached = this.resultCache.get(cacheKey)
    if (cached) {
      this.resultCache.delete(cacheKey)
      this.resultCache.set(cacheKey, cached)
      this.scheduleIdleStop()
      return { ...cached, cached: true }
    }
    const existing = this.inFlight.get(cacheKey)
    if (existing) return existing

    await this.ensureReady()
    // P2-03: ensureReady() only resolves after the shared predicate holds, but
    // re-assert it here so no future shortcut (including the ready cache) can send a
    // query to an instance whose query channel stayed silent this round.
    if (!snapshotIsReady(this.status)) {
      throw new Error('Everything 组件尚未就绪')
    }
    // Another caller may have created the identical request while this one
    // waited for readiness — coalesce onto it instead of duplicating work.
    const coalesced = this.inFlight.get(cacheKey)
    if (coalesced) return coalesced
    const task = this.request({ action: 'query', ...normalized }, QUERY_TIMEOUT_MS).then((result) => {
      this.resultCache.set(cacheKey, result)
      while (this.resultCache.size > this.cacheLimit) {
        this.resultCache.delete(this.resultCache.keys().next().value)
      }
      return result
    }).catch((error) => {
      if (error.code === 'not-running' || error.code === 'send-failed') {
        // Everything may have exited after the readiness check; force a
        // re-check on the next query.
        this.lastReadyAt = 0
        this.setStatus({
          phase: 'checking',
          message: t('main.everything.rechecking'),
          messageKey: 'main.everything.rechecking'
        })
      }
      throw error
    }).finally(() => {
      this.inFlight.delete(cacheKey)
      this.scheduleIdleStop()
    })
    this.inFlight.set(cacheKey, task)
    return task
  }

  async stopManagedEverything() {
    const managed = this.managedEverything
    this.managedEverything = null
    if (!managed || !managed.pid) return false
    try {
      const imagePath = await this.processProbe(managed.pid)
      if (!imagePath || path.resolve(String(imagePath).toLowerCase()) !== path.resolve(managed.exePath.toLowerCase())) {
        this.log('Skip killing Everything: image path mismatch', imagePath)
        return false
      }
      await this.runCommand('taskkill', ['/PID', String(managed.pid), '/T', '/F'])
      this.log('Stopped bundled Everything pid', managed.pid)
      return true
    } catch (error) {
      this.log('Failed to stop bundled Everything:', error.message)
      return false
    }
  }

  // F04: the 120 s idle reclaim stops only the JSON-lines sidecar. The bundled
  // Everything.exe keeps running with its warm index — killing it forced the next
  // search to cold-start Everything and rescan the disk (seconds).
  //
  // Routed through `stop()` on purpose: that was the pre-F04 idle entry point and
  // callers (including the existing service tests and main.js) still replace or
  // invoke it. No arguments means the full dispose on application quit.
  stopSidecar() {
    return this.stop({ sidecarOnly: true })
  }

  stop(options = {}) {
    if (options && options.sidecarOnly) return this.shutdownSidecar()
    return this.dispose()
  }

  // Stops the sidecar process and rejects whatever it still owed; never touches
  // the managed Everything.exe, so the index stays warm across idle periods.
  shutdownSidecar() {
    this.clearIdleTimer()
    this.stopping = true
    if (this.process && !this.process.killed) {
      try { this.process.stdin.write(`${JSON.stringify({ id: 'shutdown', action: 'shutdown' })}\n`) } catch {}
      const child = this.process
      setTimeout(() => { if (!child.killed) child.kill() }, 1000).unref()
    }
    this.process = null
    this.ready = false
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Everything 组件已停止'))
    }
    this.pending.clear()
    this.inFlight.clear()
    // The sidecar is going away, so nothing in `resultCache` can be answered
    // without starting it again: keeping up to 24 query results (and every row
    // they hold) would pin that memory for an idle feature. The managed
    // Everything.exe index stays warm, so the next query is still fast.
    this.resultCache.clear()
    // Idle reclaim keeps the managed Everything.exe alive, so keep reporting the
    // ownership it still has; the next status probe re-confirms the rest.
    this.setStatus({
      phase: 'idle',
      message: '',
      messageKey: '',
      running: false,
      dbLoaded: false,
      queryAnswered: false,
      managedByHighlighter: !!this.managedEverything
    })
  }

  // F04: application quit path. The managed Everything.exe is verified through
  // the sidecar's process-path action while the sidecar is still alive (the
  // PowerShell/WMI probe is gone), then the sidecar itself is stopped.
  async dispose() {
    this.clearIdleTimer()
    // The idle timer may already have reclaimed the sidecar, and a quit after a
    // long idle period still has to verify — and kill — the managed Everything
    // process. Start the sidecar again for that one probe only.
    if (this.managedEverything && !(this.process && !this.process.killed && this.ready)) {
      try {
        await this.ensureStarted()
      } catch (error) {
        this.log('Everything sidecar restart for shutdown failed:', error.message)
      }
    }
    this.stopping = true
    // `stopManagedEverything` writes its process-path request synchronously, so
    // the observable teardown below can happen without awaiting the IPC.
    const managedStop = this.stopManagedEverything()
    this.ready = false
    this.setStatus({
      phase: 'idle',
      message: '',
      messageKey: '',
      running: false,
      dbLoaded: false,
      queryAnswered: false,
      managedByHighlighter: false
    })
    const stoppedManaged = await managedStop
    this.shutdownSidecar()
    return stoppedManaged
  }

  // F04: process image paths are resolved by the Rust sidecar through
  // QueryFullProcessImageNameW (<1 ms) instead of cold-starting PowerShell + WMI
  // (hundreds of milliseconds to seconds). Any failure yields '' — the caller
  // then refuses to kill a pid it cannot verify rather than guessing from a
  // possibly reused pid.
  async probeProcessImagePath(pid) {
    const processId = Number(pid)
    if (!Number.isInteger(processId) || processId <= 0 || processId > 0xffffffff) return ''
    try {
      const result = await this.request({ action: 'process-path', pid: processId }, PROCESS_PROBE_TIMEOUT_MS)
      return typeof result?.path === 'string' ? result.path : ''
    } catch (error) {
      this.log('Process probe failed:', error.message)
      return ''
    }
  }
}

module.exports = {
  EverythingService,
  snapshotIsReady,
  SORT_MODES,
  EVERYTHING_DOWNLOAD_URL
}
