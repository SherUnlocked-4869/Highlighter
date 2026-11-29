'use strict'

// IPC for the image-split editor window (image-split/image-split.html).
//
// The editor never receives a path it can act on: the image source is owned by the
// long-capture domain, 'image-split:open' asks the main process for the next file
// through a native dialog, 'image-split:save-dialog' remembers the chosen export
// directory in the main process, and 'image-split:export' only submits block
// rectangles. Progress is pushed back on 'image-split:progress', initialization on
// 'image-split:init' (neither needs a sender policy because they are main -> renderer).
//
// Smart-mode OCR reads bounded overlapping crops at source resolution near candidate cuts.

const { bufferToDataUrl } = require('../services/image-buffer')
const { t } = require('../services/i18n-bootstrap')
const imageSplit = require('../../shared/image-split')

const PUSH_INIT = 'image-split:init'
const PUSH_PROGRESS = 'image-split:progress'
const IMAGE_FILTER = Object.freeze({ name: 'PNG / JPEG / WebP / BMP', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] })

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function toInteger(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.round(number) : fallback
}

// Only geometry crosses the IPC boundary, and only integers that fit a plan entry.
function sanitizePlan(plan, maxBlocks) {
  if (!Array.isArray(plan)) return []
  const entries = []
  for (const raw of plan.slice(0, maxBlocks)) {
    if (!isObject(raw)) continue
    const index = toInteger(raw.index, -1)
    const x0 = toInteger(raw.x0, NaN)
    const y0 = toInteger(raw.y0, NaN)
    const width = toInteger(raw.width, NaN)
    const height = toInteger(raw.height, NaN)
    if (index < 0 || ![x0, y0, width, height].every(Number.isFinite)) continue
    if (width < 1 || height < 1 || x0 < 0 || y0 < 0) continue
    entries.push({ index, x0, y0, width, height })
  }
  return entries
}

function mapOcrBoxes(result, imageWidth, imageHeight) {
  const blocks = Array.isArray(result?.textBlocks) ? result.textBlocks : []
  const pageWidth = Math.max(1, toInteger(result?.imageWidth, imageWidth))
  const pageHeight = Math.max(1, toInteger(result?.imageHeight, imageHeight))
  const scaleX = imageWidth / pageWidth
  const scaleY = imageHeight / pageHeight
  const boxes = []
  for (const block of blocks) {
    const points = Array.isArray(block?.box_points) ? block.box_points : []
    if (points.length < 4) continue
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const point of points) {
      const x = Number(point?.x)
      const y = Number(point?.y)
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minY)) continue
    const x0 = Math.max(0, Math.min(imageWidth - 1, Math.floor(minX * scaleX)))
    const y0 = Math.max(0, Math.min(imageHeight - 1, Math.floor(minY * scaleY)))
    const x1 = Math.max(x0 + 1, Math.min(imageWidth, Math.ceil(maxX * scaleX)))
    const y1 = Math.max(y0 + 1, Math.min(imageHeight, Math.ceil(maxY * scaleY)))
    boxes.push({ x0, y0, x1, y1, text: String(block?.text || '').slice(0, 40) })
  }
  return boxes
}

function candidateTiles(info, bands, edge) {
  if (info.width <= edge && info.height <= edge) return [{ x0: 0, y0: 0, x1: info.width, y1: info.height }]
  const tiles = new Map()
  for (const band of Array.isArray(bands) ? bands.slice(0, 100) : []) {
    if (!['horizontal', 'vertical'].includes(band?.axis) || !Number.isFinite(band.position)) continue
    const vertical = band.axis === 'vertical'
    const length = vertical ? info.width : info.height
    const cross = vertical ? info.height : info.width
    const position = Math.floor(band.position)
    if (position < 1 || position >= length) continue
    const radius = Math.min(1024, Math.max(32, toInteger(band.radius, 32)))
    const start = Math.max(0, position - radius)
    const end = Math.min(length, position + radius)
    const stride = edge - 64
    for (let offset = 0; offset < cross && tiles.size < 48; offset += stride) {
      const tile = vertical
        ? { x0: start, y0: offset, x1: end, y1: Math.min(cross, offset + edge) }
        : { x0: offset, y0: start, x1: Math.min(cross, offset + edge), y1: end }
      tiles.set(Object.values(tile).join(','), tile)
      if (offset + edge >= cross) break
    }
    if (tiles.size >= 48) break
  }
  return [...tiles.values()]
}

function createImageSplitIpcController({
  service,
  getSession,
  closeSession,
  ocrController = null,
  dialog,
  path,
  log = () => {},
  getSettings = () => ({})
} = {}) {
  if (!service || typeof service.openImage !== 'function') throw new TypeError('Image split IPC requires a split service')
  if (typeof getSession !== 'function') throw new TypeError('Image split IPC requires a session resolver')
  if (typeof closeSession !== 'function') throw new TypeError('Image split IPC requires a close action')
  const limits = service.LIMITS || imageSplit.LIMITS

  function requireSession(event) {
    const session = getSession()
    if (!session || !session.window || typeof session.window.isDestroyed !== 'function' || session.window.isDestroyed()) {
      throw new Error('The split-image editor is not available')
    }
    if (event?.sender !== session.window.webContents) throw new Error('The split-image editor window does not own this request')
    return session
  }

  function sourceOf(session) {
    return session.source.kind === 'file' ? { filePath: session.source.filePath } : { buffer: session.source.buffer }
  }

  function send(sender, channel, payload) {
    try {
      if (!sender || (typeof sender.isDestroyed === 'function' && sender.isDestroyed())) return
      sender.send(channel, payload)
    } catch (error) {
      log('Image split push failed:', error?.message || error)
    }
  }

  async function sendInit(event, session) {
    const info = await service.openImage(sourceOf(session))
    session.info = info
    const theme = isObject(getSettings()) ? getSettings().theme || '' : ''
    const payload = info.ok
      ? {
          ok: true,
          width: info.width,
          height: info.height,
          bytes: info.bytes,
          format: info.format,
          mode: session.mode,
          theme,
          limits,
          ocr: typeof ocrController?.ocr === 'function'
        }
      : {
          ok: false,
          code: info.code,
          width: info.width || 0,
          height: info.height || 0,
          limits: info.limits || limits,
          message: info.message || '',
          theme,
          mode: session.mode
        }
    send(event.sender, PUSH_INIT, payload)
    return payload
  }

  async function chooseDirectory(session) {
    const options = {
      title: t('image-split.action.export'),
      properties: ['openDirectory', 'createDirectory']
    }
    const result = session?.window
      ? await dialog.showOpenDialog(session.window, options)
      : await dialog.showOpenDialog(options)
    if (!result || result.canceled || !Array.isArray(result.filePaths) || !result.filePaths[0]) return ''
    return path.resolve(result.filePaths[0])
  }

  return {
    // Renderer -> main: the page finished loading; answer with 'image-split:init'.
    ready: async (event) => {
      const session = requireSession(event)
      return sendInit(event, session)
    },

    preview: async (event, payload = {}) => {
      const session = requireSession(event)
      const tile = await service.previewTile({
        ...sourceOf(session),
        x0: payload.x0,
        y0: payload.y0,
        x1: payload.x1,
        y1: payload.y1,
        maxEdge: payload.maxEdge
      })
      return {
        dataUrl: bufferToDataUrl(tile.png),
        width: tile.width,
        height: tile.height,
        sourceWidth: tile.sourceWidth,
        sourceHeight: tile.sourceHeight,
        x0: tile.x0,
        y0: tile.y0,
        x1: tile.x1,
        y1: tile.y1,
        scale: tile.scale
      }
    },

    profiles: async (event, payload = {}) => {
      const session = requireSession(event)
      const axis = payload.axis === 'vertical' ? 'vertical' : 'horizontal'
      const result = await service.profiles({ ...sourceOf(session), axis, strips: payload.strips })
      return { values: result.values, length: result.length, axis }
    },

    ocrBoxes: async (event, bands) => {
      const session = requireSession(event)
      if (typeof ocrController?.ocr !== 'function') return { boxes: [], warning: 'ocr-unavailable' }
      const info = session.info
      if (!info || info.ok !== true) return { boxes: [], warning: 'image-unavailable' }
      if (session.ocrInFlight) return { boxes: [], warning: 'ocr-busy' }
      const source = session.source
      const output = new Map()
      session.ocrInFlight = true
      try {
        const tiles = candidateTiles(info, bands, limits.previewEdge)
        for (const tile of tiles) {
          if (session.source !== source || session.window.isDestroyed()) return { boxes: [], warning: 'image-unavailable' }
          const crop = await service.previewTile({ ...sourceOf(session), ...tile, maxEdge: limits.previewEdge })
          const result = await ocrController.ocr(null, { imageBuffer: crop.png, scaleFactor: 1 })
          for (const local of mapOcrBoxes(result, crop.sourceWidth, crop.sourceHeight)) {
            const box = { ...local, x0: local.x0 + crop.x0, y0: local.y0 + crop.y0, x1: local.x1 + crop.x0, y1: local.y1 + crop.y0 }
            if (output.size < 12000) output.set([box.x0, box.y0, box.x1, box.y1].join(','), box)
          }
        }
      } catch (error) {
        log('Image split OCR failed:', error?.message || error)
        return { boxes: [], warning: 'ocr-unavailable', detail: String(error?.message || error) }
      } finally {
        session.ocrInFlight = false
      }
      if (source !== session.source) return { boxes: [], warning: 'image-unavailable' }
      const boxes = [...output.values()]
      return { boxes, warning: boxes.length ? '' : 'ocr-empty' }
    },

    // Swap the edited image for an already-saved long capture (the "Open PNG" path).
    open: async (event) => {
      const session = requireSession(event)
      if (session.exporting) return { canceled: true }
      const result = await dialog.showOpenDialog(session.window, {
        title: t('image-split.action.open'),
        properties: ['openFile'],
        filters: [IMAGE_FILTER]
      })
      if (session.exporting || !result || result.canceled || !Array.isArray(result.filePaths) || !result.filePaths[0]) {
        return { canceled: true }
      }
      session.source = { kind: 'file', filePath: path.resolve(result.filePaths[0]) }
      session.exportDirectory = ''
      session.baseName = path.parse(session.source.filePath).name
      return { canceled: false, init: await sendInit(event, session) }
    },

    saveDialog: async (event) => {
      const session = requireSession(event)
      const directory = await chooseDirectory(session)
      if (!directory) return { canceled: true }
      session.exportDirectory = directory
      return { canceled: false, directoryName: path.basename(directory) }
    },

    cancel: (event) => {
      const session = getSession()
      if (!session || !session.window || event?.sender !== session.window.webContents) return false
      if (session.exportAbort) session.exportAbort.abort()
      return true
    },

    close: (event) => {
      const session = getSession()
      if (!session || !session.window || event?.sender !== session.window.webContents) return false
      closeSession()
      return true
    },

    exportBlocks: async (event, payload = {}) => {
      const session = requireSession(event)
      if (session.exporting) return { busy: true, written: [], failed: [], cancelled: false }
      const plan = sanitizePlan(payload.plan, limits.maxBlocks)
      if (!plan.length) return { ok: false, code: 'empty-plan', written: [], failed: [], cancelled: false }
      const source = session.source
      const controller = new AbortController()
      session.exportAbort = controller
      session.exporting = true
      try {
        let directory = session.exportDirectory
        if (!directory || payload.retry !== true) directory = await chooseDirectory(session)
        if (!directory || controller.signal.aborted || session.source !== source || session.window.isDestroyed()) {
          return { canceled: true, written: [], failed: [], cancelled: false }
        }
        session.exportDirectory = directory
        const result = await service.exportBlocks({
          ...sourceOf(session),
          plan,
          directory,
          baseName: payload.baseName || session.baseName,
          signal: controller.signal,
          onProgress: (progress) => send(event.sender, PUSH_PROGRESS, progress)
        })
        return { ...result, directoryName: path.basename(directory) }
      } finally {
        session.exporting = false
        session.exportAbort = null
      }
    }
  }
}

// Registers the editor channels on the secure IPC facade. The caller must also add
// the matching surface to main/services/ipc-security.js (role 'image-split', page
// 'image-split/image-split.html') and the ownership check to main.js.
function registerImageSplitIpc({
  ipcMain,
  imageSplitDomain,
  service,
  ocrController = null,
  dialog,
  path = require('node:path'),
  log = () => {},
  getSettings = () => ({})
} = {}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function' || typeof ipcMain.on !== 'function') {
    throw new TypeError('Image split IPC requires ipcMain')
  }
  if (!imageSplitDomain || typeof imageSplitDomain.getImageSplitState !== 'function') {
    throw new TypeError('Image split IPC requires the long-capture domain')
  }
  if (!dialog || typeof dialog.showOpenDialog !== 'function') throw new TypeError('Image split IPC requires a dialog')
  const controller = createImageSplitIpcController({
    service,
    getSession: () => imageSplitDomain.getImageSplitState(),
    closeSession: () => imageSplitDomain.closeImageSplit(),
    ocrController,
    dialog,
    path,
    log,
    getSettings
  })
  ipcMain.handle('image-split:preview', controller.preview)
  ipcMain.handle('image-split:profiles', controller.profiles)
  ipcMain.handle('image-split:ocr-boxes', controller.ocrBoxes)
  ipcMain.handle('image-split:open', controller.open)
  ipcMain.handle('image-split:save-dialog', controller.saveDialog)
  ipcMain.handle('image-split:export', controller.exportBlocks)
  ipcMain.on('image-split:ready', controller.ready)
  ipcMain.on('image-split:cancel', controller.cancel)
  ipcMain.on('image-split:close', controller.close)
  return controller
}

// The capture window's "More -> Split image" entry (capture role, channel
// 'capture:start-split'). Spread this next to the other capture controllers in
// main/ipc/index.js; the sender was already authorized as the live capture window.
function createImageSplitCaptureEntry({ getDomain }) {
  if (typeof getDomain !== 'function') throw new TypeError('The capture split entry requires a domain resolver')
  return {
    startSplit: (event, payload) => getDomain().openImageSplitEditorFromCapture(event, payload)
  }
}

module.exports = {
  createImageSplitIpcController,
  registerImageSplitIpc,
  createImageSplitCaptureEntry,
  sanitizePlan,
  mapOcrBoxes,
  PUSH_INIT,
  PUSH_PROGRESS,
  IMAGE_FILTER
}
