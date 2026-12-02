'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { StringDecoder } = require('node:string_decoder')
const { crc32 } = require('node:zlib')
const { setTimeout: delay } = require('node:timers/promises')
const { app } = require('electron')

const config = JSON.parse(process.env.HIGHLIGHTER_OCR_PROBE)
const fromSource = (file) => require(path.join(config.source, file))
const { OcrService } = fromSource('main/services/ocr-service.js')
const { createOcrIpcController } = fromSource('main/ipc/ocr-ipc.js')
const { createHistoryOcrIndexer } = fromSource('main/services/history-ocr-indexer.js')
const { configureE2eEnvironment } = fromSource('main/services/e2e-bootstrap.js')

const profile = path.resolve(config.profile)
configureE2eEnvironment({ app, env: { HIGHLIGHTER_E2E: '1', HIGHLIGHTER_E2E_DATA_ROOT: profile } })
const controlDir = path.join(profile, 'control')
fs.mkdirSync(controlDir)

function waitForControl(name) {
  return new Promise((resolve, reject) => {
    const file = path.join(controlDir, name)
    const watcher = fs.watch(controlDir, () => {
      if (fs.existsSync(file)) {
        watcher.close()
        resolve()
      }
    })
    watcher.on('error', reject)
    if (fs.existsSync(file)) {
      watcher.close()
      resolve()
    }
  })
}

function emit(stage, data = {}) {
  process.stdout.write(`${JSON.stringify({ stage, ...data })}\n`)
}

function taggedImage(bytes, tag) {
  // A valid ancillary chunk preserves pixels while bypassing the result cache.
  const data = Buffer.from(`sample\0${tag}`, 'latin1')
  const chunk = Buffer.alloc(data.length + 12)
  chunk.writeUInt32BE(data.length)
  chunk.write('tEXt', 4)
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return Buffer.concat([bytes.subarray(0, -12), chunk, bytes.subarray(-12)])
}

function observeWire(service, epoch) {
  const child = service.process
  const frames = []
  const replies = []
  const reclaim = []
  const write = child.stdin.write
  const decoder = new StringDecoder('utf8')
  let buffered = ''
  const wire = { frames, replies, reclaim, onFrame: null, onReclaim: null }
  const elapsed = () => performance.now() - epoch.value
  child.stdin.write = function writeObserved(chunk, ...args) {
    const accepted = write.call(this, chunk, ...args)
    if (Buffer.isBuffer(chunk) && chunk.toString('ascii', 0, 4) === 'HLOC') {
      const header = JSON.parse(chunk.toString('utf8', 16, 16 + chunk.readUInt32LE(8)))
      const frame = { id: header.id, at: elapsed(), scale: header.scaleFactor, bytes: chunk.readUInt32LE(12) }
      frames.push(frame)
      wire.onFrame?.(frame)
    } else {
      const message = JSON.parse(String(chunk))
      if (message.action === 'reclaimArena') {
        const request = { id: message.id, sentAt: elapsed() }
        reclaim.push(request)
        wire.onReclaim?.(request)
      }
    }
    return accepted
  }
  child.stdout.on('data', (chunk) => {
    buffered += decoder.write(chunk)
    let newline
    while ((newline = buffered.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffered.slice(0, newline))
      buffered = buffered.slice(newline + 1)
      const maintenance = reclaim.find(({ id }) => id === message.id)
      if (maintenance) {
        maintenance.ackAt = elapsed()
        maintenance.ok = message.ok === true
      } else if (message.id) {
        replies.push({ id: message.id, at: elapsed(), ok: message.ok === true,
          large: message.largeDetection === true, durationMs: message.result?.durationMs })
      }
    }
  })
  return wire
}

async function run() {
  await app.whenReady()
  const settings = { plugins: { ocr: true }, screenshot: { historyEnabled: true },
    ocr: { detectAngle: config.angle, minConfidence: 0.3 } }
  const inputs = Object.fromEntries(['small', 'small-rotated', 'fullHD', 'fourK'].map((key) =>
    [key, fs.readFileSync(path.join(config.fixtures, `${key}.png`))]))
  const historyFile = path.join(profile, 'history.png')
  fs.writeFileSync(historyFile, inputs.fourK)
  const epoch = { value: 0 }
  const now = () => performance.now() - epoch.value
  const logged = []
  const service = new OcrService({ sidecarPath: config.exe, modelDir: config.models,
    tempDir: path.join(profile, 'cache'), idleTimeoutMs: 300000,
    log: (...parts) => logged.push(parts.join(' ')) })
  const calls = []
  const persisted = []
  let onHistoryAdmission = null
  const ipc = createOcrIpcController({
    getSettings: () => settings,
    getOcrService: () => service,
    imageDataToBuffer: (bytes) => bytes,
    recognizeWithPerformance: (bytes, options, source) => {
      const pending = service.recognize(bytes, options)
      if (source === 'history') onHistoryAdmission?.()
      return pending
    }
  })

  async function request(label, invoke) {
    const start = now()
    const result = await invoke()
    const end = now()
    const { durationMs, cached, ...content } = result
    assert.notEqual(cached, true)
    assert.ok(content.text && content.textBlocks.length, label)
    calls.push({ label, start, end, elapsedMs: end - start, durationMs, content })
    return result
  }

  const indexer = createHistoryOcrIndexer({
    getSettings: () => settings,
    getOcrService: () => ({ recognize: (bytes, options) => request('history', () => ipc.indexHistory(bytes, options)) }),
    getHistoryService: () => ({ getItem: () => ({}), updateOcrText: (id, value) => { persisted.push({ id, value }); return true } }),
    onBusyChange: (busy) => service.setHistoryOcrBusy?.(busy),
    log: (...parts) => logged.push(parts.join(' '))
  })

  let replay
  let replayContent
  function active(fixture, label = fixture, tag = label) {
    const imageBuffer = taggedImage(inputs[fixture], tag)
    const invoke = () => ipc.ocr(null, { imageBuffer, scaleFactor: 1.25 })
    replay = invoke
    return request(label, invoke).then((result) => {
      const { durationMs, cached, ...content } = result
      replayContent = content
      return result
    })
  }

  function startHistory() {
    const startedAt = now()
    assert.ok(indexer.enqueue({ id: 'history-image', filePath: historyFile }))
    return indexer.idle().then(() => ({ startedAt, settledAt: now() }))
  }

  try {
    const prewarmAt = performance.now()
    await service.ensureStarted()
    const prewarmMs = performance.now() - prewarmAt
    assert.ok(service.getStatus().ready)
    const wire = observeWire(service, epoch)
    const sidecarPid = service.process.pid
    emit('ready', { pid: sidecarPid, prewarmMs, electron: process.versions.electron, node: process.version })
    await waitForControl('go')
    epoch.value = performance.now()
    const small = config.angle ? 'small-rotated' : 'small'
    let history
    let arrival
    let precedingLargeEnd
    const cancelled = []

    switch (config.scenario) {
      case 'active-1080p':
        await active('fullHD')
        break
      case 'active-4k':
        await active('fourK')
        break
      case 'history-2048':
        history = await startHistory()
        break
      case 'continuous-4k':
        for (let i = 0; i < 3; i++) await active('fourK', `fourK-${i}`)
        break
      case 'history-before-admission':
      case 'history-in-flight': {
        const manual = Promise.withResolvers()
        const trigger = () => active(small, 'active-small').then(manual.resolve, manual.reject)
        if (config.scenario === 'history-before-admission') {
          onHistoryAdmission = () => {
            onHistoryAdmission = null
            assert.equal(service.backgroundWaiting, 1)
            trigger()
          }
        } else {
          wire.onFrame = () => {
            wire.onFrame = null
            setImmediate(trigger)
          }
        }
        ;[history] = await Promise.all([startHistory(), manual.promise])
        const expectedOrder = config.scenario === 'history-before-admission' ? [1.25, 1] : [1, 1.25]
        assert.deepEqual(wire.frames.map(({ scale }) => scale), expectedOrder)
        if (expectedOrder[0] === 1) {
          assert.ok(calls.find(({ label }) => label === 'active-small').start < wire.replies[0].at)
        }
        break
      }
      case 'arrival-in-reclaim': {
        if (config.candidate) {
          const manual = Promise.withResolvers()
          wire.onReclaim = (command) => queueMicrotask(() => {
            wire.onReclaim = null
            arrival = { at: now(), acknowledged: command.ackAt !== undefined }
            active(small, 'active-small').then(manual.resolve, manual.reject)
          })
          await active('fourK')
          precedingLargeEnd = now()
          await manual.promise
          assert.equal(arrival.acknowledged, false)
          assert.ok(arrival.at < wire.reclaim[0].ackAt)
        } else {
          await active('fourK')
          precedingLargeEnd = now()
          await delay(config.baselineArrivalMs)
          arrival = { at: now() }
          await active(small, 'active-small')
        }
        break
      }
      case 'cancellation': {
        const queued = Promise.withResolvers()
        const abort = new AbortController()
        const abortPin = new AbortController()
        const pendingPin = ipc.recognizePin('ocr', { imageBuffer: inputs.fourK, scaleFactor: 1.25 },
          { signal: abortPin.signal, owner: {}, isCurrent: () => true })
        wire.onFrame = () => {
          wire.onFrame = null
          abortPin.abort()
          const pending = ipc.indexHistory(inputs.fullHD, { scaleFactor: 1, maxSide: 2048, signal: abort.signal })
          assert.equal(service.backgroundWaiting, 1)
          abort.abort()
          pending.then(queued.resolve, queued.reject)
        }
        const outcomes = await Promise.allSettled([pendingPin, queued.promise])
        for (const outcome of outcomes) {
          assert.equal(outcome.status, 'rejected')
          assert.equal(outcome.reason.name, 'AbortError')
          cancelled.push({ name: outcome.reason.name, code: outcome.reason.code })
        }
        assert.equal(wire.frames.length, 1)
        await active(small, 'recovery-small')
        break
      }
      default:
        throw new Error(`Unknown benchmark scenario ${config.scenario}`)
    }

    const settledWallMs = Date.now()
    if (history) {
      const { content } = calls.find(({ label }) => label === 'history')
      assert.deepEqual([content.imageWidth, content.imageHeight], [2048, 1152])
      assert.deepEqual(persisted, [{ id: 'history-image', value: content.text }])
    }
    emit('settled', { settledWallMs, elapsedMs: now(), calls, history, persisted, arrival, precedingLargeEnd, cancelled })
    await waitForControl('finish')
    assert.equal(service.process.pid, sidecarPid)
    assert.ok(service.getStatus().ready)
    if (config.candidate) {
      assert.equal(wire.reclaim.length, 1)
      assert.equal(wire.reclaim[0].ok, true)
      assert.ok(wire.reclaim[0].ackAt >= wire.reclaim[0].sentAt)
    } else {
      assert.equal(wire.reclaim.length, 0)
    }
    assert.equal(wire.frames.length, calls.length + (cancelled.length ? 1 : 0))
    if (replay) {
      const frameCount = wire.frames.length
      const { durationMs, cached, ...content } = await replay()
      assert.ok(cached)
      assert.equal(durationMs, 0)
      assert.deepEqual(content, replayContent)
      assert.equal(wire.frames.length, frameCount)
    }
    emit('evidence', { frames: wire.frames, replies: wire.replies, reclaim: wire.reclaim, cacheHit: !!replay, logged })
  } finally {
    indexer.dispose()
    await service.stop()
  }
}

run().then(() => app.exit(), (error) => {
  process.stdout.write(`${JSON.stringify({ stage: 'error', error: error.stack })}\n`, () => app.exit(1))
})
