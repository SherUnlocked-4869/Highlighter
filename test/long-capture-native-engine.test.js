'use strict'

// Round 30: the main-process long-capture engine
// (main/services/long-capture-native-engine.js). Round 31 makes it the default
// when the native controller is active (HIGHLIGHTER_NATIVE_LONG_ENGINE=0 rolls
// back to the WebView engine) and adds the main-process preview thumbnail.
// This file covers the pure coordinate/cropping helpers, the engine state machine
// with a fake capture source, and the long-capture domain wiring (gate,
// snapshot fields, native preview, WebView passivation).

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const sharp = require('sharp')
const vm = require('node:vm')

const root = path.join(__dirname, '..')
const {
  LongCaptureNativeEngine,
  nativeLongEngineEnabled,
  stripCutRect,
  cropRectForSelection,
  analysisSize,
  extendExtent,
  cropRgba,
  normalizeStickyBand
} = require('../main/services/long-capture-native-engine')
const { createLongCaptureDomain } = require('../main/domains/long-capture')
const { readSource } = require('./helpers/source-read')

const VERTICAL_DISPLAY = { x: 0, y: 0, width: 200, height: 220 }
const VERTICAL_SELECTION = { x: 10, y: 20, width: 90, height: 160 }

function vValue(x, y) {
  return ((x + 88) * 17 + (y + 88) * 29 + (x + 88) * (y + 88) * 3) % 251
}

function verticalRgba(offset, width = VERTICAL_DISPLAY.width, height = VERTICAL_DISPLAY.height) {
  const rgba = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4
      const value = vValue(x, y + offset)
      rgba[index] = value
      rgba[index + 1] = value
      rgba[index + 2] = value
      rgba[index + 3] = 255
    }
  }
  return rgba
}

function horizontalRgba(offset, width = 260, height = 110) {
  const rgba = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4
      const value = vValue(x + offset, y)
      rgba[index] = value
      rgba[index + 1] = value
      rgba[index + 2] = value
      rgba[index + 3] = 255
    }
  }
  return rgba
}

function png(rgba, width, height) {
  return sharp(rgba, { raw: { width, height, channels: 4 } }).png().toBuffer()
}

async function decodePng(buffer) {
  const decoded = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return { data: decoded.data, width: decoded.info.width, height: decoded.info.height }
}

class FakeSession {
  constructor({ axis } = {}) {
    this.strips = []
    this.axis = axis || 'vertical'
    this.trimStart = 0
    this.trimEnd = 0
    this.directory = ''
  }

  getUntrimmed() {
    if (!this.strips.length) return { width: 0, height: 0, strips: 0 }
    if (this.axis === 'vertical') {
      return {
        width: this.strips[0].width,
        height: this.strips.reduce((total, strip) => total + strip.height, 0),
        strips: this.strips.length
      }
    }
    return {
      width: this.strips.reduce((total, strip) => total + strip.width, 0),
      height: this.strips[0].height,
      strips: this.strips.length
    }
  }

  getSize() {
    const size = this.getUntrimmed()
    if (!size.strips) return { ...size, trimStart: 0, trimEnd: 0 }
    if (this.axis === 'vertical') size.height = Math.max(1, size.height - this.trimStart - this.trimEnd)
    else size.width = Math.max(1, size.width - this.trimStart - this.trimEnd)
    return { ...size, trimStart: this.trimStart, trimEnd: this.trimEnd }
  }

  // The native preview reads the session strips' filePath (as LongCaptureSession
  // writes them), so the fake session spills each PNG to a temp file too.
  setTrim(start = 0, end = 0) {
    const raw = this.getUntrimmed()
    if (!raw.strips) throw new Error('no content')
    const length = this.axis === 'vertical' ? raw.height : raw.width
    const nextStart = Math.max(0, Math.round(Number(start) || 0))
    const nextEnd = Math.max(0, Math.round(Number(end) || 0))
    if (nextStart + nextEnd >= length) throw new Error('trim must keep one pixel')
    this.trimStart = nextStart
    this.trimEnd = nextEnd
    return this.getSize()
  }

  addStrip(buffer, metadata = {}) {
    assert.ok(Buffer.isBuffer(buffer) && buffer.length, 'strip is a non-empty buffer')
    const width = Math.max(1, Math.round(Number(metadata.width) || 0))
    const height = Math.max(1, Math.round(Number(metadata.height) || 0))
    if (!this.directory) this.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'highlighter-native-engine-'))
    const filePath = path.join(this.directory, `strip-${this.strips.length + 1}-${Date.now()}.png`)
    fs.writeFileSync(filePath, buffer)
    const strip = { width, height, buffer, filePath, metadata, position: metadata.position === 'prepend' ? 'prepend' : 'append' }
    if (metadata.position === 'prepend') this.strips.unshift(strip)
    else this.strips.push(strip)
    return this.getSize()
  }

  cleanup() {
    this.strips = []
    if (this.directory) {
      try { fs.rmSync(this.directory, { recursive: true, force: true }) } catch {}
      this.directory = ''
    }
  }
}

function createEngine(session, captureFrame, extra = {}) {
  return new LongCaptureNativeEngine({
    session,
    displayBounds: VERTICAL_DISPLAY,
    selectionBounds: VERTICAL_SELECTION,
    captureFrame,
    getAxis: () => session.axis,
    ...extra
  })
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('HIGHLIGHTER_NATIVE_LONG_ENGINE defaults on; explicit 0/false/no/off rolls back', () => {
  for (const value of [undefined, '', '1', ' 1 ', 'true', 'yes', 'on', '1x']) {
    assert.equal(nativeLongEngineEnabled({ HIGHLIGHTER_NATIVE_LONG_ENGINE: value }), true, String(value))
  }
  assert.equal(nativeLongEngineEnabled({}), true)
  assert.equal(nativeLongEngineEnabled(null), true)
  for (const value of ['0', 'false', 'FALSE', 'no', 'off', ' 0 ']) {
    assert.equal(nativeLongEngineEnabled({ HIGHLIGHTER_NATIVE_LONG_ENGINE: value }), false, value)
  }
})

test('cropRectForSelection scales the selection from display DIP to frame pixels and clamps it', () => {
  assert.deepEqual(cropRectForSelection({
    displayBounds: { x: 0, y: 0, width: 1920, height: 1080 },
    selectionBounds: { x: 100, y: 100, width: 400, height: 300 },
    frameWidth: 3840,
    frameHeight: 2160
  }), { x: 200, y: 200, width: 800, height: 600 })
  assert.deepEqual(cropRectForSelection({
    displayBounds: { x: 100, y: 50, width: 1000, height: 800 },
    selectionBounds: { x: 300, y: 250, width: 200, height: 100 },
    frameWidth: 2000,
    frameHeight: 1600
  }), { x: 400, y: 400, width: 400, height: 200 })
  assert.deepEqual(cropRectForSelection({
    displayBounds: { x: 0, y: 0, width: 100, height: 100 },
    selectionBounds: { x: 80, y: 90, width: 40, height: 40 },
    frameWidth: 100,
    frameHeight: 100
  }), { x: 80, y: 90, width: 20, height: 10 })
})

test('analysisSize mirrors the WebView drawCurrentFrame scaling (96 edge on the scroll axis)', () => {
  assert.deepEqual(analysisSize(200, 160, 'vertical'), { width: 96, height: 160 })
  assert.deepEqual(analysisSize(80, 160, 'vertical'), { width: 80, height: 160 })
  assert.deepEqual(analysisSize(200, 160, 'horizontal'), { width: 200, height: 96 })
  assert.deepEqual(analysisSize(200, 50, 'horizontal'), { width: 200, height: 50 })
  assert.deepEqual(analysisSize(96, 96, 'vertical'), { width: 96, height: 96 })
})

test('stripCutRect ports the WebView cut: edges, sign, sticky bands and fallback', () => {
  const base = { width: 400, height: 600, axis: 'vertical' }
  assert.deepEqual(stripCutRect({ ...base, shift: 120, initialized: true }), { x: 0, y: 0, width: 400, height: 600 })
  assert.deepEqual(stripCutRect({ ...base, shift: 120, initialized: false, sticky: null }),
    { x: 0, y: 480, width: 400, height: 120 })
  assert.deepEqual(stripCutRect({ ...base, shift: -120, initialized: false, sticky: null }),
    { x: 0, y: 0, width: 400, height: 120 })
  assert.deepEqual(stripCutRect({ ...base, shift: 120, initialized: false, sticky: { start: 30, end: 20 } }),
    { x: 0, y: 460, width: 400, height: 120 }, 'append skips the sticky end band')
  assert.deepEqual(stripCutRect({ ...base, shift: -120, initialized: false, sticky: { start: 30, end: 20 } }),
    { x: 0, y: 30, width: 400, height: 120 }, 'prepend skips the sticky start band')
  assert.deepEqual(stripCutRect({ ...base, shift: 500, initialized: false, sticky: { start: 100, end: 200 } }),
    { x: 0, y: 100, width: 400, height: 500 }, 'a sticky pair without room for the increment is ignored')
  assert.deepEqual(stripCutRect({ width: 600, height: 400, axis: 'horizontal', shift: 120, initialized: false }),
    { x: 480, y: 0, width: 120, height: 400 })
  assert.deepEqual(stripCutRect({ width: 600, height: 400, axis: 'horizontal', shift: -120, initialized: false }),
    { x: 0, y: 0, width: 120, height: 400 })
  assert.deepEqual(stripCutRect({ ...base, shift: 0, initialized: false }), { x: 0, y: 0, width: 400, height: 600 })
  assert.equal(normalizeStickyBand(-5, 600), 0)
  assert.equal(normalizeStickyBand(900, 600), 599)
})

test('extendExtent mirrors the matcher-worker viewport / maxPosition accounting', () => {
  let state = { position: 0, maxPosition: 0 }
  const steps = [[20, 20], [-12, 0], [18, 6], [-24, 0], [-9, -7]]
  for (const [shift, extension] of steps) {
    const next = extendExtent({ ...state, shift })
    assert.equal(next.extension, extension, `shift ${shift}`)
    state = { position: next.position, maxPosition: next.maxPosition }
  }
  assert.deepEqual(state, { position: 0, maxPosition: 33 })
  assert.deepEqual(extendExtent({ position: 0, maxPosition: 0, shift: -12 }), { extension: -12, position: 0, maxPosition: 12 })
  assert.deepEqual(extendExtent({ position: 30, maxPosition: 30, shift: 10 }), { extension: 10, position: 40, maxPosition: 40 })
})

test('cropRgba extracts the exact sub-rectangle (width-path and row-copy path)', () => {
  const width = 4
  const height = 3
  const rgba = Buffer.alloc(width * height * 4)
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    rgba[pixel * 4] = pixel
    rgba[pixel * 4 + 1] = pixel + 100
    rgba[pixel * 4 + 2] = pixel + 200
    rgba[pixel * 4 + 3] = 255
  }
  const cropped = cropRgba(rgba, width, height, { x: 1, y: 1, width: 2, height: 2 })
  assert.equal(cropped.length, 2 * 2 * 4)
  assert.deepEqual([...cropped.subarray(0, 4)], [5, 105, 205, 255])
  assert.deepEqual([...cropped.subarray(12, 16)], [10, 110, 210, 255])
  const fullWidth = cropRgba(rgba, width, height, { x: 0, y: 2, width: 4, height: 1 })
  assert.deepEqual([...fullWidth.subarray(0, 4)], [8, 108, 208, 255])
})

// ---------------------------------------------------------------------------
// Engine state machine with a fake capture source
// ---------------------------------------------------------------------------

test('the engine initializes, matches, extends and prepends like the worker sequence', async () => {
  const offsets = [0, 20, 8, 26, 2, -7]
  let next = 0
  const session = new FakeSession()
  const engine = createEngine(session, async () => png(verticalRgba(offsets[next++]), VERTICAL_DISPLAY.width, VERTICAL_DISPLAY.height))
  const results = []
  for (let index = 0; index < offsets.length; index += 1) results.push(await engine.step())
  assert.deepEqual(results.map((entry) => entry.status), ['initialized', 'matched', 'matched', 'matched', 'matched', 'matched'])
  assert.deepEqual(results.map((entry) => entry.shift), [0, 20, -12, 18, -24, -9])
  assert.deepEqual(results.map((entry) => entry.extension), [0, 20, 0, 6, 0, -7])
  assert.deepEqual(session.strips.map((strip) => [strip.width, strip.height, strip.position]), [
    [90, 7, 'prepend'], [90, 160, 'append'], [90, 20, 'append'], [90, 6, 'append']
  ])
  assert.deepEqual(session.getSize(), { width: 90, height: 193, strips: 4, trimStart: 0, trimEnd: 0 })
  assert.equal(engine.confidence, 100)
})

test('the first strip is the whole crop and an appended strip holds the new content', async () => {
  const session = new FakeSession()
  let call = 0
  const engine = createEngine(session, async () => png(verticalRgba(call++ ? 20 : 0), VERTICAL_DISPLAY.width, VERTICAL_DISPLAY.height))
  const initialized = await engine.step()
  assert.equal(initialized.status, 'initialized')
  assert.equal(initialized.confidence, 100)
  assert.equal(session.strips[0].metadata.width, 90)
  assert.equal(session.strips[0].metadata.height, 160)

  const matched = await engine.step()
  assert.equal(matched.status, 'matched')
  assert.equal(matched.extension, 20)
  assert.equal(matched.stored, true)
  assert.equal(session.strips.length, 2)
  assert.deepEqual([session.strips[1].width, session.strips[1].height], [90, 20])
  assert.equal(session.strips[1].metadata.position, 'append')
  assert.equal(session.strips[1].metadata.axis, 'vertical')

  // The strip is the full-resolution bottom 20 rows of the current crop — not the
  // analysis-sized (96-edge) frame.
  const crop = { x: 10, y: 20, width: 90, height: 160 }
  const current = verticalRgba(20)
  const cropped = cropRgba(current, 200, 220, crop)
  const expected = cropRgba(cropped, 90, 160, { x: 0, y: 140, width: 90, height: 20 })
  const stored = await decodePng(session.strips[1].buffer)
  assert.equal(stored.width, 90)
  assert.equal(stored.height, 20)
  assert.ok(stored.data.equals(expected), 'appended strip pixels match the cut')
})

test('the analysis frame is downscaled to 96 wide for vertical crops but the strip is full resolution', async () => {
  const display = { x: 0, y: 0, width: 200, height: 220 }
  const selection = { x: 0, y: 20, width: 200, height: 160 }
  const session = new FakeSession()
  let call = 0
  const engine = new LongCaptureNativeEngine({
    session,
    displayBounds: display,
    selectionBounds: selection,
    captureFrame: async () => png(verticalRgba(call++ ? 20 : 0), 200, 220),
    getAxis: () => 'vertical'
  })
  const first = await engine.step()
  assert.equal(first.status, 'initialized')
  assert.deepEqual([session.strips[0].width, session.strips[0].height], [200, 160])
  const second = await engine.step()
  assert.equal(second.status, 'matched')
  assert.equal(second.extension, 20)
  assert.deepEqual([session.strips[1].width, session.strips[1].height], [200, 20])
  assert.equal(engine._frameWidth, 96, 'the matcher runs on the 96-wide analysis frame')
  assert.equal(engine._frameHeight, 160)
})

test('horizontal scrolling scales the analysis height to 96 and cuts a horizontal strip', async () => {
  const width = 260
  const height = 110
  const display = { x: 0, y: 0, width, height }
  const selection = { x: 20, y: 15, width: 200, height: 80 }
  const session = new FakeSession({ axis: 'horizontal' })
  let call = 0
  const engine = new LongCaptureNativeEngine({
    session,
    displayBounds: display,
    selectionBounds: selection,
    captureFrame: async () => png(horizontalRgba(call++ ? 20 : 0, width, height), width, height),
    getAxis: () => 'horizontal'
  })
  assert.equal((await engine.step()).status, 'initialized')
  assert.deepEqual([session.strips[0].width, session.strips[0].height], [200, 80])
  const matched = await engine.step()
  assert.equal(matched.status, 'matched')
  assert.equal(matched.extension, 20)
  assert.deepEqual([session.strips[1].width, session.strips[1].height], [20, 80])
  assert.equal(session.strips[1].metadata.position, 'append')
})

test('sticky bands are removed from both an appended and a prepended strip', async () => {
  const width = 90
  const height = 160
  const band = 12
  function stickyFrame(offset) {
    const rgba = Buffer.alloc(width * height * 4)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const index = (y * width + x) * 4
        const value = y < band ? 128 : vValue(x, (y - band) + offset)
        rgba[index] = value
        rgba[index + 1] = value
        rgba[index + 2] = value
        rgba[index + 3] = 255
      }
    }
    return png(rgba, width, height)
  }
  const offsets = [0, 20, 0, -20]
  let call = 0
  const session = new FakeSession()
  const engine = new LongCaptureNativeEngine({
    session,
    displayBounds: { x: 0, y: 0, width, height },
    selectionBounds: { x: 0, y: 0, width, height },
    captureFrame: async () => stickyFrame(offsets[call++]),
    getAxis: () => 'vertical'
  })
  assert.equal((await engine.step()).status, 'initialized')
  const forward = await engine.step()
  assert.equal(forward.status, 'matched')
  assert.equal(forward.shift, 20)
  assert.equal(forward.extension, 20)
  assert.ok(forward.confidence > 0 && forward.confidence < 100, 'the sticky band lowers the raw confidence')
  assert.deepEqual([session.strips[1].width, session.strips[1].height], [width, 20])
  const appended = await decodePng(session.strips[1].buffer)
  const forwardFrame = await decodePng(await stickyFrame(20))
  // top band = 12 rows, so the appended strip is the frame's bottom 20 rows
  assert.ok(appended.data.equals(forwardFrame.data.subarray((height - 20) * width * 4)))

  assert.equal((await engine.step()).status, 'matched')
  const backward = await engine.step()
  assert.equal(backward.status, 'matched')
  assert.equal(backward.extension, -20)
  assert.equal(session.strips[0].position, 'prepend')
  const prepended = await decodePng(session.strips[0].buffer)
  const backFrame = await decodePng(await stickyFrame(-20))
  // leading cut starts after the sticky top band (row 12), not at row 0
  assert.ok(prepended.data.equals(backFrame.data.subarray(band * width * 4, (band + 20) * width * 4)))
})

test('a still frame is reported without a strip, and a non-match reports the matcher confidence', async () => {
  const session = new FakeSession()
  let call = 0
  const engine = createEngine(session, async () => png(verticalRgba(0), 200, 220))
  await engine.step()
  const still = await engine.step()
  assert.equal(still.status, 'still')
  assert.equal(still.stored, false)
  assert.equal(session.strips.length, 1, 'a still frame stores nothing')
  assert.equal(engine.confidence, 100)

  // Repeated rows cannot be matched at a unique shift: the matcher returns
  // status 'failed' with its partial confidence (0.75 here), mirrored as percent.
  const repeated = (offset) => {
    const width = 90
    const height = 160
    const rgba = Buffer.alloc(width * height * 4)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const index = (y * width + x) * 4
        const value = ((y + offset) % 8) * 24
        rgba[index] = value
        rgba[index + 1] = value
        rgba[index + 2] = value
        rgba[index + 3] = 255
      }
    }
    return png(rgba, width, height)
  }
  const repeatedSession = new FakeSession()
  let repeatedCall = 0
  const repeatedEngine = new LongCaptureNativeEngine({
    session: repeatedSession,
    displayBounds: { x: 0, y: 0, width: 90, height: 160 },
    selectionBounds: { x: 0, y: 0, width: 90, height: 160 },
    captureFrame: async () => repeated(repeatedCall++ ? 3 : 0),
    getAxis: () => 'vertical'
  })
  await repeatedEngine.step()
  const failed = await repeatedEngine.step()
  assert.equal(failed.status, 'failed')
  assert.equal(failed.stored, false)
  assert.equal(failed.confidence, 75)
  assert.equal(repeatedSession.strips.length, 1)
})

test('a crop-size change stops the engine with a frame-size-changed error', async () => {
  const session = new FakeSession()
  let call = 0
  const engine = createEngine(session, async () => {
    if (call++ === 0) return png(verticalRgba(0), 200, 220)
    const other = Buffer.alloc(200 * 260 * 4, 90)
    return png(other, 200, 260)
  })
  await engine.step()
  await assert.rejects(() => engine.step(), /frame size changed/i)
  const state = engine.getState()
  assert.equal(state.status, 'paused')
  assert.equal(state.confidence, 0)
  assert.match(state.error, /frame size changed/i)
  assert.equal(engine.capturing, false)
})

test('a capture failure pauses the engine and surfaces the error', async () => {
  const session = new FakeSession()
  const engine = createEngine(session, async () => { throw new Error('boom') })
  await assert.rejects(() => engine.step(), /boom/)
  assert.equal(engine.getState().status, 'paused')
  assert.equal(engine.getState().error, 'boom')
  assert.equal(session.strips.length, 0)
})

test('reset drops the matcher reference (the set-axis path before any strip)', async () => {
  const session = new FakeSession()
  const offsets = [0, 20, 0]
  let call = 0
  const engine = createEngine(session, async () => png(verticalRgba(offsets[call++]), 200, 220))
  await engine.step()
  await engine.step()
  assert.equal(session.strips.length, 2)
  engine.reset()
  assert.equal(engine.confidence, 0)
  const again = await engine.step()
  assert.equal(again.status, 'initialized', 'the next frame seeds a fresh reference')
  assert.equal(session.strips.length, 3)
})

test('pause invalidates an in-flight frame so no strip lands after stopping', async () => {
  const session = new FakeSession()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const engine = createEngine(session, async () => gate)
  const stepping = engine.step()
  engine.pause()
  release(await png(verticalRgba(0), 200, 220))
  assert.equal(await stepping, null)
  assert.equal(session.strips.length, 0, 'the superseded frame was not stored')
  assert.equal(engine.getState().status, 'ready', 'a pause outside capturing leaves the status')
})

test('toggle starts and pauses the captured loop through an injectable scheduler', async () => {
  let id = 0
  const timers = new Map()
  const scheduler = {
    setTimeout: (callback) => { id += 1; timers.set(id, callback); return id },
    clearTimeout: (token) => { timers.delete(token) },
    take: () => {
      const first = timers.entries().next()
      if (first.done) return null
      timers.delete(first.value[0])
      return first.value[1]
    }
  }
  const session = new FakeSession()
  let call = 0
  const engine = createEngine(session, async () => png(verticalRgba(call++ ? 20 : 0), 200, 220), {
    setTimeout: scheduler.setTimeout,
    clearTimeout: scheduler.clearTimeout,
    now: () => 0
  })
  assert.equal(engine.toggle(), true)
  assert.equal(engine.capturing, true)
  assert.equal(engine.getState().status, 'capturing')
  assert.equal(timers.size, 1)
  const tick = scheduler.take()
  assert.equal(typeof tick, 'function')
  await tick()
  assert.equal(session.strips.length, 1)
  assert.equal(timers.size, 1, 'the loop schedules the next frame')
  assert.equal(engine.toggle(), false)
  assert.equal(engine.capturing, false)
  assert.equal(engine.getState().status, 'paused')
  assert.equal(timers.size, 0, 'pause clears the pending frame timer')
})

// ---------------------------------------------------------------------------
// Long-capture domain wiring
// ---------------------------------------------------------------------------

function fakeWindow(role) {
  const win = {
    role,
    _shown: 0,
    _hidden: 0,
    _sent: [],
    destroyed: false,
    isDestroyed() { return win.destroyed },
    close() { win.destroyed = true },
    setIgnoreMouseEvents() {},
    setAlwaysOnTop() {},
    setContentProtection() {},
    setFocusable() {},
    focus() {},
    moveTop() {},
    show() { win._shown += 1 },
    showInactive() {},
    hide() { win._hidden += 1 },
    loadFile() { return Promise.resolve() },
    on(event, callback) { if (event === 'closed') win._onClosed = callback },
    webContents: {
      send(channel, payload) { win._sent.push({ channel, payload }) },
      id: `wc-${role}`
    }
  }
  return win
}

function createHarness({ engineEnv = {}, nativeController = true, getDisplayCapture, nativePreviewThrottleMs = 0 } = {}) {
  const created = { overlay: null, controller: null }
  const calls = { settings: [], clipboardWrites: [] }
  const settings = { screenshot: { saveDirectory: '', nameTemplate: '', longCaptureDirection: 'vertical' } }
  let nextSession = null
  const domain = createLongCaptureDomain({
    app: { getPath: () => root },
    desktopCapturer: { getSources: async () => [{ id: 'screen:1', display_id: '1' }] },
    path,
    screen: {
      getDisplayMatching: () => ({
        id: 1,
        bounds: { ...VERTICAL_DISPLAY },
        workArea: { ...VERTICAL_DISPLAY },
        scaleFactor: 1
      })
    },
    dialog: { showSaveDialog: async () => ({ canceled: true }) },
    clipboard: { writeImage: (image) => calls.clipboardWrites.push(image) },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false }) },
    fs,
    rootDirectory: root,
    createLocalWindow: (_page, options = {}) => {
      const role = options.role === 'long-capture-overlay' ? 'overlay' : 'controller'
      const win = fakeWindow(role)
      created[role] = win
      return win
    },
    getSettings: () => settings,
    log: () => {},
    assertManagedDataWritable: () => {},
    isMigrationInProgress: () => false,
    LongCaptureSession: class extends FakeSession {
      constructor(options) { super(options); nextSession = this }
    },
    getLongCaptureTempRoot: () => path.join(root, '.tmp-test', 'long-capture-native-engine'),
    captureDomain: {
      ownsWindow: () => true,
      ...(getDisplayCapture === null ? {} : {
        getDisplayCapture: getDisplayCapture || (async () => { throw new Error('no capture in this harness') })
      })
    },
    pinDomain: { createPinWindow: () => {} },
    persistHistoryFile: async () => {},
    ensureDirectory: () => {},
    makeCaptureName: () => 'LongCapture-one.png',
    LONG_CAPTURE_PREFIX: 'LongCapture',
    updateSettings: (patch) => calls.settings.push(patch),
    canOpenNativeLongController: () => nativeController,
    openNativeLongController: () => true,
    closeNativeLongController: () => {},
    nativeLongEngineEnv: engineEnv,
    nativePreviewThrottleMs
  })
  return { domain, created, calls, session: () => nextSession }
}

function captureWindow() {
  return {
    destroyed: false,
    isDestroyed() { return this.destroyed },
    close() { this.destroyed = true },
    _captureInit: { captureBounds: { x: 0, y: 0, width: 200, height: 220 } }
  }
}

async function start(harness) {
  const ok = await harness.domain.createLongCaptureFromSelection(captureWindow(), { selection: { x: 10, y: 20, w: 90, h: 160 } })
  assert.equal(ok, true)
  return harness.domain.getState()
}

function controllerCommands(harness) {
  return harness.created.controller._sent
    .filter((item) => item.channel === 'long-capture:controller-command')
    .map((item) => item.payload)
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(5)
  }
  throw new Error('timed out waiting for the native engine')
}

test('the native engine is the default when the native controller is active; env 0 rolls back', async () => {
  const on = createHarness({ engineEnv: {} })
  const state = await start(on)
  assert.ok(state.nativeEngine, 'default + native controller attaches the engine')
  assert.ok(controllerCommands(on).some((command) => command.action === 'native-engine'))
  assert.equal(on.domain.controllerSnapshot().status, 'ready')
  on.domain.closeLongCapture()

  for (const value of ['0', 'false', 'no', 'off']) {
    const off = createHarness({ engineEnv: { HIGHLIGHTER_NATIVE_LONG_ENGINE: value } })
    const offState = await start(off)
    assert.equal(offState.nativeEngine, undefined, `HIGHLIGHTER_NATIVE_LONG_ENGINE=${value} stays on the WebView engine`)
    assert.equal(controllerCommands(off).some((command) => command.action === 'native-engine'), false)
    off.domain.closeLongCapture()
  }

  const webview = createHarness({ engineEnv: {}, nativeController: false })
  const webviewState = await start(webview)
  assert.equal(webviewState.nativeEngine, undefined, 'no native controller means no native engine')
  webview.domain.closeLongCapture()
})

test('toggle drives the native engine and the snapshot reports real size, strips, confidence and status', async (t) => {
  const frames = await Promise.all([0, 20].map((offset) => png(verticalRgba(offset), 200, 220)))
  let index = 0
  const h = createHarness({
    engineEnv: { HIGHLIGHTER_NATIVE_LONG_ENGINE: '1' },
    getDisplayCapture: async () => ({ imageBuffer: frames[Math.min(index++, frames.length - 1)] })
  })
  t.after(() => h.domain.closeLongCapture())
  const state = await start(h)
  assert.ok(state.nativeEngine)
  assert.deepEqual(controllerCommands(h).filter((command) => command.action === 'toggle'), [])

  assert.deepEqual(await h.domain.controllerAction({ action: 'toggle' }), { ok: true, action: 'toggle' })
  assert.equal(state.nativeEngine.capturing, true)
  assert.equal(h.domain.controllerSnapshot().status, 'capturing')
  assert.equal(h.domain.overlaySnapshot().active, true)
  assert.equal(controllerCommands(h).filter((command) => command.action === 'toggle').length, 0,
    'toggle is handled natively and is not forwarded to the WebView engine')

  await waitFor(() => h.domain.controllerSnapshot().strips >= 1)
  let snapshot = h.domain.controllerSnapshot()
  assert.equal(snapshot.width, 90)
  assert.equal(snapshot.height, 160)
  assert.equal(snapshot.strips, 1)
  assert.equal(snapshot.confidence, 100)
  assert.equal(snapshot.hasContent, true)
  assert.equal(snapshot.status, 'capturing')

  // Main-process preview: composed from the session strip, no WebView report.
  await waitFor(() => h.domain.controllerSnapshot().previewBase64.length > 0)
  snapshot = h.domain.controllerSnapshot()
  assert.equal(snapshot.previewWidth, 90)
  assert.equal(snapshot.previewHeight, 160)
  const firstPreview = await decodePng(Buffer.from(snapshot.previewBase64, 'base64'))
  assert.deepEqual([firstPreview.width, firstPreview.height], [90, 160])
  const firstCrop = cropRgba(verticalRgba(0), 200, 220, { x: 10, y: 20, width: 90, height: 160 })
  assert.ok(firstPreview.data.equals(firstCrop), 'the preview shows the first stitched extent')

  await waitFor(() => h.domain.controllerSnapshot().strips >= 2)
  snapshot = h.domain.controllerSnapshot()
  assert.equal(snapshot.width, 90)
  assert.equal(snapshot.height, 180)
  assert.equal(snapshot.strips, 2)
  await waitFor(() => h.domain.controllerSnapshot().previewHeight === 180)
  snapshot = h.domain.controllerSnapshot()
  assert.equal(snapshot.previewWidth, 90)
  assert.equal(snapshot.previewHeight, 180)

  // A main-owned trim refreshes the preview to the trimmed extent.
  const trimmed = await h.domain.controllerAction({ action: 'trim', start: 10, end: 20 })
  assert.equal(trimmed.ok, true)
  assert.equal(trimmed.total.height, 150)
  await waitFor(() => h.domain.controllerSnapshot().previewHeight === 150)
  snapshot = h.domain.controllerSnapshot()
  assert.equal(snapshot.previewWidth, 90)
  const trimmedPreview = await decodePng(Buffer.from(snapshot.previewBase64, 'base64'))
  assert.equal(trimmedPreview.height, 150)
  assert.ok(trimmedPreview.data.subarray(0, 90 * 4)
    .equals(firstCrop.subarray(10 * 90 * 4, 11 * 90 * 4)), 'the trimmed preview starts at trimStart')

  // The WebView page is passive: its state reports can no longer overwrite the engine.
  const bridge = h.domain.createLongCaptureController()
  assert.equal(bridge.longState({ sender: h.created.controller.webContents }, { status: 'capturing', confidence: 5 }), false)
  assert.equal(h.domain.controllerSnapshot().confidence, 100)

  assert.deepEqual(await h.domain.controllerAction({ action: 'toggle' }), { ok: true, action: 'toggle' })
  assert.equal(state.nativeEngine.capturing, false)
  assert.equal(h.domain.controllerSnapshot().status, 'paused')
  assert.equal(h.domain.overlaySnapshot().active, false)

  // Once a strip exists the axis is locked, and adjust-selection pauses the engine.
  assert.deepEqual(await h.domain.controllerAction({ action: 'set-axis', axis: 'horizontal' }), { ok: false, code: 'has-content' })
  const adjusted = await h.domain.controllerAction({ action: 'adjust-selection' })
  assert.equal(adjusted.ok, true)
  assert.equal(adjusted.selectionEditing, true)
  assert.equal(state.nativeEngine.capturing, false)

  h.domain.closeLongCapture()
  assert.equal(h.domain.getState(), null)
  assert.equal(state.nativeEngine.capturing, false, 'close disposes the engine')
})

test('with HIGHLIGHTER_NATIVE_LONG_ENGINE=0 toggle mirrors the WebView command (no native engine)', async () => {
  const h = createHarness({ engineEnv: { HIGHLIGHTER_NATIVE_LONG_ENGINE: '0' } })
  const state = await start(h)
  assert.equal(state.nativeEngine, undefined)
  assert.equal(state.nativePreview, undefined)
  assert.deepEqual(await h.domain.controllerAction({ action: 'toggle' }), { ok: true, action: 'toggle' })
  assert.deepEqual(controllerCommands(h), [{ action: 'toggle' }])
  h.domain.closeLongCapture()
})

test('an unavailable native capture service leaves the WebView engine in charge', async () => {
  const h = createHarness({ getDisplayCapture: null })
  const state = await start(h)
  assert.equal(state.nativeEngine, undefined, 'attach failure falls back to the WebView engine')
  assert.equal(state.nativePreview, undefined)
  assert.equal(controllerCommands(h).some((command) => command.action === 'native-engine'), false,
    'the WebView page is not told to go passive when the engine did not attach')
  assert.deepEqual(await h.domain.controllerAction({ action: 'toggle' }), { ok: true, action: 'toggle' })
  assert.deepEqual(controllerCommands(h), [{ action: 'toggle' }])
  h.domain.closeLongCapture()
})

test('a native frame error is reported in the snapshot and toggle retries the engine', async () => {
  const frame = await png(verticalRgba(0), 200, 220)
  let fail = true
  const h = createHarness({
    getDisplayCapture: async () => {
      if (fail) throw new Error('screen grab failed')
      return { imageBuffer: frame }
    }
  })
  const state = await start(h)
  assert.ok(state.nativeEngine)
  await h.domain.controllerAction({ action: 'toggle' })
  await waitFor(() => h.domain.controllerSnapshot().status === 'paused' && !!h.domain.controllerSnapshot().error)
  let snapshot = h.domain.controllerSnapshot()
  assert.equal(snapshot.error, 'screen grab failed')
  assert.equal(snapshot.confidence, 0)
  assert.equal(snapshot.hasContent, false)
  assert.equal(h.domain.overlaySnapshot().active, false)

  fail = false
  await h.domain.controllerAction({ action: 'toggle' })
  assert.equal(h.domain.controllerSnapshot().error, undefined, 'a retry clears the reported error')
  await waitFor(() => h.domain.controllerSnapshot().strips >= 1)
  snapshot = h.domain.controllerSnapshot()
  assert.equal(snapshot.status, 'capturing')
  h.domain.closeLongCapture()
})

test('source contract: the WebView page becomes passive on the native-engine command', () => {
  const renderer = readSource('long-capture/long-capture.js')
  assert.match(renderer, /let nativeEngine = false/)
  assert.match(renderer, /function enableNativeEngine\(\) \{/)
  assert.match(renderer, /if \(command\.action === 'native-engine'\) enableNativeEngine\(\)/)
  assert.match(renderer, /function reportState\(\) \{\n  if \(nativeEngine\) return/)
  assert.match(renderer, /if \(nativeEngine\) return\n  worker = new Worker\('matcher-worker\.js'\)/)
  assert.match(renderer, /if \(nativeEngine\) \{\n      stream\.getTracks\(\)\.forEach\(\(track\) => track\.stop\(\)\)/)
  const domain = readSource('main/domains/long-capture/index.js')
  assert.match(domain, /nativeLongEngineEnabled\(nativeLongEngineEnv\)/)
  assert.match(domain, /if \(state\.nativeEngine\) return false \/\/ the native engine owns status\/confidence/)
  assert.match(domain, /if \(nativeController && nativeLongEngineEnabled\(nativeLongEngineEnv\)\) \{/)
  assert.match(domain, /new LongCapturePreviewReporter\(/)
  assert.match(domain, /state\.nativePreview\?\.invalidate\(\)/)
  assert.match(readSource('main/services/long-capture-native-engine.js'), /this\.onStrip = /)
  const main = readSource('main.js')
  assert.equal(main.includes('HIGHLIGHTER_NATIVE_LONG_ENGINE'), false, 'the domain reads the env, not main.js')
})
// ---------------------------------------------------------------------------
// WebView controller page: the passive `native-engine` command (VM harness)
// ---------------------------------------------------------------------------

function createRendererHarness() {
  const reports = []
  const calls = { workers: 0, getUserMedia: 0 }
  const elements = new Map()
  const classList = () => ({ toggle() {}, add() {}, remove() {} })
  function fakeCanvas() {
    return { width: 0, height: 0, style: {}, getContext: () => ({ drawImage() {} }), toDataURL: () => 'data:,' }
  }
  function element(id) {
    if (elements.has(id)) return elements.get(id)
    const node = {
      id,
      textContent: '',
      hidden: false,
      disabled: false,
      value: '0',
      max: '0',
      title: '',
      style: {},
      dataset: {},
      classList: classList(),
      setAttribute() {},
      removeAttribute() {},
      getAttribute() { return null },
      addEventListener() {},
      focus() {},
      play: async () => {},
      onclick: null,
      onchange: null
    }
    elements.set(id, node)
    return node
  }
  elements.set('preview', fakeCanvas())
  const document = {
    documentElement: { style: { setProperty() {} } },
    body: { classList: classList() },
    getElementById: (id) => element(id),
    createElement: (tag) => (tag === 'canvas' ? fakeCanvas() : element('created:' + tag)),
    querySelectorAll: () => []
  }
  let onControllerCommand = null
  let onInit = null
  const sandbox = {
    console,
    document,
    setTimeout,
    clearTimeout,
    performance: { now: () => Date.now() },
    Uint8ClampedArray,
    Math,
    t: (key) => key,
    setLanguage: () => {},
    applyTranslations: () => {},
    addEventListener: () => {},
    Worker: class { constructor() { calls.workers += 1 } postMessage() {} terminate() {} },
    HTMLMediaElement: { HAVE_CURRENT_DATA: 2 },
    navigator: { mediaDevices: { getUserMedia: async () => { calls.getUserMedia += 1; return { getTracks: () => [] } } } },
    window: null
  }
  sandbox.window = sandbox
  sandbox.window.longCaptureLimits = {
    capabilities: () => ({ copy: true, pin: true, save: true, edge: 0, limits: { maxEdge: 0, maxPixels: 0 } })
  }
  sandbox.window.longCaptureAPI = {
    onInit: (callback) => { onInit = callback },
    onControllerCommand: (callback) => { onControllerCommand = callback },
    onSelectionUpdated: () => {},
    onInterfaceLanguage: () => {},
    ready: () => {},
    setOverlayActive: () => {},
    setSelectionEditing: async () => {},
    addStrip: async () => ({ width: 0, height: 0, strips: 1, trimStart: 0, trimEnd: 0 }),
    setTrim: async () => ({}),
    finish: async () => ({}),
    reportState: (snapshot) => reports.push(snapshot)
  }
  const context = vm.createContext(sandbox)
  vm.runInContext(readSource('long-capture/long-capture.js'), context, { filename: 'long-capture/long-capture.js' })
  return { context, reports, calls, onControllerCommand, onInit, run: (code) => vm.runInContext(code, context) }
}

const RENDERER_INIT = {
  settings: { screenshot: { longCaptureDirection: 'vertical' } },
  displayBounds: { x: 0, y: 0, width: 200, height: 220 },
  selectionBounds: { x: 10, y: 20, width: 90, height: 160 },
  sourceId: 'screen:1'
}

test('the WebView page goes passive after native-engine: no worker, no stream, no state report', async () => {
  const h = createRendererHarness()
  h.onControllerCommand({ action: 'native-engine' })
  assert.equal(h.run('nativeEngine'), true)
  await h.onInit(RENDERER_INIT)
  assert.equal(h.calls.workers, 0, 'the matcher worker is not created')
  assert.equal(h.calls.getUserMedia, 0, 'no desktop stream is opened')
  assert.equal(h.reports.length, 0, 'the passive page reports nothing')
  h.run('updateControls()')
  assert.equal(h.reports.length, 0, 'reportState is a no-op in native-engine mode')
  assert.equal(h.run('capturing'), false)
})

test('without the native-engine command the same page still runs the WebView engine', async () => {
  const h = createRendererHarness()
  await h.onInit(RENDERER_INIT)
  assert.equal(h.calls.workers, 1)
  assert.equal(h.calls.getUserMedia, 1)
  assert.ok(h.reports.length >= 1, 'the WebView engine still reports its state')
  assert.equal(h.reports.at(-1).status, 'ready')
})