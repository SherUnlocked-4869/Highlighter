'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fsp = require('node:fs/promises')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const sharp = require('sharp')

const imageSplit = require('../shared/image-split')
const { createImageSplitService, sniffFormat, sanitizeBaseName } = require('../main/services/image-split-service')

const TMP_PREFIX = 'highlighter-image-split-'

async function tempDir(t) {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), TMP_PREFIX))
  t.after(() => fsp.rm(directory, { recursive: true, force: true }))
  return directory
}

function createService(overrides = {}) {
  return createImageSplitService({ sharp, fs, path, clock: () => 1700000000000, ...overrides })
}

// Deterministic gradient: x, y and a mixed channel, so a block copied back at the
// wrong origin is guaranteed to fail the pixel comparison.
async function writeGradient(filePath, width, height) {
  const raw = Buffer.alloc(width * height * 3)
  let offset = 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      raw[offset++] = x & 255
      raw[offset++] = y & 255
      raw[offset++] = (x * 7 + y * 13) & 255
    }
  }
  await sharp(raw, { raw: { width, height, channels: 3 } }).png().toFile(filePath)
  return filePath
}

async function metadataOf(filePath) {
  return sharp(filePath).metadata()
}

function diskFullAfter(realFs, successes) {
  let linkCalls = 0
  const promises = Object.assign({}, realFs.promises, {
    link: async (source, target) => {
      linkCalls += 1
      if (linkCalls > successes) {
        const error = new Error('ENOSPC: no space left on device')
        error.code = 'ENOSPC'
        throw error
      }
      return realFs.promises.link(source, target)
    }
  })
  return { ...realFs, constants: realFs.constants, promises }
}

// ---------------------------------------------------------------------------
// openImage: header + dimensions + decode budget
// ---------------------------------------------------------------------------

test('openImage reports dimensions and format from the file header', async (t) => {
  const directory = await tempDir(t)
  const png = await writeGradient(path.join(directory, 'sample.png'), 120, 80)
  const jpeg = path.join(directory, 'sample.jpg')
  await sharp(png).jpeg({ quality: 80 }).toFile(jpeg)
  const service = createService()

  const pngInfo = await service.openImage({ filePath: png })
  assert.equal(pngInfo.ok, true)
  assert.equal(pngInfo.width, 120)
  assert.equal(pngInfo.height, 80)
  assert.equal(pngInfo.format, 'png')
  assert.ok(pngInfo.bytes > 0)
  // The editor's streaming decode budget is larger than the copy/pin ceiling in
  // shared/image-split.js LIMITS (a 200x70000 long capture must reopen here).
  assert.equal(pngInfo.limits.maxEdge, 200000)
  assert.equal(pngInfo.limits.maxPixels, 200000000)

  const jpegInfo = await service.openImage({ filePath: jpeg })
  assert.equal(jpegInfo.ok, true)
  assert.equal(jpegInfo.format, 'jpeg')
})

test('openImage rejects unsupported bytes, missing files and empty buffers', async (t) => {
  const directory = await tempDir(t)
  const service = createService()
  const text = path.join(directory, 'not-an-image.png')
  await fsp.writeFile(text, 'definitely not a png')
  assert.equal((await service.openImage({ filePath: text })).code, 'unsupported-format')
  assert.equal((await service.openImage({ filePath: path.join(directory, 'missing.png') })).code, 'not-found')
  assert.equal((await service.openImage({ buffer: Buffer.alloc(0) })).code, 'empty-image')
  assert.equal((await service.openImage({})).code, 'empty-image')
})

test('openImage reports the measured size against the injected budget', async (t) => {
  const directory = await tempDir(t)
  const filePath = await writeGradient(path.join(directory, 'wide.png'), 400, 300)
  const service = createService({ limits: { maxEdge: 100, maxPixels: 120000 } })
  const info = await service.openImage({ filePath })
  assert.equal(info.ok, false)
  assert.equal(info.code, 'too-large')
  assert.equal(info.width, 400)
  assert.equal(info.height, 300)
  assert.deepEqual(info.limits, { maxBlocks: 100, maxEdge: 100, maxPixels: 120000, previewEdge: 2048 })
})

// ---------------------------------------------------------------------------
// previewTile: bounded strips only
// ---------------------------------------------------------------------------

test('previewTile bounds the long edge and reports the source window', async (t) => {
  const directory = await tempDir(t)
  const filePath = await writeGradient(path.join(directory, 'tile.png'), 300, 500)
  const service = createService()
  const full = await service.previewTile({ filePath, maxEdge: 120 })
  assert.equal(Math.max(full.width, full.height), 120)
  assert.equal(full.sourceWidth, 300)
  assert.equal(full.sourceHeight, 500)
  const decoded = await sharp(full.png).metadata()
  assert.equal(decoded.width, full.width)
  assert.equal(decoded.height, full.height)

  const window = await service.previewTile({ filePath, y0: 100, y1: 180, maxEdge: 2048 })
  assert.equal(window.y0, 100)
  assert.equal(window.y1, 180)
  assert.equal(window.sourceHeight, 80)
  assert.equal(window.height, 80)
  assert.equal(window.width, 300)

  const clamped = await service.previewTile({ filePath, y0: 450, y1: 9000, maxEdge: 5000 })
  assert.equal(clamped.y1, 500)
  assert.ok(Math.max(clamped.width, clamped.height) <= imageSplit.LIMITS.previewEdge)
})

test('a 200x70000 long capture is opened, previewed and exported without a whole-image canvas', async (t) => {
  const directory = await tempDir(t)
  const filePath = path.join(directory, 'long.png')
  await sharp({ create: { width: 200, height: 70000, channels: 3, background: { r: 200, g: 120, b: 40 } } }).png().toFile(filePath)
  const service = createService()

  const info = await service.openImage({ filePath })
  assert.equal(info.ok, true)
  assert.deepEqual([info.width, info.height], [200, 70000])

  const preview = await service.previewTile({ filePath, maxEdge: 2048 })
  assert.ok(Math.max(preview.width, preview.height) <= imageSplit.LIMITS.previewEdge)
  assert.equal(preview.height, 2048)

  // The editorial acceptance case: precise cut every 10000px -> seven 200x10000 PNG.
  const state = imageSplit.createState({
    width: 200,
    height: 70000,
    mode: 'precise',
    axis: 'horizontal',
    params: { horizontal: { unit: 'pixels', step: 10000 } }
  })
  imageSplit.selectAll(state, true)
  const plan = imageSplit.exportPlan(state)
  assert.equal(plan.length, 7)
  const result = await service.exportBlocks({ filePath, plan, directory, baseName: 'long' })
  assert.deepEqual(result.failed, [])
  assert.equal(result.written.length, 7)
  for (const entry of result.written) {
    const size = await metadataOf(entry.path)
    assert.deepEqual([size.width, size.height], [200, 10000])
  }

  // The projection is still bounded: one sample per X column, strips decoded in turn.
  const profile = await service.profiles({ filePath, axis: 'vertical', strips: 2 })
  assert.equal(profile.length, 200)
  assert.equal(profile.values.length, 200)
  // A flat color contributes no ink, independent of its brightness.
  assert.ok(profile.values.every((value) => value === 0))
})

// ---------------------------------------------------------------------------
// profiles
// ---------------------------------------------------------------------------

test('profiles project ink in 0..255 per pixel, strip-by-strip and consistently', async (t) => {
  const directory = await tempDir(t)
  const filePath = path.join(directory, 'halves.png')
  const width = 100
  const height = 80
  const raw = Buffer.alloc(width * height * 3, 255)
  for (let y = 0; y < height; y++) {
    for (let x = width / 2; x < width; x++) {
      const index = (y * width + x) * 3
      raw[index] = 0
      raw[index + 1] = 0
      raw[index + 2] = 0
    }
  }
  await sharp(raw, { raw: { width, height, channels: 3 } }).png().toFile(filePath)
  const service = createService()

  const vertical = await service.profiles({ filePath, axis: 'vertical', strips: 4 })
  assert.equal(vertical.length, width)
  assert.deepEqual(vertical.values.slice(0, 50), new Array(50).fill(0))
  assert.deepEqual(vertical.values.slice(50), new Array(50).fill(255))
  const verticalStrips = await service.profiles({ filePath, axis: 'vertical', strips: 1 })
  assert.deepEqual(verticalStrips.values, vertical.values)

  const horizontal = await service.profiles({ filePath, axis: 'horizontal', strips: 3 })
  assert.equal(horizontal.length, height)
  // Only the middle strip crosses the boundary. Its 16 light pixels contrast
  // with the strip's dark background. Both unmixed strips contribute zero.
  assert.ok(horizontal.values.every((value) => value === Math.round(16 * 255 / width)))
})

test('smarts cuts on a real rendered article avoid the text boxes', async (t) => {
  const directory = await tempDir(t)
  // 1200x2400: three paragraphs of solid ink bands with 100px white paragraph gaps.
  const width = 1200
  const height = 2400
  const raw = Buffer.alloc(width * height, 255)
  const paragraphs = [[120, 760], [860, 1560], [1660, 2320]]
  for (const [start, end] of paragraphs) {
    for (let line = 0; start + line * 36 + 24 <= end; line++) {
      const lineStart = start + line * 36
      for (let y = lineStart; y < lineStart + 24; y++) raw.fill(30, y * width, (y + 1) * width)
    }
  }
  const filePath = path.join(directory, 'article.png')
  await sharp(raw, { raw: { width, height, channels: 1 } }).png().toFile(filePath)
  const service = createService()
  const profile = await service.profiles({ filePath, axis: 'horizontal', strips: 3 })
  const state = imageSplit.createState({
    width,
    height,
    mode: 'smart',
    axis: 'horizontal',
    params: { horizontal: { count: 3 } },
    profiles: { horizontal: profile }
  })
  const cuts = state.cuts.horizontal
  assert.equal(cuts.length, 2)
  assert.deepEqual(cuts.map((cut) => cut.kind), ['paragraph', 'paragraph'])
  for (const cut of cuts) assert.equal(profile.values[cut.position], 0, 'cut ' + cut.position + ' must sit in a blank band')
  assert.equal(imageSplit.validate(state).ok, true)
})

test('smart split finds the same whitespace in light and dark screenshots', async () => {
  const width = 120
  const height = 240
  const light = Buffer.alloc(width * height, 244)
  for (let y = 12; y < height - 8; y++) {
    if ((y >= 74 && y < 88) || (y >= 155 && y < 172) || y % 12 >= 8) continue
    light.fill(20, y * width + 7, (y + 1) * width - 7)
  }
  const dark = Buffer.from(light.map((pixel) => 255 - pixel))
  const service = createService()
  async function cuts(raw) {
    const buffer = await sharp(raw, { raw: { width, height, channels: 1 } }).png().toBuffer()
    const profile = await service.profiles({ buffer, axis: 'horizontal', strips: 8 })
    return imageSplit.computeSmartCuts({ length: height, expectedBlocks: 3, profiles: profile }, { axis: 'horizontal' })
  }
  const [lightResult, darkResult] = await Promise.all([cuts(light), cuts(dark)])
  assert.deepEqual(darkResult, lightResult)
  assert.deepEqual(darkResult.cuts.map((cut) => cut.position), [80, 160])
  assert.deepEqual(darkResult.warnings, [])
})

// ---------------------------------------------------------------------------
// exportBlocks: pixel identity, naming, atomicity, partial failure
// ---------------------------------------------------------------------------

test('1001x601 in a 3x2 grid exports six PNGs that rebuild the source pixel for pixel', async (t) => {
  const directory = await tempDir(t)
  const source = await writeGradient(path.join(directory, 'source.png'), 1001, 601)
  const out = path.join(directory, 'out')
  const service = createService()
  const state = imageSplit.createState({
    width: 1001,
    height: 601,
    mode: 'equal',
    axis: 'grid',
    params: { vertical: { count: 3 }, horizontal: { count: 2 } }
  })
  imageSplit.selectAll(state, true)
  const plan = imageSplit.exportPlan(state)
  const result = await service.exportBlocks({ filePath: source, plan, directory: out, baseName: 'page' })
  assert.deepEqual(result.failed, [])
  assert.equal(result.written.length, 6)
  assert.deepEqual(result.written.map((entry) => entry.fileName), [
    'page_001.png', 'page_002.png', 'page_003.png', 'page_004.png', 'page_005.png', 'page_006.png'
  ])

  const sourceRaw = await sharp(source).raw().toBuffer()
  const rebuilt = Buffer.alloc(1001 * 601 * 3)
  const blocks = imageSplit.blocks(state)
  for (const written of result.written) {
    const block = blocks.find((candidate) => candidate.index === written.index)
    const decoded = await sharp(written.path).raw().toBuffer({ resolveWithObject: true })
    assert.deepEqual([decoded.info.width, decoded.info.height], [block.width, block.height])
    for (let row = 0; row < block.height; row++) {
      const from = row * block.width * 3
      const to = ((block.y0 + row) * 1001 + block.x0) * 3
      decoded.data.copy(rebuilt, to, from, from + block.width * 3)
    }
  }
  assert.equal(rebuilt.equals(sourceRaw), true, 'the exported blocks rebuild the exact source pixels')
})

test('an existing file is never overwritten: the export gets a numbered name', async (t) => {
  const directory = await tempDir(t)
  const source = await writeGradient(path.join(directory, 'source.png'), 120, 90)
  const out = path.join(directory, 'out')
  await fsp.mkdir(out, { recursive: true })
  const existing = path.join(out, 'shot_001.png')
  await fsp.writeFile(existing, 'old-bytes')
  const service = createService()
  const result = await service.exportBlocks({
    filePath: source,
    plan: [{ index: 0, x0: 0, y0: 0, width: 60, height: 90 }],
    directory: out,
    baseName: 'shot'
  })
  assert.deepEqual(result.failed, [])
  assert.equal(result.written.length, 1)
  assert.equal(result.written[0].fileName, 'shot_001_001.png')
  assert.equal(await fsp.readFile(existing, 'utf8'), 'old-bytes')
  const created = await metadataOf(result.written[0].path)
  assert.deepEqual([created.width, created.height], [60, 90])
})

test('a disk-full failure stops the run, reports written/pending and leaves no temporary files', async (t) => {
  const directory = await tempDir(t)
  const source = await writeGradient(path.join(directory, 'source.png'), 300, 100)
  const out = path.join(directory, 'out')
  await fsp.mkdir(out, { recursive: true })
  const fullFs = diskFullAfter(fs, 1)
  const failingService = createService({ fs: fullFs })
  const plan = [
    { index: 0, x0: 0, y0: 0, width: 100, height: 100 },
    { index: 2, x0: 100, y0: 0, width: 100, height: 100 },
    { index: 5, x0: 200, y0: 0, width: 100, height: 100 }
  ]
  const first = await failingService.exportBlocks({ filePath: source, plan, directory: out, baseName: 'retry' })
  assert.equal(first.cancelled, false)
  assert.equal(first.written.length, 1)
  assert.equal(first.written[0].fileName, 'retry_001.png')
  assert.equal(first.failed.length, 2)
  assert.equal(first.failed[0].code, 'ENOSPC')
  assert.equal(first.failed[0].index, 2)
  assert.equal(first.failed[1].code, 'not-attempted')
  assert.equal(first.failed[1].index, 5)
  const leftovers = (await fsp.readdir(out)).filter((name) => name.startsWith('.highlighter-split-'))
  assert.deepEqual(leftovers, [])

  // A retry only submits the remaining blocks and keeps the preview numbering.
  const retryPlan = plan.filter((entry) => first.failed.some((failure) => failure.index === entry.index))
  const retried = await createService().exportBlocks({ filePath: source, plan: retryPlan, directory: out, baseName: 'retry' })
  assert.deepEqual(retried.failed, [])
  assert.deepEqual(retried.written.map((entry) => entry.fileName), ['retry_003.png', 'retry_006.png'])
  assert.deepEqual((await fsp.readdir(out)).sort(), ['retry_001.png', 'retry_003.png', 'retry_006.png'])
})

test('cancellation writes nothing and reports every block as cancelled', async (t) => {
  const directory = await tempDir(t)
  const source = await writeGradient(path.join(directory, 'source.png'), 120, 60)
  const out = path.join(directory, 'out')
  await fsp.mkdir(out, { recursive: true })
  const controller = new AbortController()
  controller.abort()
  const service = createService()
  const plan = [
    { index: 0, x0: 0, y0: 0, width: 60, height: 60 },
    { index: 1, x0: 60, y0: 0, width: 60, height: 60 }
  ]
  const result = await service.exportBlocks({ filePath: source, plan, directory: out, baseName: 'stop', signal: controller.signal })
  assert.equal(result.cancelled, true)
  assert.deepEqual(result.written, [])
  assert.equal(result.failed.length, 2)
  assert.ok(result.failed.every((failure) => failure.code === 'cancelled'))
  assert.deepEqual(await fsp.readdir(out), [])
})

test('plan guards: too many blocks, an invalid rectangle and a missing directory', async (t) => {
  const directory = await tempDir(t)
  const source = await writeGradient(path.join(directory, 'source.png'), 60, 40)
  const service = createService()
  const tooMany = await service.exportBlocks({
    filePath: source,
    plan: new Array(101).fill(null).map((value, index) => ({ index, x0: 0, y0: 0, width: 10, height: 10 })),
    directory,
    baseName: 'limit'
  })
  assert.equal(tooMany.written.length, 0)
  assert.ok(tooMany.failed.every((failure) => failure.code === 'too-many-blocks'))
  assert.equal(tooMany.failed.length, 101)

  const mixed = await service.exportBlocks({
    filePath: source,
    plan: [
      { index: 0, x0: 55, y0: 0, width: 20, height: 10 },
      { index: 1, x0: 0, y0: 0, width: 60, height: 40 }
    ],
    directory,
    baseName: 'guard'
  })
  assert.equal(mixed.written.length, 1)
  assert.deepEqual(mixed.failed, [{ index: 0, code: 'invalid-block' }])

  const noDirectory = await createService().exportBlocks({ filePath: source, plan: [{ index: 0, x0: 0, y0: 0, width: 10, height: 10 }], baseName: 'x' })
  assert.deepEqual(noDirectory.failed, [{ index: 0, code: 'no-directory' }])
})

test('exportBlocks accepts a buffer source as well as a file path', async (t) => {
  const directory = await tempDir(t)
  const source = await writeGradient(path.join(directory, 'buffer.png'), 80, 40)
  const buffer = await fsp.readFile(source)
  const out = path.join(directory, 'out')
  const service = createService()
  const result = await service.exportBlocks({
    buffer,
    plan: [{ index: 0, x0: 0, y0: 0, width: 40, height: 40 }],
    directory: out,
    baseName: 'buffered'
  })
  assert.deepEqual(result.failed, [])
  assert.equal(result.written.length, 1)
  const size = await metadataOf(result.written[0].path)
  assert.deepEqual([size.width, size.height], [40, 40])
})

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

test('header sniffing and base-name sanitising are deterministic', () => {
  assert.equal(sniffFormat(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'png')
  assert.equal(sniffFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpeg')
  assert.equal(sniffFormat(Buffer.from('GIF89a')), 'gif')
  assert.equal(sniffFormat(Buffer.from('RIFF0000WEBP')), 'webp')
  assert.equal(sniffFormat(Buffer.from('BM0000')), 'bmp')
  assert.equal(sniffFormat(Buffer.from('nope')), '')
  assert.equal(sniffFormat(Buffer.alloc(0)), '')
  assert.equal(sanitizeBaseName(''), 'Highlighter_split')
  assert.equal(sanitizeBaseName('split/name:c*'), 'split_name_c_')
  assert.equal(sanitizeBaseName('x'.repeat(200)).length, 80)
})
