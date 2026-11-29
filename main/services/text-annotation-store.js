'use strict'

// Feature 4 (spec section 4, plan section 3.4): per-image text-annotation sidecars.
//
// One JSON file per image digest under `<root>/<key>.json`, where the file name is
// the first 32 hex chars of sha256(imageDigest). The store is keyed by CONTENT, not
// by a pin/window/history id, so a reloaded history entry or a restored workspace
// pin finds its marks again without sharing ids with the record that created them.
//
// Rules that matter for correctness:
//   * versioned schema - an unknown/newer schema is ignored (never parsed as v1);
//   * a corrupt file is deleted and reported as `null`, so one bad sidecar cannot
//     disable the pin;
//   * atomic write (temp file + rename in the same directory) - a crash leaves the
//     old sidecar or the new one, never half of each;
//   * one entry is bounded (512 KiB default) BEFORE the write, and the whole store
//     is pruned LRU (200 entries default) against the filesystem mtime, which a
//     successful load refreshes;
//   * the filesystem and the clock are injected so every rule above is unit
//     testable in plain node (no Electron, no real data directory).
const crypto = require('node:crypto')
const path = require('node:path')

const SCHEMA_VERSION = 1
const DEFAULT_MAX_ENTRIES = 200
const DEFAULT_MAX_ENTRY_BYTES = 512 * 1024
const FILE_SUFFIX = '.json'
const KEY_PATTERN = /^[a-f0-9]{32}$/
const MAX_DIGEST_LENGTH = 256
const MAX_VERSION_LENGTH = 256

function nowMs(clock) {
  const value = Number(clock())
  return Number.isFinite(value) ? value : Date.now()
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function normalizeText(value, limit) {
  if (typeof value === 'string') return value.slice(0, limit)
  if (typeof value === 'number' && Number.isFinite(value)) return String(value).slice(0, limit)
  return ''
}

// Stable file name for an image identity: sha256(digest string) -> first 32 hex.
// Hashing again (rather than trusting a caller-supplied file name) keeps the
// filename alphabet fixed no matter what the image identity looks like.
function annotationKeyFor(imageDigest) {
  if (typeof imageDigest !== 'string' || !imageDigest) return ''
  return crypto.createHash('sha256').update(imageDigest, 'utf8').digest('hex').slice(0, 32)
}

function createTextAnnotationStore(options = {}) {
  const settings = isPlainObject(options) ? options : {}
  const root = settings.root
  if (typeof root !== 'string' || !root) throw new TypeError('text annotation store requires a root directory')
  const fs = settings.fs || require('node:fs')
  const required = ['readFileSync', 'writeFileSync', 'renameSync', 'mkdirSync', 'readdirSync', 'statSync', 'existsSync']
  for (const name of required) {
    if (typeof fs[name] !== 'function') throw new TypeError(`text annotation store requires fs.${name}`)
  }
  const clock = typeof settings.clock === 'function' ? settings.clock : Date.now
  const log = typeof settings.log === 'function' ? settings.log : () => {}
  const limits = isPlainObject(settings.limits) ? settings.limits : {}
  const maxEntries = Number.isInteger(limits.maxEntries) && limits.maxEntries > 0
    ? limits.maxEntries
    : DEFAULT_MAX_ENTRIES
  const maxBytes = Number.isInteger(limits.maxBytes) && limits.maxBytes > 0
    ? limits.maxBytes
    : DEFAULT_MAX_ENTRY_BYTES
  const touchOnLoad = settings.touchOnLoad !== false
  let writeSequence = 0

  function ensureRoot() {
    try {
      fs.mkdirSync(root, { recursive: true })
      return true
    } catch (error) {
      log('text annotations: cannot create store directory:', error && error.message)
      return false
    }
  }

  function fileFor(imageDigest) {
    const key = annotationKeyFor(imageDigest)
    if (!KEY_PATTERN.test(key)) return ''
    return path.join(root, key + FILE_SUFFIX)
  }

  function removeFile(file) {
    try {
      if (typeof fs.rmSync === 'function') fs.rmSync(file, { force: true })
      else fs.unlinkSync(file)
      return true
    } catch (_error) {
      return false
    }
  }

  // mtime is the LRU key. Stamping it from the injected clock (instead of trusting
  // the filesystem's own wall clock) keeps eviction deterministic in tests and
  // identical in production, where the clock IS the wall clock.
  function stampFileTime(file) {
    const now = new Date(nowMs(clock))
    if (typeof fs.utimesSync !== 'function') return false
    try {
      fs.utimesSync(file, now, now)
      return true
    } catch (_error) {
      return false
    }
  }

  function touch(file) {
    if (stampFileTime(file)) return
    const now = new Date(nowMs(clock))
    // Some injected filesystems have no utimes: a rewrite of the same bytes is the
    // portable way to refresh mtime, and it is still atomic.
    try {
      const text = fs.readFileSync(file, 'utf8')
      const temporary = `${file}.${process.pid}.${++writeSequence}.touch`
      fs.writeFileSync(temporary, text, 'utf8')
      fs.renameSync(temporary, file)
    } catch (_error) {
      removeFile(`${file}.${process.pid}.${writeSequence}.touch`)
    }
  }

  function save(input = {}) {
    const source = isPlainObject(input) ? input : {}
    if (typeof source.imageDigest !== 'string' || !source.imageDigest) {
      return { ok: false, code: 'INVALID_DIGEST' }
    }
    const file = fileFor(source.imageDigest)
    if (!file) return { ok: false, code: 'INVALID_DIGEST' }
    const payload = {
      schema: SCHEMA_VERSION,
      imageDigest: normalizeText(source.imageDigest, MAX_DIGEST_LENGTH),
      imageVersion: normalizeText(source.imageVersion, MAX_VERSION_LENGTH),
      highlightOpacity: Number.isFinite(Number(source.highlightOpacity)) ? Number(source.highlightOpacity) : undefined,
      layers: Array.isArray(source.layers) ? source.layers : [],
      ranges: Array.isArray(source.ranges) ? source.ranges : [],
      ...(Array.isArray(source.ocrSupplement) && source.ocrSupplement.length ? { ocrSupplement: source.ocrSupplement } : {}),
      updatedAt: new Date(nowMs(clock)).toISOString()
    }
    let json
    try {
      json = JSON.stringify(payload)
    } catch (_error) {
      return { ok: false, code: 'NOT_SERIALIZABLE' }
    }
    const bytes = Buffer.byteLength(json, 'utf8')
    if (bytes > maxBytes) return { ok: false, code: 'TOO_LARGE', bytes, maxBytes }
    if (!ensureRoot()) return { ok: false, code: 'STORE_UNAVAILABLE' }
    const temporary = `${file}.${process.pid}.${++writeSequence}.tmp`
    try {
      fs.writeFileSync(temporary, json, 'utf8')
      fs.renameSync(temporary, file)
      stampFileTime(file)
      return { ok: true, bytes, key: path.basename(file, FILE_SUFFIX) }
    } catch (error) {
      removeFile(temporary)
      log('text annotations: save failed:', error && error.message)
      return { ok: false, code: error && error.code === 'ENOSPC' ? 'NO_SPACE' : 'WRITE_FAILED' }
    }
  }

  function validShape(payload) {
    if (!isPlainObject(payload)) return false
    if (payload.schema !== SCHEMA_VERSION) return false
    if (!Array.isArray(payload.layers)) return false
    if (!Array.isArray(payload.ranges)) return false
    return true
  }

  function load(imageDigest) {
    if (typeof imageDigest !== 'string' || !imageDigest) return null
    const file = fileFor(imageDigest)
    if (!file || !fs.existsSync(file)) return null
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch (error) {
      log('text annotations: read failed:', error && error.message)
      return null
    }
    let payload
    try {
      payload = JSON.parse(text)
    } catch (_error) {
      removeFile(file)
      return null
    }
    if (!isPlainObject(payload) || !Number.isInteger(payload.schema)) {
      removeFile(file)
      return null
    }
    if (payload.schema !== SCHEMA_VERSION) {
      // A newer writer's file is not corrupt: leave it for that version to read.
      return null
    }
    if (!validShape(payload)) {
      removeFile(file)
      return null
    }
    if (touchOnLoad) touch(file)
    return {
      annotations: {
        schema: payload.schema,
        imageVersion: typeof payload.imageVersion === 'string' ? payload.imageVersion : '',
        highlightOpacity: Number.isFinite(Number(payload.highlightOpacity)) ? Number(payload.highlightOpacity) : undefined,
        layers: payload.layers,
        ranges: payload.ranges,
        ...(Array.isArray(payload.ocrSupplement) ? { ocrSupplement: payload.ocrSupplement } : {}),
        updatedAt: typeof payload.updatedAt === 'string' ? payload.updatedAt : ''
      }
    }
  }

  function remove(imageDigest) {
    if (typeof imageDigest !== 'string' || !imageDigest) return false
    const file = fileFor(imageDigest)
    if (!file || !fs.existsSync(file)) return false
    return removeFile(file)
  }

  function list() {
    let names = []
    try {
      names = fs.readdirSync(root)
    } catch (_error) {
      return []
    }
    const entries = []
    for (const name of names) {
      if (!name.endsWith(FILE_SUFFIX)) continue
      const key = name.slice(0, -FILE_SUFFIX.length)
      if (!KEY_PATTERN.test(key)) continue
      const file = path.join(root, name)
      let stat = null
      try {
        stat = fs.statSync(file)
      } catch (_error) {
        continue
      }
      entries.push({
        key,
        path: file,
        bytes: Number(stat.size) || 0,
        modified: Number(stat.mtimeMs) || 0
      })
    }
    return entries.sort((left, right) => right.modified - left.modified)
  }

  // LRU eviction by mtime (a load refreshes it). Corrupt files are left for load()
  // to clean up the next time that image is opened; prune never deletes a file it
  // cannot stat and never throws.
  function prune(pruneOptions = {}) {
    const requested = isPlainObject(pruneOptions) ? pruneOptions : {}
    const keep = Number.isInteger(requested.maxEntries) && requested.maxEntries > 0
      ? requested.maxEntries
      : maxEntries
    const entries = list()
    const removed = []
    for (let index = keep; index < entries.length; index += 1) {
      const entry = entries[index]
      if (removeFile(entry.path)) removed.push(entry.key)
    }
    return { removed, kept: Math.min(entries.length, keep), scanned: entries.length }
  }

  function stats() {
    const entries = list()
    return {
      count: entries.length,
      bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
      maxEntries,
      maxBytes
    }
  }

  return {
    root,
    limits: { maxEntries, maxBytes },
    keyFor: annotationKeyFor,
    save,
    load,
    delete: remove,
    prune,
    list,
    stats
  }
}

module.exports = {
  SCHEMA_VERSION,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_MAX_ENTRY_BYTES,
  annotationKeyFor,
  createTextAnnotationStore
}
