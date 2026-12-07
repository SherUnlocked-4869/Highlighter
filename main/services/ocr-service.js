const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const { addAbortListener } = require('node:events')
const { StringDecoder } = require('node:string_decoder')

const MODEL_FILES = [
  'ch_PP-OCRv4_det_mobile.onnx',
  'ch_ppocr_mobile_v2.0_cls_mobile.onnx',
  'ch_PP-OCRv4_rec_mobile.onnx'
]
const MODEL_READ_CHUNK_BYTES = 256 * 1024
const SIDECAR_SHUTDOWN_GRACE_MS = 1000
const SIDECAR_EXIT_CONFIRM_MS = 250
const ARENA_RECLAIM_PROTOCOL = 'cpu-arena-reclaim-v1'
const ARENA_RECLAIM_DELAY_MS = 200
const ARENA_RECLAIM_TIMEOUT_MS = 250

function fileIdentity(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
}

function modelFileChanged(filePath) {
  return Object.assign(new Error(`校验期间 OCR 模型文件已更改，请重试：${path.basename(filePath)}`), {
    code: 'OCR_MODEL_CHANGED'
  })
}

function stoppedError() {
  return Object.assign(new Error('OCR 引擎已停止'), { code: 'OCR_STOPPED' })
}

async function waitWithAbort(task, signal) {
  let listener
  const cancelled = new Promise((_resolve, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason))
  })
  try {
    return await Promise.race([task, cancelled])
  } finally {
    listener[Symbol.dispose]()
  }
}

async function readFileStat(filePath, signal) {
  signal?.throwIfAborted()
  try {
    const stat = await fs.promises.stat(filePath)
    signal?.throwIfAborted()
    return stat
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
}

async function hashModelFile(filePath, stat, buffer, signal) {
  const identity = fileIdentity(stat)
  const file = await fs.promises.open(filePath, 'r').catch((error) => {
    if (error.code === 'ENOENT') throw modelFileChanged(filePath)
    throw error
  })
  try {
    signal?.throwIfAborted()
    if (fileIdentity(await file.stat()) !== identity) throw modelFileChanged(filePath)
    const hash = crypto.createHash('sha256')
    let offset = 0
    while (offset < stat.size) {
      signal?.throwIfAborted()
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, stat.size - offset), offset)
      signal?.throwIfAborted()
      if (bytesRead === 0) throw modelFileChanged(filePath)
      hash.update(buffer.subarray(0, bytesRead))
      offset += bytesRead
    }
    if (fileIdentity(await file.stat()) !== identity) throw modelFileChanged(filePath)
    return hash.digest('hex')
  } finally {
    await file.close()
  }
}

// DEV-06: optional stdin binary image frames. The legacy newline JSON protocol
// that writes a temporary PNG and sends `imagePath` stays fully supported: it is
// the fallback whenever the sidecar does not advertise this token in its ready
// line. Wire layout (little endian, mirrors native/ocr/src/main.rs):
//   magic "HLOC" | version u8 | kind u8 | reserved u16 | headerLen u32 | bodyLen u32
//   header: UTF-8 JSON object {id, action, ...options}
//   body: exactly bodyLen encoded PNG bytes
const FRAME_MAGIC = Buffer.from('HLOC', 'ascii')
const FRAME_VERSION = 1
const FRAME_KIND_RECOGNIZE = 1
const FRAME_FIXED_BYTES = 16
const FRAME_HEADER_LIMIT = 8 * 1024
const FRAME_BODY_LIMIT = 64 * 1024 * 1024
const IMAGE_TRANSFER_FRAME = 'stdin-frame-v1'
const IMAGE_FRAME = Object.freeze({
  magic: 'HLOC',
  version: FRAME_VERSION,
  kind: FRAME_KIND_RECOGNIZE,
  fixedBytes: FRAME_FIXED_BYTES,
  headerLimit: FRAME_HEADER_LIMIT,
  bodyLimit: FRAME_BODY_LIMIT,
  imageTransfer: IMAGE_TRANSFER_FRAME
})

// Serializes one request header and its exact image bytes into a single Buffer.
// Writing it as one unit is what keeps concurrent recognitions from interleaving
// a header into the middle of another request's body.
function encodeImageFrame(payload, imageBuffer) {
  if (!Buffer.isBuffer(imageBuffer)) throw new TypeError('OCR image frame body must be a Buffer')
  if (imageBuffer.length === 0) throw new Error('OCR image frame body is empty')
  if (imageBuffer.length > FRAME_BODY_LIMIT) throw new Error(`OCR image frame body exceeds ${FRAME_BODY_LIMIT} bytes`)
  const header = Buffer.from(JSON.stringify(payload), 'utf8')
  if (header.length === 0 || header.length > FRAME_HEADER_LIMIT) {
    throw new Error(`OCR image frame header exceeds ${FRAME_HEADER_LIMIT} bytes`)
  }
  const frame = Buffer.allocUnsafe(FRAME_FIXED_BYTES + header.length + imageBuffer.length)
  FRAME_MAGIC.copy(frame, 0)
  frame.writeUInt8(FRAME_VERSION, 4)
  frame.writeUInt8(FRAME_KIND_RECOGNIZE, 5)
  frame.writeUInt16LE(0, 6)
  frame.writeUInt32LE(header.length, 8)
  frame.writeUInt32LE(imageBuffer.length, 12)
  header.copy(frame, FRAME_FIXED_BYTES)
  imageBuffer.copy(frame, FRAME_FIXED_BYTES + header.length)
  return frame
}

class OcrService {
  constructor(options = {}) {
    if (!options.tempDir) throw new Error('OCR 临时目录不能为空')
    this.sidecarPath = options.sidecarPath
    this.modelDir = options.modelDir
    this.log = options.log || (() => {})
    this.process = null
    this.retiringProcess = null
    this.startTask = null
    this.ready = false
    this.stdoutBuffer = ''
    this.stdoutDecoder = new StringDecoder('utf8')
    this.pending = new Map()
    this.inFlight = new Map()
    this.backgroundAdmission = new AbortController()
    this.backgroundWaiting = 0
    this.resultCache = new Map()
    this.cacheLimit = 12
    this.stopping = false
    this.tempDir = path.resolve(options.tempDir)
    this.idleTimeoutMs = Number.isFinite(Number(options.idleTimeoutMs)) ? Number(options.idleTimeoutMs) : 30000
    this.idleTimer = null
    this.arenaReclaimDelayMs = options.arenaReclaimDelayMs ?? ARENA_RECLAIM_DELAY_MS
    this.arenaReclaimTimeoutMs = options.arenaReclaimTimeoutMs ?? ARENA_RECLAIM_TIMEOUT_MS
    this.isArenaReclaimAllowed = options.isArenaReclaimAllowed ?? (() => true)
    this.historyOcrBusy = options.historyOcrBusy === true
    this.arenaReclaimSupported = false
    this.arenaReclaimNeeded = false
    this.arenaReclaimTimer = null
    this.arenaReclaim = null
    this.validatedModelHashes = new Map()
    // A frame write that never flushes (a sidecar that stopped reading but is
    // still alive) would pin every later request behind the serialized chain.
    // Past this deadline the generation is discarded so the next recognition can
    // start over with a fresh handshake. The default matches the default
    // recognition deadline so a healthy-but-slow inference is never reclaimed
    // before its own result timeout; the timer only bounds an ownerless write.
    this.frameWriteStallTimeoutMs = Number.isFinite(Number(options.frameWriteStallTimeoutMs))
      ? Math.max(0, Number(options.frameWriteStallTimeoutMs))
      : 120000
    // Frame writes that started but whose write callback has not returned yet.
    // Kept outside the pending map on purpose: the recognition result can time out
    // while its frame bytes are still draining, and the idle reclaim must not
    // kill the sidecar in the middle of that write.
    this.writingFrames = new Set()
    // Negotiated in the ready handshake; null means the sidecar only understands
    // the legacy imagePath line protocol.
    this.imageTransfer = null
    this.frameBodyLimit = FRAME_BODY_LIMIT
    this.frameWriteChain = Promise.resolve()
    // Incremented whenever a sidecar is spawned or discarded. Queued frame
    // writes capture it so a write that belongs to a recycled process can never
    // reach the new one's pipe.
    this.generation = 0
  }

  getStatus() {
    const missingFiles = MODEL_FILES.filter((name) => !fs.existsSync(path.join(this.modelDir, name)))
    const runtimePath = path.join(path.dirname(this.sidecarPath), 'onnxruntime.dll')
    if (!fs.existsSync(runtimePath)) missingFiles.push('onnxruntime.dll')
    return {
      ready: this.ready,
      available: fs.existsSync(this.sidecarPath) && missingFiles.length === 0,
      sidecarPath: this.sidecarPath,
      modelDir: this.modelDir,
      missingFiles
    }
  }

  async validateFiles(signal) {
    const checkedFiles = new Map()
    const statFile = async (filePath) => {
      const stat = await readFileStat(filePath, signal)
      if (stat) checkedFiles.set(filePath, stat)
      return stat
    }

    if (!await statFile(this.sidecarPath)) throw new Error(`OCR 组件不存在：${this.sidecarPath}`)
    const missing = []
    for (const name of MODEL_FILES) {
      if (!await statFile(path.join(this.modelDir, name))) missing.push(name)
    }
    if (missing.length) throw new Error(`OCR 模型不完整：${missing.join('、')}`)
    const runtimePath = path.join(path.dirname(this.sidecarPath), 'onnxruntime.dll')
    if (!await statFile(runtimePath)) throw new Error(`ONNX Runtime 不存在：${runtimePath}`)
    const manifestPath = path.join(this.modelDir, 'model.json')
    if (!await statFile(manifestPath)) throw new Error('OCR 模型清单不存在')
    let files
    try {
      const manifestText = await fs.promises.readFile(manifestPath, { encoding: 'utf8', signal })
      files = JSON.parse(manifestText)?.files
      if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error('缺少文件列表')
      files = Object.values(files)
      const byName = new Map(files.map((item) => [item?.name, item]))
      if (files.some((item) => typeof item?.name !== 'string' || !item.name)
        || byName.size !== files.length
        || MODEL_FILES.some((name) => !byName.has(name))) throw new Error('模型文件列表不完整')
      for (const name of MODEL_FILES) {
        const { size, sha256 } = byName.get(name)
        if (!Number.isSafeInteger(size) || size <= 0 || typeof sha256 !== 'string' || !/^[a-f\d]{64}$/i.test(sha256)) {
          throw new Error(`模型文件缺少有效的大小或 SHA-256：${name}`)
        }
      }
    } catch (error) {
      signal?.throwIfAborted()
      if (error.code === 'ENOENT') throw modelFileChanged(manifestPath)
      throw new Error(`OCR 模型清单无效：${error.message}`)
    }

    const validated = new Map()
    let buffer
    for (const item of files) {
      const filePath = path.join(this.modelDir, item.name)
      const stat = checkedFiles.get(filePath) ?? await statFile(filePath)
      if (!stat) throw new Error(`OCR 模型不完整：${item.name}`)
      if (Number(item.size) && stat.size !== Number(item.size)) throw new Error(`OCR 模型大小异常：${item.name}`)
      if (!item.sha256) continue

      const identity = fileIdentity(stat)
      const expected = String(item.sha256).toLowerCase()
      const cached = this.validatedModelHashes.get(filePath)
      if (cached?.identity === identity && cached.digest === expected) {
        validated.set(filePath, cached)
        continue
      }
      buffer ??= Buffer.allocUnsafe(MODEL_READ_CHUNK_BYTES)
      const digest = await hashModelFile(filePath, stat, buffer, signal)
      if (digest !== expected) throw new Error(`OCR 模型校验失败：${item.name}`)
      validated.set(filePath, { identity, digest })
    }

    // Recheck the paths as well as their open handles. A rename can replace a
    // path while its original file remains readable, or between two models.
    for (const [filePath, original] of checkedFiles) {
      const current = await readFileStat(filePath, signal)
      if (!current || fileIdentity(current) !== fileIdentity(original)) throw modelFileChanged(filePath)
    }
    signal?.throwIfAborted()
    this.validatedModelHashes = validated
  }

  // Once a recognition was accepted, idle cleanup and hot-start changes leave
  // its sidecar alone, including while a history job waits for admission.
  isBusy() {
    return this.pending.size > 0 || this.inFlight.size > 0 || this.writingFrames.size > 0 || this.backgroundWaiting > 0
  }

  setIdleTimeoutMs(value) {
    const next = Number(value)
    if (!Number.isFinite(next) || next < 0) return this.idleTimeoutMs
    this.idleTimeoutMs = next
    if (this.idleTimer) this.scheduleIdleStop()
    return this.idleTimeoutMs
  }

  // Deferred by one macrotask on purpose: recognizeUncached() calls
  // ensureStarted() before it registers inFlight, so arming the timer
  // synchronously here would let a very short idle timeout stop the sidecar
  // between the await and the first request. By the time this runs the caller
  // has registered its work (or has finished and scheduled its own timer).
  armIdleStopIfIdle() {
    const arm = () => {
      if (this.stopping || this.isBusy()) return
      if (!this.process || this.process.killed || !this.ready) return
      this.scheduleIdleStop()
    }
    const immediate = setImmediate(arm)
    if (immediate && typeof immediate.unref === 'function') immediate.unref()
  }

  async ensureStarted() {
    this.clearIdleTimer()
    if (this.process && !this.process.killed && this.ready) {
      this.armIdleStopIfIdle()
      return
    }
    const previous = this.startTask
    if (previous && !previous.controller.signal.aborted) return previous.promise
    const controller = new AbortController()
    const task = { controller, promise: null }
    // A restarted service waits for cancellation to finish closing any open
    // model file before beginning the next validation.
    task.promise = this.start(controller.signal, previous?.promise).finally(() => {
      if (this.startTask === task) this.startTask = null
    })
    this.startTask = task
    await task.promise
    controller.signal.throwIfAborted()
    // A hot start that never recognizes is exactly the leak this timer closes:
    // the previous implementation only armed the timer from recognize().
    this.armIdleStopIfIdle()
  }

  // Spawning is its own method so tests can substitute a protocol-faithful fake
  // sidecar without touching the handshake, buffering or lifecycle logic.
  spawnSidecar() {
    return spawn(this.sidecarPath, ['--model-dir', this.modelDir], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
  }

  // Reads the optional DEV-06 capability out of the existing ready line. Older
  // sidecars have no `protocol` member and keep the legacy path.
  handleReadyMessage(message) {
    const protocol = message && typeof message.protocol === 'object' && message.protocol ? message.protocol : null
    this.imageTransfer = protocol && protocol.imageTransfer === IMAGE_TRANSFER_FRAME ? IMAGE_TRANSFER_FRAME : null
    this.arenaReclaimSupported = this.imageTransfer === IMAGE_TRANSFER_FRAME && protocol.arenaReclaim === ARENA_RECLAIM_PROTOCOL
    const advertised = Number(protocol && protocol.maxFrameBodyBytes)
    this.frameBodyLimit = Number.isFinite(advertised) && advertised > 0
      ? Math.min(FRAME_BODY_LIMIT, Math.floor(advertised))
      : FRAME_BODY_LIMIT
  }

  async start(signal, previous) {
    if (previous) await previous.catch(() => {})
    const retiring = this.retiringProcess
    if (retiring) {
      await retiring.promise
      signal.throwIfAborted()
      if (this.retiringProcess === retiring) throw new Error('OCR 引擎尚未退出，请重试')
    }
    signal.throwIfAborted()
    const validationStarted = Date.now()
    await this.validateFiles(signal)
    const validationMs = Date.now() - validationStarted
    if (validationMs >= 5) this.log('OCR model validation', `${validationMs}ms`)
    signal.throwIfAborted()
    this.stopping = false
    this.ready = false
    this.imageTransfer = null
    this.frameBodyLimit = FRAME_BODY_LIMIT
    this.frameWriteChain = Promise.resolve()
    this.writingFrames.clear()
    this.stdoutBuffer = ''
    // A fresh stream needs a fresh decoder: bytes still buffered from the
    // previous sidecar must never leak into the new one's first line.
    this.stdoutDecoder = new StringDecoder('utf8')
    this.generation += 1
    return new Promise((resolve, reject) => {
      const child = this.spawnSidecar()
      this.process = child
      // One stdin 'error' handler per generation, installed before any write.
      // Node reports a broken pipe to the pending write callback first and then
      // emits 'error' on the same stream; a callback-scoped listener (the old
      // writeFrame design) was removed by that callback, which left the stream
      // event unhandled and crashed the Electron main process. This listener
      // covers the whole generation lifetime, including the legacy JSON-line
      // writes, and shares the idempotent reclamation with write failures.
      if (child.stdin && typeof child.stdin.on === 'function') {
        child.stdin.on('error', (error) => this.handleStdinError(child, error))
      }
      let settled = false
      const startupTimer = setTimeout(() => {
        const error = new Error('OCR 引擎启动超时')
        failStart(error)
        this.handleExit(child, error)
        this.retireProcess(child, false)
      }, 60000)

      const failStart = (error) => {
        if (settled) return
        settled = true
        clearTimeout(startupTimer)
        signal.removeEventListener('abort', cancelStart)
        reject(error)
      }
      const cancelStart = () => failStart(signal.reason)
      signal.addEventListener('abort', cancelStart, { once: true })

      child.stdout.on('data', (chunk) => {
        // A discarded process can still flush a line or a half-written chunk
        // after its replacement started; that output must not be parsed with the
        // new process's decoder or settle one of its requests.
        if (this.process !== child) return
        this.handleStdout(chunk, (message) => {
          if (message.type !== 'ready' || settled) return
          settled = true
          clearTimeout(startupTimer)
          signal.removeEventListener('abort', cancelStart)
          this.handleReadyMessage(message)
          this.ready = true
          this.log('OCR ready', message.model, `${message.initDurationMs || 0}ms`, this.imageTransfer || 'json-lines')
          resolve()
        })
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        const message = chunk.trim()
        if (message) this.log('OCR sidecar:', message)
      })
      child.on('error', (error) => {
        failStart(new Error(`无法启动 OCR 引擎：${error.message}`))
        this.handleExit(child, error)
      })
      child.on('exit', (code) => {
        const error = new Error(this.stopping ? 'OCR 引擎已停止' : `OCR 引擎异常退出（${code ?? 'unknown'}）`)
        failStart(error)
        this.handleExit(child, error)
      })
    })
  }

  handleStdout(chunk, onMessage) {
    // Pipe chunks arrive as raw Buffers and a 3-byte UTF-8 Chinese character
    // can straddle the boundary between two of them. Decoding each chunk on its
    // own (chunk.toString('utf8')) emits U+FFFD for both halves, which still
    // parses as JSON and silently corrupts OCR text. One StringDecoder per
    // stream keeps the unfinished bytes until the next chunk completes them.
    // String chunks (when an encoding is already set upstream) pass through.
    this.stdoutBuffer += typeof chunk === 'string' ? chunk : this.stdoutDecoder.write(chunk)
    let newline = this.stdoutBuffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim()
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1)
      if (line) {
        try {
          const message = JSON.parse(line)
          onMessage(message)
          if (message.id) {
            if (message.id === this.arenaReclaim?.id && typeof message.ok === 'boolean') {
              if (!message.ok) this.disableArenaReclaim(message.error || 'unsupported command')
              this.finishArenaReclaim()
            }
            const pending = this.pending.get(message.id)
            if (pending) {
              this.pending.delete(message.id)
              clearTimeout(pending.timer)
              if (this.arenaReclaimSupported && message.largeDetection === true) this.arenaReclaimNeeded = true
              if (message.ok) pending.resolve(message.result)
              else pending.reject(new Error(message.error || 'OCR 识别失败'))
            }
          } else if (message.type === 'fatal') {
            this.log('OCR fatal:', message.error)
          }
        } catch (error) {
          this.log('Invalid OCR response:', error.message)
        }
      }
      newline = this.stdoutBuffer.indexOf('\n')
    }
  }

  // Idempotent reclamation shared by the permanent stdin 'error' handler and
  // every failed frame write: whichever reports first discards this generation,
  // and every later event from the same (now dead) generation is swallowed.
  handleStdinError(child, error) {
    if (this.process !== child) return false
    this.log('OCR stdin error:', error && error.message ? error.message : String(error))
    return this.discardProcess(child, error)
  }

  handleExit(child, error) {
    if (this.process !== child) return
    // Any frame still queued for this process is cancelled by its generation
    // check instead of being written into the closed pipe.
    this.generation += 1
    this.process = null
    this.ready = false
    this.resetArenaReclaim()
    this.imageTransfer = null
    this.frameBodyLimit = FRAME_BODY_LIMIT
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    this.writingFrames.clear()
  }

  clearIdleTimer() {
    if (!this.idleTimer) return
    clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  scheduleIdleStop() {
    this.clearIdleTimer()
    if (this.stopping) return
    if (this.idleTimeoutMs <= 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      // Re-arm instead of dropping the timer: work that started after the last
      // arming keeps the sidecar alive, and its own recognize() finally will arm
      // again. Without the re-arm a busy period would leave the sidecar warm
      // forever, which is the original leak in a different shape.
      if (this.isBusy()) {
        this.scheduleIdleStop()
        return
      }
      // The idle stop is the one moment the sidecar's memory is pointless: the
      // dedup cache only saves a re-run on the same bitmap, and the next start
      // pays a model warm-up either way. Drop it so the stopped state holds no
      // OCR result text. `validatedModelHashes` stays: re-hashing the models on
      // every wake-up would add ~576 ms to the first recognition.
      this.resultCache.clear()
      this.stop()
    }, this.idleTimeoutMs)
    this.idleTimer.unref?.()
  }

  // Settings turn the hot-start preference off: only stop a service that is
  // idle. An active recognition owns the sidecar until it settles.
  stopIfIdle() {
    if (this.isBusy()) return false
    this.stop()
    return true
  }

  setHistoryOcrBusy(busy) {
    this.historyOcrBusy = busy
    if (busy) this.clearArenaReclaimTimer()
    else this.scheduleArenaReclaim()
  }

  clearArenaReclaimTimer() {
    clearTimeout(this.arenaReclaimTimer)
    this.arenaReclaimTimer = null
  }

  canReclaimArena() {
    const child = this.process
    return this.arenaReclaimSupported && this.arenaReclaimNeeded && !this.arenaReclaim &&
      this.ready && child && !child.killed && !this.stopping && !this.historyOcrBusy &&
      !this.isBusy() && !child.stdin.writableLength && this.isArenaReclaimAllowed()
  }

  scheduleArenaReclaim() {
    if (this.arenaReclaimTimer || !this.canReclaimArena()) return
    // A quiet period batches consecutive requests. All queue and pipe checks
    // are repeated immediately before writing the optional command.
    this.arenaReclaimTimer = setTimeout(() => {
      this.arenaReclaimTimer = null
      if (this.canReclaimArena()) this.sendArenaReclaim()
    }, this.arenaReclaimDelayMs)
    this.arenaReclaimTimer.unref?.()
  }

  disableArenaReclaim(reason) {
    this.arenaReclaimSupported = false
    this.arenaReclaimNeeded = false
    this.clearArenaReclaimTimer()
    this.log('OCR arena reclaim disabled for this sidecar:', reason)
  }

  sendArenaReclaim() {
    const child = this.process
    const id = crypto.randomUUID()
    let resolve
    const done = new Promise((finish) => { resolve = finish })
    const fail = (error) => {
      if (this.arenaReclaim !== reclaim) return
      this.log('OCR arena reclaim failed:', error.message)
      this.discardProcess(child, error)
    }
    const timer = setTimeout(() => fail(new Error('OCR arena reclaim timed out')), this.arenaReclaimTimeoutMs)
    timer.unref?.()
    const reclaim = { id, timer, done, resolve }
    this.arenaReclaimNeeded = false
    this.arenaReclaim = reclaim
    // Keep this outside business pending requests. Reclaim must not extend the
    // idle exit deadline, and a queued recognition must wait for the reply or
    // recovery before it writes to this child.
    try {
      child.stdin.write(`${JSON.stringify({ id, action: 'reclaimArena' })}\n`, (error) => {
        if (error) fail(error)
      })
    } catch (error) {
      fail(error)
    }
  }

  finishArenaReclaim() {
    const reclaim = this.arenaReclaim
    if (!reclaim) return
    this.arenaReclaim = null
    clearTimeout(reclaim.timer)
    reclaim.resolve()
  }

  resetArenaReclaim() {
    this.arenaReclaimSupported = false
    this.arenaReclaimNeeded = false
    this.clearArenaReclaimTimer()
    this.finishArenaReclaim()
  }

  request(payload, timeoutMs = 120000) {
    if (!this.process || this.process.killed || !this.ready) {
      return Promise.reject(new Error('OCR 引擎尚未就绪'))
    }
    const id = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('OCR 识别超时'))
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

  // Writes one frame and resolves when its bytes are flushed. The write callback
  // reports a broken pipe; the caller discards the process in that case because
  // a partially written frame leaves the stdin position unknown. The stream
  // 'error' event that follows the callback is the generation-scoped handler's
  // job (see start()), so settling here never leaves an event unhandled.
  // A callback that never returns would serialize every later request behind
  // this write forever, so a stalled write is abandoned after
  // frameWriteStallTimeoutMs and the generation is reclaimed by the caller.
  writeFrame(child, frame) {
    return new Promise((resolve, reject) => {
      let settled = false
      let stallTimer = null
      const finish = (error) => {
        if (settled) return
        settled = true
        if (stallTimer) {
          clearTimeout(stallTimer)
          stallTimer = null
        }
        if (error) reject(error)
        else resolve()
      }
      if (this.frameWriteStallTimeoutMs > 0) {
        stallTimer = setTimeout(() => {
          stallTimer = null
          const error = new Error(`OCR frame write stalled for ${this.frameWriteStallTimeoutMs}ms`)
          error.code = 'OCR_FRAME_WRITE_STALLED'
          finish(error)
        }, this.frameWriteStallTimeoutMs)
        stallTimer.unref?.()
      }
      try {
        child.stdin.write(frame, (error) => finish(error || null))
      } catch (error) {
        finish(error)
      }
    })
  }

  // Frames are written strictly one after another so a concurrent recognition
  // can never splice its header into another request's body. A failed write does
  // not poison the chain for the next process: start() replaces it on spawn.
  // The generation is captured now and checked again when this frame's turn to
  // write arrives, so frames queued behind a broken frame are cancelled instead
  // of being handed to a pipe whose boundary is no longer known. A queued frame
  // whose recognition result already timed out is skipped before it starts
  // writing: its caller is gone, and writing it would only consume sidecar
  // capacity (and keep a dead request parked on the serialized chain).
  queueFrame(child, frame, request = null) {
    const generation = this.generation
    const key = request ? request.id : frame
    const write = this.frameWriteChain.then(() => {
      if (this.process !== child || this.generation !== generation) {
        const error = new Error('OCR sidecar was recycled before the queued frame was written')
        error.code = 'OCR_SIDECAR_RECYCLED'
        throw error
      }
      if (request && !this.pending.has(request.id)) {
        const error = new Error('OCR queued frame expired before it was written')
        error.code = 'OCR_FRAME_EXPIRED'
        throw error
      }
      if (request) request.frameState = 'writing'
      this.writingFrames.add(key)
      return this.writeFrame(child, frame).then(
        () => {
          if (request) request.frameState = 'written'
          this.writingFrames.delete(key)
          this.scheduleArenaReclaim()
        },
        (error) => {
          this.writingFrames.delete(key)
          throw error
        }
      )
    })
    this.frameWriteChain = write.catch(() => {})
    return write
  }

  // The stdin stream is desynchronised after a write failure, so this sidecar
  // cannot serve another request. Drop it together with every pending request;
  // ensureStarted() performs a fresh handshake on the next recognition.
  // Idempotent per generation: the first stdin error / write failure reclaims,
  // every later event from the same dead generation returns false.
  discardProcess(child, error) {
    if (this.process !== child) return false
    // Invalidate queued frame writes before they run; they were addressed to
    // this child's stdin and must never reach the replacement process.
    this.generation += 1
    this.process = null
    this.ready = false
    this.resetArenaReclaim()
    this.imageTransfer = null
    this.frameBodyLimit = FRAME_BODY_LIMIT
    const recycled = new Error('OCR sidecar was recycled after a frame write failure')
    recycled.code = 'OCR_SIDECAR_RECYCLED'
    if (error) recycled.cause = error
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(recycled)
    }
    this.pending.clear()
    this.writingFrames.clear()
    this.retireProcess(child, false)
    return true
  }

  retireProcess(child, graceful) {
    if (!child || child.exitCode != null || child.signalCode != null) return
    const force = () => {
      try { if (!child.killed) child.kill() } catch {}
    }
    const shutdown = () => {
      try { child.stdin.write(`${JSON.stringify({ action: 'shutdown' })}\n`) } catch {}
    }
    // A failed spawn has no OS process to await. Keep the same shutdown signal
    // for the stream-only children used by unit tests.
    if (!child.pid) {
      if (graceful) shutdown()
      else force()
      return
    }

    let resolve
    const retiring = { promise: new Promise((done) => { resolve = done }) }
    this.retiringProcess = retiring
    const graceMs = graceful ? SIDECAR_SHUTDOWN_GRACE_MS : 0
    const graceTimer = graceful ? setTimeout(force, graceMs) : null
    const confirmation = setTimeout(() => {
      this.log('OCR sidecar exit could not be confirmed', child.pid)
      resolve()
    }, graceMs + SIDECAR_EXIT_CONFIRM_MS)
    child.once('exit', () => {
      clearTimeout(graceTimer)
      clearTimeout(confirmation)
      if (this.retiringProcess === retiring) this.retiringProcess = null
      resolve()
    })
    if (graceful) shutdown()
    else force()
  }

  requestFrame(payload, imageBuffer, timeoutMs = 120000) {
    const child = this.process
    if (!child || child.killed || !this.ready) {
      return Promise.reject(new Error('OCR sidecar is not ready'))
    }
    if (this.imageTransfer !== IMAGE_TRANSFER_FRAME) {
      return Promise.reject(new Error('OCR sidecar does not accept binary image frames'))
    }
    if (imageBuffer.length > this.frameBodyLimit) {
      return Promise.reject(new Error(`OCR image exceeds the advertised frame limit of ${this.frameBodyLimit} bytes`))
    }
    const id = crypto.randomUUID()
    let frame
    try {
      frame = encodeImageFrame({ id, ...payload }, imageBuffer)
    } catch (error) {
      return Promise.reject(error)
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // Only the recognition result timed out. The frame write is a separate
        // piece of state: it may still be in flight, and a late write failure
        // below must recycle the pipe even though this id left pending.
        this.pending.delete(id)
        // A sent frame can still be inside native inference after the caller
        // times out. Without its reply this generation cannot prove quiescence.
        if (request.frameState !== 'queued' && this.arenaReclaimSupported) {
          this.disableArenaReclaim('recognition timed out after its write started')
        }
        reject(new Error('OCR recognition timed out'))
      }, timeoutMs)
      // queued  -> not started writing yet (safe to skip when the caller times out)
      // writing -> bytes are draining; the pipe boundary is unknown if this fails
      // written -> the frame is completely flushed; only the result may time out
      const request = { id, resolve, reject, timer, frameState: 'queued' }
      this.pending.set(id, request)
      this.queueFrame(child, frame, request).catch((error) => {
        // The caller timed out while the frame was still queued: nothing was
        // written, the pipe is still synchronized and stays usable.
        if (error && error.code === 'OCR_FRAME_EXPIRED') return
        // A failed frame write leaves the stdin position unknown, so the whole
        // generation is unusable no matter whether this request is still
        // pending. Never gate the discard on pending.has(id): by the time the
        // write error arrives the caller may already have timed out.
        if (this.pending.has(id)) {
          this.pending.delete(id)
          clearTimeout(timer)
          reject(error)
        }
        this.discardProcess(child, error)
      })
    })
  }

  async recognize(imageBuffer, options = {}) {
    const serviceSignal = this.backgroundAdmission.signal
    const backgroundSignal = options.background === true
      ? (options.signal ? AbortSignal.any([serviceSignal, options.signal]) : serviceSignal)
      : null
    backgroundSignal?.throwIfAborted()
    this.clearArenaReclaimTimer()
    const requestOptions = {
      scaleFactor: Number(options.scaleFactor) || 1,
      detectAngle: !!options.detectAngle,
      maxSide: Number(options.maxSide) || 2048,
      minConfidence: Number.isFinite(Number(options.minConfidence)) ? Number(options.minConfidence) : 0.3
    }
    const cacheKey = crypto.createHash('sha256')
      .update(imageBuffer)
      .update(JSON.stringify(requestOptions))
      .digest('hex')
    if (backgroundSignal && !this.resultCache.has(cacheKey) && !this.inFlight.has(cacheKey)) {
      // A foreground request can arrive while the model is loading or while another
      // request is in flight. Admit history work only after those requests settle.
      this.backgroundWaiting += 1
      try {
        if (this.arenaReclaim) await waitWithAbort(this.arenaReclaim.done, backgroundSignal)
        await waitWithAbort(this.ensureStarted(), backgroundSignal)
        while (this.inFlight.size && !this.inFlight.has(cacheKey) && !this.resultCache.has(cacheKey)) {
          await waitWithAbort(Promise.allSettled(this.inFlight.values()), backgroundSignal)
        }
        backgroundSignal.throwIfAborted()
      } finally {
        this.backgroundWaiting -= 1
        if (backgroundSignal.aborted) this.scheduleArenaReclaim()
      }
    }
    const cached = this.resultCache.get(cacheKey)
    if (cached) {
      this.resultCache.delete(cacheKey)
      this.resultCache.set(cacheKey, cached)
      this.scheduleIdleStop()
      this.scheduleArenaReclaim()
      return { ...cached, cached: true, durationMs: 0 }
    }
    const existing = this.inFlight.get(cacheKey)
    if (existing) return backgroundSignal ? waitWithAbort(existing, backgroundSignal) : existing

    const task = this.recognizeUncached(imageBuffer, requestOptions).then((result) => {
      this.resultCache.set(cacheKey, result)
      while (this.resultCache.size > this.cacheLimit) {
        this.resultCache.delete(this.resultCache.keys().next().value)
      }
      return result
    }).finally(() => {
      this.inFlight.delete(cacheKey)
      this.scheduleIdleStop()
      this.scheduleArenaReclaim()
    })
    this.inFlight.set(cacheKey, task)
    return task
  }

  async recognizeUncached(imageBuffer, options) {
    if (this.arenaReclaim) {
      const signal = this.backgroundAdmission.signal
      await this.arenaReclaim.done
      // Exit or timeout allows a new handshake. An explicit stop (quit or
      // migration) must cancel the waiter instead of restarting the sidecar.
      signal.throwIfAborted()
    }
    await this.ensureStarted()
    if (this.imageTransfer === IMAGE_TRANSFER_FRAME) {
      // DEV-06: the image travels inside the stdin frame; no temp PNG is written.
      return this.requestFrame({ action: 'recognize', ...options }, imageBuffer)
    }
    // Legacy sidecar (no negotiated capability): keep the temp-file protocol and
    // its cleanup contract for both success and failure.
    const generation = this.generation
    await fs.promises.mkdir(this.tempDir, { recursive: true })
    const imagePath = path.join(this.tempDir, `${crypto.randomUUID()}.png`)
    await fs.promises.writeFile(imagePath, imageBuffer)
    try {
      if (this.generation !== generation) throw stoppedError()
      return await this.request({
        action: 'recognize',
        imagePath,
        ...options
      })
    } finally {
      await fs.promises.unlink(imagePath).catch(() => {})
    }
  }

  stop({ clearCaches = false } = {}) {
    this.clearIdleTimer()
    this.stopping = true
    const startTask = this.startTask
    const error = stoppedError()
    this.backgroundAdmission.abort(error)
    this.backgroundAdmission = new AbortController()
    startTask?.controller.abort(error)
    this.resetArenaReclaim()
    // Reject in-flight requests immediately instead of leaving them to the
    // per-request 120 s timeout: migration and quit paths await these promises,
    // and the old behaviour let a stop() (process=null) hide the exit event
    // behind the handleExit guard, freezing the caller for two minutes.
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    this.writingFrames.clear()
    if (clearCaches) {
      this.resultCache.clear()
      this.validatedModelHashes.clear()
    }
    const child = this.process
    this.process = null
    this.ready = false
    // Frames still queued for the stopped sidecar are cancelled by the
    // generation check instead of being written after shutdown.
    this.generation += 1
    this.retireProcess(child, true)
    const retiring = this.retiringProcess
    if (startTask || retiring) return Promise.allSettled([startTask?.promise, retiring?.promise])
  }
}

module.exports = { OcrService, MODEL_FILES, encodeImageFrame, IMAGE_FRAME }
