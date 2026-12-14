'use strict'

const { windowBackdropColor, trackWindowBackdrop } = require('../../services/window-backdrop')
const { buildXlsxBuffer } = require('../../services/table-workbook')
const { exportWindowToPdf, savePdfBuffer } = require('../../services/pdf-export')
const { CAPTURE_PREFIX, makeCaptureName } = require('../../services/capture-naming')
const { resolveSaveDirectory } = require('../../services/image-file-save')
const { t } = require('../../services/i18n-bootstrap')
const { resolveVisionAiProvider } = require('../../services/ai-providers')
const { bufferToDataUrl } = require('../../services/image-buffer')
const documentRecognition = require('../../../shared/document-recognition')

async function prepareDocumentRegions(sources, selections, dataUrlToBuffer) {
  if (!Array.isArray(selections) || !selections.length || selections.length > documentRecognition.LIMITS.maxSelections) return null
  const regions = []
  const seen = new Set()
  let bytes = 0
  for (const raw of selections) {
    const { index, crop } = Number.isInteger(raw) ? { index: raw } : raw || {}
    if (!Number.isInteger(index) || !sources[index]) return null
    const key = JSON.stringify([index, crop])
    if (seen.has(key)) return null
    seen.add(key)
    const source = sources[index]
    if (!crop) {
      bytes += source.dataUrl.length
      regions.push({ ...source, id: 'region-' + (regions.length + 1) })
    } else {
      if (!Array.isArray(crop) || crop.length !== 4 || crop.some((edge) => !Number.isFinite(edge) || edge < 0 || edge > 1) ||
          crop[2] <= crop[0] || crop[3] <= crop[1]) return null
      const image = require('sharp')(dataUrlToBuffer(source.dataUrl), { limitInputPixels: 32_000_000 })
      const { width, height } = await image.metadata()
      const left = Math.floor(crop[0] * width)
      const top = Math.floor(crop[1] * height)
      const area = { left, top, width: Math.ceil(crop[2] * width) - left, height: Math.ceil(crop[3] * height) - top }
      if (area.width < 8 || area.height < 8) return null
      const png = await image.extract(area).png().toBuffer()
      const dataUrl = bufferToDataUrl(png)
      bytes += dataUrl.length
      regions.push({ id: 'region-' + (regions.length + 1), dataUrl, width: area.width, height: area.height, label: '' })
    }
    if (bytes > 48 * 1024 * 1024) return null
  }
  return regions
}

// Electron handles are resolved lazily so this module still loads (and its
// controller can be unit-tested) outside the Electron main process. main.js does
// not have to inject anything: pdf-export defaults printToPdf to
// webContents.printToPDF and resolves the save dialog itself, and the Excel
// dialog below falls back to electron's dialog the same way.
function resolveDialog(deps) {
  if (deps.dialog && typeof deps.dialog.showSaveDialog === 'function') return deps.dialog
  try {
    const electron = require('electron')
    return electron && typeof electron.dialog?.showSaveDialog === 'function' ? electron.dialog : null
  } catch {
    return null
  }
}

function resolveFileSystem(deps) {
  if (deps.fs && typeof deps.fs.promises?.writeFile === 'function') return deps.fs
  return require('node:fs')
}

function resolveNativeImage(deps) {
  if (deps.nativeImage && typeof deps.nativeImage.createFromBuffer === 'function') return deps.nativeImage
  try {
    const electron = require('electron')
    return electron && typeof electron.nativeImage?.createFromBuffer === 'function' ? electron.nativeImage : null
  } catch {
    return null
  }
}

function normalizeDocumentRequestId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : ''
}

function createRecognitionDomain(deps) {
  const {
    path,
    rootDirectory,
    BrowserWindow,
    clipboard,
    createLocalWindow,
    getSettings,
    dataUrlToBuffer,
    recognizeWithPerformance,
    buildTableFromOcr,
    // Feature A (plan §4.2/A2): optional resolver for the export-result registry. Injected as a
    // function because the service is created inside initializeStore(), after this domain is
    // constructed. Absent -> the legacy "path or null" return is preserved unchanged.
    getExportResultService = () => null
  } = deps
  const openNativeRecognition = typeof deps.openNativeRecognition === 'function' ? deps.openNativeRecognition : null
  const canOpenNativeRecognition = typeof deps.canOpenNativeRecognition === 'function' ? deps.canOpenNativeRecognition : null
  const openNativeDocument = typeof deps.openNativeDocument === 'function' ? deps.openNativeDocument : null
  const canOpenNativeDocument = typeof deps.canOpenNativeDocument === 'function' ? deps.canOpenNativeDocument : null

  const recognitionWindows = new Set()
  // Document recognition: the recognizer is built by the IPC assembly (it owns aiClient and
  // sharp) and attached here, so this domain never requires the AI client or sharp itself.
  // One AbortController per in-flight request lets the window cancel or close mid-flight
  // while the recognizer ignores the late answer.
  let documentRecognizer = null
  const documentSessions = new Map()

  function attachDocumentRecognizer(recognizer) {
    if (!recognizer || typeof recognizer.run !== 'function' || typeof recognizer.exportMarkdown !== 'function') {
      throw new Error('Document recognizer is missing run/exportMarkdown')
    }
    documentRecognizer = recognizer
    return true
  }

  function requireDocumentRecognizer() {
    if (!documentRecognizer) throw new Error(t('recognition.document.error.unavailable'))
    return documentRecognizer
  }

  function exportResultService() {
    try {
      return typeof getExportResultService === 'function' ? getExportResultService() : null
    } catch {
      return null
    }
  }

  // Registers a file this domain just wrote and returns the plan §4.2 receipt for the renderer.
  // A null path (cancelled dialog) stays null: a cancel must never look like a successful export.
  // When the service is not wired, the raw path is returned so nothing regresses.
  function registerExportResult(event, filePath, kind, source) {
    if (!filePath) return null
    const service = exportResultService()
    if (!service) return filePath
    const sender = event?.sender
    const ownerId = sender && Number.isInteger(Number(sender.id)) ? `web-contents:${Number(sender.id)}` : null
    return service.register({ filePath, kind, source, ownerId }) || filePath
  }

  function ownsWindow(win) {
    return recognitionWindows.has(win)
  }

  // Shared sender check for every result-window channel: the window must be one
  // this domain created. The IPC layer already restricts the page; this also
  // catches a destroyed/stale window and keeps the handlers uniform.
  function requireOwnedWindow(event) {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || !recognitionWindows.has(win)) throw new Error(t('recognition.error.invalid-window'))
    return win
  }

  function settingsSnapshot() {
    try {
      return (typeof getSettings === 'function' && getSettings()) || {}
    } catch {
      return {}
    }
  }

  // Recognition exports land where screenshots go (remembered directory first),
  // so "Export Excel/PDF" does not reopen in an unrelated folder.
  function defaultExportDirectory() {
    try {
      return resolveSaveDirectory(settingsSnapshot())
    } catch {
      return ''
    }
  }

  // Same naming source as the screenshot/PDF paths, so a template configured for
  // captures also labels a recognition export (`Highlighter_....xlsx`).
  function exportName(extension) {
    const template = settingsSnapshot()?.screenshot?.nameTemplate
    return makeCaptureName(CAPTURE_PREFIX, extension, { template })
  }

  async function pickSavePath(win, { title, defaultName, filters }) {
    const dialog = resolveDialog(deps)
    if (!dialog) throw new Error(t('recognition.error.save-unavailable'))
    const directory = defaultExportDirectory()
    const options = {
      title,
      defaultPath: directory ? path.join(directory, defaultName) : defaultName,
      filters
    }
    // The result window is the dialog's parent so the sheet is modal to it; a
    // destroyed window would make showSaveDialog(parent, …) throw.
    const usableParent = win && !(typeof win.isDestroyed === 'function' && win.isDestroyed())
    const result = usableParent
      ? await dialog.showSaveDialog(win, options)
      : await dialog.showSaveDialog(options)
    if (!result || result.canceled || !result.filePath) return null
    return result.filePath
  }

  function documentRegionsFrom(dataUrl, options = {}) {
    const regions = []
    const source = Array.isArray(options.regions) ? options.regions : []
    for (const item of source) {
      if (regions.length >= documentRecognition.LIMITS.maxSelections) break
      const image = typeof item === 'string' ? item : (item && typeof item === 'object' ? (item.dataUrl ?? item.imageBuffer) : null)
      if (typeof image !== 'string' || !image) continue
      regions.push({
        id: normalizeDocumentRequestId(item && item.id) || 'region-' + (regions.length + 1),
        dataUrl: image,
        width: Math.round(Number(item && item.width)) || 0,
        height: Math.round(Number(item && item.height)) || 0,
        label: typeof (item && item.label) === 'string' ? item.label.slice(0, 80) : ''
      })
    }
    if (!regions.length && typeof dataUrl === 'string' && dataUrl) {
      regions.push({
        id: 'region-1',
        dataUrl,
        width: Math.round(Number(options.width)) || 0,
        height: Math.round(Number(options.height)) || 0,
        label: ''
      })
    }
    return regions
  }

  function createRecognitionWindow(type, dataUrl, options = {}) {
    if (!['table', 'qr', 'document'].includes(type)) throw new Error('不支持的识别类型')
    const isTable = type === 'table'
    const isDocument = type === 'document'
    const regions = isDocument ? documentRegionsFrom(dataUrl, options) : []
    if (isDocument && !regions.length) throw new Error('Document recognition requires a selection image')
    if (!isDocument && !dataUrl) throw new Error('识别图片数据为空')
    // Table/QR results are produced before the native window opens, so the
    // native side only has to render. Document mode stays on the WebView path
    // until its revision/session UI is ported.
    if (!isDocument && openNativeRecognition && typeof canOpenNativeRecognition === 'function' && canOpenNativeRecognition()) {
      void prepareNativeRecognition(type, dataUrl, options)
        .then((payload) => openNativeRecognition(payload))
        .catch((error) => {
          log('Native recognition window failed:', error?.message || String(error))
        })
      return null
    }
    if (isDocument && openNativeDocument && typeof canOpenNativeDocument === 'function' && canOpenNativeDocument()) {
      void prepareNativeDocument(regions, options)
        .then((payload) => openNativeDocument(payload))
        .catch((error) => {
          log('Native document window failed:', error?.message || String(error))
        })
      return null
    }
    const settings = getSettings()
    const pagePath = path.join(rootDirectory, 'recognition', 'recognition.html')
    const win = createLocalWindow(pagePath, {
      width: isDocument ? 1120 : (isTable ? 820 : 640),
      height: isDocument ? 760 : (isTable ? 620 : 420),
      minWidth: isDocument ? 440 : (isTable ? 600 : 480),
      minHeight: isDocument ? 560 : (isTable ? 440 : 320),
      frame: false,
      show: false,
      // Painted before the first frame: the shared --bg token, so the window does
      // not flash white and the rounded top bar cannot show a stale colour.
      backgroundColor: windowBackdropColor(settings),
      title: isDocument ? t('recognition.document.window-title') : (isTable ? 'Highlighter 表格识别' : 'Highlighter 二维码识别'),
      webPreferences: {
        preload: path.join(rootDirectory, 'preload-recognition.js')
      }
    })
    trackWindowBackdrop(win)
    recognitionWindows.add(win)
    win._recognitionDocumentRequests = new Set()
    if (isDocument) win._recognitionDocumentSettings = settings
    const vision = isDocument ? resolveVisionAiProvider(settings) : null
    win._recognitionInit = isDocument
      ? {
          type: 'document',
          regions,
          provider: vision ? { name: vision.name || vision.id || '', model: vision.model } : null,
          scaleFactor: Number(options.scaleFactor) || 1,
          mainColor: settings.mainColor || '#e5a44c',
          theme: settings.theme
        }
      : {
          type,
          dataUrl,
          scaleFactor: Number(options.scaleFactor) || 1,
          mainColor: settings.mainColor || '#e5a44c',
          // The renderer toggles body.dark on this; without it an explicit light/dark
          // setting was ignored and the result page followed the OS instead.
          theme: settings.theme
        }
    win.loadFile(pagePath)
    win.on('closed', () => {
      recognitionWindows.delete(win)
      for (const tracked of documentSessions.values()) {
        if (tracked.win === win) tracked.controller.abort()
      }
      const requests = win._recognitionDocumentRequests || new Set()
      for (const requestId of requests) {
        try {
          if (documentRecognizer) documentRecognizer.dispose({ requestId })
        } catch {
          // The window is closing; a cleanup failure must not break the close path.
        }
      }
      win._recognitionDocumentRequests = null
    })
    return win
  }

  function imagePayloadBase64(dataUrl) {
    const value = String(dataUrl || '')
    const comma = value.indexOf(',')
    return comma >= 0 ? value.slice(comma + 1) : value
  }

  function decodeQrDataUrl(dataUrl) {
    const jsQR = require('jsqr')
    const electron = require('electron')
    const image = electron.nativeImage.createFromDataURL(dataUrl)
    if (!image || image.isEmpty()) return ''
    const size = image.getSize()
    if (!size.width || !size.height) return ''
    const bgra = image.toBitmap()
    const rgba = Buffer.alloc(bgra.length)
    for (let index = 0; index + 3 < bgra.length; index += 4) {
      rgba[index] = bgra[index + 2]
      rgba[index + 1] = bgra[index + 1]
      rgba[index + 2] = bgra[index]
      rgba[index + 3] = bgra[index + 3]
    }
    const decoded = jsQR(new Uint8ClampedArray(rgba), size.width, size.height)
    return decoded && typeof decoded.data === 'string' ? decoded.data : ''
  }

  async function prepareNativeRecognition(type, dataUrl, options) {
    const payload = {
      type,
      imagePngBase64: imagePayloadBase64(dataUrl),
      scaleFactor: Number(options?.scaleFactor) || 1
    }
    try {
      const settings = getSettings()
      if (type === 'table') {
        const ocrResult = await recognizeWithPerformance(dataUrlToBuffer(dataUrl), {
          scaleFactor: options?.scaleFactor,
          detectAngle: settings.ocr.detectAngle,
          minConfidence: settings.ocr.minConfidence
        }, 'table')
        const table = buildTableFromOcr(ocrResult, { minConfidence: settings.ocr.minConfidence })
        if (!table) throw new Error(t('recognition.error.no-table'))
        payload.table = {
          rows: table.rows,
          rowCount: table.rowCount,
          columnCount: table.columnCount
        }
      } else if (type === 'qr') {
        const text = decodeQrDataUrl(dataUrl)
        if (!text) throw new Error(t('recognition.error.qr-not-found'))
        payload.qr = { text }
      }
    } catch (error) {
      payload.error = error?.message || String(error)
    }
    return payload
  }

  async function prepareNativeDocument(regions, options) {
    const recognizer = requireDocumentRecognizer()
    const settings = getSettings()
    const requestId = require('node:crypto').randomUUID()
    const payload = {
      requestId,
      imageBase64: imagePayloadBase64(regions[0]?.dataUrl),
      pageWidth: Math.round(Number(regions[0]?.page?.width) || regions[0]?.width || 0),
      pageHeight: Math.round(Number(regions[0]?.page?.height) || regions[0]?.height || 0),
      regions: regions.map((region) => ({
        id: region.id,
        width: Math.round(Number(region.page?.width) || region.width || 0),
        height: Math.round(Number(region.page?.height) || region.height || 0)
      })),
      blocks: [],
      figures: [],
      warnings: [],
      markdown: '',
      error: null
    }
    try {
      const answer = await recognizer.run({
        requestId,
        regions,
        settings,
        signal: new AbortController().signal,
        local: options?.local === true
      })
      if (!answer || answer.ok !== true || !answer.result) {
        payload.error = answer?.code || 'document-recognition-failed'
        return payload
      }
      const result = answer.result
      payload.regions = result.regions.map((region) => ({
        id: region.id,
        width: Math.round(Number(region.page?.width) || region.width || 0),
        height: Math.round(Number(region.page?.height) || region.height || 0)
      }))
      payload.blocks = result.blocks
      payload.figures = result.figures.map((figure) => ({
        ...figure,
        imageDataUrl: figure.imageDataUrl || ''
      }))
      payload.warnings = result.warnings
      payload.markdown = documentRecognition.composeMarkdown(result.blocks)
      if (result.regions[0]?.page) {
        payload.pageWidth = result.regions[0].page.width
        payload.pageHeight = result.regions[0].page.height
      }
    } catch (error) {
      payload.error = error?.message || String(error)
    }
    return payload
  }

  function createRecognitionController() {
    function documentRequestId(payload, win, claim = false) {
      const value = normalizeDocumentRequestId(payload && payload.requestId)
      const owners = win?._recognitionDocumentRequests
      if (!value || !owners || !hasDocumentInit(win) || (!claim && !owners.has(value))) {
        throw new Error(t('recognition.document.error.invalid-request'))
      }
      if (claim) {
        for (const candidate of recognitionWindows) {
          if (candidate !== win && candidate._recognitionDocumentRequests?.has(value)) {
            throw new Error(t('recognition.document.error.invalid-request'))
          }
        }
        if (owners.size && !owners.has(value)) throw new Error(t('recognition.document.error.invalid-request'))
        owners.add(value)
      }
      return value
    }

    function documentString(value, maximum = 64) {
      return typeof value === 'string' ? value.slice(0, maximum) : ''
    }

    async function withDocumentAbort(win, requestId, invoke) {
      const controller = new AbortController()
      const previous = documentSessions.get(requestId)
      if (previous) throw new Error(t('recognition.document.error.invalid-request'))
      documentSessions.set(requestId, { controller, win })
      try {
        return await invoke(controller.signal)
      } finally {
        const tracked = documentSessions.get(requestId)
        if (tracked && tracked.controller === controller) documentSessions.delete(requestId)
      }
    }

    function hasDocumentInit(win) {
      return !!(win && win._recognitionInit && win._recognitionInit.type === 'document')
    }

    return {
      recognitionReady: (event) => {
        const win = BrowserWindow.fromWebContents(event.sender)
        if (!win || !recognitionWindows.has(win) || !win._recognitionInit) return
        event.sender.send('recognition:init', win._recognitionInit)
        win.show()
        win.focus()
      },
      recognitionTable: async (event, payload) => {
        const win = BrowserWindow.fromWebContents(event.sender)
        if (!win || !recognitionWindows.has(win)) throw new Error('无效的表格识别窗口')
        if (!getSettings().plugins.ocr) throw new Error('请先在插件页面启用文本识别')
        const dataUrl = payload?.dataUrl
        if (!dataUrl) throw new Error('表格图片数据为空')
        const settings = getSettings()
        const ocrResult = await recognizeWithPerformance(dataUrlToBuffer(dataUrl), {
          scaleFactor: payload?.scaleFactor,
          detectAngle: settings.ocr.detectAngle,
          minConfidence: settings.ocr.minConfidence
        }, 'table')
        const table = buildTableFromOcr(ocrResult, { minConfidence: settings.ocr.minConfidence })
        if (!table) throw new Error('未识别到稳定的表格结构，请扩大选区并确保至少包含两行两列')
        return table
      },
      // ---- Document recognition (plan §3.7-§3.8, spec §3) ------------------------------
      // The renderer describes WHAT to do; the recognizer (attached above) owns the vision
      // request, the crops and the files. Every payload is bounded here and validated again
      // by the recognizer, so a renderer bug cannot turn into an unbounded write.
      recognitionDocumentRun: async (event, payload = {}) => {
        const win = requireOwnedWindow(event)
        if (!hasDocumentInit(win)) throw new Error(t('recognition.document.error.invalid-request'))
        const recognizer = requireDocumentRecognizer()
        const local = payload.local === true
        const settings = win._recognitionDocumentSettings
        if (!local && !resolveVisionAiProvider(settings)) throw new Error(t('recognition.document.error.no-provider'))
        const requestId = documentRequestId(payload, win, true)
        return withDocumentAbort(win, requestId, async (signal) => {
          const regions = await prepareDocumentRegions(win._recognitionInit.regions, payload.regions, dataUrlToBuffer)
          if (!regions) throw new Error(t('recognition.document.error.invalid-request'))
          signal.throwIfAborted()
          const readLocalText = local && settings.plugins?.ocr ? async (bytes) => {
            const result = await recognizeWithPerformance(bytes, {
              detectAngle: settings.ocr?.detectAngle, minConfidence: settings.ocr?.minConfidence
            }, 'document-local')
            return result?.text || ''
          } : undefined
          const result = await recognizer.run({ requestId, regions, settings, signal, local, readLocalText })
          return { ...result, previewRegions: regions }
        })
      },
      recognitionDocumentRetry: async (event, payload = {}) => {
        const win = requireOwnedWindow(event)
        const recognizer = requireDocumentRecognizer()
        const requestId = documentRequestId(payload, win)
        const regionId = documentString(payload.regionId)
        if (!regionId) throw new Error(t('recognition.document.error.invalid-request'))
        return withDocumentAbort(win, requestId, (signal) => recognizer.retryRegion({
          requestId,
          regionId,
          settings: win._recognitionDocumentSettings,
          signal
        }))
      },
      recognitionDocumentFigureFrame: (event, payload = {}) => {
        const win = requireOwnedWindow(event)
        return requireDocumentRecognizer().setFigureFrame({
          requestId: documentRequestId(payload, win),
          figureId: documentString(payload.figureId),
          blockId: documentString(payload.blockId),
          box: payload.box
        })
      },
      recognitionDocumentInsertFigure: (event, payload = {}) => {
        const win = requireOwnedWindow(event)
        return requireDocumentRecognizer().insertFigure({
          requestId: documentRequestId(payload, win),
          regionId: documentString(payload.regionId),
          afterBlockId: documentString(payload.afterBlockId),
          box: payload.box
        })
      },
      recognitionDocumentReplaceFigure: (event, payload = {}) => {
        const win = requireOwnedWindow(event)
        return requireDocumentRecognizer().replaceBlockWithFigure({
          requestId: documentRequestId(payload, win),
          blockId: documentString(payload.blockId),
          box: payload.box
        })
      },
      recognitionDocumentFormula: (event, payload = {}) => {
        const win = requireOwnedWindow(event)
        return requireDocumentRecognizer().updateFormula({
          requestId: documentRequestId(payload, win),
          blockId: documentString(payload.blockId),
          latex: typeof payload.latex === 'string' ? payload.latex.slice(0, documentRecognition.LIMITS.maxLatexLength) : ''
        })
      },
      recognitionDocumentBlock: (event, payload = {}) => {
        const win = requireOwnedWindow(event)
        const patch = payload.patch && typeof payload.patch === 'object' ? payload.patch : {}
        return requireDocumentRecognizer().updateBlock({
          requestId: documentRequestId(payload, win),
          blockId: documentString(payload.blockId),
          patch: {
            ...(typeof patch.type === 'string' ? { type: patch.type.slice(0, 32) } : {}),
            ...(typeof patch.text === 'string' ? { text: patch.text.slice(0, 20000) } : {}),
            ...(patch.level !== undefined ? { level: Number(patch.level) } : {}),
            ...(typeof patch.display === 'string' ? { display: patch.display.slice(0, 16) } : {})
          }
        })
      },
      recognitionDocumentMoveBlock: (event, payload = {}) => {
        const win = requireOwnedWindow(event)
        return requireDocumentRecognizer().moveBlock({
          requestId: documentRequestId(payload, win),
          blockId: documentString(payload.blockId),
          targetIndex: Number(payload.targetIndex)
        })
      },
      recognitionDocumentCancel: (event, payload = {}) => {
        const win = requireOwnedWindow(event)
        const requestId = documentRequestId(payload, win)
        const tracked = documentSessions.get(requestId)
        if (tracked) tracked.controller.abort()
        return requireDocumentRecognizer().cancel({ requestId })
      },
      recognitionDocumentExport: async (event, payload = {}) => {
        const win = requireOwnedWindow(event)
        const recognizer = requireDocumentRecognizer()
        const requestId = documentRequestId(payload, win)
        const filePath = await pickSavePath(win, {
          title: t('recognition.document.dialog.export-title'),
          defaultName: exportName('md'),
          filters: [{ name: t('recognition.document.dialog.markdown-filter'), extensions: ['md'] }]
        })
        if (!filePath) return null
        const exported = await recognizer.exportMarkdown({ requestId, filePath })
        if (!exported || exported.ok !== true) return exported
        return { ...exported, receipt: registerExportResult(event, exported.filePath, 'markdown', 'recognition-document') }
      },
      recognitionDocumentCopyFigure: (event, payload = {}) => {
        const win = requireOwnedWindow(event)
        const figure = requireDocumentRecognizer().figurePng({
          requestId: documentRequestId(payload, win),
          figureId: documentString(payload.figureId)
        })
        if (!figure.ok) return false
        const nativeImage = resolveNativeImage(deps)
        if (!nativeImage) return false
        clipboard.writeImage(nativeImage.createFromBuffer(figure.buffer))
        return true
      },
      recognitionDocumentSaveFigure: async (event, payload = {}) => {
        const win = requireOwnedWindow(event)
        const figure = requireDocumentRecognizer().figurePng({
          requestId: documentRequestId(payload, win),
          figureId: documentString(payload.figureId)
        })
        if (!figure.ok) return null
        const filePath = await pickSavePath(win, {
          title: t('recognition.document.dialog.save-figure-title'),
          defaultName: figure.fileName || 'figure.png',
          filters: [{ name: t('recognition.document.dialog.png-filter'), extensions: ['png'] }]
        })
        if (!filePath) return null
        await resolveFileSystem(deps).promises.writeFile(filePath, figure.buffer)
        return registerExportResult(event, filePath, 'png', 'recognition-document')
      },
      recognitionCopy: (event, value) => {
        requireOwnedWindow(event)
        clipboard.writeText(String(value || ''))
        return true
      },
      // Table recognition → real .xlsx (analysis plan §6.2①). The renderer sends
      // back the rows it is displaying, so the exported workbook is exactly the
      // table on screen; the table model comes from buildTableFromOcr
      // ({ rows, rowCount, columnCount }), and `merges` stays optional.
      recognitionExportExcel: async (event, payload = {}) => {
        const win = requireOwnedWindow(event)
        const rows = payload?.rows
        if (!Array.isArray(rows) || !rows.length) throw new Error(t('recognition.error.empty-table'))
        const buffer = buildXlsxBuffer(rows, {
          merges: Array.isArray(payload?.merges) ? payload.merges : undefined,
          sheetName: typeof payload?.sheetName === 'string' ? payload.sheetName : undefined
        })
        const filePath = await pickSavePath(win, {
          title: t('recognition.dialog.export-excel-title'),
          defaultName: exportName('xlsx'),
          filters: [{ name: t('recognition.dialog.excel-filter'), extensions: ['xlsx'] }]
        })
        if (!filePath) return null
        await resolveFileSystem(deps).promises.writeFile(filePath, buffer)
        // Feature A (plan §4.1/§4.2, task A2): hand the written file to the result registry so the
        // result window can show the open / address / open-folder bar. Only `resultId` travels back
        // to the renderer; the path stays here. A cancelled dialog returns early above and
        // registers nothing, so a cancel never produces a bar.
        return registerExportResult(event, filePath, 'xlsx', 'recognition-excel')
      },
      // Result window → PDF (analysis plan §0.3 #4 / §12.1). printToPDF on the
      // already-rendered window, then the shared save-dialog/write helper; the
      // recognition.css print rules hide the action bar so the PDF is content only.
      // Both helpers default to the real Electron dialog/fs, so production needs
      // no extra wiring; `deps.dialog`/`deps.fs`/`deps.printToPdf` are test seams.
      recognitionExportPdf: async (event, payload = {}) => {
        const win = requireOwnedWindow(event)
        const contentSize = typeof win.getContentSize === 'function' ? win.getContentSize() : null
        const pxW = Number(payload?.pxW) || (Array.isArray(contentSize) ? contentSize[0] : 0)
        const pxH = Number(payload?.pxH) || (Array.isArray(contentSize) ? contentSize[1] : 0)
        const pdfBuffer = await exportWindowToPdf(win, {
          pxW,
          pxH,
          ...(typeof deps.printToPdf === 'function' ? { printToPdf: deps.printToPdf } : {})
        })
        if (typeof deps.savePdfBuffer === 'function') {
          const injectedPath = await deps.savePdfBuffer(pdfBuffer, {
            parentWindow: win,
            directory: defaultExportDirectory(),
            title: t('recognition.dialog.export-pdf-title')
          })
          return registerExportResult(event, injectedPath, 'pdf', 'recognition-pdf')
        }
        const dialog = resolveDialog(deps)
        const filePath = await savePdfBuffer(pdfBuffer, {
          parentWindow: win,
          ...(dialog ? { dialog } : {}),
          fs: resolveFileSystem(deps),
          directory: defaultExportDirectory(),
          // §17.5/§12.1: the PDF default name follows the same template source as
          // screenshot saving (empty template = the legacy timestamp format).
          makeName: (prefix, ext) => exportName(ext),
          title: t('recognition.dialog.export-pdf-title')
        })
        return registerExportResult(event, filePath, 'pdf', 'recognition-pdf')
      },
      recognitionClose: (event) => {
        const win = BrowserWindow.fromWebContents(event.sender)
        if (win && recognitionWindows.has(win) && !win.isDestroyed()) win.close()
      }
    }
  }

  return {
    ownsWindow,
    createRecognitionWindow,
    createRecognitionController,
    attachDocumentRecognizer
  }
}

module.exports = {
  createRecognitionDomain
}
