const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const sharp = require('sharp')

const {
  createDocumentRecognitionService,
  LAYOUT_INSTRUCTION
} = require('../main/services/document-recognition')
const documentRecognition = require('../shared/document-recognition')

const ACCEPTANCE_LATEX = 'x=\\frac{-b\\pm\\sqrt{b^{2}-4ac}}{2a}'

async function makeImage(width, height, seed = 0) {
  const channels = 4
  const raw = Buffer.alloc(width * height * channels)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * channels
      raw[offset] = (x + seed * 17) % 256
      raw[offset + 1] = (y + seed * 29) % 256
      raw[offset + 2] = (x * 3 + y * 7 + seed) % 256
      raw[offset + 3] = 255
    }
  }
  const png = await sharp(raw, { raw: { width, height, channels } }).png().toBuffer()
  return {
    width,
    height,
    raw,
    png,
    dataUrl: 'data:image/png;base64,' + png.toString('base64')
  }
}

function layoutAnswer(options = {}) {
  const pageWidth = options.pageWidth ?? 400
  const pageHeight = options.pageHeight ?? 200
  const latex = options.latex ?? ACCEPTANCE_LATEX
  const layout = options.layout ?? [
    { category: 'title', bbox: [10, 5, 390, 20], text: '标题' },
    { category: 'text', bbox: [10, 25, 390, 40], text: '正文内容' },
    { category: 'equation', bbox: [10, 45, 390, 80], latex },
    { category: 'image', bbox: [50, 25, 250, 125], image_url: 'figure.png' }
  ]
  return JSON.stringify({
    md_results: options.markdown ?? '# 标题\n\n正文内容',
    page_size: { width: pageWidth, height: pageHeight },
    layout_details: [layout]
  })
}

function fakeVision(answerFor) {
  const calls = []
  let active = 0
  let maxActive = 0
  const convertImage = async (provider, image, options) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    calls.push({ image, options, provider })
    try {
      await new Promise((resolve) => setTimeout(resolve, answerFor.delay || 0))
      return { text: await answerFor.answer({ image, options, call: calls.length - 1, calls }) }
    } finally {
      active -= 1
    }
  }
  return { convertImage, calls, stats: () => ({ maxActive, calls: calls.length }) }
}

function createService(vision, overrides = {}) {
  let now = 1000
  return createDocumentRecognitionService({
    convertImage: vision.convertImage,
    resolveProvider: () => ({ id: 'fake-vision', name: 'Fake', model: 'fake-vision' }),
    sharp,
    fs,
    path,
    clock: () => {
      now += 1
      return now
    },
    ...overrides
  })
}

function makeTempDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'highlighter-doc-recognition-'))
}

async function decodeRaw(png) {
  return sharp(png).raw().toBuffer({ resolveWithObject: true })
}

test('local document editing supports text, formulas and source crops without vision calls', async () => {
  const source = await makeImage(80, 40)
  const vision = fakeVision({ answer: () => layoutAnswer() })
  const service = createService(vision, { resolveProvider: () => null })
  const requestId = 'req-local'
  try {
    const run = await service.run({ requestId, regions: [{ id: 'page', dataUrl: source.dataUrl }], local: true,
      readLocalText(bytes) { assert.deepEqual(bytes, source.png); return 'Local text' } })
    const block = run.result.blocks[0]
    assert.equal(block.text, 'Local text')
    assert.equal(service.updateBlock({ requestId, blockId: block.id, patch: { type: 'formula' } }).ok, true)
    assert.equal(service.updateFormula({ requestId, blockId: block.id, latex: 'x^2' }).ok, true)
    const insertion = await service.insertFigure({ requestId, regionId: 'page', afterBlockId: block.id,
      box: { x0: 5, y0: 8, x1: 25, y1: 20 } })
    assert.equal(insertion.result.figures[0].width, 20)
    assert.equal(insertion.result.figures[0].height, 12)
    assert.equal(vision.calls.length, 0)
  } finally {
    service.dispose()
  }
})

// 验收（spec §3 / plan §3.7）：回放页 400×200、框 [50,25,250,125] → 源框 [100,50,500,250)，
// 裁片 400×200 且与源图对应区域逐像素一致。
test('a framed figure is cropped from the selection pixels at the mapped box', async () => {
  const source = await makeImage(800, 400, 1)
  const vision = fakeVision({ answer: () => layoutAnswer() })
  const service = createService(vision)
  try {
    const run = await service.run({ requestId: 'req-crop', regions: [{ id: 'region-1', dataUrl: source.dataUrl }], settings: {} })
    assert.equal(run.ok, true)
    assert.equal(run.result.status, 'done')
    assert.equal(vision.calls.length, 1)
    assert.match(vision.calls[0].options.instruction, /layout_details/)
    assert.equal(vision.calls[0].options.output, 'markdown')

    const figure = run.result.figures[0]
    assert.equal(figure.id, 'figure-001')
    assert.deepEqual(figure.bbox, { x0: 100, y0: 50, x1: 500, y1: 250 })
    assert.equal(figure.status, 'ok')
    assert.equal(figure.width, 400)
    assert.equal(figure.height, 200)

    const cropPng = Buffer.from(figure.imageDataUrl.split(',')[1], 'base64')
    const crop = await decodeRaw(cropPng)
    assert.equal(crop.info.width, 400)
    assert.equal(crop.info.height, 200)
    for (let y = 0; y < 200; y += 1) {
      for (let x = 0; x < 400; x += 1) {
        const cropOffset = (y * 400 + x) * 4
        const sourceOffset = ((y + 50) * 800 + (x + 100)) * 4
        for (let channel = 0; channel < 4; channel += 1) {
          if (source.raw[sourceOffset + channel] !== crop.data[cropOffset + channel]) {
            assert.fail('pixel mismatch at ' + x + ',' + y + ' channel ' + channel)
          }
        }
      }
    }
  } finally {
    service.dispose()
  }
})

test('formula blocks keep LaTeX and its linear text in the versioned result', async () => {
  const source = await makeImage(800, 400, 2)
  const service = createService(fakeVision({ answer: () => layoutAnswer() }))
  try {
    const run = await service.run({ requestId: 'req-formula', regions: [{ id: 'region-1', dataUrl: source.dataUrl }] })
    const formula = run.result.blocks.find((block) => block.type === 'formula')
    assert.equal(formula.latex, ACCEPTANCE_LATEX)
    assert.equal(formula.linearText, 'x = (-b ± √(b² - 4ac)) / (2a)')
    const styled = run.result.blocks.find((block) => block.type === 'heading')
    assert.equal(styled.level, 2)
  } finally {
    service.dispose()
  }
})

test('regions run with at most the documented concurrency', async () => {
  const images = await Promise.all([makeImage(800, 400, 3), makeImage(800, 400, 4), makeImage(800, 400, 5)])
  const vision = fakeVision({ delay: 25, answer: () => layoutAnswer() })
  const service = createService(vision)
  try {
    const run = await service.run({
      requestId: 'req-pool',
      regions: images.map((image, index) => ({ id: 'region-' + (index + 1), dataUrl: image.dataUrl }))
    })
    assert.equal(run.ok, true)
    assert.equal(run.result.regions.length, 3)
    assert.equal(vision.stats().calls, 3)
    assert.ok(vision.stats().maxActive <= 2, 'maxActive=' + vision.stats().maxActive)
    assert.ok(vision.stats().maxActive >= 2, 'regions should overlap at least once, maxActive=' + vision.stats().maxActive)
  } finally {
    service.dispose()
  }
})

test('one failed region does not hide the others and can be retried alone', async () => {
  const first = await makeImage(800, 400, 6)
  const second = await makeImage(800, 400, 7)
  let failing = true
  const vision = fakeVision({
    answer: ({ image }) => {
      if (failing && image.dataUrl === second.dataUrl) throw new Error('provider timeout')
      return layoutAnswer()
    }
  })
  const service = createService(vision)
  try {
    const regionList = [{ id: 'region-1', dataUrl: first.dataUrl }, { id: 'region-2', dataUrl: second.dataUrl }]
    const run = await service.run({ requestId: 'req-isolation', regions: regionList })
    assert.equal(run.result.status, 'partial')
    const failedRegion = run.result.regions.find((region) => region.id === 'region-2')
    assert.equal(failedRegion.status, 'failed')
    assert.equal(failedRegion.error, 'vision-failed')
    assert.ok(run.result.blocks.length > 0)
    const before = run.result.blocks.length

    failing = false
    const retry = await service.retryRegion({ requestId: 'req-isolation', regionId: 'region-2' })
    assert.equal(retry.ok, true)
    assert.equal(retry.result.status, 'done')
    assert.ok(retry.result.blocks.length > before)
    const recovered = retry.result.regions.find((region) => region.id === 'region-2')
    assert.equal(recovered.status, 'done')
    assert.equal(recovered.error, '')
  } finally {
    service.dispose()
  }
})

test('a failed retry keeps the previous region result', async () => {
  const source = await makeImage(800, 400, 8)
  let failing = false
  const vision = fakeVision({
    answer: () => {
      if (failing) throw new Error('provider timeout')
      return layoutAnswer()
    }
  })
  const service = createService(vision)
  try {
    const run = await service.run({ requestId: 'req-retry-keep', regions: [{ id: 'region-1', dataUrl: source.dataUrl }] })
    const blockIds = run.result.blocks.map((block) => block.id)
    failing = true
    const retry = await service.retryRegion({ requestId: 'req-retry-keep', regionId: 'region-1' })
    assert.equal(retry.ok, true)
    assert.deepEqual(retry.result.blocks.map((block) => block.id), blockIds)
    const region = retry.result.regions.find((item) => item.id === 'region-1')
    assert.equal(region.status, 'done')
    assert.equal(region.lastError.code, 'vision-failed')
  } finally {
    service.dispose()
  }
})

test('a missing vision model marks every region failed with a no-vision code', async () => {
  const source = await makeImage(800, 400, 9)
  const vision = fakeVision({ answer: () => layoutAnswer() })
  const service = createService(vision, { resolveProvider: () => null })
  try {
    const run = await service.run({ requestId: 'req-no-vision', regions: [{ id: 'region-1', dataUrl: source.dataUrl }] })
    assert.equal(run.ok, true)
    assert.equal(run.result.status, 'partial')
    assert.equal(run.result.regions[0].error, 'no-vision')
    assert.equal(vision.calls.length, 0)
  } finally {
    service.dispose()
  }
})

test('cancelling ignores a late vision answer', async () => {
  const source = await makeImage(800, 400, 10)
  const vision = fakeVision({ delay: 100, answer: () => layoutAnswer() })
  const service = createService(vision)
  try {
    const runPromise = service.run({ requestId: 'req-cancel', regions: [{ id: 'region-1', dataUrl: source.dataUrl }] })
    for (let attempt = 0; attempt < 200 && vision.calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.equal(vision.calls.length, 1)
    const cancelled = service.cancel({ requestId: 'req-cancel' })
    assert.equal(cancelled.ok, true)
    const run = await runPromise
    assert.equal(run.result.status, 'cancelled')
    assert.equal(run.result.blocks.length, 0)
    const after = service.getResult({ requestId: 'req-cancel' })
    assert.equal(after.result.blocks.length, 0)
  } finally {
    service.dispose()
  }
})

test('selection and request limits are enforced before any vision call', async () => {
  const source = await makeImage(800, 400, 11)
  const vision = fakeVision({ answer: () => layoutAnswer() })
  const service = createService(vision)
  try {
    const tooMany = await service.run({
      requestId: 'req-many',
      regions: Array.from({ length: 13 }, (_, index) => ({ id: 'region-' + index, dataUrl: source.dataUrl }))
    })
    assert.equal(tooMany.ok, false)
    assert.equal(tooMany.code, 'too-many-selections')
    assert.equal(tooMany.limit, 12)

    assert.equal((await service.run({ requestId: 'bad id!', regions: [{ id: 'r', dataUrl: source.dataUrl }] })).code, 'invalid-request')
    assert.equal((await service.run({ requestId: 'req-empty', regions: [] })).code, 'empty-selections')
    assert.equal((await service.run({ requestId: 'req-bad-image', regions: [{ id: 'r', dataUrl: 'data:image/png;base64,AAAA' }] })).code, 'invalid-image')
    assert.equal(vision.calls.length, 0)
    assert.equal(service.getResult({ requestId: 'unknown' }).code, 'unknown-request')
  } finally {
    service.dispose()
  }
})

test('a manual frame re-crops the figure and trims the width by source pixels', async () => {
  const source = await makeImage(800, 400, 12)
  const service = createService(fakeVision({ answer: () => layoutAnswer() }))
  try {
    const run = await service.run({ requestId: 'req-frame', regions: [{ id: 'region-1', dataUrl: source.dataUrl }] })
    const figure = run.result.figures[0]

    // 右边界收回 10 源像素 → 宽 390（spec §3 验收）。
    const framed = await service.setFigureFrame({ requestId: 'req-frame', figureId: figure.id, box: { x0: 100, y0: 50, x1: 490, y1: 250 } })
    assert.equal(framed.ok, true)
    const updated = framed.result.figures[0]
    assert.deepEqual(updated.bbox, { x0: 100, y0: 50, x1: 490, y1: 250 })
    assert.equal(updated.width, 390)
    assert.equal(updated.height, 200)
    const png = Buffer.from(updated.imageDataUrl.split(',')[1], 'base64')
    const metadata = await sharp(png).metadata()
    assert.equal(metadata.width, 390)
    assert.equal(metadata.height, 200)

    const invalid = await service.setFigureFrame({ requestId: 'req-frame', figureId: figure.id, box: { x0: 100, y0: 50, x1: 900, y1: 250 } })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.code, 'out-of-bounds')
    const zero = await service.setFigureFrame({ requestId: 'req-frame', figureId: figure.id, box: { x0: 100, y0: 50, x1: 100, y1: 250 } })
    assert.equal(zero.code, 'zero-area')

    const buffer = service.figurePng({ requestId: 'req-frame', figureId: figure.id })
    assert.equal(buffer.ok, true)
    assert.equal(buffer.fileName, 'figure-001.png')
    assert.ok(Buffer.isBuffer(buffer.buffer))
  } finally {
    service.dispose()
  }
})

test('markdown export writes images first and keeps relative references after a move', async () => {
  const source = await makeImage(800, 400, 13)
  const service = createService(fakeVision({ answer: () => layoutAnswer() }))
  const directory = makeTempDirectory()
  const movedDirectory = makeTempDirectory()
  try {
    const run = await service.run({ requestId: 'req-export', regions: [{ id: 'region-1', dataUrl: source.dataUrl }] })
    await service.setFigureFrame({ requestId: 'req-export', figureId: run.result.figures[0].id, box: { x0: 100, y0: 50, x1: 490, y1: 250 } })
    const target = path.join(directory, '报告.md')
    const exported = await service.exportMarkdown({ requestId: 'req-export', filePath: target })
    assert.equal(exported.ok, true)
    assert.match(path.basename(exported.assetDirectory), /^报告_images-[0-9a-f-]+$/)
    assert.equal(exported.figures.length, 1)
    const markdown = fs.readFileSync(target, 'utf8')
    assert.match(markdown, /!\[.*\]\(报告_images-[0-9a-f-]+\/figure-001\.png\)/)
    assert.match(markdown, /\$\$/)
    assert.match(markdown, /x=\\frac\{-b\\pm\\sqrt\{b\^\{2\}-4ac\}\}\{2a\}/)
    const pngPath = path.join(exported.assetDirectory, 'figure-001.png')
    const metadata = await sharp(fs.readFileSync(pngPath)).metadata()
    assert.equal(metadata.width, 390)

    fs.renameSync(directory, path.join(movedDirectory, 'moved'))
    const movedTarget = path.join(movedDirectory, 'moved', '报告.md')
    const movedAssetDirectory = path.join(movedDirectory, 'moved', path.basename(exported.assetDirectory))
    const movedMarkdown = fs.readFileSync(movedTarget, 'utf8')
    assert.match(movedMarkdown, /\(报告_images-[0-9a-f-]+\/figure-001\.png\)/)
    assert.equal(fs.existsSync(path.join(movedAssetDirectory, 'figure-001.png')), true)
  } finally {
    service.dispose()
    fs.rmSync(directory, { recursive: true, force: true })
    fs.rmSync(movedDirectory, { recursive: true, force: true })
  }
})

test('an unframed figure blocks the export instead of publishing a broken document', async () => {
  const source = await makeImage(800, 400, 14)
  const answer = JSON.stringify({ md_results: '# T\n\n![flow](figure.png)' })
  const service = createService(fakeVision({ answer: () => answer }))
  const directory = makeTempDirectory()
  try {
    await service.run({ requestId: 'req-unframed', regions: [{ id: 'region-1', dataUrl: source.dataUrl }] })
    const exported = await service.exportMarkdown({ requestId: 'req-unframed', filePath: path.join(directory, 'doc.md') })
    assert.equal(exported.ok, false)
    assert.equal(exported.code, 'unframed-figure')
    assert.equal(fs.existsSync(path.join(directory, 'doc.md')), false)
  } finally {
    service.dispose()
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('a failed Markdown publish leaves the previous document and its image unchanged', async () => {
  const source = await makeImage(800, 400, 19)
  const directory = makeTempDirectory()
  const target = path.join(directory, 'doc.md')
  let fail = false
  const service = createDocumentRecognitionService({
    convertImage: fakeVision({ answer: () => layoutAnswer() }).convertImage,
    resolveProvider: () => ({ id: 'fake' }), sharp, path,
    fs: { promises: { ...fs.promises, async rename(from, to) {
      if (fail && to === target) throw new Error('publish failed')
      return fs.promises.rename(from, to)
    } } }
  })
  try {
    const run = await service.run({ requestId: 'old-png', regions: [{ id: 'region-1', dataUrl: source.dataUrl }] })
    const first = await service.exportMarkdown({ requestId: 'old-png', filePath: target })
    assert.ok(first.ok)
    const documentBytes = fs.readFileSync(target)
    const figure = first.figures[0].path
    const imageBytes = fs.readFileSync(figure)
    await service.setFigureFrame({ requestId: 'old-png', figureId: run.result.figures[0].id, box: { x0: 2, y0: 2, x1: 100, y1: 120 } })
    fail = true
    const failed = await service.exportMarkdown({ requestId: 'old-png', filePath: target })
    assert.equal(failed.code, 'write-failed')
    assert.deepEqual(fs.readFileSync(target), documentBytes)
    assert.deepEqual(fs.readFileSync(figure), imageBytes)
    assert.deepEqual(fs.readdirSync(directory).sort(), ['doc.md', path.basename(first.assetDirectory)].sort())
  } finally {
    service.dispose()
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('a failed image write retries cleanly and never leaves a document with missing assets', async () => {
  const source = await makeImage(800, 400, 15)
  const layout = [
    { category: 'image', bbox: [50, 25, 250, 125] },
    { category: 'image', bbox: [300, 25, 390, 125] }
  ]
  const service = createService(fakeVision({ answer: () => layoutAnswer({ layout }) }))
  const directory = makeTempDirectory()
  const target = path.join(directory, 'doc.md')
  fs.writeFileSync(target, 'old document', 'utf8')
  let failing = true
  const shimFs = {
    promises: {
      ...fs.promises,
      writeFile: async (filePath, data, encoding) => {
        if (failing && path.basename(filePath) === 'figure-002.png') throw new Error('disk full')
        return fs.promises.writeFile(filePath, data, encoding)
      }
    }
  }
  const fragileService = createDocumentRecognitionService({
    convertImage: fakeVision({ answer: () => layoutAnswer({ layout }) }).convertImage,
    resolveProvider: () => ({ id: 'fake' }),
    sharp,
    fs: shimFs,
    path
  })
  try {
    await fragileService.run({ requestId: 'req-write', regions: [{ id: 'region-1', dataUrl: source.dataUrl }] })
    const failedExport = await fragileService.exportMarkdown({ requestId: 'req-write', filePath: target })
    assert.equal(failedExport.ok, false)
    assert.equal(failedExport.code, 'write-failed')
    // 旧文档不被替换，目标目录里也没有引用缺失资源的新文档。
    assert.equal(fs.readFileSync(target, 'utf8'), 'old document')
    assert.deepEqual(fs.readdirSync(directory), ['doc.md'])

    failing = false
    const retried = await fragileService.exportMarkdown({ requestId: 'req-write', filePath: target })
    assert.equal(retried.ok, true)
    assert.equal(retried.figures.length, 2)
    const assetDirectory = retried.assetDirectory
    assert.notEqual(fs.readFileSync(target, 'utf8'), 'old document')
    for (const fileName of ['figure-001.png', 'figure-002.png']) {
      assert.equal(fs.existsSync(path.join(assetDirectory, fileName)), true)
    }
    const leftovers = fs.readdirSync(assetDirectory).filter((name) => name.includes('.tmp-'))
    assert.deepEqual(leftovers, [])
  } finally {
    service.dispose()
    fragileService.dispose()
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('formula edits validate the source and refresh the linear text', async () => {
  const source = await makeImage(800, 400, 16)
  const service = createService(fakeVision({ answer: () => layoutAnswer() }))
  try {
    const run = await service.run({ requestId: 'req-latex', regions: [{ id: 'region-1', dataUrl: source.dataUrl }] })
    const formula = run.result.blocks.find((block) => block.type === 'formula')

    const invalid = service.updateFormula({ requestId: 'req-latex', blockId: formula.id, latex: '\\frac{1}' })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.code, 'invalid-latex')
    assert.equal(service.getResult({ requestId: 'req-latex' }).result.blocks.find((block) => block.id === formula.id).latex, ACCEPTANCE_LATEX)

    const updated = service.updateFormula({ requestId: 'req-latex', blockId: formula.id, latex: 'x=\\frac{-b\\pm\\sqrt{b^{2}-4ac}}{3a}' })
    assert.equal(updated.ok, true)
    const edited = updated.result.blocks.find((block) => block.id === formula.id)
    assert.equal(edited.latex, 'x=\\frac{-b\\pm\\sqrt{b^{2}-4ac}}{3a}')
    assert.equal(edited.linearText, 'x = (-b ± √(b² - 4ac)) / (3a)')
    assert.equal(edited.edited, true)
  } finally {
    service.dispose()
  }
})

test('blocks can change type, move and gain a manual figure at the cursor', async () => {
  const source = await makeImage(800, 400, 17)
  const service = createService(fakeVision({ answer: () => layoutAnswer() }))
  try {
    const run = await service.run({ requestId: 'req-blocks', regions: [{ id: 'region-1', dataUrl: source.dataUrl }] })
    const paragraph = run.result.blocks.find((block) => block.type === 'paragraph')

    const renamed = service.updateBlock({ requestId: 'req-blocks', blockId: paragraph.id, patch: { type: 'heading', text: '新标题', level: 3 } })
    assert.equal(renamed.ok, true)
    assert.equal(renamed.result.blocks.find((block) => block.id === paragraph.id).type, 'heading')
    assert.equal(service.updateBlock({ requestId: 'req-blocks', blockId: paragraph.id, patch: { type: 'video' } }).code, 'invalid-type')
    assert.equal(service.updateBlock({ requestId: 'req-blocks', blockId: paragraph.id, patch: { level: 9 } }).code, 'invalid-level')

    const inserted = await service.insertFigure({ requestId: 'req-blocks', regionId: 'region-1', afterBlockId: paragraph.id, box: { x0: 10, y0: 10, x1: 210, y1: 110 } })
    assert.equal(inserted.ok, true)
    const anchorIndex = inserted.result.blocks.findIndex((block) => block.id === paragraph.id)
    assert.equal(inserted.result.blocks[anchorIndex + 1].type, 'figure')

    const replaced = await service.replaceBlockWithFigure({ requestId: 'req-blocks', blockId: paragraph.id, box: { x0: 20, y0: 20, x1: 120, y1: 80 } })
    assert.equal(replaced.ok, true)
    const replacedBlock = replaced.result.blocks.find((block) => block.id === paragraph.id)
    assert.equal(replacedBlock.type, 'figure')
    assert.ok(replacedBlock.figureId)
    assert.equal(replacedBlock.text, undefined)
    assert.ok(replaced.result.figures.every((figure) => figure.status === 'ok'))

    const moved = service.moveBlock({ requestId: 'req-blocks', blockId: paragraph.id, targetIndex: 0 })
    assert.equal(moved.ok, true)
    assert.equal(moved.result.blocks[0].id, paragraph.id)
    assert.deepEqual(moved.result.blocks.map((block) => block.order), moved.result.blocks.map((_, index) => index + 1))
  } finally {
    service.dispose()
  }
})

test('the exported Markdown matches the shared composer for the same blocks', async () => {
  const source = await makeImage(800, 400, 18)
  const service = createService(fakeVision({ answer: () => layoutAnswer() }))
  const directory = makeTempDirectory()
  try {
    const run = await service.run({ requestId: 'req-compose', regions: [{ id: 'region-1', dataUrl: source.dataUrl }] })
    const exported = await service.exportMarkdown({ requestId: 'req-compose', filePath: path.join(directory, 'compose.md') })
    assert.equal(exported.ok, true)
    const expected = documentRecognition.composeMarkdown(run.result.blocks, { assetBaseName: 'compose', assetDirectoryName: path.basename(exported.assetDirectory) })
    assert.equal(exported.markdown, expected)
    assert.equal(fs.readFileSync(path.join(directory, 'compose.md'), 'utf8'), expected)
    assert.match(LAYOUT_INSTRUCTION, /layout_details/)
  } finally {
    service.dispose()
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

// ---- formula source recovery (spec §3 acceptance: a blank formula card is a failure) ----

test('a layout equation with text only gets a usable editable LaTeX source', async () => {
  const source = await makeImage(800, 400, 19)
  const answer = layoutAnswer({
    layout: [
      { category: 'title', bbox: [10, 5, 390, 20], text: '标题' },
      { category: 'equation', bbox: [10, 45, 390, 80], text: 'x + y = 1' }
    ]
  })
  const service = createService(fakeVision({ answer: () => answer }))
  try {
    const run = await service.run({ requestId: 'req-text-formula', regions: [{ id: 'region-1', dataUrl: source.dataUrl }] })
    const formula = run.result.blocks.find((block) => block.type === 'formula')
    assert.equal(formula.latex, 'x + y = 1')
    assert.equal(formula.linearText, 'x + y = 1')
    assert.ok(formula.issues.includes('text-as-latex'))

    const wrapped = service.updateFormula({ requestId: 'req-text-formula', blockId: formula.id, latex: '$$a+b$$' })
    assert.equal(wrapped.ok, true)
    const edited = wrapped.result.blocks.find((block) => block.id === formula.id)
    assert.equal(edited.latex, 'a+b')
    assert.equal(edited.linearText, 'a + b')

    // Editing the denominator and the exponent keeps LaTeX and linear text in step.
    const exponent = service.updateFormula({ requestId: 'req-text-formula', blockId: formula.id, latex: 'y=' + String.fromCharCode(92) + 'frac{a}{b^{2}}' })
    assert.equal(exponent.ok, true)
    const exponentBlock = exponent.result.blocks.find((block) => block.id === formula.id)
    assert.equal(exponentBlock.latex, 'y=' + String.fromCharCode(92) + 'frac{a}{b^{2}}')
    assert.equal(exponentBlock.linearText, 'y = (a) / (b²)')
  } finally {
    service.dispose()
  }
})

test('a markdown-only answer turns LaTeX delimiters into formula blocks', async () => {
  const source = await makeImage(800, 400, 20)
  const markdown = 'intro\n\n\\[\nx=\\frac{1}{2}\n\\]\n\ntext $a+b$ done\n\n\\begin{equation}\nE=mc^2\n\\end{equation}'
  const service = createService(fakeVision({ answer: () => markdown }))
  try {
    const run = await service.run({ requestId: 'req-md-formula', regions: [{ id: 'region-1', dataUrl: source.dataUrl }] })
    const formulas = run.result.blocks.filter((block) => block.type === 'formula')
    assert.deepEqual(formulas.map((block) => block.latex), ['x=\\frac{1}{2}', 'a+b', 'E=mc^2'])
    assert.deepEqual(formulas.map((block) => block.display), ['block', 'inline', 'block'])
    assert.ok(formulas.every((block) => block.linearText))
  } finally {
    service.dispose()
  }
})
