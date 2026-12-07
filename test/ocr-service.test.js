const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')

const crypto = require('node:crypto')
const { createDataRootDomain } = require('../main/domains/data-root')
const { createHistoryOcrIndexer } = require('../main/services/history-ocr-indexer')
const { OcrService, MODEL_FILES, encodeImageFrame, IMAGE_FRAME } = require('../main/services/ocr-service')

function deferred() {
  let resolve
  const promise = new Promise((onResolve) => { resolve = onResolve })
  return { promise, resolve }
}

test('OCR recognition waits for delayed temporary-file cleanup', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'highlighter-ocr-test-'))
  t.after(() => fsp.rm(tempDir, { recursive: true, force: true }))

  const service = new OcrService({ sidecarPath: 'sidecar', modelDir: 'models', tempDir })
  service.ensureStarted = async () => {}
  service.request = async () => ({ text: 'ok' })

  const originalUnlink = fs.promises.unlink
  const unlinkStarted = deferred()
  const unlinkGate = deferred()
  fs.promises.unlink = async (...args) => {
    unlinkStarted.resolve()
    await unlinkGate.promise
    return originalUnlink(...args)
  }

  try {
    const recognition = service.recognize(Buffer.from('image'))
    await unlinkStarted.promise

    let settled = false
    recognition.then(() => { settled = true })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(settled, false)
    assert.equal(service.inFlight.size, 1)

    unlinkGate.resolve()
    await recognition
    assert.equal(service.inFlight.size, 0)
  } finally {
    fs.promises.unlink = originalUnlink
  }
})

function createService(idleTimeoutMs = 10) {
  return new OcrService({
    sidecarPath: 'sidecar.exe',
    modelDir: 'models',
    tempDir: path.join(os.tmpdir(), 'highlighter-ocr-idle-tests'),
    idleTimeoutMs
  })
}

// "The timer fired" is the behaviour under test; "it fired inside a fixed sleep"
// is not. A 10 ms idle timer needs a 40 ms budget at rest, but a loaded full-suite
// run (and the 2-core CI runner) can starve that process past the budget while the
// timer is still pending, which turned this into a load-dependent failure. Poll
// with a generous deadline instead, then assert the exact count so the assertion
// itself has not been loosened.
async function waitFor(predicate, timeoutMs = 2000, stepMs = 5) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await delay(stepMs)
  }
  return predicate()
}

test('stops the OCR sidecar after the idle timeout', async () => {
  const service = createService()
  let stopCount = 0
  service.stop = () => { stopCount += 1 }

  service.scheduleIdleStop()
  await delay(30)

  assert.equal(stopCount, 1)
})

test('the idle stop drops cached OCR results but keeps the model digest memo', async () => {
  const service = createService()
  let stopCount = 0
  service.stop = () => { stopCount += 1 }
  service.resultCache.set('digest', { text: 'private' })
  service.validatedModelHashes.set('model-path', 'sha256:abc')

  service.scheduleIdleStop()
  await delay(30)

  assert.equal(stopCount, 1)
  assert.equal(service.resultCache.size, 0, 'no OCR text survives the stopped sidecar')
  assert.equal(service.validatedModelHashes.size, 1, 'revalidation would cost another model hashing pass')
})

test('rescheduling idle cleanup replaces the previous timer', async () => {
  const service = createService(100)
  let stopCount = 0
  service.stop = () => { stopCount += 1 }

  service.scheduleIdleStop()
  service.scheduleIdleStop()
  await delay(50)
  assert.equal(stopCount, 0)
  await delay(75)
  assert.equal(stopCount, 1)
})

test('does not stop while an OCR request is active', async () => {
  const service = createService()
  let stopCount = 0
  service.stop = () => { stopCount += 1 }
  service.inFlight.set('active', Promise.resolve())

  service.scheduleIdleStop()
  await delay(30)

  assert.equal(stopCount, 0)
})

test('a hot start that never recognizes still arms the idle stop', async () => {
  const service = createService(10)
  let stopCount = 0
  service.stop = () => { stopCount += 1 }
  service.start = async () => {
    service.process = { killed: false }
    service.ready = true
  }

  await service.ensureStarted()
  assert.equal(stopCount, 0, 'the service is warm until the idle timeout elapses')
  assert.ok(await waitFor(() => stopCount > 0), 'hot-start-only path is now reclaimed')
  await delay(5)
  assert.equal(stopCount, 1, 'the reclaimed sidecar is stopped exactly once')
})

test('a busy idle timer re-arms instead of losing the sidecar', async () => {
  const service = createService(10)
  let stopCount = 0
  service.stop = () => { stopCount += 1 }
  service.inFlight.set('active', Promise.resolve())

  service.scheduleIdleStop()
  await delay(35)
  assert.equal(stopCount, 0)
  assert.notEqual(service.idleTimer, null, 'the timer keeps re-arming while busy')

  service.inFlight.clear()
  await delay(25)
  assert.equal(stopCount, 1, 'the next quiet window reclaims the sidecar')
})

test('stop rejects pending requests immediately with OCR_STOPPED', async () => {
  const service = createService(0)
  const writes = []
  service.process = {
    killed: false,
    stdin: { write: (line, callback) => { writes.push(line); if (callback) callback() } },
    kill: () => {}
  }
  service.ready = true

  const request = service.request({ action: 'recognize' }, 120000)
  assert.equal(service.pending.size, 1)

  service.stop()

  await assert.rejects(request, (error) => error.code === 'OCR_STOPPED' && /已停止/.test(error.message))
  assert.equal(service.pending.size, 0)
  assert.equal(service.idleTimer, null)
  assert.equal(service.ready, false)
  assert.ok(writes.some((line) => /"action":"shutdown"/.test(line)))
})

test('setIdleTimeoutMs reschedules an armed timer and ignores invalid values', async () => {
  const service = createService(1000)
  let stopCount = 0
  service.stop = () => { stopCount += 1 }

  service.scheduleIdleStop()
  assert.equal(service.setIdleTimeoutMs(10), 10)
  await delay(30)
  assert.equal(stopCount, 1)

  assert.equal(service.setIdleTimeoutMs(-1), 10)
  assert.equal(service.setIdleTimeoutMs('nope'), 10)
})

test('stopIfIdle leaves an active recognition running', () => {
  const service = createService(0)
  let stopCount = 0
  service.stop = () => { stopCount += 1 }
  service.pending.set('active', { timer: null, resolve() {}, reject() {} })

  assert.equal(service.stopIfIdle(), false)
  assert.equal(stopCount, 0)

  service.pending.clear()
  assert.equal(service.stopIfIdle(), true)
  assert.equal(stopCount, 1)
})

test('an old sidecar exit cannot clear a replacement process', () => {
  const service = createService()
  const oldProcess = {}
  const replacementProcess = {}
  service.process = replacementProcess
  service.ready = true

  service.handleExit(oldProcess, new Error('old process exited'))

  assert.equal(service.process, replacementProcess)
  assert.equal(service.ready, true)
})

async function createModelFixture(t, firstModel = Buffer.from('model-0')) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'highlighter-ocr-files-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  const sidecarPath = path.join(root, 'HighlighterOcrSidecar.exe')
  const runtimePath = path.join(root, 'onnxruntime.dll')
  const modelDir = path.join(root, 'models')
  await fsp.mkdir(modelDir)
  await fsp.writeFile(sidecarPath, 'sidecar')
  await fsp.writeFile(runtimePath, 'runtime')
  const files = {}
  for (const [index, name] of MODEL_FILES.entries()) {
    const content = index === 0 ? firstModel : Buffer.from(`model-${index}`)
    await fsp.writeFile(path.join(modelDir, name), content)
    files[name] = {
      name,
      size: content.length,
      sha256: crypto.createHash('sha256').update(content).digest('hex')
    }
  }
  await fsp.writeFile(path.join(modelDir, 'model.json'), JSON.stringify({ files }))
  const service = new OcrService({ sidecarPath, modelDir, tempDir: path.join(root, 'temp') })
  return { service, modelDir, runtimePath }
}

test('validates the OCR runtime, model manifest, sizes, and hashes', async (t) => {
  const { service, modelDir, runtimePath } = await createModelFixture(t)
  assert.deepEqual(service.getStatus().missingFiles, [])
  assert.equal(service.getStatus().available, true)
  await service.validateFiles()

  await fsp.writeFile(path.join(modelDir, MODEL_FILES[0]), 'tampered')
  await assert.rejects(service.validateFiles(), /大小异常/)
  await fsp.rm(runtimePath)
  assert.ok(service.getStatus().missingFiles.includes('onnxruntime.dll'))
  await assert.rejects(service.validateFiles(), /ONNX Runtime 不存在/)
})

test('caches model digests by file identity so restarts skip re-hashing', async (t) => {
  const { service, modelDir } = await createModelFixture(t)
  const open = t.mock.method(fsp, 'open')
  await service.validateFiles()
  assert.equal(open.mock.callCount(), MODEL_FILES.length, 'first validation hashes every model')
  await service.validateFiles()
  assert.equal(open.mock.callCount(), MODEL_FILES.length, 'second validation reuses cached digests')

  // A same-size rewrite changes identity, so the digest must be recomputed and
  // the tampered file must still be rejected.
  const modelPath = path.join(modelDir, MODEL_FILES[0])
  await fsp.writeFile(modelPath, Buffer.from('model-X'))
  const changedTime = new Date(Date.now() - 5000)
  await fsp.utimes(modelPath, changedTime, changedTime)
  await assert.rejects(service.validateFiles(), /校验失败/)
  await fsp.writeFile(modelPath, Buffer.from('model-0'))
  await fsp.utimes(modelPath, changedTime, changedTime)
  await service.validateFiles()
  assert.equal(service.validatedModelHashes.size, MODEL_FILES.length, 'a new identity replaces the previous entry for its path')
})

test('reports missing and malformed OCR model components', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'highlighter-ocr-invalid-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  const service = new OcrService({
    sidecarPath: path.join(root, 'sidecar.exe'),
    modelDir: path.join(root, 'models'),
    tempDir: path.join(root, 'temp')
  })
  await assert.rejects(service.validateFiles(), /OCR 组件不存在/)
  await fsp.writeFile(service.sidecarPath, 'sidecar')
  await fsp.mkdir(service.modelDir)
  await assert.rejects(service.validateFiles(), /OCR 模型不完整/)
  for (const name of MODEL_FILES) await fsp.writeFile(path.join(service.modelDir, name), name)
  await fsp.writeFile(path.join(root, 'onnxruntime.dll'), 'runtime')
  await assert.rejects(service.validateFiles(), /模型清单不存在/)
  const manifestPath = path.join(service.modelDir, 'model.json')
  for (const invalid of ['{invalid', 'null', '{"files": {}}']) {
    await fsp.writeFile(manifestPath, invalid)
    await assert.rejects(service.validateFiles(), /模型清单无效/)
  }
})

test('requires sizes and digests for the bundled model manifest', async (t) => {
  const { service, modelDir } = await createModelFixture(t)
  const manifestPath = path.join(modelDir, 'model.json')
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'))
  for (const field of ['size', 'sha256']) {
    const incomplete = structuredClone(manifest)
    delete incomplete.files[MODEL_FILES[0]][field]
    await fsp.writeFile(manifestPath, JSON.stringify(incomplete))
    await assert.rejects(service.validateFiles(), /模型清单无效.*大小或 SHA-256/)
  }
})

test('rejects a model whose path changed after its digest was checked', async (t) => {
  const { service, modelDir } = await createModelFixture(t)
  const firstModelPath = path.join(modelDir, MODEL_FILES[0])
  const secondModelPath = path.join(modelDir, MODEL_FILES[1])
  const open = fsp.open
  t.mock.method(fsp, 'open', async (filePath, ...args) => {
    if (filePath === secondModelPath) {
      await fsp.writeFile(firstModelPath, 'model-X')
      const changedTime = new Date(Date.now() - 5000)
      await fsp.utimes(firstModelPath, changedTime, changedTime)
    }
    return open(filePath, ...args)
  })

  await assert.rejects(service.validateFiles(), { code: 'OCR_MODEL_CHANGED' })
  assert.equal(service.validatedModelHashes.size, 0)
})

test('parses split sidecar messages and settles pending requests', async () => {
  const service = createService(0)
  const logs = []
  service.log = (...args) => logs.push(args.join(' '))
  const resolved = deferred()
  let rejected
  const rejectedPromise = new Promise((resolve) => { rejected = resolve })
  const timer = setTimeout(() => {}, 1000)
  const rejectTimer = setTimeout(() => {}, 1000)
  service.pending.set('ok', { timer, resolve: resolved.resolve, reject: assert.fail })
  service.pending.set('bad', { timer: rejectTimer, resolve: assert.fail, reject: rejected })
  const messages = []

  service.handleStdout(Buffer.from('{"type":"fatal","error":"broken"}\nnot-json\n{"id":"ok","ok":true,"result":{"text":"yes"}}'), (message) => messages.push(message))
  assert.equal(service.pending.has('ok'), true, 'partial lines stay buffered')
  service.handleStdout(Buffer.from('\n{"id":"bad","ok":false,"error":"no text"}\n'), (message) => messages.push(message))

  assert.deepEqual(await resolved.promise, { text: 'yes' })
  assert.equal((await rejectedPromise).message, 'no text')
  assert.equal(service.pending.size, 0)
  assert.ok(logs.some((entry) => entry.includes('OCR fatal')))
  assert.ok(logs.some((entry) => entry.includes('Invalid OCR response')))
  assert.equal(messages.length, 3)
})

test('writes bounded requests and handles responses, write failures, and timeouts', async () => {
  const service = createService(0)
  await assert.rejects(service.request({ action: 'recognize' }), /尚未就绪/)
  const writes = []
  service.ready = true
  service.process = {
    killed: false,
    stdin: {
      write(line, callback) {
        writes.push(line)
        callback()
      }
    }
  }
  const request = service.request({ action: 'recognize' }, 1000)
  const id = JSON.parse(writes[0]).id
  service.handleStdout(Buffer.from(`${JSON.stringify({ id, ok: true, result: { text: 'done' } })}\n`), () => {})
  assert.deepEqual(await request, { text: 'done' })

  service.process.stdin.write = (_line, callback) => callback(new Error('pipe closed'))
  await assert.rejects(service.request({ action: 'recognize' }, 1000), /pipe closed/)
  service.process.stdin.write = () => {}
  await assert.rejects(service.request({ action: 'recognize' }, 5), /识别超时/)
  assert.equal(service.pending.size, 0)
})

test('coalesces recognition, returns cached copies, and evicts old results', async () => {
  const service = createService(0)
  const first = deferred()
  let calls = 0
  service.recognizeUncached = async () => {
    calls++
    return first.promise
  }
  const image = Buffer.from('same-image')
  const recognition = service.recognize(image, { minConfidence: 0.4 })
  const duplicate = service.recognize(image, { minConfidence: 0.4 })
  assert.equal(calls, 1)
  first.resolve({ text: 'cached value', durationMs: 9 })
  assert.deepEqual(await recognition, { text: 'cached value', durationMs: 9 })
  assert.deepEqual(await duplicate, { text: 'cached value', durationMs: 9 })
  assert.deepEqual(await service.recognize(image, { minConfidence: 0.4 }), { text: 'cached value', durationMs: 0, cached: true })

  service.cacheLimit = 1
  service.recognizeUncached = async () => ({ text: 'second' })
  await service.recognize(Buffer.from('other-image'))
  assert.equal(service.resultCache.size, 1)
})

test('foreground OCR runs ahead of history waiting for the same cold sidecar', async () => {
  const service = createService(0)
  const startup = deferred()
  const foreground = deferred()
  const order = []
  service.ensureStarted = () => startup.promise
  service.recognizeUncached = async (image) => {
    await service.ensureStarted()
    const name = image.toString()
    order.push(name)
    if (name === 'capture') await foreground.promise
    return { text: name }
  }

  const history = service.recognize(Buffer.from('history'), { background: true })
  assert.equal(service.stopIfIdle(), false, 'a history job waiting for startup still owns the sidecar')
  const capture = service.recognize(Buffer.from('capture'))
  startup.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(order, ['capture'])
  foreground.resolve()
  assert.deepEqual(await capture, { text: 'capture' })
  assert.deepEqual(await history, { text: 'history' })
  assert.deepEqual(order, ['capture', 'history'])
})

test('cancelling history admission leaves active foreground OCR untouched', async () => {
  const service = createService(0)
  const foreground = deferred()
  const order = []
  service.ensureStarted = async () => {}
  service.recognizeUncached = async (image) => {
    order.push(image.toString())
    return foreground.promise
  }

  const capture = service.recognize(Buffer.from('capture'))
  const controller = new AbortController()
  const history = service.recognize(Buffer.from('history'), { background: true, signal: controller.signal })
  await new Promise((resolve) => setImmediate(resolve))
  controller.abort()
  await assert.rejects(history, { name: 'AbortError' })
  assert.deepEqual(order, ['capture'])
  foreground.resolve({ text: 'capture' })
  assert.deepEqual(await capture, { text: 'capture' })
})

test('stopping rejects a history job that has not reached the sidecar', async () => {
  const service = createService(0)
  const startup = deferred()
  service.ensureStarted = () => startup.promise
  service.recognizeUncached = () => assert.fail('stopped history should not reach recognition')
  const history = service.recognize(Buffer.from('history'), { background: true })
  service.stop()
  await assert.rejects(history, { code: 'OCR_STOPPED' })
  startup.resolve()
  assert.equal(service.isBusy(), false)
})

test('shares startup work and shuts down an active sidecar', async () => {
  const service = createService(0)
  const startup = deferred()
  let starts = 0
  service.start = () => { starts++; return startup.promise }
  const first = service.ensureStarted()
  const second = service.ensureStarted()
  assert.equal(starts, 1)
  startup.resolve()
  await Promise.all([first, second])
  assert.equal(service.startTask, null)

  const writes = []
  const child = {
    killed: false,
    stdin: { write: (line) => { writes.push(line); child.killed = true } },
    kill: () => { child.killed = true }
  }
  service.process = child
  service.ready = true
  service.stop()
  assert.match(writes[0], /"action":"shutdown"/)
  assert.equal(service.process, null)
  assert.equal(service.ready, false)
})

test('prewarm and recognition share validation and the same sidecar', async (t) => {
  const service = createService(0)
  const validation = deferred()
  const validate = t.mock.method(service, 'validateFiles', () => validation.promise)
  const child = createFakeGenerationChild()
  const spawnSidecar = t.mock.method(service, 'spawnSidecar', () => {
    queueMicrotask(() => child.stdout.emit('data', Buffer.from('{"type":"ready","protocol":{"imageTransfer":"stdin-frame-v1"}}\n')))
    return child
  })
  t.mock.method(service, 'requestFrame', async () => ({ text: 'recognized' }))
  t.after(() => service.stop())

  const prewarm = service.ensureStarted()
  const recognition = service.recognize(Buffer.from('image'))
  assert.equal(validate.mock.callCount(), 1)
  assert.equal(spawnSidecar.mock.callCount(), 0, 'the model must pass validation before any spawn')
  assert.equal(service.stopIfIdle(), false, 'disabling prewarm leaves the accepted recognition running')
  validation.resolve()
  await prewarm
  assert.deepEqual(await recognition, { text: 'recognized' })
  assert.equal(spawnSidecar.mock.callCount(), 1)
})

test('stopping during a model read closes the handle before restarting', async (t) => {
  const chunkBytes = 256 * 1024
  const { service } = await createModelFixture(t, Buffer.alloc(chunkBytes * 2 + 1, 7))
  const reading = deferred()
  const resume = deferred()
  const readLengths = []
  const open = fsp.open
  let openHandles = 0
  let peakHandles = 0
  let opened = 0
  let closed = 0
  t.mock.method(fsp, 'open', async (...args) => {
    const file = await open(...args)
    opened++
    openHandles++
    peakHandles = Math.max(peakHandles, openHandles)
    return {
      stat: () => file.stat(),
      async read(buffer, offset, length, position) {
        readLengths.push(length)
        if (readLengths.length === 1) {
          reading.resolve()
          await resume.promise
        }
        return file.read(buffer, offset, length, position)
      },
      async close() {
        await file.close()
        closed++
        openHandles--
      }
    }
  })
  const child = createFakeGenerationChild()
  const spawnSidecar = t.mock.method(service, 'spawnSidecar', () => {
    queueMicrotask(() => child.stdout.emit('data', Buffer.from('{"type":"ready"}\n')))
    return child
  })
  t.after(() => service.stop())

  const stopped = assert.rejects(service.ensureStarted(), { code: 'OCR_STOPPED' })
  await reading.promise
  const drained = service.stop()
  const restarted = service.ensureStarted()
  try {
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(opened, 1)
    assert.equal(spawnSidecar.mock.callCount(), 0)
  } finally {
    resume.resolve()
  }
  await Promise.all([stopped, drained, restarted])
  assert.equal(spawnSidecar.mock.callCount(), 1)
  assert.equal(peakHandles, 1)
  assert.equal(opened, closed)
  assert.deepEqual(readLengths, [chunkBytes, chunkBytes, chunkBytes, 1, 7, 7])
  assert.equal(service.startTask, null)
})

test('startup can retry after the sidecar exits before the ready message', async (t) => {
  const service = createService(0)
  t.mock.method(service, 'validateFiles', async () => {})
  const failedChild = createFakeGenerationChild()
  const readyChild = createFakeGenerationChild()
  let attempts = 0
  t.mock.method(service, 'spawnSidecar', () => {
    if (++attempts === 1) {
      queueMicrotask(() => failedChild.emit('exit', 1))
      return failedChild
    }
    queueMicrotask(() => readyChild.stdout.emit('data', Buffer.from('{"type":"ready"}\n')))
    return readyChild
  })
  t.after(() => service.stop())

  await assert.rejects(service.ensureStarted(), /异常退出/)
  assert.equal(service.process, null)
  await service.ensureStarted()
  assert.equal(service.process, readyChild)
  assert.equal(service.ready, true)
})

test('stop during a handshake waits for child exit before a replacement starts', async (t) => {
  const service = createService(0)
  const firstSpawned = deferred()
  const retiring = createFakeGenerationChild()
  retiring.pid = 12345
  const replacement = createFakeGenerationChild()
  t.mock.method(service, 'validateFiles', async () => {})
  let spawns = 0
  t.mock.method(service, 'spawnSidecar', () => {
    if (++spawns === 1) {
      firstSpawned.resolve()
      return retiring
    }
    queueMicrotask(() => replacement.stdout.emit('data', Buffer.from('{"type":"ready"}\n')))
    return replacement
  })
  t.after(() => service.stop())

  const cancelled = assert.rejects(service.ensureStarted(), { code: 'OCR_STOPPED' })
  await firstSpawned.promise
  let stopResolved = false
  service.resultCache.set('old-result', {})
  service.validatedModelHashes.set('old-model', {})
  const stopped = service.stop({ clearCaches: true }).then(() => { stopResolved = true })
  const restarted = service.ensureStarted()
  try {
    retiring.stdout.emit('data', Buffer.from('{"type":"ready"}\n'))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(service.ready, false)
    assert.equal(spawns, 1)
    assert.equal(stopResolved, false)
    assert.equal(service.resultCache.size, 0)
    assert.equal(service.validatedModelHashes.size, 0)
  } finally {
    retiring.emit('exit', 0)
  }
  await Promise.all([cancelled, stopped, restarted])
  assert.equal(spawns, 2)
  assert.equal(service.process, replacement)
  assert.equal(service.retiringProcess, null)
})

// ===================== DEV-06: stdin binary image frames =====================

// A protocol-faithful fake sidecar over real pipes: it parses the same frame
// layout as native/ocr/src/main.rs, verifies the exact body bytes, and can crash
// mid-request to exercise the fresh-handshake recovery path.
const FAKE_SIDECAR_SOURCE = String.raw`
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const modelIndex = process.argv.indexOf('--model-dir')
const root = modelIndex >= 0 ? process.argv[modelIndex + 1] : ''
let config = {}
try { config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8')) } catch {}
fs.appendFileSync(path.join(root, 'starts.log'), 'start\n')
const starts = fs.readFileSync(path.join(root, 'starts.log'), 'utf8').trim().split('\n').length
const expected = config.expectedImageHex ? Buffer.from(config.expectedImageHex, 'hex') : null
let framesSeen = 0
function reply(value) { process.stdout.write(JSON.stringify(value) + '\n') }
function fakeResult(text) {
  return { text: text, imageWidth: 3, imageHeight: 2, durationMs: 1, textBlocks: [{ text: 'fake', boxPoints: [{ x: 4, y: 5 }] }] }
}
function handleLine(line) {
  const request = JSON.parse(line)
  if (request.action === 'shutdown') {
    reply({ id: request.id, ok: true })
    setTimeout(function () { process.exit(0) }, 5)
    return
  }
  if (!request.imagePath || !fs.existsSync(request.imagePath)) {
    reply({ id: request.id, ok: false, error: 'missing-image-path' })
    return
  }
  const body = fs.readFileSync(request.imagePath)
  if (expected && !body.equals(expected)) {
    reply({ id: request.id, ok: false, error: 'legacy-body-mismatch' })
    return
  }
  reply({ id: request.id, ok: true, result: fakeResult('fake-legacy:' + body.length) })
}
function frameLoop(buffer) {
  for (;;) {
    if (buffer.length === 0) return buffer
    if (buffer[0] === 0x7b) {
      const newline = buffer.indexOf(10)
      if (newline < 0) return buffer
      const line = buffer.subarray(0, newline).toString('utf8')
      buffer = buffer.subarray(newline + 1)
      handleLine(line)
      if (line.indexOf('shutdown') >= 0) return buffer
      continue
    }
    if (buffer.length < 16) return buffer
    if (buffer.subarray(0, 4).toString('ascii') !== 'HLOC') {
      reply({ ok: false, error: 'bad-magic' })
      process.exit(4)
    }
    const headerLength = buffer.readUInt32LE(8)
    const bodyLength = buffer.readUInt32LE(12)
    if (buffer.length < 16 + headerLength + bodyLength) return buffer
    const header = JSON.parse(buffer.subarray(16, 16 + headerLength).toString('utf8'))
    const body = buffer.subarray(16 + headerLength, 16 + headerLength + bodyLength)
    buffer = buffer.subarray(16 + headerLength + bodyLength)
    framesSeen += 1
    if (config.crashOnFirstFrame && starts === 1 && framesSeen === 1) process.exit(7)
    if (expected && framesSeen === 1 && !body.equals(expected)) {
      reply({ id: header.id, ok: false, error: 'body-mismatch' })
      continue
    }
    if (config.delayFirstResponseMs && framesSeen === 1) {
      // A sidecar that is slow to produce the first recognition result: the
      // frame bytes are fully written, only the reply is late.
      setTimeout(function () {
        reply({ id: header.id, ok: true, result: fakeResult('fake-frame:' + bodyLength) })
      }, config.delayFirstResponseMs)
      continue
    }
    if (header.action !== 'recognize') {
      reply({ id: header.id, ok: false, error: 'bad-action' })
      continue
    }
    reply({ id: header.id, ok: true, result: fakeResult('fake-frame:' + bodyLength) })
  }
}
if (config.mode === 'legacy') {
  reply({ type: 'ready', engine: 'paddleocr', model: 'fake-legacy', initDurationMs: 1 })
  let buffered = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', function (chunk) {
    buffered += chunk
    for (;;) {
      const newline = buffered.indexOf('\n')
      if (newline < 0) return
      const line = buffered.slice(0, newline).trim()
      buffered = buffered.slice(newline + 1)
      if (line) handleLine(line)
    }
  })
} else {
  reply({ type: 'ready', engine: 'paddleocr', model: 'fake', initDurationMs: 1, protocol: { imageTransfer: 'stdin-frame-v1', maxFrameBodyBytes: 67108864 } })
  const diesMidWrite = config.exitAfterFirstChunkMs && (!config.exitOnlyOnFirstStart || starts === 1)
  if (diesMidWrite) {
    // Models a sidecar that dies while the parent is still writing one frame:
    // take one chunk of stdin (so the frame write has definitely started), stop
    // draining the pipe, then exit, which breaks the pipe mid-write.
    process.stdin.once('data', function () {
      process.stdin.pause()
      setTimeout(function () { process.exit(0) }, config.exitAfterFirstChunkMs)
    })
  } else {
    let buffered = Buffer.alloc(0)
    process.stdin.on('data', function (chunk) {
      buffered = Buffer.concat([buffered, chunk])
      buffered = frameLoop(buffered)
    })
  }
}
`

async function createFakeSidecarHarness(t, config, serviceOptions = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'highlighter-ocr-frames-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  const scriptPath = path.join(root, 'fake-sidecar.js')
  await fsp.writeFile(scriptPath, FAKE_SIDECAR_SOURCE)
  await fsp.writeFile(path.join(root, 'config.json'), JSON.stringify(config))
  const service = new OcrService({
    sidecarPath: path.join(root, 'missing-sidecar.exe'),
    modelDir: root,
    tempDir: path.join(root, 'temp'),
    idleTimeoutMs: 0,
    log: () => {},
    ...serviceOptions
  })
  service.validateFiles = () => {}
  service.spawnSidecar = () => spawn(process.execPath, [scriptPath, '--model-dir', root], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  t.after(() => service.stop())
  return { service, root }
}

test('DEV-06 image frames are self-describing and carry the exact PNG bytes', () => {
  const image = Buffer.from('89504e470d0a1a0a-not-really-a-png-body')
  const frame = encodeImageFrame({ id: 'req-1', action: 'recognize', scaleFactor: 1.25, minConfidence: 0.4 }, image)
  assert.equal(frame.subarray(0, 4).toString('ascii'), IMAGE_FRAME.magic)
  assert.equal(frame.readUInt8(4), IMAGE_FRAME.version)
  assert.equal(frame.readUInt8(5), IMAGE_FRAME.kind)
  assert.equal(frame.readUInt16LE(6), 0)
  const headerLength = frame.readUInt32LE(8)
  const bodyLength = frame.readUInt32LE(12)
  const header = JSON.parse(frame.subarray(IMAGE_FRAME.fixedBytes, IMAGE_FRAME.fixedBytes + headerLength).toString('utf8'))
  assert.deepEqual(header, { id: 'req-1', action: 'recognize', scaleFactor: 1.25, minConfidence: 0.4 })
  assert.equal(bodyLength, image.length)
  assert.equal(frame.length, IMAGE_FRAME.fixedBytes + headerLength + bodyLength)
  assert.deepEqual(frame.subarray(IMAGE_FRAME.fixedBytes + headerLength), image)
  assert.throws(() => encodeImageFrame({ id: 'x' }, Buffer.alloc(0)), /empty/)
  assert.throws(() => encodeImageFrame({ id: 'x'.repeat(IMAGE_FRAME.headerLimit) }, image), /header exceeds/)
  assert.throws(() => encodeImageFrame({ id: 'x' }, 'not-a-buffer'), /Buffer/)
})

test('DEV-06 negotiates the binary frame protocol from the ready announcement', () => {
  const service = createService(0)
  assert.equal(service.imageTransfer, null)
  service.handleReadyMessage({ type: 'ready', engine: 'paddleocr', model: 'legacy', initDurationMs: 1 })
  assert.equal(service.imageTransfer, null, 'an old sidecar without a protocol member keeps the legacy path')
  service.handleReadyMessage({ type: 'ready', protocol: { imageTransfer: 'stdin-frame-v1', maxFrameBodyBytes: 4096 } })
  assert.equal(service.imageTransfer, IMAGE_FRAME.imageTransfer)
  assert.equal(service.frameBodyLimit, 4096)
  service.handleReadyMessage({ type: 'ready', protocol: { imageTransfer: 'stdin-frame-v2' } })
  assert.equal(service.imageTransfer, null, 'an unknown protocol token falls back to the legacy path')
  service.handleReadyMessage({
    type: 'ready',
    protocol: { imageTransfer: IMAGE_FRAME.imageTransfer, maxFrameBodyBytes: 2 ** 40 }
  })
  assert.equal(service.frameBodyLimit, IMAGE_FRAME.bodyLimit, 'the advertised body limit is clamped locally')
})

test('DEV-06 the binary path writes zero temporary PNGs and never creates the temp directory', async () => {
  const service = createService(0)
  service.ensureStarted = async () => {}
  service.ready = true
  service.process = { killed: false }
  service.imageTransfer = IMAGE_FRAME.imageTransfer
  const writes = []
  const unlinks = []
  const mkdirs = []
  const realWriteFile = fs.promises.writeFile
  const realUnlink = fs.promises.unlink
  const realMkdir = fs.promises.mkdir
  fs.promises.writeFile = async (...args) => { writes.push(args[0]); return realWriteFile(...args) }
  fs.promises.unlink = async (...args) => { unlinks.push(args[0]); return realUnlink(...args) }
  fs.promises.mkdir = async (...args) => { mkdirs.push(args[0]); return realMkdir(...args) }
  try {
    const framed = []
    service.requestFrame = async (payload, imageBuffer) => {
      framed.push({ payload, imageBuffer })
      return { text: 'binary' }
    }
    const image = Buffer.from('png-binary')
    const result = await service.recognizeUncached(image, { scaleFactor: 1.5, detectAngle: true, maxSide: 2048, minConfidence: 0.3 })
    assert.deepEqual(result, { text: 'binary' })
    assert.equal(framed.length, 1)
    assert.deepEqual(framed[0].payload, {
      action: 'recognize',
      scaleFactor: 1.5,
      detectAngle: true,
      maxSide: 2048,
      minConfidence: 0.3
    })
    assert.equal(framed[0].imageBuffer, image, 'the buffer is forwarded without a temp-file round trip')
  } finally {
    fs.promises.writeFile = realWriteFile
    fs.promises.unlink = realUnlink
    fs.promises.mkdir = realMkdir
  }
  assert.deepEqual(writes, [], 'no temp PNG write on the binary path')
  assert.deepEqual(unlinks, [])
  assert.deepEqual(mkdirs, [], 'the temp directory is not even created')
})

test('DEV-06 the legacy imagePath path writes exactly one temp PNG and cleans up on success and failure', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'highlighter-ocr-legacy-temp-'))
  t.after(() => fsp.rm(tempDir, { recursive: true, force: true }))
  const service = new OcrService({ sidecarPath: 'sidecar.exe', modelDir: 'models', tempDir })
  service.ensureStarted = async () => {}
  service.ready = true
  service.process = { killed: false }
  const writes = []
  const unlinks = []
  const realWriteFile = fs.promises.writeFile
  const realUnlink = fs.promises.unlink
  fs.promises.writeFile = async (file, data) => { writes.push({ file, data: Buffer.from(data) }); return realWriteFile(file, data) }
  fs.promises.unlink = async (file) => { unlinks.push(file); return realUnlink(file) }
  const image = Buffer.from('legacy-png-bytes')
  try {
    service.request = async (payload) => {
      assert.equal(payload.action, 'recognize')
      assert.match(payload.imagePath, /\.png$/)
      assert.ok(fs.existsSync(payload.imagePath), 'the temp PNG exists while the legacy request is in flight')
      return { text: 'legacy-success' }
    }
    assert.deepEqual(await service.recognizeUncached(image, { scaleFactor: 2 }), { text: 'legacy-success' })
    assert.equal(writes.length, 1)
    assert.deepEqual(writes[0].data, image)
    assert.equal(unlinks.length, 1)
    assert.deepEqual(writes[0].file, unlinks[0])
    assert.deepEqual(fs.readdirSync(tempDir), [], 'the success path removes the temp PNG')

    service.request = async () => { throw new Error('legacy failure') }
    await assert.rejects(service.recognizeUncached(image, { scaleFactor: 2 }), /legacy failure/)
    assert.equal(writes.length, 2)
    assert.equal(unlinks.length, 2)
    assert.deepEqual(fs.readdirSync(tempDir), [], 'the failure path removes the temp PNG')
  } finally {
    fs.promises.writeFile = realWriteFile
    fs.promises.unlink = realUnlink
  }
})

test('DEV-06 a failed frame write drops the sidecar and rejects its pending requests', async () => {
  const service = createService(0)
  let killed = false
  const child = {
    killed: false,
    kill: () => { killed = true },
    stdin: { on() {}, removeListener() {}, write: (_frame, callback) => callback(new Error('EPIPE')) }
  }
  service.process = child
  service.ready = true
  service.imageTransfer = IMAGE_FRAME.imageTransfer
  await assert.rejects(service.requestFrame({ action: 'recognize' }, Buffer.from('img')), /EPIPE/)
  assert.equal(killed, true, 'a half-written frame drops the sidecar process')
  assert.equal(service.process, null)
  assert.equal(service.ready, false)
  assert.equal(service.imageTransfer, null)
  assert.equal(service.pending.size, 0)
})

test('DEV-06 frames are queued so a slow pipe cannot interleave headers and bodies', async () => {
  const service = createService(0)
  const writes = []
  let releaseFirst
  const child = {
    killed: false,
    kill() {},
    stdin: {
      on() {},
      removeListener() {},
      write(frame, callback) {
        writes.push(frame)
        if (writes.length === 1) {
          releaseFirst = callback
          return false
        }
        callback()
        return true
      }
    }
  }
  service.process = child
  service.ready = true
  service.imageTransfer = IMAGE_FRAME.imageTransfer
  const first = service.requestFrame({ action: 'recognize' }, Buffer.from('first'))
  const second = service.requestFrame({ action: 'recognize' }, Buffer.from('second'))
  await delay(10)
  assert.equal(writes.length, 1, 'the second frame waits for the first write to flush')
  assert.equal(typeof releaseFirst, 'function')
  releaseFirst()
  await delay(10)
  assert.equal(writes.length, 2)
  const ids = writes.map((frame) => {
    const headerLength = frame.readUInt32LE(8)
    const bodyLength = frame.readUInt32LE(12)
    assert.equal(frame.length, IMAGE_FRAME.fixedBytes + headerLength + bodyLength)
    return JSON.parse(frame.subarray(IMAGE_FRAME.fixedBytes, IMAGE_FRAME.fixedBytes + headerLength).toString('utf8')).id
  })
  for (const id of ids) {
    service.handleStdout(Buffer.from(`${JSON.stringify({ id, ok: true, result: { text: id } })}\n`), () => {})
  }
  assert.deepEqual(await first, { text: ids[0] })
  assert.deepEqual(await second, { text: ids[1] })
})

test('DEV-06 a real pipe sidecar receives exact binary frames and JSON responses still parse', async (t) => {
  const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5])
  const { service, root } = await createFakeSidecarHarness(t, {
    mode: 'frames',
    expectedImageHex: image.toString('hex')
  })
  const first = await service.recognize(image, { scaleFactor: 1 })
  assert.equal(first.text, `fake-frame:${image.length}`)
  assert.deepEqual(first.textBlocks, [{ text: 'fake', boxPoints: [{ x: 4, y: 5 }] }], 'textBlocks coordinates are unchanged')
  assert.equal(service.imageTransfer, IMAGE_FRAME.imageTransfer)

  const secondImage = Buffer.from('second-image')
  const second = await service.recognize(secondImage)
  assert.equal(second.text, `fake-frame:${secondImage.length}`)
  assert.equal(service.resultCache.size, 2)

  const starts = fs.readFileSync(path.join(root, 'starts.log'), 'utf8').trim().split('\n')
  assert.equal(starts.length, 1, 'binary frames reuse the same sidecar process')
  assert.equal(fs.existsSync(path.join(root, 'temp')), false, 'the binary path creates no temp directory')
})

test('DEV-06 a crashed sidecar rejects pending work and recovers through a fresh handshake', async (t) => {
  const { service, root } = await createFakeSidecarHarness(t, { mode: 'frames', crashOnFirstFrame: true })
  await assert.rejects(service.recognize(Buffer.from('crash-image')))
  assert.equal(service.process, null)
  assert.equal(service.pending.size, 0)
  assert.equal(service.imageTransfer, null, 'the negotiated capability is dropped with the process')

  const secondImage = Buffer.from('second-attempt')
  const recovered = await service.recognize(secondImage)
  assert.equal(recovered.text, `fake-frame:${secondImage.length}`)
  const starts = fs.readFileSync(path.join(root, 'starts.log'), 'utf8').trim().split('\n')
  assert.equal(starts.length, 2, 'recovery spawns one fresh sidecar handshake')
})

test('DEV-06 a late frame write failure after recognition timeouts recycles the generation', async (t) => {
  // Reviewer P1-04 timing: the sidecar stops reading, two frame requests time
  // out, and only then does the first frame's write report a failure. The
  // already-timed-out first write must still discard the pipe, the second frame
  // queued behind it must never be written, and the next recognition must start
  // over with a fresh handshake.
  const { service, root } = await createFakeSidecarHarness(t, { mode: 'frames' })
  await service.ensureStarted()
  const oldChild = service.process
  assert.ok(oldChild, 'the fake sidecar finished its handshake')

  const oldPipeFrames = []
  let releaseStalledWrite = null
  const originalWrite = oldChild.stdin.write.bind(oldChild.stdin)
  // A sidecar that stopped reading never calls back the pending write: keep the
  // first frame's callback parked exactly like a pipe that is not draining.
  oldChild.stdin.write = (chunk, callback) => {
    if (!Buffer.isBuffer(chunk)) return originalWrite(chunk, callback)
    oldPipeFrames.push(Buffer.from(chunk))
    if (oldPipeFrames.length === 1) {
      releaseStalledWrite = callback
      return false
    }
    callback(new Error('EPIPE'))
    return false
  }
  let killCount = 0
  const originalKill = oldChild.kill.bind(oldChild)
  oldChild.kill = (...args) => {
    killCount += 1
    return originalKill(...args)
  }
  t.after(() => {
    try {
      if (oldChild.exitCode === null && !oldChild.killed) originalKill()
    } catch {}
  })

  const firstImage = Buffer.from('first-frame-image')
  const secondImage = Buffer.from('second-frame-image')
  const first = service.requestFrame({ action: 'recognize' }, firstImage, 25)
  const second = service.requestFrame({ action: 'recognize' }, secondImage, 25)
  await assert.rejects(first, /OCR recognition timed out/)
  await assert.rejects(second, /OCR recognition timed out/)
  assert.equal(service.pending.size, 0, 'both recognition results timed out before the write error')
  assert.equal(oldPipeFrames.length, 1, 'the stalled pipe only saw the first frame so far')
  assert.equal(typeof releaseStalledWrite, 'function')

  releaseStalledWrite(new Error('EPIPE'))
  assert.ok(await waitFor(() => service.process === null), 'the late write error discards the stale generation')
  assert.equal(killCount, 1, 'the stale sidecar is killed exactly once')
  assert.equal(service.ready, false)
  assert.equal(service.imageTransfer, null)
  assert.equal(service.pending.size, 0)
  assert.equal(oldPipeFrames.length, 1, 'the second frame was never written into the desynchronised pipe')
  const stalledFrame = oldPipeFrames[0]
  const headerLength = stalledFrame.readUInt32LE(8)
  const bodyLength = stalledFrame.readUInt32LE(12)
  const stalledHeader = JSON.parse(stalledFrame.subarray(IMAGE_FRAME.fixedBytes, IMAGE_FRAME.fixedBytes + headerLength).toString('utf8'))
  assert.equal(stalledHeader.action, 'recognize')
  assert.equal(bodyLength, firstImage.length)
  assert.deepEqual(stalledFrame.subarray(IMAGE_FRAME.fixedBytes + headerLength), firstImage)

  // A late exit from the discarded child must not clear anything, and the next
  // recognition has to negotiate a brand new process before writing again.
  assert.ok(await waitFor(() => oldChild.exitCode !== null || oldChild.signalCode !== null))
  service.handleExit(oldChild, new Error('late exit event'))
  assert.equal(service.process, null)
  assert.equal(service.ready, false)

  const recoveredImage = Buffer.from('recovered-image')
  const recovered = await service.recognize(recoveredImage)
  assert.equal(recovered.text, `fake-frame:${recoveredImage.length}`)
  const newChild = service.process
  assert.notEqual(newChild, oldChild)
  assert.equal(service.ready, true)
  assert.equal(service.imageTransfer, IMAGE_FRAME.imageTransfer)
  const starts = fs.readFileSync(path.join(root, 'starts.log'), 'utf8').trim().split('\n')
  assert.equal(starts.length, 2, 'the next recognition established exactly one fresh handshake')

  // Stragglers from the old generation stay inert once the replacement is up.
  service.handleExit(oldChild, new Error('late exit event'))
  assert.equal(service.discardProcess(oldChild, new Error('late write error')), false)
  assert.equal(service.process, newChild)
  assert.equal(service.ready, true)
})

test('DEV-06 a frame write failure cancels the frames queued behind it with a stable error', async (t) => {
  const { service } = await createFakeSidecarHarness(t, { mode: 'frames' })
  await service.ensureStarted()
  const child = service.process
  const pipeFrames = []
  let releaseFirstWrite = null
  const originalWrite = child.stdin.write.bind(child.stdin)
  child.stdin.write = (chunk, callback) => {
    if (!Buffer.isBuffer(chunk)) return originalWrite(chunk, callback)
    pipeFrames.push(Buffer.from(chunk))
    if (pipeFrames.length === 1) {
      releaseFirstWrite = callback
      return false
    }
    callback(new Error('EPIPE'))
    return false
  }
  let killCount = 0
  const originalKill = child.kill.bind(child)
  child.kill = (...args) => {
    killCount += 1
    return originalKill(...args)
  }
  t.after(() => {
    try {
      if (child.exitCode === null && !child.killed) originalKill()
    } catch {}
  })

  const first = service.requestFrame({ action: 'recognize' }, Buffer.from('blocking-frame'), 120000)
  const queued = service.requestFrame({ action: 'recognize' }, Buffer.from('queued-frame'), 120000)
  const queuedRejection = assert.rejects(queued, (error) => error.code === 'OCR_SIDECAR_RECYCLED' && /recycled/.test(error.message))
  assert.equal(service.pending.size, 2)
  assert.ok(await waitFor(() => pipeFrames.length === 1), 'the first frame is parked on the stalled write')

  releaseFirstWrite(new Error('EPIPE'))
  await assert.rejects(first, /EPIPE/)
  await queuedRejection
  assert.equal(killCount, 1)
  assert.equal(service.process, null)
  assert.equal(service.pending.size, 0)
  assert.equal(pipeFrames.length, 1, 'the queued frame was cancelled before touching the broken pipe')
})

test('DEV-06 a new main falls back to the legacy imagePath protocol against an old sidecar', async (t) => {
  const image = Buffer.from('legacy-pipe-image')
  const { service, root } = await createFakeSidecarHarness(t, {
    mode: 'legacy',
    expectedImageHex: image.toString('hex')
  })
  const result = await service.recognize(image)
  assert.equal(result.text, `fake-legacy:${image.length}`)
  assert.equal(service.imageTransfer, null, 'an old sidecar advertises no capability')
  const tempDir = path.join(root, 'temp')
  assert.ok(fs.existsSync(tempDir), 'the legacy path uses the temp directory')
  assert.deepEqual(fs.readdirSync(tempDir), [], 'the temp PNG is removed after a successful legacy call')
})
// ===================== P1-2 / P2-4: stdin lifecycle and frame expiry =========

// Records every pending entry as it is registered so tests can observe the
// per-request frame state after the recognition result has already timed out
// (the pending entry itself is gone by then).
function trackPendingRecords(service) {
  const records = []
  const pendingSet = service.pending.set.bind(service.pending)
  service.pending.set = (id, entry) => {
    records.push(entry)
    return pendingSet(id, entry)
  }
  return records
}

// A generation-shaped fake child for start(): only the stream/lifecycle surface
// OcrService touches, so stdin events can be injected deterministically.
function createFakeGenerationChild() {
  const { EventEmitter } = require('node:events')
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stderr.setEncoding = () => {}
  child.killed = false
  child.kill = () => { child.killed = true }
  child.stdin = new EventEmitter()
  child.stdin.write = (_line, callback) => { if (callback) callback() }
  return child
}

test('DEV-06 a stdin error after a legacy JSON-line write callback is handled once and reclaims the generation', async (t) => {
  // Reproduces the reviewer P1-2 event order without a real pipe: Node reports
  // the broken pipe to the write callback first and then emits 'error' on the
  // same stdin stream. The old writeFrame removed the only listener in its
  // callback, so that second event was unhandled and killed the process.
  const service = createService(0)
  service.validateFiles = () => {}
  const child = createFakeGenerationChild()
  service.spawnSidecar = () => child
  let reclaimed = 0
  let killCount = 0
  const originalDiscard = service.discardProcess.bind(service)
  service.discardProcess = (target, error) => {
    const result = originalDiscard(target, error)
    if (result) reclaimed += 1
    return result
  }
  child.kill = () => { killCount += 1; child.killed = true }
  t.after(() => service.stop())

  const started = service.ensureStarted()
  queueMicrotask(() => child.stdout.emit('data', Buffer.from('{"type":"ready"}\n')))
  await started
  assert.equal(service.ready, true)

  const request = service.request({ action: 'recognize' }, 1000)
  assert.equal(service.pending.size, 1)
  const streamError = Object.assign(new Error('write EOF'), { code: 'EOF', syscall: 'write' })
  assert.doesNotThrow(() => child.stdin.emit('error', streamError), 'the stdin error must never be unhandled')
  await assert.rejects(request, (error) => error.code === 'OCR_SIDECAR_RECYCLED')
  assert.equal(reclaimed, 1, 'the generation is reclaimed exactly once')
  assert.equal(killCount, 1)
  assert.equal(service.process, null)
  assert.equal(service.ready, false)

  // A late stream error from the same dead generation is swallowed, not fatal.
  assert.doesNotThrow(() => child.stdin.emit('error', Object.assign(new Error('write EOF again'), { code: 'EOF' })))
  assert.equal(reclaimed, 1, 'late events from the discarded generation never reclaim twice')
})

test('DEV-06 a real sidecar that dies mid-write is reclaimed once by the parent without crashing it', async (t) => {
  // Reviewer P1-2 repro: a real Windows child sends the ready line, stops
  // reading stdin and exits. The parent's 8 MiB frame write then fails; the
  // process must survive the stream 'error', reclaim that generation exactly
  // once, and re-handshake for the next recognition.
  const { service, root } = await createFakeSidecarHarness(t, {
    mode: 'frames',
    exitAfterFirstChunkMs: 150,
    exitOnlyOnFirstStart: true
  })
  await service.ensureStarted()
  const firstChild = service.process
  assert.ok(firstChild)
  const records = trackPendingRecords(service)
  let discardReclaims = 0
  let exitReclaims = 0
  let killCount = 0
  const originalDiscard = service.discardProcess.bind(service)
  service.discardProcess = (child, error) => {
    const result = originalDiscard(child, error)
    if (result) discardReclaims += 1
    return result
  }
  const originalHandleExit = service.handleExit.bind(service)
  service.handleExit = (child, error) => {
    const wasCurrent = service.process === child
    const result = originalHandleExit(child, error)
    if (wasCurrent) exitReclaims += 1
    return result
  }
  const originalKill = firstChild.kill.bind(firstChild)
  firstChild.kill = (...args) => { killCount += 1; return originalKill(...args) }
  t.after(() => {
    try { if (firstChild.exitCode === null && !firstChild.killed) firstChild.kill() } catch {}
  })

  await assert.rejects(
    service.recognize(Buffer.alloc(8 * 1024 * 1024)),
    (error) => /EOF|EPIPE|write|异常退出|recycled/i.test(error.message)
  )
  // Give the late exit/stream events their turn before counting reclaims.
  await delay(100)
  assert.equal(discardReclaims + exitReclaims, 1, 'the broken generation is reclaimed exactly once')
  assert.ok(killCount <= 1, 'the broken generation is killed at most once')
  assert.equal(service.process, null)
  assert.equal(service.ready, false)
  assert.equal(service.imageTransfer, null)
  assert.equal(service.pending.size, 0)
  assert.equal(records.length, 1)

  // The next recognition negotiates a brand new sidecar and succeeds.
  const recoveredImage = Buffer.from('recovered-image')
  const recovered = await service.recognize(recoveredImage)
  assert.equal(recovered.text, `fake-frame:${recoveredImage.length}`)
  const starts = fs.readFileSync(path.join(root, 'starts.log'), 'utf8').trim().split('\n')
  assert.equal(starts.length, 2, 'the next recognition established exactly one fresh handshake')
})

test('DEV-06 a fully written frame keeps normal result-timeout semantics without recycling', async (t) => {
  // Reviewer P2-4 timing A: the whole frame is flushed, only inference is slow.
  // The recognition result may time out, but that must not recycle the process
  // and a later recognition must reuse the same handshake.
  const { service, root } = await createFakeSidecarHarness(t, { mode: 'frames', delayFirstResponseMs: 250 })
  await service.ensureStarted()
  const child = service.process
  assert.ok(child)
  const records = trackPendingRecords(service)
  let killCount = 0
  const originalKill = child.kill.bind(child)
  child.kill = (...args) => { killCount += 1; return originalKill(...args) }

  const slow = service.requestFrame({ action: 'recognize' }, Buffer.from('slow-frame-image'), 100)
  await assert.rejects(slow, /OCR recognition timed out/)
  assert.equal(records.length, 1)
  assert.equal(records[0].frameState, 'written', 'the frame bytes were fully flushed before the result timed out')
  assert.equal(service.pending.size, 0)
  assert.equal(service.process, child)
  assert.equal(service.ready, true)
  assert.equal(service.imageTransfer, IMAGE_FRAME.imageTransfer)
  assert.equal(killCount, 0, 'a slow inference result must not recycle the sidecar')
  assert.equal(service.isBusy(), false, 'a fully written frame with no waiting request is not an in-flight write')

  // The late reply for the timed-out id is ignored, and the same process serves
  // the next recognition.
  await delay(350)
  const nextImage = Buffer.from('after-slow-image')
  const next = await service.recognize(nextImage)
  assert.equal(next.text, `fake-frame:${nextImage.length}`)
  assert.equal(killCount, 0)
  assert.equal(service.process, child)
  const starts = fs.readFileSync(path.join(root, 'starts.log'), 'utf8').trim().split('\n')
  assert.equal(starts.length, 1, 'a slow inference keeps the same handshake')
})

test('DEV-06 a recovered pipe never writes a queued frame whose request already expired', async (t) => {
  // Reviewer P2-4 timing B: two frame requests time out while the first frame
  // write is stalled. When the pipe recovers, the second (never-started, now
  // ownerless) frame must not be written; the recovered pipe still serves the
  // next recognition.
  const { service, root } = await createFakeSidecarHarness(t, { mode: 'frames' })
  await service.ensureStarted()
  const child = service.process
  assert.ok(child)
  const records = trackPendingRecords(service)
  const frames = []
  let releaseFirst = null
  const originalWrite = child.stdin.write.bind(child.stdin)
  child.stdin.write = (chunk, callback) => {
    if (!Buffer.isBuffer(chunk)) return originalWrite(chunk, callback)
    frames.push(Buffer.from(chunk))
    if (frames.length === 1) {
      // Park the first write exactly like a pipe that is not draining; the
      // callback is released later to model the pipe recovering.
      releaseFirst = callback
      return false
    }
    return originalWrite(chunk, callback)
  }
  let killCount = 0
  const originalKill = child.kill.bind(child)
  child.kill = (...args) => { killCount += 1; return originalKill(...args) }

  const first = service.requestFrame({ action: 'recognize' }, Buffer.from('first-frame-image'), 25)
  const second = service.requestFrame({ action: 'recognize' }, Buffer.from('second-frame-image'), 25)
  await assert.rejects(first, /OCR recognition timed out/)
  await assert.rejects(second, /OCR recognition timed out/)
  assert.equal(service.pending.size, 0)
  assert.equal(frames.length, 1, 'the stalled pipe only saw the first frame')
  assert.equal(records[0].frameState, 'writing', 'the first frame write is in flight')
  assert.equal(records[1].frameState, 'queued', 'the second frame never started writing')
  assert.equal(service.isBusy(), true, 'a timed-out frame that is still draining keeps the sidecar busy')
  assert.equal(service.stopIfIdle(), false, 'idle reclamation must not kill the sidecar mid-write')
  assert.equal(service.process, child)

  // Recovery: the parked write flushes. The queued frame is expired now, so it
  // is skipped instead of being handed to the pipe.
  releaseFirst()
  assert.ok(await waitFor(() => records[0].frameState === 'written'), 'the first write completed')
  await delay(30)
  assert.equal(frames.length, 1, 'the expired queued frame must not be written after recovery')
  assert.equal(killCount, 0, 'skipping an unwritten frame leaves the pipe synchronised')
  assert.equal(service.process, child)
  assert.equal(service.ready, true)
  assert.equal(service.isBusy(), false)

  const nextImage = Buffer.from('after-recovery-image')
  const next = await service.recognize(nextImage)
  assert.equal(next.text, `fake-frame:${nextImage.length}`)
  assert.equal(service.process, child)
  const starts = fs.readFileSync(path.join(root, 'starts.log'), 'utf8').trim().split('\n')
  assert.equal(starts.length, 1, 'the recovered process serves the next recognition')
})

test('DEV-06 a frame write that never flushes is reclaimed after the stall deadline', async (t) => {
  // A permanently stalled in-flight write must not pin the write chain forever:
  // past the reclaim deadline the generation is discarded and the next
  // recognition starts over with a fresh handshake.
  const { service, root } = await createFakeSidecarHarness(t, { mode: 'frames' }, { frameWriteStallTimeoutMs: 100 })
  await service.ensureStarted()
  const child = service.process
  assert.ok(child)
  const records = trackPendingRecords(service)
  let killCount = 0
  const originalKill = child.kill.bind(child)
  child.kill = (...args) => { killCount += 1; return originalKill(...args) }
  const originalWrite = child.stdin.write.bind(child.stdin)
  const writeStarted = deferred()
  child.stdin.write = (chunk, callback) => {
    if (!Buffer.isBuffer(chunk)) return originalWrite(chunk, callback)
    // The pipe never drains and never reports an error: the callback is parked.
    writeStarted.resolve()
    return false
  }
  t.after(() => {
    try { if (child.exitCode === null && !child.killed) child.kill() } catch {}
  })

  const stalled = service.requestFrame({ action: 'recognize' }, Buffer.from('stalled-frame-image'), 120000)
  await writeStarted.promise
  await assert.rejects(stalled, (error) => error.code === 'OCR_FRAME_WRITE_STALLED' && /stalled/i.test(error.message))
  assert.equal(records[0].frameState, 'writing')
  assert.equal(service.process, null)
  assert.equal(service.ready, false)
  assert.equal(service.imageTransfer, null)
  assert.equal(service.pending.size, 0)
  assert.equal(killCount, 1, 'the stalled generation is reclaimed exactly once')

  // The write chain is not wedged: the next recognition re-handshakes and works.
  const recoveredImage = Buffer.from('after-stall-image')
  const recovered = await service.recognize(recoveredImage)
  assert.equal(recovered.text, `fake-frame:${recoveredImage.length}`)
  const starts = fs.readFileSync(path.join(root, 'starts.log'), 'utf8').trim().split('\n')
  assert.equal(starts.length, 2, 'the next recognition established exactly one fresh handshake')
})

const ARENA_RECLAIM_DELAY_MS = 20
const ARENA_RECLAIM_TIMEOUT_MS = 80
const ARENA_RECLAIM_CAPABILITY = 'cpu-arena-reclaim-v1'

// Drive the production handshake and stdin/stdout handlers. Keep transport
// settlement and replies separate so tests can park either side of the pipe.
function createArenaReclaimHarness(t, {
  capability = ARENA_RECLAIM_CAPABILITY,
  idleTimeoutMs = 0,
  holdWrite = () => false,
  isArenaReclaimAllowed = () => true
} = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const service = new OcrService({
    sidecarPath: 'sidecar.exe',
    modelDir: 'models',
    tempDir: path.join(os.tmpdir(), 'highlighter-ocr-idle-tests'),
    idleTimeoutMs,
    arenaReclaimDelayMs: ARENA_RECLAIM_DELAY_MS,
    arenaReclaimTimeoutMs: ARENA_RECLAIM_TIMEOUT_MS,
    isArenaReclaimAllowed
  })
  const children = []
  const writes = []
  const turn = () => new Promise((resolve) => setImmediate(resolve))
  service.validateFiles = () => {}
  service.spawnSidecar = () => {
    const child = createFakeGenerationChild()
    children.push(child)
    child.stdin.writableLength = 0
    child.stdin.write = (chunk, callback) => {
      let request
      let image
      if (Buffer.isBuffer(chunk)) {
        const end = IMAGE_FRAME.fixedBytes + chunk.readUInt32LE(8)
        request = JSON.parse(chunk.subarray(IMAGE_FRAME.fixedBytes, end).toString('utf8'))
        image = chunk.subarray(end).toString('utf8')
      } else {
        request = JSON.parse(chunk)
      }
      child.stdin.writableLength += Buffer.byteLength(chunk)
      const write = {
        child,
        request,
        image,
        flush(error) {
          child.stdin.writableLength -= Buffer.byteLength(chunk)
          callback?.(error)
        },
        reply(payload) {
          child.stdout.emit('data', Buffer.from(`${JSON.stringify({ id: request.id, ...payload })}\n`))
        }
      }
      writes.push(write)
      if (holdWrite(write)) return false
      write.flush()
      return true
    }
    const protocol = { imageTransfer: IMAGE_FRAME.imageTransfer }
    if (capability) protocol.arenaReclaim = capability
    const ready = { type: 'ready', protocol }
    queueMicrotask(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify(ready)}\n`)))
    return child
  }
  t.after(() => service.stop())

  function recognize(image, options) {
    const task = service.recognize(Buffer.from(image), options)
    task.catch(() => {})
    return task
  }

  function complete(image, largeDetection = false) {
    const write = writes.find((entry) => entry.image === image)
    assert.ok(write, `expected a recognition frame for ${image}`)
    assert.equal(write.request.action, 'recognize')
    write.reply({ ok: true, largeDetection, result: { text: image, durationMs: 1 } })
  }

  async function recognizeAndReply(image, largeDetection = false) {
    const task = recognize(image)
    await turn()
    complete(image, largeDetection)
    const result = await task
    await turn()
    return result
  }

  return {
    service, children, writes, turn, recognize, complete, recognizeAndReply,
    async advance(ms) {
      t.mock.timers.tick(ms)
      await turn()
    },
    reclaims: () => writes.filter(({ request }) => request.action === 'reclaimArena')
  }
}

test('OCR reclaims once for a batch of large detections and keeps business cache entries clean', async (t) => {
  const h = createArenaReclaimHarness(t)
  const first = h.recognize('large-first')
  const second = h.recognize('large-second')
  await h.turn()
  h.complete('large-first', true)
  assert.deepEqual(await first, { text: 'large-first', durationMs: 1 })
  await h.advance(3 * ARENA_RECLAIM_DELAY_MS)
  assert.equal(h.reclaims().length, 0, 'unfinished recognition keeps the batch open')

  h.complete('large-second', true)
  await second
  await h.advance(ARENA_RECLAIM_DELAY_MS)
  assert.equal(h.reclaims().length, 1)
  const [reclaim] = h.reclaims()
  assert.deepEqual(Object.keys(reclaim.request).sort(), ['action', 'id'])
  assert.equal(typeof reclaim.request.id, 'string')
  reclaim.reply({ ok: true })
  await h.advance(3 * ARENA_RECLAIM_DELAY_MS)
  assert.equal(h.reclaims().length, 1)
  assert.equal(h.service.process, h.children[0])
  assert.equal(h.service.resultCache.size, 2)

  assert.deepEqual(await h.recognize('large-first'), { text: 'large-first', cached: true, durationMs: 0 })
  await h.recognizeAndReply('small-only')
  await h.advance(3 * ARENA_RECLAIM_DELAY_MS)
  assert.equal(h.reclaims().length, 1, 'small-only work does not create a new reclaim')
})

test('foreground OCR cancels the unsent reclaim and a new quiet window covers the batch', async (t) => {
  const h = createArenaReclaimHarness(t)
  await h.recognizeAndReply('large', true)
  await h.advance(ARENA_RECLAIM_DELAY_MS - 1)
  const priority = h.recognize('foreground-small')
  await h.turn()
  assert.equal(h.writes.at(-1).image, 'foreground-small')
  await h.advance(3 * ARENA_RECLAIM_DELAY_MS)
  assert.equal(h.reclaims().length, 0, 'the cancelled deadline cannot write ahead of foreground work')

  h.complete('foreground-small')
  assert.equal((await priority).text, 'foreground-small')
  await h.advance(ARENA_RECLAIM_DELAY_MS)
  assert.equal(h.reclaims().length, 1, 'the first large detection still needs to be reclaimed')
  h.reclaims()[0].reply({ ok: true })
})

test('OCR waits for frame bytes to drain before sending internal reclaim', async (t) => {
  const h = createArenaReclaimHarness(t, { holdWrite: ({ image }) => image === 'large-draining' })
  await h.recognizeAndReply('large-draining', true)
  await h.advance(3 * ARENA_RECLAIM_DELAY_MS)
  assert.equal(h.reclaims().length, 0, 'a result may arrive before the transport write callback')
  h.writes[0].flush()
  await h.turn()
  await h.advance(ARENA_RECLAIM_DELAY_MS)
  assert.equal(h.reclaims().length, 1, 'draining the final frame makes reclaim eligible')
  h.reclaims()[0].reply({ ok: true })
})

test('OCR defers reclaim while the history queue prepares the next image', async (t) => {
  const h = createArenaReclaimHarness(t)
  const preparationStarted = deferred()
  const prepared = deferred()
  const indexer = createHistoryOcrIndexer({
    getSettings: () => ({ plugins: { ocr: true } }),
    getHistoryService: () => ({ updateOcrText: () => true }),
    getOcrService: () => ({
      recognize: (image, options) => h.service.recognize(image, { ...options, background: true })
    }),
    onBusyChange: (busy) => h.service.setHistoryOcrBusy(busy),
    async prepareImage(image) {
      if (image === 'history-second') {
        preparationStarted.resolve()
        await prepared.promise
      }
      return Buffer.from(image)
    }
  })
  t.after(() => {
    indexer.dispose()
    prepared.resolve()
  })
  indexer.enqueue({ id: '1', filePath: 'history-first' })
  indexer.enqueue({ id: '2', filePath: 'history-second' })
  await h.turn()
  h.complete('history-first', true)
  await preparationStarted.promise
  await h.advance(3 * ARENA_RECLAIM_DELAY_MS)
  assert.equal(h.reclaims().length, 0, 'an empty OCR service queue alone is insufficient')

  prepared.resolve()
  await h.turn()
  h.complete('history-second', true)
  assert.equal((await indexer.idle()).processedCount, 2)
  await h.advance(ARENA_RECLAIM_DELAY_MS)
  assert.equal(h.reclaims().length, 1)
  h.reclaims()[0].reply({ ok: true })
})

test('foreground OCR arriving during reclaim runs ahead of waiting history after acknowledgement', async (t) => {
  const h = createArenaReclaimHarness(t)
  await h.recognizeAndReply('large', true)
  await h.advance(ARENA_RECLAIM_DELAY_MS)
  const [reclaim] = h.reclaims()
  assert.ok(reclaim)

  const history = h.recognize('history-during-reclaim', { background: true })
  await h.turn()
  const priority = h.recognize('foreground-during-reclaim')
  await h.turn()
  assert.equal(h.writes.at(-1), reclaim, 'no recognition bytes are sent during reclaim')
  reclaim.reply({ ok: true })
  await h.turn()
  assert.deepEqual(h.writes.slice(2).map(({ image }) => image), ['foreground-during-reclaim'])
  h.complete('foreground-during-reclaim')
  assert.equal((await priority).text, 'foreground-during-reclaim')
  await h.turn()
  h.complete('history-during-reclaim')
  assert.equal((await history).text, 'history-during-reclaim')
  assert.equal(h.children.length, 1)
  assert.equal(h.service.process, reclaim.child)
})

test('cancelling history admission during reclaim drops it without interfering with the sidecar', async (t) => {
  const h = createArenaReclaimHarness(t)
  await h.recognizeAndReply('large', true)
  await h.advance(ARENA_RECLAIM_DELAY_MS)
  const [reclaim] = h.reclaims()
  assert.ok(reclaim)

  const controller = new AbortController()
  const history = h.recognize('history-cancelled', { background: true, signal: controller.signal })
  const rejected = assert.rejects(history, { name: 'AbortError' })
  await h.turn()
  controller.abort()
  await rejected
  assert.equal(h.writes.at(-1), reclaim)
  reclaim.reply({ ok: true })
  await h.recognizeAndReply('foreground-after-cancel')
  assert.equal(h.children.length, 1)
  assert.deepEqual(h.writes.map(({ image }) => image), ['large', undefined, 'foreground-after-cancel'])
})

test('OCR reclaim preserves the original idle-stop deadline even when acknowledgement is absent', async (t) => {
  const idleTimeoutMs = 60
  const h = createArenaReclaimHarness(t, { idleTimeoutMs })
  await h.recognizeAndReply('large', true)
  await h.advance(ARENA_RECLAIM_DELAY_MS)
  assert.equal(h.reclaims().length, 1)
  await h.advance(idleTimeoutMs - ARENA_RECLAIM_DELAY_MS - 1)
  assert.equal(h.service.process, h.children[0])
  await h.advance(1)
  assert.equal(h.service.process, null)
  assert.equal(h.writes.at(-1).request.action, 'shutdown')
  await h.advance(ARENA_RECLAIM_TIMEOUT_MS)
  assert.equal(h.children.length, 1, 'the internal command cannot restart a stopped sidecar')
})

test('migration quiesces a scheduled OCR reclaim and waits for the original sidecar to exit', async (t) => {
  let migrationInProgress = false
  const h = createArenaReclaimHarness(t, { isArenaReclaimAllowed: () => !migrationInProgress })
  await h.recognizeAndReply('large', true)
  const original = h.children[0]
  original.pid = 2000
  let active = h.service
  const clipboardStopped = deferred()
  const domain = createDataRootDomain({
    ocrServiceRef: { get: () => active, set: (value) => { active = value } },
    getClipboardDomain: () => ({ quiesce: () => clipboardStopped.promise }),
    recordDomain: { shutdown: async () => {} },
    recordingServiceRef: { set: () => {} },
    longCaptureDomain: { shutdown: async () => {} }
  })
  migrationInProgress = true
  const stopped = domain.stopManagedDataWriters()
  try {
    await h.advance(ARENA_RECLAIM_DELAY_MS)
    assert.equal(h.service.process, original, 'OCR has not stopped while another writer is quiescing')
    assert.equal(h.reclaims().length, 0, 'a migration suppresses reclaim before reaching OCR shutdown')
    clipboardStopped.resolve()
    await h.turn()
    assert.equal(h.writes.at(-1).request.action, 'shutdown')
    assert.equal(active, h.service, 'migration retains the service until child exit is confirmed')
  } finally {
    clipboardStopped.resolve()
    await h.turn()
    original.emit('exit', 0)
  }
  await stopped
  assert.equal(active, null)
})

test('stopping OCR during reclaim rejects work waiting for control and ignores late acknowledgements', async (t) => {
  const h = createArenaReclaimHarness(t)
  await h.recognizeAndReply('large', true)
  await h.advance(ARENA_RECLAIM_DELAY_MS)
  const [reclaim] = h.reclaims()
  assert.ok(reclaim)
  const waiting = h.recognize('foreground-before-quit')
  const rejected = assert.rejects(waiting, { code: 'OCR_STOPPED' })
  await h.turn()
  await h.service.stop()
  await rejected
  reclaim.reply({ ok: true })
  await h.advance(ARENA_RECLAIM_TIMEOUT_MS)
  assert.equal(h.writes.at(-1).request.action, 'shutdown')
  assert.equal(h.children.length, 1, 'aborted recognition must not create a sidecar after stop')
  assert.equal(h.service.process, null)
})

for (const failure of ['timeout', 'exit', 'pipe error', 'write callback failure']) {
  test(`OCR recovers waiting foreground work after a reclaim ${failure}`, async (t) => {
    const h = createArenaReclaimHarness(t, {
      holdWrite: ({ request }) => failure === 'write callback failure' && request.action === 'reclaimArena'
    })
    await h.recognizeAndReply('large', true)
    await h.advance(ARENA_RECLAIM_DELAY_MS)
    const [reclaim] = h.reclaims()
    assert.ok(reclaim)

    const waiting = h.recognize('foreground-after-failure')
    await h.turn()
    if (failure === 'timeout') {
      reclaim.reply({ ok: 'true' })
      await h.turn()
      assert.equal(h.writes.at(-1), reclaim, 'a malformed acknowledgement cannot release the waiter')
      await h.advance(ARENA_RECLAIM_TIMEOUT_MS)
    } else if (failure === 'exit') {
      reclaim.child.emit('exit', 7)
    } else if (failure === 'pipe error') {
      reclaim.child.stdin.emit('error', new Error('reclaim pipe closed'))
    } else {
      reclaim.flush(new Error('reclaim write failed'))
    }
    await h.turn()
    reclaim.reply({ ok: true })
    assert.equal(h.children.length, 2)
    assert.equal(h.service.process, h.children[1])
    assert.equal(h.writes.at(-1).child, h.children[1])
    h.complete('foreground-after-failure')
    assert.equal((await waiting).text, 'foreground-after-failure')
    assert.equal((await h.recognize('large')).cached, true, 'replacing the helper preserves business result cache')
  })
}

test('OCR accepts older and unrecognized arena capabilities without issuing reclaim', async (t) => {
  for (const capability of [null, 'cpu-arena-reclaim-v2']) {
    await t.test(String(capability), async (childTest) => {
      const h = createArenaReclaimHarness(childTest, { capability })
      await h.recognizeAndReply('large-legacy', true)
      await h.advance(3 * ARENA_RECLAIM_DELAY_MS)
      assert.equal(h.reclaims().length, 0)
      assert.equal((await h.recognizeAndReply('after-legacy')).text, 'after-legacy')
      assert.equal(h.children.length, 1)
    })
  }
})

test('a negative OCR reclaim reply disables the optional command for that warm sidecar', async (t) => {
  const h = createArenaReclaimHarness(t)
  await h.recognizeAndReply('large', true)
  await h.advance(ARENA_RECLAIM_DELAY_MS)
  const [reclaim] = h.reclaims()
  assert.ok(reclaim)
  reclaim.reply({ ok: false, error: 'unsupported action' })
  await h.turn()
  assert.equal((await h.recognizeAndReply('another-large', true)).text, 'another-large')
  await h.advance(3 * ARENA_RECLAIM_DELAY_MS)
  assert.equal(h.reclaims().length, 1)
  assert.equal(h.children.length, 1)
})
