'use strict'

// Image side of the split-image editor. Everything here streams: the service never
// decodes a whole long capture into one RGBA buffer, so a 200x70000 PNG can be
// previewed, profiled and cut into strips without the compositor ceiling that
// shared/long-capture-limits.js applies to copy/pin.
//
// Collaborators are injected (sharp, fs, path, clock, limits) so the deterministic
// acceptance cases run under plain node --test with the real sharp and a throwaway
// directory, including the disk-full retry path.

const fsDefault = require('node:fs')
const fspDefault = require('node:fs/promises')
const pathDefault = require('node:path')

const HEADER_BYTES = 32
const MAX_STRIPS = 64
const TARGET_STRIP_PIXELS = 12000000
const MAX_PUBLISH_ATTEMPTS = 1000
const SUPPORTED_FORMATS = Object.freeze(['png', 'jpeg', 'gif', 'webp', 'bmp'])
// The split editor STREAMS (one bounded strip at a time), so its decode budget is
// the long-capture session budget rather than the copy/pin canvas ceiling that
// shared/image-split.js LIMITS mirrors. A 200x70000 long capture that can only be
// saved is precisely the file this editor is meant to reopen and cut.
const DEFAULT_LIMITS = Object.freeze({
  maxBlocks: 100,
  maxEdge: 200000,
  maxPixels: 200000000,
  previewEdge: 2048
})

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function sniffFormat(head) {
  if (!head || head.length < 2) return ''
  if (head.length >= 8 && head.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png'
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg'
  const ascii = head.toString('latin1', 0, Math.min(head.length, 12))
  if (ascii.startsWith('GIF87a') || ascii.startsWith('GIF89a')) return 'gif'
  if (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP') return 'webp'
  if (ascii.startsWith('BM')) return 'bmp'
  return ''
}

function toInteger(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.round(number) : fallback
}

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value
}

function pad(value, width) {
  return String(value).padStart(width, '0')
}

// Windows and every launcher/toolkit disagree about which characters are safe in
// a file name, so collapse the whole reserved set to underscores instead of
// trusting the caller's meta.baseName.
function sanitizeBaseName(value) {
  const raw = typeof value === 'string' ? value : ''
  const cleaned = raw
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '')
  return (cleaned || 'Highlighter_split').slice(0, 80)
}

async function removeFileQuietly(fsp, filePath) {
  try {
    await fsp.unlink(filePath)
  } catch {
    // Best effort: a missing temporary file is already the desired end state.
  }
}

function createImageSplitService(options = {}) {
  const sharp = options.sharp || require('sharp')
  const fs = options.fs || fsDefault
  const fileSystem = fs.promises || fspDefault
  const path = options.path || pathDefault
  const clock = typeof options.clock === 'function' ? options.clock : () => Date.now()
  const limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) }
  let serial = 0

  function publicLimits() {
    return { maxBlocks: limits.maxBlocks, maxEdge: limits.maxEdge, maxPixels: limits.maxPixels, previewEdge: limits.previewEdge }
  }

  function normalizeSource(source) {
    if (!source || typeof source !== 'object') {
      throw new TypeError('An image source requires a filePath or a buffer')
    }
    if (typeof source.filePath === 'string' && source.filePath) {
      return { kind: 'file', filePath: path.resolve(source.filePath) }
    }
    const raw = source.buffer
    if (Buffer.isBuffer(raw)) {
      if (!raw.length) throw new TypeError('The image buffer is empty')
      return { kind: 'buffer', buffer: raw }
    }
    if (raw instanceof ArrayBuffer) {
      if (!raw.byteLength) throw new TypeError('The image buffer is empty')
      return { kind: 'buffer', buffer: Buffer.from(raw) }
    }
    if (ArrayBuffer.isView(raw)) {
      if (!raw.byteLength) throw new TypeError('The image buffer is empty')
      return { kind: 'buffer', buffer: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength) }
    }
    throw new TypeError('An image source requires a filePath or a buffer')
  }

  function sharpInput(source) {
    return source.kind === 'file' ? source.filePath : source.buffer
  }

  function openSharp(source, extra = {}) {
    return sharp(sharpInput(source), { limitInputPixels: false, failOn: 'none', ...extra })
  }

  async function readHead(source) {
    if (source.kind === 'buffer') return source.buffer.subarray(0, HEADER_BYTES)
    const handle = await fileSystem.open(source.filePath, 'r')
    try {
      const buffer = Buffer.alloc(HEADER_BYTES)
      const result = await handle.read(buffer, 0, HEADER_BYTES, 0)
      return buffer.subarray(0, result.bytesRead || 0)
    } finally {
      await handle.close()
    }
  }

  async function statBytes(source) {
    if (source.kind === 'buffer') return source.buffer.length
    try {
      const stats = await fileSystem.stat(source.filePath)
      return stats.size
    } catch {
      return 0
    }
  }

  async function readMetadata(source) {
    return openSharp(source).metadata()
  }

  // Header + dimensions + decode budget in one cheap call. Metadata reads the
  // image header only; no pixels are decoded and no RGBA surface is allocated.
  async function openImage(source) {
    let normalized
    try {
      normalized = normalizeSource(source)
    } catch (error) {
      return { ok: false, code: 'empty-image', width: 0, height: 0, limits: publicLimits(), message: error.message }
    }
    if (normalized.kind === 'file' && !fs.existsSync(normalized.filePath)) {
      return { ok: false, code: 'not-found', width: 0, height: 0, limits: publicLimits(), message: 'The image file was not found' }
    }
    let head
    try {
      head = await readHead(normalized)
    } catch {
      return { ok: false, code: 'not-found', width: 0, height: 0, limits: publicLimits(), message: 'The image header could not be read' }
    }
    const sniffed = sniffFormat(head)
    if (!sniffed) {
      return { ok: false, code: 'unsupported-format', width: 0, height: 0, limits: publicLimits(), message: 'Unsupported image format' }
    }
    let metadata
    try {
      metadata = await readMetadata(normalized)
    } catch (error) {
      return { ok: false, code: 'decode-failed', width: 0, height: 0, limits: publicLimits(), message: error.message }
    }
    const width = Math.max(0, toInteger(metadata.width, 0))
    const height = Math.max(0, toInteger(metadata.height, 0))
    const format = typeof metadata.format === 'string' ? metadata.format : sniffed
    const bytes = await statBytes(normalized)
    if (!width || !height) {
      return { ok: false, code: 'empty-image', width, height, format, bytes, limits: publicLimits(), message: 'The image has no pixels' }
    }
    if (!SUPPORTED_FORMATS.includes(format)) {
      return { ok: false, code: 'unsupported-format', width, height, format, bytes, limits: publicLimits(), message: 'Unsupported image format: ' + format }
    }
    if (Math.max(width, height) > limits.maxEdge || width * height > limits.maxPixels) {
      return { ok: false, code: 'too-large', width, height, format, bytes, limits: publicLimits(), message: 'The image exceeds the supported decode budget' }
    }
    return { ok: true, width, height, format, bytes, limits: publicLimits() }
  }

  // One visible band of the source, never more than previewEdge on its long side.
  // Renderer canvases are fed from this instead of a whole-image data URL, so a
  // very long capture only ever costs one bounded strip decode.
  async function previewTile(request = {}) {
    const source = normalizeSource(request)
    const metadata = await readMetadata(source)
    const width = Math.max(1, toInteger(metadata.width, 1))
    const height = Math.max(1, toInteger(metadata.height, 1))
    const requestedEdge = toInteger(request.maxEdge, limits.previewEdge)
    const maxEdge = clamp(requestedEdge > 0 ? requestedEdge : limits.previewEdge, 1, limits.previewEdge)
    const x0 = clamp(toInteger(request.x0, 0), 0, width - 1)
    const x1 = clamp(toInteger(request.x1, width), x0 + 1, width)
    const y0 = clamp(toInteger(request.y0, 0), 0, height - 1)
    const y1 = clamp(toInteger(request.y1, height), y0 + 1, height)
    const sourceWidth = x1 - x0
    const sourceHeight = y1 - y0
    const scale = Math.min(1, maxEdge / Math.max(sourceWidth, sourceHeight))
    const outWidth = Math.max(1, Math.round(sourceWidth * scale))
    const outHeight = Math.max(1, Math.round(sourceHeight * scale))
    let pipeline = openSharp(source).extract({ left: x0, top: y0, width: sourceWidth, height: sourceHeight })
    if (scale < 1) pipeline = pipeline.resize(outWidth, outHeight, { fit: 'fill' })
    const png = await pipeline.png({ compressionLevel: 3 }).toBuffer()
    return { png, width: outWidth, height: outHeight, sourceWidth, sourceHeight, x0, y0, x1, y1, scale }
  }

  function defaultStripCount(pixels) {
    return clamp(Math.ceil(pixels / TARGET_STRIP_PIXELS) || 1, 1, MAX_STRIPS)
  }

  function estimateStripBackground(data, width, height, channels) {
    // Sample each edge equally so a tall strip does not let text along its sides
    // outweigh the blank space above and below it.
    const histogram = new Uint16Array(256)
    const samples = 64
    for (let index = 0; index < samples; index++) {
      const x = Math.round(index * (width - 1) / (samples - 1))
      const y = Math.round(index * (height - 1) / (samples - 1))
      histogram[data[x * channels]]++
      histogram[data[((height - 1) * width + x) * channels]]++
      histogram[data[y * width * channels]]++
      histogram[data[(y * width + width - 1) * channels]]++
    }
    let background = 255
    for (let tone = 254; tone >= 0; tone--) {
      if (histogram[tone] > histogram[background]) background = tone
    }
    return background
  }

  // 0..255 ink projection along one axis: measure contrast against each strip's
  // background so an empty separator is low ink on light and dark images.
  // Work is done strip by strip, which keeps the peak buffer bounded even for the
  // 200x70000 acceptance image.
  async function profiles(request = {}) {
    const source = normalizeSource(request)
    const metadata = await readMetadata(source)
    const width = Math.max(0, toInteger(metadata.width, 0))
    const height = Math.max(0, toInteger(metadata.height, 0))
    if (!width || !height) return { values: [], length: 0, axis: request.axis === 'vertical' ? 'vertical' : 'horizontal' }
    const axis = request.axis === 'vertical' ? 'vertical' : 'horizontal'
    const length = axis === 'vertical' ? width : height
    const perpendicular = axis === 'vertical' ? height : width
    const requestedStrips = toInteger(request.strips, 0)
    const strips = clamp(requestedStrips > 0 ? requestedStrips : defaultStripCount(width * height), 1, MAX_STRIPS)
    const stripLength = Math.max(1, Math.ceil(perpendicular / strips))
    const accumulator = new Array(length).fill(0)
    for (let start = 0; start < perpendicular; start += stripLength) {
      const end = Math.min(perpendicular, start + stripLength)
      const span = end - start
      const extract = axis === 'vertical'
        ? { left: 0, top: start, width: length, height: span }
        : { left: start, top: 0, width: span, height: length }
      const result = await openSharp(source)
        .extract(extract)
        .greyscale()
        .raw()
        .toBuffer({ resolveWithObject: true })
      const data = result.data
      const info = result.info
      const rawWidth = info.width
      const channels = info.channels || 1
      const background = estimateStripBackground(data, rawWidth, info.height, channels)
      if (axis === 'vertical') {
        for (let row = 0; row < span; row++) {
          const rowOffset = row * rawWidth * channels
          for (let column = 0; column < length; column++) {
            accumulator[column] += Math.abs(background - data[rowOffset + column * channels])
          }
        }
      } else {
        for (let row = 0; row < length; row++) {
          const rowOffset = row * rawWidth * channels
          let sum = 0
          for (let column = 0; column < span; column++) sum += Math.abs(background - data[rowOffset + column * channels])
          accumulator[row] += sum
        }
      }
    }
    const values = accumulator.map((sum) => Math.round(sum / perpendicular))
    return { values, length, axis, strips }
  }

  function normalizePlanEntry(entry, ordinal) {
    if (!entry || typeof entry !== 'object') return null
    const index = toInteger(entry.index, ordinal)
    const x0 = toInteger(entry.x0, NaN)
    const y0 = toInteger(entry.y0, NaN)
    const width = toInteger(entry.width, NaN)
    const height = toInteger(entry.height, NaN)
    if (![index, x0, y0, width, height].every(Number.isFinite)) return null
    if (index < 0 || width < 1 || height < 1) return null
    return { index, x0, y0, width, height }
  }

  function entryFits(block, imageWidth, imageHeight) {
    return block.x0 >= 0 && block.y0 >= 0 && block.x0 + block.width <= imageWidth && block.y0 + block.height <= imageHeight
  }

  // Never overwrite an existing file: hard-link the finished PNG under a free name
  // (atomic EEXIST on the same volume), falling back to an exclusive copy where
  // links are unavailable. A pre-existing file is left byte-identical.
  async function publishExclusive(temporary, directory, stem) {
    for (let attempt = 0; attempt < MAX_PUBLISH_ATTEMPTS; attempt++) {
      const candidate = path.join(directory, attempt === 0 ? stem + '.png' : stem + '_' + pad(attempt, 3) + '.png')
      try {
        await fileSystem.link(temporary, candidate)
        await removeFileQuietly(fileSystem, temporary)
        return candidate
      } catch (error) {
        if (error && error.code === 'EEXIST') continue
        if (error && ['EPERM', 'ENOSYS', 'EACCES', 'EXDEV', 'EINVAL'].includes(error.code)) {
          try {
            await fileSystem.copyFile(temporary, candidate, fs.constants.COPYFILE_EXCL)
            await removeFileQuietly(fileSystem, temporary)
            return candidate
          } catch (copyError) {
            if (copyError && copyError.code === 'EEXIST') continue
            throw copyError
          }
        }
        throw error
      }
    }
    const error = new Error('Unable to choose a free split-image file name')
    error.code = 'EEXIST'
    throw error
  }

  function markRemaining(result, plan, from, code) {
    for (let position = from; position < plan.length; position++) {
      const entry = plan[position]
      result.failed.push({ index: entry && Number.isFinite(Number(entry.index)) ? toInteger(entry.index, position) : position, code })
    }
  }

  // Sequential per-block export from the ORIGINAL resolution: one sharp extract,
  // one temporary file, one atomic publish. Failures and cancellation stop the
  // run, keep the numbers the preview showed, and report written vs pending so a
  // retry only has to submit the remaining blocks.
  async function exportBlocks(request = {}) {
    const result = { written: [], failed: [], cancelled: false }
    const plan = Array.isArray(request.plan) ? request.plan : []
    const signal = request.signal || null
    const onProgress = typeof request.onProgress === 'function' ? request.onProgress : () => {}
    const baseName = sanitizeBaseName(request.baseName)
    const directory = typeof request.directory === 'string' && request.directory ? path.resolve(request.directory) : ''
    if (!plan.length) return result
    if (!directory) {
      markRemaining(result, plan, 0, 'no-directory')
      return result
    }
    if (plan.length > limits.maxBlocks) {
      markRemaining(result, plan, 0, 'too-many-blocks')
      return result
    }
    let source
    try {
      source = normalizeSource(request)
    } catch (error) {
      markRemaining(result, plan, 0, 'empty-image')
      return result
    }
    let metadata
    try {
      metadata = await readMetadata(source)
    } catch (error) {
      markRemaining(result, plan, 0, 'decode-failed')
      return result
    }
    const imageWidth = Math.max(0, toInteger(metadata.width, 0))
    const imageHeight = Math.max(0, toInteger(metadata.height, 0))
    try {
      await fileSystem.mkdir(directory, { recursive: true })
    } catch (error) {
      markRemaining(result, plan, 0, error && error.code ? error.code : 'mkdir-failed')
      return result
    }
    for (let position = 0; position < plan.length; position++) {
      if (signal && signal.aborted) {
        result.cancelled = true
        markRemaining(result, plan, position, 'cancelled')
        break
      }
      const block = normalizePlanEntry(plan[position], position)
      if (!block || !entryFits(block, imageWidth, imageHeight)) {
        result.failed.push({ index: block ? block.index : position, code: 'invalid-block' })
        continue
      }
      const temporary = path.join(directory, '.highlighter-split-' + clock() + '-' + pad(++serial, 6) + '.png')
      try {
        await openSharp(source)
          .extract({ left: block.x0, top: block.y0, width: block.width, height: block.height })
          .png({ compressionLevel: 3 })
          .toFile(temporary)
      } catch (error) {
        await removeFileQuietly(fileSystem, temporary)
        result.failed.push({ index: block.index, code: error && error.code ? error.code : 'encode-failed' })
        markRemaining(result, plan, position + 1, 'not-attempted')
        break
      }
      if (signal && signal.aborted) {
        await removeFileQuietly(fileSystem, temporary)
        result.cancelled = true
        markRemaining(result, plan, position, 'cancelled')
        break
      }
      const stem = baseName + '_' + pad(block.index + 1, 3)
      try {
        const published = await publishExclusive(temporary, directory, stem)
        const fileName = path.basename(published)
        result.written.push({ index: block.index, fileName, path: published })
        onProgress({ done: result.written.length, total: plan.length, index: block.index, fileName })
      } catch (error) {
        await removeFileQuietly(fileSystem, temporary)
        result.failed.push({ index: block.index, code: error && error.code ? error.code : 'publish-failed' })
        markRemaining(result, plan, position + 1, 'not-attempted')
        break
      }
    }
    return result
  }

  return {
    LIMITS: Object.freeze({ ...DEFAULT_LIMITS, ...(options.limits || {}) }),
    openImage,
    previewTile,
    profiles,
    exportBlocks
  }
}

module.exports = {
  createImageSplitService,
  sniffFormat,
  sanitizeBaseName,
  SUPPORTED_FORMATS,
  DEFAULT_LIMITS,
  PNG_SIGNATURE
}
