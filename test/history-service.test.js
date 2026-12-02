const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const {
  HistoryService,
  isOwnedHistoryFile,
  matchesHistoryFilter,
  normalizeHistoryIds,
  normalizeHistoryFilter
} = require('../main/services/history-service')

class MemoryStore {
  constructor(history = []) {
    this.history = history
  }

  get(key, fallback) {
    return key === 'captureHistory' ? this.history : fallback
  }

  set(key, value) {
    if (key === 'captureHistory') this.history = value
  }
}

function withTempDirectory(callback) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'highlighter-history-'))
  try {
    return callback(directory)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

function createService(directory, history = [], overrides = {}) {
  return new HistoryService({
    store: new MemoryStore(history),
    nativeImage: {
      createFromPath: () => ({
        getSize: () => ({ width: 120, height: 80 }),
        resize: () => ({ toPNG: () => Buffer.from('thumb') })
      }),
      createFromBuffer: () => ({
        getSize: () => ({ width: 120, height: 80 }),
        resize: () => ({ toPNG: () => Buffer.from('thumb') })
      })
    },
    sharp: () => {},
    getSettings: () => ({
      screenshot: {
        historyDirectory: directory,
        historyEnabled: true,
        historyLimit: 10
      }
    }),
    assertWritable() {},
    defaultHistoryDirectory: directory,
    makeCaptureName: (prefix) => `${prefix}.png`,
    ...overrides
  })
}

test('normalizes and applies history search filters', () => {
  const filter = normalizeHistoryFilter({ query: ' OCR ', source: 'capture', favoriteOnly: true })
  assert.deepEqual(filter, { query: 'ocr', source: 'capture', tag: '', cursor: '', limit: 40 })
  assert.equal(matchesHistoryFilter({
    source: 'capture',
    action: 'copy',
    filePath: 'screen.png',
    tags: ['OCR']
  }, filter), true)
  assert.equal(matchesHistoryFilter({ source: 'file' }, filter), false)
})

test('lists history by query and source', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'highlighter-history-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const first = path.join(directory, 'invoice.png')
  const second = path.join(directory, 'diagram.png')
  fs.writeFileSync(first, 'first')
  fs.writeFileSync(second, 'second')
  const service = createService(directory, [
    { id: '1', filePath: first, source: 'capture', action: 'copy', tags: ['invoice'] },
    { id: '2', filePath: second, source: 'file', action: 'pin' }
  ])
  assert.deepEqual(await service.listSources(), ['capture', 'file'])
  assert.deepEqual((await service.listPage({ query: 'invoice' })).items.map((item) => item.id), ['1'])
  assert.deepEqual((await service.listPage({ source: 'file' })).items.map((item) => item.id), ['2'])
})

test('source lookup keeps readable records when exact stats encounter a denied head', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'highlighter-history-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const history = ['file', 'clipboard', 'capture', 'missing'].map((source) => ({
    id: source, filePath: path.join(directory, source + '.png'), source
  }))
  for (const item of history.slice(0, 3)) fs.writeFileSync(item.filePath, 'x')
  let denyHead = true
  const service = createService(directory, history, {
    queryFs: {
      async stat(filePath) {
        if (denyHead && filePath === history[0].filePath) {
          throw Object.assign(new Error('head access denied'), { code: 'EACCES' })
        }
        return fs.promises.stat(filePath)
      },
      readdir: fs.promises.readdir
    }
  })

  const sources = service.listSources()
  const failedStats = assert.rejects(service.stats(), { code: 'EACCES' })
  assert.deepEqual(await sources, ['capture', 'clipboard'])
  await failedStats
  denyHead = false
  assert.deepEqual(await service.stats(), {
    totalCount: 4, availableCount: 3, missingCount: 1, totalBytes: 3, orphanCount: 0, orphanBytes: 0
  })
  assert.deepEqual(await service.listSources(), ['capture', 'clipboard', 'file'])
})

test('§6.5.1 the list projects stable identity fields and a 1-based version without a legacy badge', () => {
  withTempDirectory((directory) => {
    const legacyPath = path.join(directory, '1.png')
    const documentPath = path.join(directory, '2.png')
    fs.writeFileSync(legacyPath, '1')
    fs.writeFileSync(documentPath, '2')
    const service = createService(directory, [
      // A record written before documents existed: no documentId / revisionId / version.
      { id: '1', filePath: legacyPath, source: 'region' },
      // A document-backed record with a real revision and version.
      { id: '2', documentId: 'document-b', revisionId: 'revision-3', version: 3, filePath: documentPath, source: 'history' }
    ])
    const items = service.list().items
    assert.equal(items.length, 2)

    // Legacy row: identity falls back to its own id, version is 1 (NOT 0/undefined, so the
    // renderer's `version > 1` badge check can never fire on an old record).
    assert.equal(items[0].id, '1')
    assert.equal(items[0].documentId, '1')
    assert.equal(items[0].revisionId, '')
    assert.equal(items[0].version, 1)

    // Document row: card identity is documentId, version is the human 1-based count, and
    // head/revision agree.
    assert.equal(items[1].documentId, 'document-b')
    assert.equal(items[1].revisionId, 'revision-3')
    assert.equal(items[1].headRevisionId, 'revision-3')
    assert.equal(items[1].version, 3)

    // Malformed version values degrade to 1 instead of producing NaN in the UI.
    const malformed = createService(directory, [
      { id: '3', filePath: documentPath, documentId: 'document-c', version: 'abc' }
    ])
    assert.equal(malformed.list().items[0].version, 1)
    // The projection must not invent a thumbnail payload (pagination contract stays intact).
    assert.equal(items.some((item) => 'thumbnail' in item), false)
  })
})

test('paginates history metadata without embedding thumbnails', () => {
  withTempDirectory((directory) => {
    const history = ['1', '2', '3'].map((id) => {
      const filePath = path.join(directory, `${id}.png`)
      fs.writeFileSync(filePath, id)
      return { id, filePath, source: 'capture' }
    })
    const service = createService(directory, history)
    const first = service.list({ limit: 2 })
    assert.deepEqual(first.items.map((item) => item.id), ['1', '2'])
    assert.equal(first.items.some((item) => 'thumbnail' in item), false)
    assert.deepEqual({ totalCount: first.totalCount, hasMore: first.hasMore, nextCursor: first.nextCursor }, {
      totalCount: 3,
      hasMore: true,
      nextCursor: '2'
    })
    const second = service.list({ cursor: first.nextCursor, limit: 2 })
    assert.deepEqual(second.items.map((item) => item.id), ['3'])
    assert.equal(second.hasMore, false)
  })
})

test('persists thumbnails on capture and lazily backfills legacy items', () => {
  withTempDirectory((directory) => {
    const service = createService(directory, [], { createId: () => '1700000000000-abc123' })
    const item = service.persistBuffer(Buffer.from('image'), { source: 'capture' })
    assert.equal(fs.readFileSync(item.thumbnailPath, 'utf8'), 'thumb')
    assert.equal(service.getThumbnail(item.id), 'data:image/png;base64,dGh1bWI=')

    const legacyPath = path.join(directory, 'legacy.png')
    fs.writeFileSync(legacyPath, 'legacy')
    const legacy = createService(directory, [{ id: '1700000000001-def456', filePath: legacyPath }])
    assert.equal(legacy.getThumbnail('1700000000001-def456'), 'data:image/png;base64,dGh1bWI=')
    assert.equal(fs.existsSync(legacy.getItem('1700000000001-def456').thumbnailPath), true)
  })
})

async function thumbnailTestDirectory(t) {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'highlighter-history-thumbnails-'))
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }))
  return directory
}

function thumbnailReceipt(request, status, bytes) {
  return {
    ...request,
    dataUrl: bytes ? 'data:image/png;base64,' + bytes.toString('base64') : '',
    status
  }
}

test('reads existing thumbnail batches with one index snapshot and at most four parallel reads', async (t) => {
  const directory = await thumbnailTestDirectory(t)
  const captures = Array.from({ length: 9 }, (_, index) => ({
    id: `capture-${index}`,
    ...(index === 0 ? { headRevisionId: 'head' } : {}),
    thumbnailPath: path.join(directory, `${index}-thumb.png`)
  }))
  const bytes = captures.map((_, index) => Buffer.from([index, 0, 0xff, 0x80]))
  for (const [index, item] of captures.entries()) fs.writeFileSync(item.thumbnailPath, bytes[index])
  const store = new MemoryStore(captures)
  const snapshot = t.mock.method(store, 'get')
  const write = t.mock.method(store, 'set')
  const originalRead = fs.promises.readFile
  const fasterRead = Promise.withResolvers()
  const finished = []
  let active = 0
  let peak = 0
  const read = t.mock.method(fs.promises, 'readFile', async (...args) => {
    peak = Math.max(peak, ++active)
    try {
      const output = await originalRead(...args)
      if (args[0] === captures[0].thumbnailPath) await fasterRead.promise
      finished.push(args[0])
      if (args[0] !== captures[0].thumbnailPath) fasterRead.resolve()
      return output
    } finally {
      active--
    }
  })
  const service = createService(directory, captures, { store })

  const order = [0, 8, 4, 5, 2, 7, 1, 3, 6, 0]
  const requests = order.map((index) => ({ id: captures[index].id, revisionId: index === 0 ? 'head' : '' }))
  const stale = { id: captures[0].id, revisionId: 'old-head' }
  const missing = { id: 'deleted', revisionId: '' }
  const results = await service.getThumbnails([...requests, stale, missing])

  assert.equal(snapshot.mock.callCount(), 1)
  assert.equal(write.mock.callCount(), 0)
  assert.equal(read.mock.callCount(), captures.length, 'duplicate and stale requests do not reread the thumbnail')
  assert.ok(peak >= 2 && peak <= 4, `observed ${peak} parallel reads`)
  assert.notEqual(finished[0], captures[0].thumbnailPath)
  assert.deepEqual(results, [
    ...requests.map((request, index) => thumbnailReceipt(request, 'ok', bytes[order[index]])),
    thumbnailReceipt(stale, 'stale'),
    thumbnailReceipt(missing, 'missing')
  ])
})

test('rejects malformed or oversized thumbnail batches before touching the index', async (t) => {
  const directory = await thumbnailTestDirectory(t)
  const store = new MemoryStore()
  const snapshot = t.mock.method(store, 'get')
  const service = createService(directory, [], { store })

  assert.deepEqual(await service.getThumbnails([]), [])
  for (const items of [null, { id: 'id', revisionId: '' }, [null], [{ id: {} }], [{ id: 'id', revisionId: {} }]]) {
    await assert.rejects(async () => service.getThumbnails(items), TypeError)
  }
  await assert.rejects(async () => service.getThumbnails(Array.from({ length: 13 }, (_, index) => ({
    id: `capture-${index}`, revisionId: ''
  }))), RangeError)
  assert.equal(snapshot.mock.callCount(), 0)
})

test('the thumbnail loader admits one waiting batch and snapshots it on start', async (t) => {
  const directory = await thumbnailTestDirectory(t)
  const entries = ['active', 'waiting'].map((id) => ({ id, thumbnailPath: path.join(directory, `${id}-thumb.png`) }))
  for (const item of entries) fs.writeFileSync(item.thumbnailPath, item.id)
  const store = new MemoryStore(entries)
  const snapshot = t.mock.method(store, 'get')
  const originalRead = fs.promises.readFile
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.mock.method(fs.promises, 'readFile', async (...args) => {
    if (args[0] === entries[0].thumbnailPath) {
      entered.resolve()
      await release.promise
    }
    return originalRead(...args)
  })
  const service = createService(directory, entries, { store })
  const requests = entries.map(({ id }) => ({ id, revisionId: '' }))
  const active = service.getThumbnails([requests[0]])
  let waiting
  try {
    await entered.promise
    waiting = service.getThumbnails([requests[1]])
    await assert.rejects(async () => service.getThumbnails([requests[1]]), /busy/)
    assert.equal(snapshot.mock.callCount(), 1, 'a waiting batch must take its snapshot when it starts')
  } finally {
    release.resolve()
  }
  assert.deepEqual(await active, [thumbnailReceipt(requests[0], 'ok', Buffer.from('active'))])
  assert.deepEqual(await waiting, [thumbnailReceipt(requests[1], 'ok', Buffer.from('waiting'))])
  assert.equal(snapshot.mock.callCount(), 2)
})

test('serves existing thumbnails during a write block and backfills legacy rows after writes resume', async (t) => {
  const directory = await thumbnailTestDirectory(t)
  const existingPath = path.join(directory, 'existing-thumb.png')
  const legacyPath = path.join(directory, 'legacy.png')
  fs.writeFileSync(existingPath, 'existing bytes')
  fs.writeFileSync(legacyPath, 'capture bytes')
  const requests = [{ id: 'existing', revisionId: '' }, { id: 'legacy', revisionId: '' }, { id: 'lost', revisionId: '' }]
  const store = new MemoryStore([
    { id: 'existing', thumbnailPath: existingPath },
    { id: 'legacy', filePath: legacyPath, tags: ['preserve'] },
    { id: 'lost', filePath: path.join(directory, 'lost.png') }
  ])
  let writable = false
  const service = createService(directory, [], {
    store,
    assertWritable() { if (!writable) throw new Error('storage is moving') }
  })
  const existing = thumbnailReceipt(requests[0], 'ok', Buffer.from('existing bytes'))

  assert.deepEqual(await service.getThumbnails(requests), [
    existing, thumbnailReceipt(requests[1], 'missing'), thumbnailReceipt(requests[2], 'missing')
  ])
  assert.equal(service.getItem('legacy').thumbnailPath, undefined)

  writable = true
  assert.deepEqual(await service.getThumbnails(requests), [
    existing, thumbnailReceipt(requests[1], 'ok', Buffer.from('thumb')), thumbnailReceipt(requests[2], 'missing')
  ])
  assert.equal(fs.readFileSync(service.getItem('legacy').thumbnailPath, 'utf8'), 'thumb')
  assert.deepEqual(service.getItem('legacy').tags, ['preserve'])
})

test('thumbnail fallback after an async read preserves newer fields and never revives deleted or revised rows', async (t) => {
  const directory = await thumbnailTestDirectory(t)
  const captures = ['revised', 'deleted', 'kept'].map((id) => ({
    id,
    revisionId: id === 'revised' ? 'old' : '',
    filePath: path.join(directory, `${id}.png`),
    thumbnailPath: path.join(directory, `${id}-original-thumb.png`)
  }))
  for (const item of captures) {
    fs.writeFileSync(item.filePath, 'capture bytes')
    fs.writeFileSync(item.thumbnailPath, 'old thumb')
  }
  const originalRead = fs.promises.readFile
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const oldThumbnails = new Set(captures.map((item) => item.thumbnailPath))
  let count = 0
  t.mock.method(fs.promises, 'readFile', async (...args) => {
    if (oldThumbnails.has(args[0])) {
      if (++count === captures.length) entered.resolve()
      await release.promise
    }
    return originalRead(...args)
  })
  const service = createService(directory, captures)
  const requests = captures.map(({ id, revisionId }) => ({ id, revisionId }))
  const pending = service.getThumbnails(requests)
  const latest = { ...captures[0], revisionId: 'new', thumbnailPath: path.join(directory, 'new-thumb.png') }

  try {
    await entered.promise
    service.delete('deleted')
    for (const item of [captures[0], captures[2]]) fs.unlinkSync(item.thumbnailPath)
    fs.writeFileSync(latest.thumbnailPath, 'new revision bytes')
    assert.equal(service.updateOcrText('kept', 'newly indexed text'), true)
    service.writeHistory([latest, service.getItem('kept')])
  } finally {
    release.resolve()
  }

  assert.deepEqual(await pending, [
    thumbnailReceipt(requests[0], 'stale'),
    thumbnailReceipt(requests[1], 'missing'),
    thumbnailReceipt(requests[2], 'ok', Buffer.from('thumb'))
  ])
  assert.deepEqual(service.getItem('revised'), latest)
  assert.equal(service.getItem('deleted'), null)
  assert.equal(service.getItem('kept').ocrText, 'newly indexed text')
  assert.equal(fs.existsSync(service.thumbnailPath('deleted')), false)
  assert.equal(fs.existsSync(service.thumbnailPath('revised')), false)
  assert.equal(fs.readFileSync(service.getItem('kept').thumbnailPath, 'utf8'), 'thumb')
})

test('legacy thumbnail repairs yield between native decodes and revalidate before writing', async (t) => {
  const directory = await thumbnailTestDirectory(t)
  const entries = ['removed', 'kept'].map((id) => ({ id, filePath: path.join(directory, `${id}.png`) }))
  for (const entry of entries) fs.writeFileSync(entry.filePath, 'capture bytes')
  const service = createService(directory, entries)
  const events = []
  const decode = service.nativeImage.createFromPath
  t.mock.method(service.nativeImage, 'createFromPath', (filePath) => {
    const id = path.basename(filePath, '.png')
    events.push(`decoded ${id}`)
    if (id === 'removed') {
      setImmediate(() => {
        service.delete(id)
        service.updateOcrText('kept', 'written between decodes')
        events.push('history changed')
      })
    }
    return decode(filePath)
  })
  const requests = entries.map(({ id }) => ({ id, revisionId: '' }))

  assert.deepEqual(await service.getThumbnails(requests), [
    thumbnailReceipt(requests[0], 'missing'), thumbnailReceipt(requests[1], 'ok', Buffer.from('thumb'))
  ])
  assert.deepEqual(events, ['decoded removed', 'history changed', 'decoded kept'])
  assert.equal(service.getItem('removed'), null)
  assert.equal(fs.existsSync(service.thumbnailPath('removed')), false)
  assert.equal(service.getItem('kept').ocrText, 'written between decodes')
  assert.equal(fs.readFileSync(service.getItem('kept').thumbnailPath, 'utf8'), 'thumb')
})

test('legacy backfill skips a source unlinked after decoding without a history index change', async (t) => {
  const directory = await thumbnailTestDirectory(t)
  const removed = { id: 'removed', filePath: path.join(directory, 'removed.png') }
  const kept = { id: 'kept', filePath: path.join(directory, 'kept.png') }
  fs.writeFileSync(removed.filePath, 'capture bytes')
  fs.writeFileSync(kept.filePath, 'capture bytes')
  const service = createService(directory, [removed, kept])
  const decode = service.nativeImage.createFromPath
  t.mock.method(service.nativeImage, 'createFromPath', (filePath) => {
    if (filePath === removed.filePath) setImmediate(() => fs.unlinkSync(filePath))
    else assert.equal(fs.existsSync(removed.filePath), false, 'the earlier source disappears between decodes')
    return decode(filePath)
  })
  const requests = [removed, kept].map(({ id }) => ({ id, revisionId: '' }))

  assert.deepEqual(await service.getThumbnails(requests), [
    thumbnailReceipt(requests[0], 'missing'), thumbnailReceipt(requests[1], 'ok', Buffer.from('thumb'))
  ])
  assert.deepEqual(service.getItem(removed.id), removed)
  assert.equal(fs.existsSync(service.thumbnailPath(removed.id)), false)
  assert.equal(fs.readFileSync(service.getItem(kept.id).thumbnailPath, 'utf8'), 'thumb')
})

test('history limits apply uniformly and ignore legacy favorite metadata', () => {
  withTempDirectory((directory) => {
    const favoritePath = path.join(directory, 'favorite.png')
    const recentPath = path.join(directory, 'recent.png')
    const oldPath = path.join(directory, 'old.png')
    for (const file of [favoritePath, recentPath, oldPath]) fs.writeFileSync(file, 'image')
    const service = createService(directory)
    const kept = service.trimHistory([
      { id: 'recent', filePath: recentPath },
      { id: 'favorite', filePath: favoritePath, favorite: true },
      { id: 'old', filePath: oldPath }
    ], 1)
    assert.deepEqual(kept.map((item) => item.id), ['recent'])
    assert.equal(fs.existsSync(recentPath), true)
    assert.equal(fs.existsSync(favoritePath), false)
    assert.equal(fs.existsSync(oldPath), false)
  })
})

test('legacy favorite metadata is hidden and removed on the next history write', () => {
  withTempDirectory((directory) => {
    const filePath = path.join(directory, 'capture.png')
    fs.writeFileSync(filePath, 'image')
    let changed = 0
    const service = createService(directory, [{ id: '1', filePath, favorite: true }], {
      onChanged: () => { changed++ }
    })
    assert.equal('favorite' in service.getItem('1'), false)
    service.writeHistory(service.readHistory())
    assert.equal('favorite' in service.store.history[0], false)
    assert.equal(changed, 1)
  })
})

test('normalizes bounded batch ids and recognizes only managed history names', () => {
  assert.deepEqual(normalizeHistoryIds([' 1 ', '1', '', 2]), ['1', '2'])
  assert.throws(() => normalizeHistoryIds('1'), /必须是数组/)
  assert.throws(() => normalizeHistoryIds(Array.from({ length: 501 }, (_, index) => index)), /最多处理 500 项/)
  assert.equal(isOwnedHistoryFile('Highlighter_2026-07-25_12-10-11-123.png'), true)
  assert.equal(isOwnedHistoryFile('Highlighter_Long_2026-07-25_12-10-11-123.png'), true)
  assert.equal(isOwnedHistoryFile('1700000000000-abc123-thumb.png'), true)
  assert.equal(isOwnedHistoryFile('family-photo.png'), false)
})

test('reports storage use, missing records, and unreferenced managed files', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'highlighter-history-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const filePath = path.join(directory, 'Highlighter_2026-07-25_12-10-11-123.png')
  const thumbnailPath = path.join(directory, '1700000000000-abc123-thumb.png')
  const orphanPath = path.join(directory, 'Highlighter_2026-07-25_12-10-11-999.png')
  const unrelatedPath = path.join(directory, 'family-photo.png')
  fs.writeFileSync(filePath, 'image')
  fs.writeFileSync(thumbnailPath, 'thumb')
  fs.writeFileSync(orphanPath, 'orphan')
  fs.writeFileSync(unrelatedPath, 'personal')
  const service = createService(directory, [
    { id: '1', filePath, thumbnailPath, favorite: true },
    { id: '2', filePath: path.join(directory, 'missing.png') }
  ])

  assert.deepEqual(await service.stats(), {
    totalCount: 2,
    availableCount: 1,
    missingCount: 1,
    totalBytes: 10,
    orphanCount: 1,
    orphanBytes: 6
  })
})

test('shares a bounded scan, returns pages and sources before stats, and discards a deleted snapshot', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'highlighter-history-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const history = Array.from({ length: 12 }, (_, index) => {
    const filePath = path.join(directory, `${index}.png`)
    fs.writeFileSync(filePath, 'x')
    return { id: String(index), filePath, source: index === 0 ? 'clipboard' : 'capture' }
  })
  const scanReachedDisk = Promise.withResolvers()
  const releaseScan = Promise.withResolvers()
  let active = 0
  let peak = 0
  let rootReads = 0
  const service = createService(directory, history, {
    queryFs: {
      async stat(filePath) {
        peak = Math.max(peak, ++active)
        try {
          return await fs.promises.stat(filePath)
        } finally {
          active--
        }
      },
      async readdir(filePath, options) {
        peak = Math.max(peak, ++active)
        try {
          if (filePath === directory && ++rootReads === 1) {
            scanReachedDisk.resolve()
            await releaseScan.promise
          }
          return await fs.promises.readdir(filePath, options)
        } finally {
          active--
        }
      }
    }
  })
  const first = service.stats()
  const second = service.stats()
  try {
    await scanReachedDisk.promise
    assert.deepEqual(await service.listSources(), ['capture', 'clipboard'])
    const page = await service.listPage({ limit: 3 })
    assert.deepEqual(page.items.map(({ id }) => id), ['0', '1', '2'])
    assert.equal(page.nextCursor, '2')
    assert.equal(rootReads, 1)
    service.delete('0')
  } finally {
    releaseScan.resolve()
  }
  const [stats, sharedStats] = await Promise.all([first, second])
  assert.equal(stats, sharedStats)
  assert.equal(stats.totalCount, 11)
  assert.equal(stats.totalBytes, 11)
  assert.equal(peak, 4)
  assert.equal(rootReads, 2, 'one replacement scan reads the new generation')
  assert.equal(await service.stats({ cached: true }), stats)
  assert.equal(rootReads, 2)
  service.updateTags('1', ['kept'])
  assert.equal(await service.stats({ cached: true }), stats, 'tag changes preserve storage stats')
  fs.unlinkSync(history[1].filePath)
  assert.equal((await service.stats()).missingCount, 1, 'an exact read checks external changes')
  assert.equal(rootReads, 3)
})

test('rejects stale history stats across roots and can retry a failed read', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'highlighter-history-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const oldRoot = path.join(directory, 'old')
  const newRoot = path.join(directory, 'new')
  fs.mkdirSync(oldRoot)
  const oldFile = path.join(oldRoot, 'capture-20261201-161616.png')
  fs.writeFileSync(oldFile, 'old')
  let currentRoot = oldRoot
  const scanBlocked = Promise.withResolvers()
  const releaseScan = Promise.withResolvers()
  let failNewRoot = true
  const service = createService(oldRoot, [{ id: 'old', filePath: oldFile }], {
    getSettings: () => ({ screenshot: { historyDirectory: currentRoot } }),
    queryFs: {
      stat: fs.promises.stat,
      async readdir(filePath, options) {
        if (filePath === oldRoot) {
          scanBlocked.resolve()
          await releaseScan.promise
        }
        if (filePath === newRoot && failNewRoot) throw new Error('unreadable directory')
        return fs.promises.readdir(filePath, options)
      }
    }
  })
  const previous = assert.rejects(service.stats(), /历史目录已更改/)
  await scanBlocked.promise
  currentRoot = newRoot
  service.defaultHistoryDirectory = newRoot
  service.writeHistory([])
  const failed = assert.rejects(service.stats(), /unreadable directory/)
  releaseScan.resolve()
  await Promise.all([previous, failed])
  failNewRoot = false
  assert.deepEqual(await service.stats({ cached: true }), {
    totalCount: 0, availableCount: 0, missingCount: 0, totalBytes: 0, orphanCount: 0, orphanBytes: 0
  })
  assert.equal(fs.existsSync(newRoot), false, 'reading never creates the history directory')
})

test('batch deletion keeps failed items and reports missing ids', () => {
  withTempDirectory((directory) => {
    const firstPath = path.join(directory, 'first.png')
    const secondPath = path.join(directory, 'second.png')
    fs.writeFileSync(firstPath, 'first')
    fs.writeFileSync(secondPath, 'second')
    const service = createService(directory, [
      { id: '1', filePath: firstPath },
      { id: '2', filePath: secondPath }
    ])
    const deleteFiles = service.deleteFiles.bind(service)
    service.deleteFiles = (item) => {
      if (item.id === '2') throw new Error('locked')
      deleteFiles(item)
    }

    const result = service.deleteMany(['1', '2', 'missing'])
    assert.equal(result.deletedCount, 1)
    assert.equal(result.missingCount, 1)
    assert.deepEqual(result.failures, [{ id: '2', message: 'locked' }])
    assert.deepEqual(service.readHistory().map((item) => item.id), ['2'])
    assert.equal(fs.existsSync(firstPath), false)
    assert.equal(fs.existsSync(secondPath), true)
  })
})

test('batch export avoids overwrites and reports unavailable records', () => {
  withTempDirectory((directory) => {
    const exportDirectory = path.join(directory, 'export')
    fs.mkdirSync(exportDirectory)
    const filePath = path.join(directory, 'capture.png')
    fs.writeFileSync(filePath, 'new')
    fs.writeFileSync(path.join(exportDirectory, 'capture.png'), 'existing')
    const service = createService(directory, [
      { id: '1', filePath },
      { id: '2', filePath: path.join(directory, 'missing.png') }
    ])

    const result = service.exportMany(['1', '2', 'unknown'], exportDirectory)
    assert.equal(result.exportedCount, 1)
    assert.equal(result.missingCount, 2)
    assert.equal(fs.readFileSync(path.join(exportDirectory, 'capture.png'), 'utf8'), 'existing')
    assert.equal(fs.readFileSync(path.join(exportDirectory, 'capture-1.png'), 'utf8'), 'new')
    assert.throws(() => service.exportMany(['1'], ''), /绝对路径/)
  })
})

test('cleanup removes missing metadata and only unreferenced managed files', () => {
  withTempDirectory((directory) => {
    const validPath = path.join(directory, 'Highlighter_2026-07-25_12-10-11-123.png')
    const missingThumbnail = path.join(directory, '1700000000000-missing-thumb.png')
    const orphanPath = path.join(directory, 'Highlighter_Long_2026-07-25_12-10-11-999.png')
    const unrelatedPath = path.join(directory, 'notes.png')
    fs.writeFileSync(validPath, 'valid')
    fs.writeFileSync(missingThumbnail, 'thumb')
    fs.writeFileSync(orphanPath, 'orphan')
    fs.writeFileSync(unrelatedPath, 'notes')
    const service = createService(directory, [
      { id: 'valid', filePath: validPath },
      { id: 'missing', filePath: path.join(directory, 'gone.png'), thumbnailPath: missingThumbnail }
    ])

    const result = service.cleanup()
    assert.equal(result.removedEntries, 1)
    assert.equal(result.removedFiles, 2)
    assert.equal(result.reclaimedBytes, 11)
    assert.deepEqual(service.readHistory().map((item) => item.id), ['valid'])
    assert.equal(fs.existsSync(orphanPath), false)
    assert.equal(fs.existsSync(missingThumbnail), false)
    assert.equal(fs.existsSync(unrelatedPath), true)
  })
})

test('history image paths follow the screenshot naming template', () => {
  withTempDirectory((directory) => {
    const calls = []
    const service = createService(directory, [], {
      makeCaptureName: (prefix, ext, nameSettings) => {
        calls.push({ prefix, ext, template: nameSettings?.template })
        return `${prefix}${nameSettings?.template ? `_${nameSettings.template}` : ''}.png`
      },
      getSettings: () => ({
        screenshot: {
          historyDirectory: directory,
          historyEnabled: true,
          historyLimit: 10,
          nameTemplate: 'shot'
        }
      })
    })

    assert.match(service.historyImagePath({}), /Highlighter_shot\.png$/)
    assert.match(service.historyImagePath({ longCapture: true }), /Highlighter_Long_shot\.png$/)
    assert.deepEqual(calls, [
      { prefix: 'Highlighter', ext: 'png', template: 'shot' },
      { prefix: 'Highlighter_Long', ext: 'png', template: 'shot' }
    ])
  })
})
