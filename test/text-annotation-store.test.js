'use strict'

// Feature 4 (spec section 4, plan section 3.4): per-image sidecar store tests.
//
// The store is keyed by image digest, versioned, bounded, atomic and LRU-pruned.
// Everything is exercised against a real temporary directory with an injected
// clock so the eviction order is deterministic.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  SCHEMA_VERSION,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_MAX_ENTRY_BYTES,
  annotationKeyFor,
  createTextAnnotationStore
} = require('../main/services/text-annotation-store')

function tempRoot(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'highlighter-text-annotations-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return path.join(directory, 'text-annotations')
}

function clockBox(start = 1000) {
  let value = start
  const clock = () => value
  return { clock, set: (next) => { value = next }, advance: (delta) => { value += delta } }
}

function payload(overrides = {}) {
  return {
    imageDigest: 'digest-abcdef',
    imageVersion: 'image-v1',
    highlightOpacity: 0.35,
    layers: [{ id: 'source', blocks: [{ id: 'source:0', index: 0, text: 'hello' }] }],
    ranges: [{ blockId: 'source:0', layer: 'source', start: 0, end: 5, highlight: '#FFD54F', line: 'none', lineWidth: 2 }],
    ...overrides
  }
}

function storeFor(root, extra = {}) {
  return createTextAnnotationStore({ root, fs, clock: () => 5000, ...extra })
}

test('keyFor is a stable 32-hex file stem and rejects empty identities', () => {
  assert.match(annotationKeyFor('digest-abcdef'), /^[a-f0-9]{32}$/)
  assert.equal(annotationKeyFor('digest-abcdef'), annotationKeyFor('digest-abcdef'))
  assert.notEqual(annotationKeyFor('digest-abcdef'), annotationKeyFor('digest-abcdef2'))
  assert.equal(annotationKeyFor(''), '')
  assert.equal(annotationKeyFor(null), '')
  assert.equal(annotationKeyFor(42), '')
})

test('save/load round-trips the payload and writes a versioned schema file', (t) => {
  const box = clockBox(1000)
  const root = tempRoot(t)
  const store = createTextAnnotationStore({ root, fs, clock: box.clock })
  const ocrSupplement = [{ lineId: 'scan-104-40-144-60', text: 'Extra line', text_score: 1,
    box_points: [{ x: 104, y: 40 }, { x: 144, y: 40 }, { x: 144, y: 60 }, { x: 104, y: 60 }] }]
  const saved = store.save(payload({ ocrSupplement }))
  assert.equal(saved.ok, true)
  assert.equal(saved.bytes > 0, true)
  assert.equal(saved.key, annotationKeyFor('digest-abcdef'))
  const file = path.join(root, saved.key + '.json')
  assert.equal(fs.existsSync(file), true)
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(raw.schema, SCHEMA_VERSION)
  assert.equal(raw.imageVersion, 'image-v1')
  assert.equal(raw.updatedAt, new Date(1000).toISOString())
  const loaded = store.load('digest-abcdef')
  assert.equal(loaded.annotations.schema, SCHEMA_VERSION)
  assert.equal(loaded.annotations.imageVersion, 'image-v1')
  assert.equal(loaded.annotations.highlightOpacity, 0.35)
  assert.deepEqual(loaded.annotations.layers, payload().layers)
  assert.deepEqual(loaded.annotations.ranges, payload().ranges)
  assert.deepEqual(loaded.annotations.ocrSupplement, ocrSupplement)
  // A different digest is a different entry.
  assert.equal(store.load('other-digest'), null)
})

test('save creates a missing nested root and list/stats describe it', (t) => {
  const root = tempRoot(t)
  assert.equal(fs.existsSync(root), false)
  const store = storeFor(root)
  assert.equal(store.save(payload()).ok, true)
  const entries = store.list()
  assert.equal(entries.length, 1)
  assert.equal(entries[0].key, annotationKeyFor('digest-abcdef'))
  const stats = store.stats()
  assert.equal(stats.count, 1)
  assert.equal(stats.maxEntries, DEFAULT_MAX_ENTRIES)
  assert.equal(stats.maxBytes, DEFAULT_MAX_ENTRY_BYTES)
  assert.equal(stats.bytes, entries[0].bytes)
  assert.equal(store.limits.maxEntries, DEFAULT_MAX_ENTRIES)
})

test('invalid identities never touch the filesystem', (t) => {
  const store = storeFor(tempRoot(t))
  assert.deepEqual(store.save({ imageDigest: '', ranges: [] }), { ok: false, code: 'INVALID_DIGEST' })
  assert.deepEqual(store.save(null), { ok: false, code: 'INVALID_DIGEST' })
  assert.equal(store.load(''), null)
  assert.equal(store.delete(''), false)
  assert.equal(store.list().length, 0)
})

test('one entry is bounded before the write', (t) => {
  const root = tempRoot(t)
  const store = createTextAnnotationStore({ root, fs, clock: () => 1, limits: { maxBytes: 256 } })
  const oversized = store.save(payload({ ranges: [{ blockId: 'source:0', start: 0, end: 5, text: 'x'.repeat(400) }] }))
  assert.equal(oversized.ok, false)
  assert.equal(oversized.code, 'TOO_LARGE')
  assert.equal(oversized.maxBytes, 256)
  assert.equal(store.list().length, 0)
  assert.equal(store.load('digest-abcdef'), null)
})

test('atomic write: a failed rename leaves the previous entry and no temp file', (t) => {
  const root = tempRoot(t)
  const real = createTextAnnotationStore({ root, fs, clock: () => 10 })
  assert.equal(real.save(payload()).ok, true)
  const key = annotationKeyFor('digest-abcdef')
  const file = path.join(root, key + '.json')
  const previous = fs.readFileSync(file, 'utf8')
  const failing = new Proxy(fs, {
    get(target, property) {
      if (property === 'renameSync') return () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }) }
      const value = target[property]
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
  const broken = createTextAnnotationStore({ root, fs: failing, clock: () => 20 })
  const saved = broken.save(payload({ imageVersion: 'image-v2' }))
  assert.equal(saved.ok, false)
  assert.equal(saved.code, 'WRITE_FAILED')
  assert.equal(fs.readFileSync(file, 'utf8'), previous, 'the previous entry is untouched')
  const leftovers = fs.readdirSync(root).filter((name) => name.endsWith('.tmp') || name.includes('.touch'))
  assert.deepEqual(leftovers, [])
  assert.equal(real.load('digest-abcdef').annotations.imageVersion, 'image-v1')
})

test('corrupt files return null and are cleaned up', (t) => {
  const root = tempRoot(t)
  const store = storeFor(root)
  assert.equal(store.save(payload()).ok, true)
  const file = path.join(root, annotationKeyFor('digest-abcdef') + '.json')
  fs.writeFileSync(file, '{ not json', 'utf8')
  assert.equal(store.load('digest-abcdef'), null)
  assert.equal(fs.existsSync(file), false)
})

test('a structurally invalid v1 file is cleaned up, an unknown newer schema is kept', (t) => {
  const root = tempRoot(t)
  const store = storeFor(root)
  const file = path.join(root, annotationKeyFor('digest-abcdef') + '.json')
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ schema: 1, layers: 'nope', ranges: [] }), 'utf8')
  assert.equal(store.load('digest-abcdef'), null)
  assert.equal(fs.existsSync(file), false)
  fs.writeFileSync(file, JSON.stringify({ schema: SCHEMA_VERSION + 1, layers: [], ranges: [] }), 'utf8')
  assert.equal(store.load('digest-abcdef'), null)
  assert.equal(fs.existsSync(file), true, 'a newer writer owns its file')
})

test('delete removes only the requested entry', (t) => {
  const root = tempRoot(t)
  const store = storeFor(root)
  assert.equal(store.save(payload()).ok, true)
  assert.equal(store.save(payload({ imageDigest: 'digest-second' })).ok, true)
  assert.equal(store.delete('digest-abcdef'), true)
  assert.equal(store.delete('digest-abcdef'), false)
  assert.equal(store.load('digest-abcdef'), null)
  assert.notEqual(store.load('digest-second'), null)
})

test('prune evicts the least recently used entry first (load refreshes mtime)', (t) => {
  const box = clockBox(1000)
  const root = tempRoot(t)
  const store = createTextAnnotationStore({ root, fs, clock: box.clock, limits: { maxEntries: 2 } })
  assert.equal(store.save(payload({ imageDigest: 'digest-a' })).ok, true)
  box.advance(1000)
  assert.equal(store.save(payload({ imageDigest: 'digest-b' })).ok, true)
  box.advance(1000)
  assert.equal(store.save(payload({ imageDigest: 'digest-c' })).ok, true)
  // Touch A; B is now the least recently used.
  box.advance(1000)
  assert.notEqual(store.load('digest-a'), null)
  const pruned = store.prune()
  assert.equal(pruned.scanned, 3)
  assert.equal(pruned.kept, 2)
  assert.deepEqual(pruned.removed, [annotationKeyFor('digest-b')])
  assert.notEqual(store.load('digest-a'), null)
  assert.notEqual(store.load('digest-c'), null)
  assert.equal(store.load('digest-b'), null)
})

test('prune honours an explicit budget and tolerates an empty store', (t) => {
  const root = tempRoot(t)
  const store = createTextAnnotationStore({ root, fs, clock: () => 1, limits: { maxEntries: 10 } })
  assert.deepEqual(store.prune(), { removed: [], kept: 0, scanned: 0 })
  for (const digest of ['d1', 'd2', 'd3']) assert.equal(store.save(payload({ imageDigest: digest })).ok, true)
  assert.deepEqual(store.prune({ maxEntries: 1 }).removed.length, 2)
  assert.equal(store.list().length, 1)
})

test('the factory validates its injected environment', () => {
  assert.throws(() => createTextAnnotationStore({}), TypeError)
  assert.throws(() => createTextAnnotationStore({ root: '' }), TypeError)
  assert.throws(() => createTextAnnotationStore({ root: '/tmp/x', fs: { readFileSync() {} } }), TypeError)
})
