'use strict'

// Round 31: main-process preview for the native long-capture engine. In
// native-engine mode the hidden WebView page is passive, so
// `long-capture.controller-state` previewBase64/previewWidth/previewHeight must
// come from a sharp composite of the LongCaptureSession strips written by the
// engine. These tests cover the pure preview plan, the sharp composition (trim,
// downscale, horizontal axis, base64 budget) and the throttle reporter.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const sharp = require('sharp')

const {
  LongCapturePreviewReporter,
  buildLongCapturePreview,
  planLongCapturePreview,
  previewScaleFor,
  PREVIEW_MAX_EDGE,
  PREVIEW_MAX_BASE64,
  PREVIEW_MIN_INTERVAL_MS
} = require('../main/services/long-capture-preview')
const { readSource } = require('./helpers/source-read')

function solidRgba(width, height, color) {
  const rgba = Buffer.alloc(width * height * 4)
  for (let index = 0; index < width * height; index += 1) {
    rgba[index * 4] = color[0]
    rgba[index * 4 + 1] = color[1]
    rgba[index * 4 + 2] = color[2]
    rgba[index * 4 + 3] = color[3] ?? 255
  }
  return rgba
}

class PreviewSession {
  constructor({ axis = 'vertical' } = {}) {
    this.axis = axis
    this.strips = []
    this.trimStart = 0
    this.trimEnd = 0
    this.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'highlighter-preview-test-'))
  }

  getUntrimmedSize() {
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
    const size = this.getUntrimmedSize()
    if (!size.strips) return { ...size, trimStart: 0, trimEnd: 0 }
    if (this.axis === 'vertical') size.height = Math.max(1, size.height - this.trimStart - this.trimEnd)
    else size.width = Math.max(1, size.width - this.trimStart - this.trimEnd)
    return { ...size, trimStart: this.trimStart, trimEnd: this.trimEnd }
  }

  async addStrip(rgba, width, height) {
    const filePath = path.join(this.directory, `strip-${this.strips.length + 1}.png`)
    await sharp(rgba, { raw: { width, height, channels: 4 } }).png().toFile(filePath)
    this.strips.push({ filePath, width, height })
    return this.getSize()
  }

  cleanup() {
    try { fs.rmSync(this.directory, { recursive: true, force: true }) } catch {}
    this.strips = []
  }
}

async function decodePreview(preview) {
  const decoded = await sharp(Buffer.from(preview.base64, 'base64')).ensureAlpha().raw()
    .toBuffer({ resolveWithObject: true })
  return { data: decoded.data, width: decoded.info.width, height: decoded.info.height }
}

function pixelAt(image, x, y) {
  const index = (y * image.width + x) * 4
  return [...image.data.subarray(index, index + 4)]
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

// ---------------------------------------------------------------------------
// Geometry / plan
// ---------------------------------------------------------------------------

test('previewScaleFor caps the longer edge at 360 and mirrors the WebView thumbnail geometry', () => {
  assert.equal(PREVIEW_MAX_EDGE, 360)
  assert.equal(previewScaleFor(90, 160), 1)
  assert.equal(previewScaleFor(1000, 800), 0.36)
  assert.equal(previewScaleFor(800, 1000), 0.36)
  assert.equal(previewScaleFor(720, 1440), 0.25)
  assert.equal(previewScaleFor(200000, 96), 360 / 200000)
  assert.equal(previewScaleFor(0, 10), 1)
})

test('planLongCapturePreview tiles the trimmed vertical extent without gaps', () => {
  const session = {
    axis: 'vertical',
    strips: [{ width: 90, height: 100 }, { width: 90, height: 60 }],
    getSize: () => ({ width: 90, height: 130, strips: 2, trimStart: 10, trimEnd: 20 })
  }
  const plan = planLongCapturePreview(session, 0.5)
  assert.equal(plan.width, 45)
  assert.equal(plan.height, 65)
  assert.equal(plan.vertical, true)
  assert.equal(plan.segments.length, 2)
  assert.deepEqual(plan.segments[0].extract, { left: 0, top: 10, width: 90, height: 90 })
  assert.deepEqual([plan.segments[0].top, plan.segments[0].height], [0, 45])
  assert.deepEqual(plan.segments[1].extract, { left: 0, top: 0, width: 90, height: 40 })
  assert.deepEqual([plan.segments[1].top, plan.segments[1].height], [45, 20])
  assert.equal(plan.segments[0].top + plan.segments[0].height, plan.segments[1].top)
  assert.equal(plan.segments[1].top + plan.segments[1].height, plan.height)
})

test('planLongCapturePreview handles the horizontal axis and skips trimmed-away strips', () => {
  const session = {
    axis: 'horizontal',
    strips: [{ width: 100, height: 80 }, { width: 100, height: 80 }],
    getSize: () => ({ width: 140, height: 80, strips: 2, trimStart: 20, trimEnd: 40 })
  }
  const plan = planLongCapturePreview(session, 0.5)
  assert.equal(plan.width, 70)
  assert.equal(plan.height, 40)
  assert.equal(plan.segments.length, 2)
  assert.deepEqual(plan.segments[0].extract, { left: 20, top: 0, width: 80, height: 80 })
  assert.deepEqual([plan.segments[0].left, plan.segments[0].width], [0, 40])
  assert.deepEqual(plan.segments[1].extract, { left: 0, top: 0, width: 60, height: 80 })
  assert.deepEqual([plan.segments[1].left, plan.segments[1].width], [40, 30])
  assert.equal(plan.segments[0].height, 40)
  assert.equal(plan.segments[1].height, 40)
})

test('planLongCapturePreview returns null without a visible extent', () => {
  assert.equal(planLongCapturePreview(null, 1), null)
  assert.equal(planLongCapturePreview({ axis: 'vertical', strips: [], getSize: () => ({ width: 0, height: 0 }) }, 1), null)
  assert.equal(planLongCapturePreview({ axis: 'vertical', strips: [{ width: 1, height: 1 }], getSize: () => ({ width: 0, height: 0 }) }, 1), null)
  assert.equal(planLongCapturePreview({ axis: 'vertical', strips: [{ width: 1, height: 1 }], getSize: () => ({ width: 1, height: 1 }) }, 0), null)
})

test('planLongCapturePreview skips a strip that is entirely inside the trim', () => {
  const strips = [{ width: 10, height: 20, name: 'trimmed' }, { width: 10, height: 100, name: 'visible' }]
  const session = { axis: 'vertical', strips, getSize: () => ({ width: 10, height: 100, trimStart: 20, trimEnd: 0 }) }
  const plan = planLongCapturePreview(session, 1)
  assert.equal(plan.segments.length, 1)
  assert.equal(plan.segments[0].strip.name, 'visible')
  assert.deepEqual(plan.segments[0].extract, { left: 0, top: 0, width: 10, height: 100 })
  assert.deepEqual([plan.segments[0].top, plan.segments[0].height], [0, 100])
})

// ---------------------------------------------------------------------------
// sharp composition
// ---------------------------------------------------------------------------

test('buildLongCapturePreview composes the trimmed vertical extent from the strip files', async (t) => {
  const session = new PreviewSession()
  t.after(() => session.cleanup())
  await session.addStrip(solidRgba(60, 100, [255, 0, 0]), 60, 100)
  await session.addStrip(solidRgba(60, 20, [0, 255, 0]), 60, 20)
  session.trimStart = 30
  session.trimEnd = 10
  assert.equal(session.getSize().height, 80)

  const preview = await buildLongCapturePreview(session)
  assert.equal(preview.width, 60)
  assert.equal(preview.height, 80)
  assert.match(preview.base64, /^[A-Za-z0-9+/]+=*$/)
  assert.equal(preview.base64.startsWith('data:'), false)
  const image = await decodePreview(preview)
  assert.equal(image.width, 60)
  assert.equal(image.height, 80)
  assert.deepEqual(pixelAt(image, 0, 0), [255, 0, 0, 255], 'top row after trimStart 30')
  assert.deepEqual(pixelAt(image, 59, 69), [255, 0, 0, 255], 'last row of the first strip')
  assert.deepEqual(pixelAt(image, 0, 70), [0, 255, 0, 255], 'first row of the second strip')
  assert.deepEqual(pixelAt(image, 59, 79), [0, 255, 0, 255], 'trimEnd 10 cut the last rows')
})

test('buildLongCapturePreview downscales long captures to the 360 edge in both orientations', async (t) => {
  const vertical = new PreviewSession()
  const horizontal = new PreviewSession({ axis: 'horizontal' })
  t.after(() => { vertical.cleanup(); horizontal.cleanup() })
  await vertical.addStrip(solidRgba(200, 600, [20, 40, 60]), 200, 600)
  await vertical.addStrip(solidRgba(200, 400, [20, 40, 60]), 200, 400)
  const tall = await buildLongCapturePreview(vertical)
  assert.deepEqual([tall.width, tall.height], [72, 360])
  const tallImage = await decodePreview(tall)
  assert.deepEqual([tallImage.width, tallImage.height], [72, 360])
  assert.deepEqual(pixelAt(tallImage, 0, 0), [20, 40, 60, 255])

  await horizontal.addStrip(solidRgba(300, 80, [90, 10, 10]), 300, 80)
  await horizontal.addStrip(solidRgba(300, 80, [90, 10, 10]), 300, 80)
  const wide = await buildLongCapturePreview(horizontal)
  assert.deepEqual([wide.width, wide.height], [360, 48])
  const wideImage = await decodePreview(wide)
  assert.deepEqual([wideImage.width, wideImage.height], [360, 48])
  assert.deepEqual(pixelAt(wideImage, 359, 47), [90, 10, 10, 255])
})

test('buildLongCapturePreview returns null for an empty session', async () => {
  const session = new PreviewSession()
  try {
    assert.equal(await buildLongCapturePreview(session), null)
    assert.equal(await buildLongCapturePreview(null), null)
  } finally { session.cleanup() }
})

test('buildLongCapturePreview reads a real LongCaptureSession strip list', async (t) => {
  const { LongCaptureSession } = require('../main/services/long-capture-session')
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'highlighter-preview-session-'))
  const session = new LongCaptureSession({ tempRoot, axis: 'vertical' })
  t.after(() => { session.cleanup(); fs.rmSync(tempRoot, { recursive: true, force: true }) })
  const first = await sharp(solidRgba(60, 100, [200, 10, 10]), { raw: { width: 60, height: 100, channels: 4 } }).png().toBuffer()
  const second = await sharp(solidRgba(60, 20, [10, 200, 10]), { raw: { width: 60, height: 20, channels: 4 } }).png().toBuffer()
  session.addStrip(first, { width: 60, height: 100 })
  session.addStrip(second, { width: 60, height: 20 })
  session.setTrim(10, 10)
  const preview = await buildLongCapturePreview(session)
  assert.deepEqual([preview.width, preview.height], [60, 100])
  const image = await decodePreview(preview)
  assert.deepEqual(pixelAt(image, 0, 0), [200, 10, 10, 255])
  assert.deepEqual(pixelAt(image, 0, 89), [200, 10, 10, 255])
  assert.deepEqual(pixelAt(image, 0, 90), [10, 200, 10, 255])
  assert.deepEqual(pixelAt(image, 0, 99), [10, 200, 10, 255])
})

test('buildLongCapturePreview retries at 60% when the base64 budget is exceeded, then gives up', async (t) => {
  const session = new PreviewSession()
  t.after(() => session.cleanup())
  await session.addStrip(solidRgba(240, 240, [32, 64, 96]), 240, 240)
  const full = await buildLongCapturePreview(session, { maxEdge: 240 })
  assert.deepEqual([full.width, full.height], [240, 240])
  assert.ok(full.base64.length <= PREVIEW_MAX_BASE64)

  const shrunk = await buildLongCapturePreview(session, { maxEdge: 240, maxBase64: full.base64.length - 1 })
  assert.ok(shrunk, 'a preview is still produced at the smaller scale')
  assert.deepEqual([shrunk.width, shrunk.height], [144, 144])
  assert.ok(shrunk.base64.length <= full.base64.length - 1)

  assert.equal(await buildLongCapturePreview(session, { maxEdge: 240, maxBase64: 1 }), null)
})

// ---------------------------------------------------------------------------
// Throttle reporter
// ---------------------------------------------------------------------------

function createTimerHarness() {
  let time = 0
  let nextId = 0
  const timers = new Map()
  const previews = []
  const errors = []
  let builds = 0
  const reporter = new LongCapturePreviewReporter({
    session: { strips: [] },
    minIntervalMs: 100,
    now: () => time,
    setTimeout: (callback, ms) => { nextId += 1; timers.set(nextId, { callback, ms, due: time + ms }); return nextId },
    clearTimeout: (id) => { timers.delete(id) },
    build: async () => ({ base64: String(++builds), width: builds, height: 1 }),
    onPreview: (preview) => previews.push(preview),
    onError: (error) => errors.push(error)
  })
  return {
    reporter, previews, errors, timers,
    get time() { return time },
    builds: () => builds,
    advance(ms) { time += ms },
    fireDue() {
      for (const [id, timer] of [...timers]) {
        if (timer.due <= time) { timers.delete(id); timer.callback() }
      }
    }
  }
}

test('the preview reporter coalesces changes within the throttle window into one trailing build', async () => {
  const h = createTimerHarness()
  try {
    h.reporter.invalidate()
    await flush(); await flush()
    assert.deepEqual(h.previews.map((preview) => preview.base64), ['1'])
    assert.equal(h.timers.size, 0)

    h.reporter.invalidate()
    h.reporter.invalidate()
    h.reporter.invalidate()
    assert.equal(h.timers.size, 1, 'three invalidations share one pending throttle timer')
    assert.equal(h.timers.values().next().value.ms, 100)
    h.fireDue()
    await flush(); await flush()
    assert.deepEqual(h.previews.map((preview) => preview.base64), ['1'], 'the timer has not been due yet')
    assert.equal(h.timers.size, 1)
    h.advance(100)
    h.fireDue()
    await flush(); await flush()
    assert.deepEqual(h.previews.map((preview) => preview.base64), ['1', '2'])
    assert.equal(h.builds(), 2, 'the coalesced burst built once')
  } finally { h.reporter.dispose() }
})

test('the preview reporter schedules a follow-up when a change lands during a build', async () => {
  const previews = []
  const resolvers = []
  const reporter = new LongCapturePreviewReporter({
    session: { strips: [] },
    minIntervalMs: 100,
    now: () => 0,
    setTimeout: (callback) => { setTimeout(callback, 0); return 1 },
    clearTimeout: (id) => clearTimeout(id),
    build: () => new Promise((resolve) => resolvers.push(resolve)),
    onPreview: (preview) => previews.push(preview)
  })
  try {
    reporter.invalidate()
    await flush()
    assert.equal(resolvers.length, 1, 'the first build is in flight')
    reporter.invalidate()
    assert.equal(resolvers.length, 1, 'no second build starts while the first is in flight')
    resolvers[0]({ base64: 'first', width: 1, height: 1 })
    await flush(); await flush()
    assert.deepEqual(previews.map((preview) => preview.base64), ['first'])
    assert.equal(reporter.busy, true, 'the pending change waits for the throttle window')
    await new Promise((resolve) => setTimeout(resolve, 20))
    await flush()
    assert.equal(resolvers.length, 2)
    resolvers[1]({ base64: 'second', width: 1, height: 1 })
    await flush(); await flush()
    assert.deepEqual(previews.map((preview) => preview.base64), ['first', 'second'])
  } finally { reporter.dispose() }
})

test('disposing the reporter drops in-flight results and pending timers', async () => {
  let resolveBuild
  const previews = []
  const reporter = new LongCapturePreviewReporter({
    session: { strips: [] },
    minIntervalMs: 0,
    build: () => new Promise((resolve) => { resolveBuild = resolve }),
    onPreview: (preview) => previews.push(preview)
  })
  reporter.invalidate()
  await flush()
  assert.equal(typeof resolveBuild, 'function')
  reporter.dispose()
  reporter.invalidate()
  resolveBuild({ base64: 'late', width: 1, height: 1 })
  await flush(); await flush()
  assert.deepEqual(previews, [], 'no preview is delivered after dispose')
  assert.equal(reporter.busy, false)

  let pending = null
  let cleared = 0
  const second = new LongCapturePreviewReporter({
    session: { strips: [] },
    minIntervalMs: 100,
    now: () => 0,
    setTimeout: (callback) => { pending = callback; return 7 },
    clearTimeout: () => { cleared += 1 },
    build: async () => ({ base64: 'x', width: 1, height: 1 })
  })
  second.invalidate()
  await flush(); await flush()
  assert.equal(pending, null, 'the leading build does not need a timer')
  second.invalidate()
  assert.equal(typeof pending, 'function', 'the follow-up waits for the throttle window')
  second.dispose()
  assert.equal(cleared, 1, 'dispose clears the pending throttle timer')
  pending()
  await flush(); await flush()
  assert.deepEqual(previews, [], 'a disposed reporter ignores the stale timer')
  assert.equal(second.busy, false)
})

test('a preview build failure is reported through onError and the next change retries', async () => {
  const errors = []
  const previews = []
  let fail = true
  const reporter = new LongCapturePreviewReporter({
    session: { strips: [] },
    minIntervalMs: 0,
    build: async () => {
      if (fail) throw new Error('preview boom')
      return { base64: 'ok', width: 1, height: 1 }
    },
    onPreview: (preview) => previews.push(preview),
    onError: (error) => errors.push(error.message)
  })
  try {
    reporter.invalidate()
    await flush(); await flush()
    assert.deepEqual(errors, ['preview boom'])
    assert.deepEqual(previews, [])
    fail = false
    reporter.invalidate()
    await flush(); await flush()
    assert.deepEqual(previews.map((preview) => preview.base64), ['ok'])
  } finally { reporter.dispose() }
})

test('source contract: the domain owns the native preview and the defaults', () => {
  const domain = readSource('main/domains/long-capture/index.js')
  assert.match(domain, /new LongCapturePreviewReporter\(/)
  assert.match(domain, /onStrip: \(\) => \{ state\.nativePreview\?\.invalidate\(\) \}/)
  assert.match(domain, /state\.nativePreview\?\.invalidate\(\)/)
  assert.match(domain, /state\.nativePreview\.dispose\(\)/)
  const engine = readSource('main/services/long-capture-native-engine.js')
  assert.match(engine, /return !\['0', 'false', 'no', 'off'\]\.includes\(value\)/)
  assert.match(engine, /this\.onStrip = /)
  assert.ok(PREVIEW_MIN_INTERVAL_MS === 400)
})
