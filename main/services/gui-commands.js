'use strict'

// Command table exposed to the Rust GUI over the local bridge.
//
// This module is deliberately transport-free: gui-bridge.js owns HTTP/auth and
// this file only maps a method name to the same services the WebView IPC layer
// uses. Keeping it separate is what lets `node --test` drive every command with
// fake collaborators and no Electron process.

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { t } = require('./i18n-bootstrap')
const {
  CAPTURE_TOOLBAR_TOOLS,
  CAPTURE_TOOLBAR_ACTIONS,
  CAPTURE_TOOLBAR_WIDTHS,
  CAPTURE_CANVAS_ACTIONS,
  clampCaptureCanvasSelection,
  normalizeCaptureCanvasAnnotation
} = require('../domains/capture')

function commandError(code, message) {
  const error = new Error(message || code)
  error.code = code
  return error
}

function plainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw commandError('INVALID_ARGUMENT', 'expected an object')
  return value
}

function optionalObject(value) {
  if (value === undefined || value === null) return {}
  return plainObject(value)
}

function text(value, name, maxLength = 4096) {
  if (typeof value !== 'string' || value.length > maxLength) throw commandError('INVALID_ARGUMENT', `${name} must be a string up to ${maxLength} characters`)
  return value
}

function id(value, name = 'id', maxLength = 128) {
  const result = text(value, name, maxLength).trim()
  if (!result) throw commandError('INVALID_ARGUMENT', `${name} is required`)
  return result
}

function stringList(value, name, maxItems = 1000, maxLength = 1024) {
  if (!Array.isArray(value) || value.length > maxItems) throw commandError('INVALID_ARGUMENT', `${name} must be an array up to ${maxItems} items`)
  return value.map((item) => text(item, name, maxLength))
}

function optionalBoolean(value, name) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw commandError('INVALID_ARGUMENT', `${name} must be a boolean`)
  return value
}

function integer(value, name, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

function nonNegativeInteger(value, name) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') {
    throw commandError('INVALID_ARGUMENT', `${name} must be a non-negative integer`)
  }
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) throw commandError('INVALID_ARGUMENT', `${name} must be a non-negative integer`)
  return Math.trunc(number)
}

const LONG_CAPTURE_CONTROLLER_ACTIONS = new Set([
  'close', 'toggle', 'set-axis', 'adjust-selection', 'trim', 'pin', 'save', 'fast-save', 'copy'
])

function longCaptureControllerAction(params) {
  const payload = optionalObject(params)
  const action = text(payload.action, 'action', 40)
  if (!LONG_CAPTURE_CONTROLLER_ACTIONS.has(action)) throw commandError('INVALID_ARGUMENT', 'unknown long-capture controller action')
  if (action === 'set-axis') {
    if (payload.axis !== 'vertical' && payload.axis !== 'horizontal') throw commandError('INVALID_ARGUMENT', 'axis must be vertical or horizontal')
    return { action, axis: payload.axis }
  }
  if (action === 'trim') {
    return { action, start: nonNegativeInteger(payload.start, 'start'), end: nonNegativeInteger(payload.end, 'end') }
  }
  return { action }
}

function statSignature(filePath) {
  try {
    const stat = fs.statSync(filePath)
    return `${stat.size}:${Math.round(stat.mtimeMs)}`
  } catch (_error) {
    return '-'
  }
}

function createGuiCommands({
  app,
  getPaths,
  getSettings,
  settingsService,
  settingsEffects,
  preparePatch = null,
  assertWritable = () => {},
  historyService,
  historyPdfExport = null,
  usageFeature = null,
  clipboardDomain = null,
  windowActions,
  dataRootController,
  resolveUpdateService,
  getInstallType,
  aiClient,
  resolveAiAssignment,
  deviceBattery = null,
  recordController = null,
  searchController = null,
  ocrController = null,
  functionRouter,
  clipboard,
  nativeImage,
  shell,
  dialog = null,
  documentService = null,
  selectionDomain = null,
  getNativeActionSession = null,
  getParagraphNativeSession = null,
  getNativePinSession = null,
  getLongCaptureDomain = null,
  getCaptureDomain = null,
  log = () => {},
  getGuiHost = () => null
} = {}) {
  if (!settingsService) throw new TypeError('GUI commands require settingsService')
  if (!historyService) throw new TypeError('GUI commands require historyService')
  if (!windowActions) throw new TypeError('GUI commands require windowActions')
  if (!functionRouter) throw new TypeError('GUI commands require functionRouter')

  function dataRootPaths() {
    try {
      return getPaths() || null
    } catch (_error) {
      return null
    }
  }

  function settingsPayload(settings) {
    return settingsService.getPublicSettings(settings)
  }

  function historyExportIds(value) {
    const ids = stringList(value, 'ids', 500)
    if (!ids.length) throw commandError('INVALID_ARGUMENT', 'ids is required')
    return ids
  }

  function historyItemOrThrow(itemId) {
    const item = historyService.getItem(id(itemId))
    if (!item) throw commandError('HISTORY_NOT_FOUND', 'history item not found')
    return item
  }

  function copyHistoryItem(item) {
    if (!item.filePath || !fs.existsSync(item.filePath)) return false
    const width = Number(item.width) || 0
    const height = Number(item.height) || 0
    if (Math.max(width, height) > 65535 || width * height > 80000000) return false
    const image = nativeImage.createFromPath(item.filePath)
    if (image.isEmpty()) return false
    clipboard.writeImage(image)
    return true
  }

  function copyHistoryPath(item) {
    if (!item.filePath || !fs.existsSync(item.filePath)) return false
    clipboard.writeText(path.resolve(item.filePath))
    return true
  }

  function resolveShell() {
    if (shell) return shell
    try {
      return require('electron').shell
    } catch (_error) {
      return null
    }
  }

  function resolveDialog() {
    if (dialog && typeof dialog.showSaveDialog === 'function') return dialog
    try {
      return require('electron').dialog
    } catch (_error) {
      return null
    }
  }

  function documentsDirectory() {
    try {
      return app.getPath('documents')
    } catch (_error) {
      return app.getPath('userData')
    }
  }

  let imageSplitService = null
  function splitService() {
    if (!imageSplitService) {
      const { createImageSplitService } = require('./image-split-service')
      imageSplitService = createImageSplitService({
        sharp: (...args) => require('sharp')(...args),
        fs,
        path
      })
    }
    return imageSplitService
  }

  function historyFolder() {
    const paths = dataRootPaths()
    return paths?.history || path.join(app.getPath('userData'), 'history')
  }

  function clipboardOperationId(value) {
    if (typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) return value
    return crypto.randomUUID()
  }

  function requireClipboard() {
    if (!clipboardDomain || !clipboardDomain.service) throw commandError('CLIPBOARD_UNAVAILABLE', 'clipboard service is unavailable')
    return clipboardDomain
  }

  function clipboardFilter(params) {
    const search = params.search === undefined ? '' : text(params.search, 'search', 200)
    const kind = params.kind === undefined ? '' : text(params.kind, 'kind', 16)
    if (!['', 'text', 'url', 'image', 'files'].includes(kind)) throw commandError('INVALID_ARGUMENT', 'invalid clipboard kind')
    const pinnedOnly = optionalBoolean(params.pinnedOnly, 'pinnedOnly') === true
    const limit = integer(params.limit, 'limit', 1, 100, 40)
    return { search, kind, pinnedOnly, limit, ...(params.cursor ? { cursor: params.cursor } : {}) }
  }

  async function refreshClipboardStatus() {
    const domain = requireClipboard()
    try {
      await domain.service.refresh()
    } catch (error) {
      log('gui bridge: clipboard refresh failed:', error?.message || String(error))
    }
    return domain.statusSnapshot()
  }

  function requireUsage() {
    if (!usageFeature) throw commandError('USAGE_UNAVAILABLE', 'usage feature is unavailable')
    return usageFeature
  }

  function requireUpdate() {
    if (typeof resolveUpdateService !== 'function') throw commandError('UPDATE_UNAVAILABLE', 'updater is unavailable')
    return resolveUpdateService()
  }

  function requireRecord() {
    if (!recordController) throw commandError('RECORD_UNAVAILABLE', 'recording workbench is unavailable')
    return recordController
  }

  async function invokeRecord(method, params) {
    const controller = requireRecord()
    if (typeof controller[method] !== 'function') throw commandError('RECORD_UNAVAILABLE', `recording controller has no ${method}`)
    return controller[method](null, params)
  }

  const handlers = {
    'ping': () => ({
      protocol: 1,
      pid: process.pid,
      appVersion: app.getVersion(),
      startedAt: new Date().toISOString()
    }),

    'settings.get': () => settingsPayload(),
    'settings.update': (params) => {
      const patch = plainObject(params.patch)
      assertWritable()
      const undo = typeof preparePatch === 'function' ? preparePatch(patch) : null
      let result
      try {
        result = settingsService.updateSettings(patch)
      } catch (error) {
        try { undo?.() } catch (_error) {}
        throw error
      }
      settingsEffects?.applyUpdate?.(result.patch, result.settings)
      return settingsPayload(result.settings)
    },
    'settings.reset': () => {
      assertWritable()
      const settings = settingsService.resetSettings()
      settingsEffects?.applyReset?.(settings)
      return settingsPayload(settings)
    },
    'models.test': async (params) => {
      const provider = plainObject(params.provider)
      if (!aiClient) throw commandError('AI_UNAVAILABLE', 'AI client is unavailable')
      const prepared = settingsService.prepareProviderConnection(provider)
      if (params.fetchModels === true) return aiClient.discoverProviderModels(prepared)
      return aiClient.testProviderConnection(prepared)
    },
    'ai.complete': async (params) => {
      if (!aiClient) throw commandError('AI_UNAVAILABLE', 'AI client is unavailable')
      if (!Array.isArray(params.messages) || !params.messages.length) throw commandError('INVALID_ARGUMENT', 'messages are required')
      if (params.messages.length > 64) throw commandError('INVALID_ARGUMENT', 'too many messages')
      const messages = params.messages.map((message) => {
        const value = plainObject(message)
        const role = text(value.role, 'role', 16)
        if (!['system', 'user', 'assistant'].includes(role)) throw commandError('INVALID_ARGUMENT', 'invalid message role')
        return { role, content: text(value.content, 'content', 200000) }
      })
      const settings = getSettings()
      const options = {
        maxTokens: settings.ai.maxTokens,
        temperature: settings.ai.temperature,
        ...(plainObject(params.options) || {})
      }
      return aiClient.completeChat(resolveAiAssignment(settings, 'chat'), messages, options)
    },
    'ai.translate': async (params) => {
      if (!aiClient) throw commandError('AI_UNAVAILABLE', 'AI client is unavailable')
      const source = text(params.text, 'text', 200000)
      if (!source.trim()) return ''
      const settings = getSettings()
      return aiClient.translateText(
        resolveAiAssignment(settings, 'translation'),
        source,
        params.sourceLanguage === undefined ? 'auto' : text(params.sourceLanguage, 'sourceLanguage', 32),
        params.targetLanguage === undefined ? settings.ai.targetLanguage : text(params.targetLanguage, 'targetLanguage', 32)
      )
    },

    'history.list': (params) => historyService.list(optionalObject(params.filter)),
    'history.sources': () => historyService.listSources(),
    'history.stats': (params) => historyService.stats({ cached: optionalBoolean(params.cached, 'cached') === true }),
    'history.delete': (params) => historyService.delete(id(params.id)),
    'history.delete-many': (params) => {
      const ids = stringList(params.ids, 'ids', 500)
      if (!ids.length) throw commandError('INVALID_ARGUMENT', 'ids is required')
      return historyService.deleteMany(ids)
    },
    'history.clear': () => historyService.clear(),
    'history.cleanup': () => historyService.cleanup(),
    'history.export': async (params) => {
      const ids = historyExportIds(params.ids)
      const directory = await windowActions.pickDirectory({ title: '选择截图导出目录' })
      if (!directory) return { canceled: true }
      return historyService.exportMany(ids, directory)
    },
    'history.copy': (params) => copyHistoryItem(historyItemOrThrow(params.id)),
    'history.copy-path': (params) => copyHistoryPath(historyItemOrThrow(params.id)),
    'history.reveal': async (params) => {
      const item = historyItemOrThrow(params.id)
      if (!item.filePath || !fs.existsSync(item.filePath)) throw commandError('HISTORY_NOT_FOUND', 'history file is missing')
      const activeShell = resolveShell()
      if (!activeShell || typeof activeShell.showItemInFolder !== 'function') throw commandError('OPEN_FAILED', 'reveal is unavailable')
      activeShell.showItemInFolder(path.resolve(item.filePath))
      return { ok: true }
    },
    'history.export-pdf': async (params) => {
      if (typeof historyPdfExport !== 'function') throw commandError('PDF_UNAVAILABLE', 'PDF export is unavailable')
      const ids = historyExportIds(params.ids)
      return historyPdfExport(null, ids)
    },
    'history.open-folder': async () => {
      const directory = historyFolder()
      fs.mkdirSync(directory, { recursive: true })
      const activeShell = resolveShell()
      if (!activeShell) throw commandError('OPEN_FAILED', 'shell is unavailable')
      const error = await activeShell.openPath(directory)
      if (error) throw commandError('OPEN_FAILED', error)
      return { ok: true, directory }
    },
    'history.tags': () => historyService.listTags(),
    'history.ocr-state': () => historyService.ocrState(),
    'history.index-ocr': (params) => {
      if (!params.all && !Array.isArray(params.ids)) throw commandError('INVALID_ARGUMENT', 'ids or all is required')
      return historyService.indexOcr({ ids: Array.isArray(params.ids) ? stringList(params.ids, 'ids', 500) : null, all: params.all === true })
    },

    'usage.status': () => requireUsage().getStatus(),
    'usage.refresh': (params) => requireUsage().refresh(optionalObject(params)),
    'usage.clear': () => requireUsage().clear(),
    'usage.export': (params) => requireUsage().handlers.export(optionalObject(params)),
    'usage.import': (params) => requireUsage().handlers.import(optionalObject(params)),

    'clipboard.status': () => refreshClipboardStatus(),
    'clipboard.list': async (params) => {
      const domain = requireClipboard()
      return domain.service.command('list', clipboardFilter(params))
    },
    'clipboard.detail': async (params) => {
      const domain = requireClipboard()
      return domain.service.command('detail', { id: id(params.id) })
    },
    'clipboard.thumbnail': async (params) => {
      const domain = requireClipboard()
      const result = await domain.service.command('thumbnail', { id: id(params.id) })
      if (result && result.bytes) {
        return {
          mime: result.value?.mime || 'image/png',
          data: result.bytes.toString('base64')
        }
      }
      return result
    },
    'clipboard.copy': async (params) => {
      const domain = requireClipboard()
      return domain.service.command('copy', { id: id(params.id), operationId: clipboardOperationId(params.operationId) })
    },
    'clipboard.paste': async (params) => {
      const domain = requireClipboard()
      return domain.service.command('paste.prepare', { id: id(params.id), operationId: clipboardOperationId(params.operationId) })
    },
    'clipboard.set-pinned': async (params) => {
      const domain = requireClipboard()
      if (typeof params.pinned !== 'boolean') throw commandError('INVALID_ARGUMENT', 'pinned must be a boolean')
      return domain.service.command('set-pinned', { id: id(params.id), pinned: params.pinned, operationId: clipboardOperationId(params.operationId) })
    },
    'clipboard.delete': async (params) => {
      const domain = requireClipboard()
      const ids = stringList(params.ids, 'ids', 100)
      if (!ids.length) throw commandError('INVALID_ARGUMENT', 'ids is required')
      return domain.service.command('delete', { ids, operationId: clipboardOperationId(params.operationId) })
    },
    'clipboard.set-paused': async (params) => {
      const domain = requireClipboard()
      if (typeof params.paused !== 'boolean') throw commandError('INVALID_ARGUMENT', 'paused must be a boolean')
      const result = settingsService.updateSettings({ clipboard: { paused: params.paused } })
      settingsEffects?.applyUpdate?.(result.patch, result.settings)
      await domain.applySettings()
      return domain.statusSnapshot()
    },
    'clipboard.clear': async (params) => {
      const domain = requireClipboard()
      if (typeof domain.bridgeClear !== 'function') throw commandError('CLIPBOARD_UNAVAILABLE', 'clipboard bridge clear is unavailable')
      const scope = params.scope === 'all' ? 'all' : 'ordinary'
      const result = await domain.bridgeClear(scope, clipboardOperationId(params.operationId))
      return { ...result, status: domain.statusSnapshot() }
    },
    'clipboard.copy-text': (params) => {
      const value = text(params.text, 'text', 1024 * 1024)
      if (!clipboard) throw commandError('CLIPBOARD_UNAVAILABLE', 'clipboard is unavailable')
      clipboard.writeText(value)
      return { ok: true }
    },
    'clipboard.open-panel': async () => {
      const host = getGuiHost()
      if (!host || typeof host.openWindow !== 'function') throw commandError('GUI_UNAVAILABLE', 'native GUI host is unavailable')
      return host.openWindow('clipboard')
    },
    'clipboard.close': () => {
      const host = getGuiHost()
      return host?.closeWindow ? host.closeWindow('clipboard') : { ok: true }
    },

    'app.info': () => ({
      version: app.getVersion(),
      platform: process.platform,
      installType: getInstallType(),
      dataDirectory: dataRootPaths()?.root || app.getPath('userData')
    }),
    'app.open-external': async (params) => {
      const url = text(params.url, 'url', 2048)
      return windowActions.openExternal(url)
    },
    'app.open-data-directory': () => windowActions.openDataDirectory(),
    'app.open-save-directory': () => windowActions.openSaveDirectory(),
    'app.choose-directory': () => windowActions.chooseDirectory(),
    'app.execute-function': async (params) => {
      const name = text(params.name, 'name', 80)
      if (!name) throw commandError('INVALID_ARGUMENT', 'name is required')
      return functionRouter.executeFunction(name, params.payload)
    },
    'app.open-log-directory': async () => {
      const directory = dataRootPaths()?.logs || path.join(app.getPath('userData'), 'logs')
      fs.mkdirSync(directory, { recursive: true })
      const activeShell = resolveShell()
      if (!activeShell) throw commandError('OPEN_FAILED', 'shell is unavailable')
      const error = await activeShell.openPath(directory)
      if (error) throw commandError('OPEN_FAILED', error)
      return { ok: true, directory }
    },
    'app.export-diagnostics': (params) => windowActions.exportDiagnostics?.(params) || { supported: false },

    'data-root.get': () => dataRootController.get(),
    'data-root.open': () => dataRootController.open(),
    'data-root.change': () => dataRootController.change(),
    'data-root.backup-create': (params) => dataRootController.backupCreate(optionalObject(params)),
    'data-root.backup-inspect': (params) => dataRootController.backupInspect(text(params.directory, 'directory', 4096)),
    'data-root.backup-restore': (params) => dataRootController.backupRestore(optionalObject(params)),
    'data-root.backup-delete': (params) => dataRootController.backupDelete(text(params.directory, 'directory', 4096)),

    'update.status': () => requireUpdate().getStatus(),
    'update.check': () => requireUpdate().check({ manual: true }),
    'update.download': () => requireUpdate().download(),
    'update.install': () => requireUpdate().install(),
    'update.open-download-page': () => requireUpdate().openDownloadPage(),

    'device-battery.snapshot': async () => {
      if (!deviceBattery) throw commandError('DEVICE_BATTERY_UNAVAILABLE', 'device battery service is unavailable')
      return deviceBattery.snapshot()
    },
    'device-battery.refresh': async () => {
      if (!deviceBattery) throw commandError('DEVICE_BATTERY_UNAVAILABLE', 'device battery service is unavailable')
      return deviceBattery.refresh()
    },
    'device-battery.set-active': (params) => {
      if (!deviceBattery) throw commandError('DEVICE_BATTERY_UNAVAILABLE', 'device battery service is unavailable')
      if (typeof deviceBattery.setNativeActive !== 'function') return { active: false }
      return deviceBattery.setNativeActive(params.active === true)
    },

    'search.status': async () => {
      if (!searchController) throw commandError('SEARCH_UNAVAILABLE', 'search service is unavailable')
      return searchController.getStatus()
    },
    'search.query': async (params) => {
      if (!searchController) throw commandError('SEARCH_UNAVAILABLE', 'search service is unavailable')
      return searchController.query(null, params)
    },
    'search.open-path': (params) => searchController.openPath(null, { path: text(params.path, 'path', 4096) }),
    'search.reveal-path': (params) => searchController.revealPath(null, { path: text(params.path, 'path', 4096) }),
    'search.copy-path': (params) => searchController.copyPath(null, { path: text(params.path, 'path', 4096) }),

    'ocr.status': () => {
      if (!ocrController || typeof ocrController.ocrStatus !== 'function') throw commandError('OCR_UNAVAILABLE', 'OCR service is unavailable')
      return ocrController.ocrStatus()
    },

    'recognition.save-markdown': async (params) => {
      const markdown = text(params.markdown, 'markdown', 2_000_000)
      if (!markdown.trim()) throw commandError('INVALID_ARGUMENT', 'markdown is empty')
      const activeDialog = resolveDialog()
      if (!activeDialog) throw commandError('DIALOG_UNAVAILABLE', 'save dialog is unavailable')
      const result = await activeDialog.showSaveDialog({
        title: t('recognition.document.action.export-markdown'),
        defaultPath: path.join(documentsDirectory(), 'Highlighter_export.md'),
        filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }]
      })
      if (!result || result.canceled || !result.filePath) return { canceled: true }
      fs.writeFileSync(result.filePath, markdown, 'utf8')
      return { ok: true, filePath: result.filePath }
    },

    'recognition.export-table': async (params) => {
      if (!Array.isArray(params.rows) || !params.rows.length) throw commandError('INVALID_ARGUMENT', 'rows are required')
      if (params.rows.length > 500) throw commandError('INVALID_ARGUMENT', 'too many rows')
      const rows = params.rows.map((row) => {
        if (!Array.isArray(row) || row.length > 100) throw commandError('INVALID_ARGUMENT', 'invalid table row')
        return row.map((cell) => text(String(cell ?? ''), 'cell', 10000))
      })
      const activeDialog = resolveDialog()
      if (!activeDialog) throw commandError('DIALOG_UNAVAILABLE', 'save dialog is unavailable')
      const result = await activeDialog.showSaveDialog({
        title: t('recognition.action.export-excel'),
        defaultPath: path.join(documentsDirectory(), 'Highlighter_table.xlsx'),
        filters: [{ name: 'Excel', extensions: ['xlsx'] }]
      })
      if (!result || result.canceled || !result.filePath) return { canceled: true }
      const { buildXlsxBuffer } = require('./table-workbook')
      fs.writeFileSync(result.filePath, buildXlsxBuffer(rows))
      return { ok: true, filePath: result.filePath }
    },

    'document.get': (params) => {
      if (!documentService) throw commandError('DOCUMENT_UNAVAILABLE', 'document recognition is unavailable')
      return documentService.getResult({ requestId: text(params.requestId, 'requestId', 96) })
    },

    'document.block': (params) => {
      if (!documentService) throw commandError('DOCUMENT_UNAVAILABLE', 'document recognition is unavailable')
      return documentService.updateBlock({
        requestId: text(params.requestId, 'requestId', 96),
        blockId: text(params.blockId, 'blockId', 96),
        patch: optionalObject(params.patch)
      })
    },

    'document.retry': (params) => {
      if (!documentService) throw commandError('DOCUMENT_UNAVAILABLE', 'document recognition is unavailable')
      return documentService.retryRegion({
        requestId: text(params.requestId, 'requestId', 96),
        regionId: text(params.regionId, 'regionId', 96),
        settings: getSettings()
      })
    },

    'document.move': (params) => {
      if (!documentService) throw commandError('DOCUMENT_UNAVAILABLE', 'document recognition is unavailable')
      return documentService.moveBlock({
        requestId: text(params.requestId, 'requestId', 96),
        blockId: text(params.blockId, 'blockId', 96),
        targetIndex: Math.max(0, Math.trunc(Number(params.targetIndex) || 0))
      })
    },

    'document.formula': (params) => {
      if (!documentService) throw commandError('DOCUMENT_UNAVAILABLE', 'document recognition is unavailable')
      return documentService.updateFormula({
        requestId: text(params.requestId, 'requestId', 96),
        blockId: text(params.blockId, 'blockId', 96),
        latex: text(params.latex, 'latex', 4000)
      })
    },

    'document.figure-frame': (params) => {
      if (!documentService) throw commandError('DOCUMENT_UNAVAILABLE', 'document recognition is unavailable')
      return documentService.setFigureFrame({
        requestId: text(params.requestId, 'requestId', 96),
        figureId: params.figureId === undefined ? '' : text(params.figureId, 'figureId', 96),
        blockId: params.blockId === undefined ? '' : text(params.blockId, 'blockId', 96),
        box: Array.isArray(params.box) ? params.box.slice(0, 4).map(Number) : null
      })
    },

    'document.export': async (params) => {
      if (!documentService) throw commandError('DOCUMENT_UNAVAILABLE', 'document recognition is unavailable')
      const activeDialog = resolveDialog()
      if (!activeDialog) throw commandError('DIALOG_UNAVAILABLE', 'save dialog is unavailable')
      const result = await activeDialog.showSaveDialog({
        title: t('recognition.document.action.export-markdown'),
        defaultPath: path.join(documentsDirectory(), 'Highlighter_document.md'),
        filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }]
      })
      if (!result || result.canceled || !result.filePath) return { canceled: true }
      return documentService.exportMarkdown({
        requestId: text(params.requestId, 'requestId', 96),
        filePath: result.filePath
      })
    },

    'document.cancel': (params) => {
      if (!documentService) throw commandError('DOCUMENT_UNAVAILABLE', 'document recognition is unavailable')
      return documentService.cancel({ requestId: text(params.requestId, 'requestId', 96) })
    },

    'document.figure-copy': (params) => {
      if (!documentService) throw commandError('DOCUMENT_UNAVAILABLE', 'document recognition is unavailable')
      const result = documentService.figurePng({
        requestId: text(params.requestId, 'requestId', 96),
        figureId: text(params.figureId, 'figureId', 96)
      })
      if (!result || result.ok !== true || !result.buffer) return { ok: false, code: result?.code || 'unknown-figure' }
      clipboard.writeImage(nativeImage.createFromBuffer(result.buffer))
      return { ok: true }
    },

    'document.figure-export': async (params) => {
      if (!documentService) throw commandError('DOCUMENT_UNAVAILABLE', 'document recognition is unavailable')
      const result = documentService.figurePng({
        requestId: text(params.requestId, 'requestId', 96),
        figureId: text(params.figureId, 'figureId', 96)
      })
      if (!result || result.ok !== true || !result.buffer) return { ok: false, code: result?.code || 'unknown-figure' }
      const activeDialog = resolveDialog()
      if (!activeDialog) throw commandError('DIALOG_UNAVAILABLE', 'save dialog is unavailable')
      const saved = await activeDialog.showSaveDialog({
        title: t('recognition.document.action.export-figure'),
        defaultPath: path.join(documentsDirectory(), result.fileName || 'figure.png'),
        filters: [{ name: 'PNG', extensions: ['png'] }]
      })
      if (!saved || saved.canceled || !saved.filePath) return { canceled: true }
      fs.writeFileSync(saved.filePath, result.buffer)
      return { ok: true, filePath: saved.filePath }
    },

    'pin.copy': (params) => {
      const filePath = text(params.filePath, 'filePath', 4096)
      if (!fs.existsSync(filePath)) throw commandError('INVALID_IMAGE', 'the pin image is missing')
      const image = nativeImage.createFromPath(filePath)
      if (!image || image.isEmpty()) throw commandError('INVALID_IMAGE', 'the pin image cannot be read')
      clipboard.writeImage(image)
      return { ok: true }
    },

    'pin.save': async (params) => {
      const filePath = text(params.filePath, 'filePath', 4096)
      if (!fs.existsSync(filePath)) throw commandError('INVALID_IMAGE', 'the pin image is missing')
      const activeDialog = resolveDialog()
      if (!activeDialog) throw commandError('DIALOG_UNAVAILABLE', 'save dialog is unavailable')
      const saved = await activeDialog.showSaveDialog({
        title: t('pin.menu.save-original'),
        defaultPath: path.join(documentsDirectory(), 'Highlighter_pin.png'),
        filters: [{ name: 'PNG', extensions: ['png'] }]
      })
      if (!saved || saved.canceled || !saved.filePath) return { canceled: true }
      fs.copyFileSync(filePath, saved.filePath)
      return { ok: true, filePath: saved.filePath }
    },

    'pin.poll': (params) => {
      const session = typeof getNativePinSession === 'function' ? getNativePinSession() : null
      if (!session) return { cursor: 0, commands: [], closed: true }
      return session.poll(
        text(params.pinId, 'pinId', 128),
        integer(params.since, 'since', 0, 1e12, 0)
      )
    },

    'pin.action': async (params) => {
      const session = typeof getNativePinSession === 'function' ? getNativePinSession() : null
      if (!session) return null
      return session.act(
        text(params.pinId, 'pinId', 128),
        text(params.action, 'action', 40),
        optionalObject(params)
      )
    },

    'pin.set-click-through': (params) => {
      const session = typeof getNativePinSession === 'function' ? getNativePinSession() : null
      const pinId = typeof params.pinId === 'string' ? params.pinId.trim() : ''
      if (session && pinId && session.has(pinId)) {
        return session.act(pinId, 'click-through', { enabled: params.clickThrough === true })
      }
      return {
        ok: true,
        clickThrough: params.clickThrough === true
      }
    },

    'action.poll': (params) => {
      const session = typeof getNativeActionSession === 'function' ? getNativeActionSession() : null
      if (!session) return { events: [], cursor: 0, closed: true }
      return session.poll(params.streamId, params.since)
    },

    'action.ask': (params) => {
      if (!selectionDomain || typeof selectionDomain.askNativeAction !== 'function') {
        throw commandError('ACTION_UNAVAILABLE', 'selection actions are unavailable')
      }
      return selectionDomain.askNativeAction(
        text(params.streamId, 'streamId', 96),
        text(params.question, 'question', 4000),
        { replaceLast: params.replaceLast === true }
      )
    },

    'action.stop': (params) => {
      if (!selectionDomain || typeof selectionDomain.stopNativeAction !== 'function') {
        throw commandError('ACTION_UNAVAILABLE', 'selection actions are unavailable')
      }
      return { ok: selectionDomain.stopNativeAction(text(params.streamId, 'streamId', 96)) }
    },

    'action.retry': (params) => {
      if (!selectionDomain || typeof selectionDomain.retryNativeAction !== 'function') {
        throw commandError('ACTION_UNAVAILABLE', 'selection actions are unavailable')
      }
      return selectionDomain.retryNativeAction(text(params.streamId, 'streamId', 96))
    },

    'action.open-settings': () => {
      const host = typeof getGuiHost === 'function' ? getGuiHost() : null
      if (host && typeof host.open === 'function') {
        void host.open('models')
        return { ok: true }
      }
      return { ok: false }
    },

    'action.close': (params) => {
      if (!selectionDomain || typeof selectionDomain.closeNativeAction !== 'function') {
        throw commandError('ACTION_UNAVAILABLE', 'selection actions are unavailable')
      }
      selectionDomain.closeNativeAction(text(params.streamId, 'streamId', 96))
      return { ok: true }
    },

    'paragraph.state': (params) => {
      const session = typeof getParagraphNativeSession === 'function'
        ? getParagraphNativeSession() : null
      if (!session) return null
      return session.getState(text(params.reviewId, 'reviewId', 96))
    },

    'paragraph.action': async (params) => {
      const session = typeof getParagraphNativeSession === 'function'
        ? getParagraphNativeSession() : null
      if (!session) return null
      return session.act(
        text(params.reviewId, 'reviewId', 96),
        text(params.action, 'action', 40),
        params.id === undefined ? '' : text(params.id, 'id', 96),
        typeof params.value === 'string' ? params.value.slice(0, 24000) : params.value
      )
    },

    'image-split.choose-file': async () => {
      const activeDialog = resolveDialog()
      if (!activeDialog) throw commandError('DIALOG_UNAVAILABLE', 'open dialog is unavailable')
      const result = await activeDialog.showOpenDialog({
        title: t('image-split.action.open'),
        properties: ['openFile'],
        filters: [{ name: t('main.dialog.image-filter'), extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }]
      })
      if (!result || result.canceled || !result.filePaths?.[0]) return { canceled: true }
      const filePath = result.filePaths[0]
      const sharp = require('sharp')
      const metadata = await sharp(filePath, { limitInputPixels: false }).metadata()
      const width = Number(metadata.width) || 0
      const height = Number(metadata.height) || 0
      if (!width || !height) throw commandError('INVALID_IMAGE', 'the image has no dimensions')
      const preview = await sharp(filePath, { limitInputPixels: false })
        .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
        .png({ compressionLevel: 3 })
        .toBuffer()
      return {
        filePath,
        width,
        height,
        imageBase64: preview.toString('base64')
      }
    },

    'image-split.export': async (params) => {
      const filePath = text(params.filePath, 'filePath', 4096)
      if (!fs.existsSync(filePath)) throw commandError('INVALID_IMAGE', 'the image is missing')
      const width = Number(params.width) || 0
      const height = Number(params.height) || 0
      if (width < 1 || height < 1) throw commandError('INVALID_ARGUMENT', 'invalid image dimensions')
      if (!Array.isArray(params.lines)) throw commandError('INVALID_ARGUMENT', 'lines are required')
      const vertical = []
      const horizontal = []
      for (const line of params.lines) {
        if (!line || typeof line !== 'object') throw commandError('INVALID_ARGUMENT', 'invalid split line')
        const at = Math.trunc(Number(line.at) || 0)
        const axis = line.axis === 'horizontal' ? 'horizontal' : 'vertical'
        const limit = axis === 'vertical' ? width : height
        if (at <= 0 || at >= limit) throw commandError('INVALID_ARGUMENT', 'split line is outside the image')
        const target = axis === 'vertical' ? vertical : horizontal
        if (!target.includes(at)) target.push(at)
      }
      vertical.sort((a, b) => a - b)
      horizontal.sort((a, b) => a - b)
      if ((vertical.length + 1) * (horizontal.length + 1) > 100) {
        throw commandError('INVALID_ARGUMENT', 'too many blocks')
      }
      const xs = [0, ...vertical, width]
      const ys = [0, ...horizontal, height]
      const plan = []
      for (let row = 0; row + 1 < ys.length; row += 1) {
        for (let column = 0; column + 1 < xs.length; column += 1) {
          plan.push({
            index: plan.length,
            x0: xs[column],
            y0: ys[row],
            width: xs[column + 1] - xs[column],
            height: ys[row + 1] - ys[row]
          })
        }
      }
      const activeDialog = resolveDialog()
      if (!activeDialog) throw commandError('DIALOG_UNAVAILABLE', 'directory dialog is unavailable')
      const choice = await activeDialog.showOpenDialog({
        title: t('image-split.action.choose-output'),
        properties: ['openDirectory', 'createDirectory']
      })
      if (!choice || choice.canceled || !choice.filePaths?.[0]) return { canceled: true }
      const directory = choice.filePaths[0]
      const result = await splitService().exportBlocks({ filePath, plan, directory })
      return {
        ok: true,
        directory,
        written: Array.isArray(result?.written) ? result.written.length : 0,
        result
      }
    },

    'image-split.smart-cuts': async (params) => {
      const filePath = text(params.filePath, 'filePath', 4096)
      if (!fs.existsSync(filePath)) throw commandError('INVALID_IMAGE', 'the image is missing')
      const width = Number(params.width) || 0
      const height = Number(params.height) || 0
      if (width < 2 || height < 2) throw commandError('INVALID_ARGUMENT', 'invalid image dimensions')
      const axis = params.axis === 'horizontal' ? 'horizontal' : 'vertical'
      const expectedBlocks = Math.max(1, Math.min(100, Math.trunc(Number(params.count) || 3)))
      const length = axis === 'vertical' ? width : height
      const profiles = await splitService().profiles({ filePath, axis })
      const imageSplit = require('../../shared/image-split')
      const computed = imageSplit.computeSmartCuts(
        {
          length,
          expectedBlocks,
          profiles,
          ocrBoxes: Array.isArray(params.ocrBoxes) ? params.ocrBoxes : []
        },
        {
          axis,
          searchRatio: imageSplit.LIMITS.smartSearchRatio,
          ocrGuardPx: imageSplit.LIMITS.ocrGuardPx
        }
      )
      return {
        positions: computed.cuts.map((cut) => cut.position),
        warnings: computed.warnings
      }
    },

    'image-split.ocr-boxes': async (params) => {
      const filePath = text(params.filePath, 'filePath', 4096)
      if (!fs.existsSync(filePath)) throw commandError('INVALID_IMAGE', 'the image is missing')
      if (!ocrController || typeof ocrController.ocr !== 'function') {
        return { boxes: [], warning: 'ocr-unavailable' }
      }
      const width = Number(params.width) || 0
      const height = Number(params.height) || 0
      if (width < 2 || height < 2) throw commandError('INVALID_ARGUMENT', 'invalid image dimensions')
      const crop = await splitService().previewTile({
        filePath,
        maxEdge: 1600
      })
      const result = await ocrController.ocr(null, { imageBuffer: crop.png, scaleFactor: 1 })
      const blocks = Array.isArray(result?.textBlocks) ? result.textBlocks : []
      const pageWidth = Math.max(1, Number(result?.imageWidth) || crop.width)
      const pageHeight = Math.max(1, Number(result?.imageHeight) || crop.height)
      const scaleX = crop.sourceWidth / pageWidth
      const scaleY = crop.sourceHeight / pageHeight
      const boxes = []
      for (const block of blocks) {
        const points = Array.isArray(block?.box_points) ? block.box_points : []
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
        const box = {
          x0: Math.max(0, Math.min(width - 1, Math.floor(crop.x0 + minX * scaleX))),
          y0: Math.max(0, Math.min(height - 1, Math.floor(crop.y0 + minY * scaleY))),
          x1: Math.max(0, Math.min(width, Math.ceil(crop.x0 + maxX * scaleX))),
          y1: Math.max(0, Math.min(height, Math.ceil(crop.y0 + maxY * scaleY)))
        }
        if (box.x1 > box.x0 && box.y1 > box.y0) boxes.push(box)
        if (boxes.length >= 12000) break
      }
      return { boxes, warning: boxes.length ? '' : 'ocr-empty' }
    },

    'record.workbench-state': () => invokeRecord('workbenchState', {}),
    'record.workbench-windows': () => invokeRecord('workbenchWindows', {}),
    'record.workbench-start': (params) => invokeRecord('workbenchStart', optionalObject(params)),
    'record.workbench-focus': () => invokeRecord('workbenchFocus', {}),
    'long-capture.overlay-state': () => {
      const domain = typeof getLongCaptureDomain === 'function' ? getLongCaptureDomain() : null
      if (!domain || typeof domain.overlaySnapshot !== 'function') return null
      return domain.overlaySnapshot()
    },

    'long-capture.overlay-bounds': (params) => {
      const domain = typeof getLongCaptureDomain === 'function' ? getLongCaptureDomain() : null
      if (!domain || typeof domain.applyOverlayBounds !== 'function') return null
      return domain.applyOverlayBounds(optionalObject(params))
    },

    // Native capture toolbar (Rust `--window capture-toolbar`): polled state snapshot and
    // the button actions it forwards to the capture window. The action vocabulary is the
    // one aux_capture_toolbar.rs emits; `select-tool` carries a tool id, `set-color` a
    // #rrggbb and `set-width` one of the three capture thickness presets.
    'capture.toolbar-state': () => {
      const domain = typeof getCaptureDomain === 'function' ? getCaptureDomain() : null
      if (!domain || typeof domain.toolbarSnapshot !== 'function') return null
      return domain.toolbarSnapshot()
    },

    'capture.toolbar-action': (params) => {
      const domain = typeof getCaptureDomain === 'function' ? getCaptureDomain() : null
      if (!domain || typeof domain.applyToolbarAction !== 'function') {
        throw commandError('CAPTURE_UNAVAILABLE', 'capture domain is unavailable')
      }
      const action = text(params.action, 'action', 40)
      if (!CAPTURE_TOOLBAR_ACTIONS.includes(action)) {
        throw commandError('INVALID_ARGUMENT', `unknown capture toolbar action: ${action}`)
      }
      if (action === 'set-color') {
        const color = text(params.color, 'color', 7).toLowerCase()
        if (!/^#[0-9a-f]{6}$/.test(color)) {
          throw commandError('INVALID_ARGUMENT', 'color must be a #rrggbb hex string')
        }
        return domain.applyToolbarAction({ action, color })
      }
      if (action === 'set-width') {
        const width = nonNegativeInteger(params.width, 'width')
        if (!CAPTURE_TOOLBAR_WIDTHS.includes(width)) {
          throw commandError('INVALID_ARGUMENT', `width must be one of ${CAPTURE_TOOLBAR_WIDTHS.join(', ')}`)
        }
        return domain.applyToolbarAction({ action, width })
      }
      if (action !== 'select-tool') return domain.applyToolbarAction({ action })
      const tool = text(params.tool, 'tool', 40)
      if (!CAPTURE_TOOLBAR_TOOLS.includes(tool)) {
        throw commandError('INVALID_ARGUMENT', `unknown capture toolbar tool: ${tool}`)
      }
      return domain.applyToolbarAction({ action, tool })
    },

    // Native capture canvas (Rust `--window capture-canvas`, round 31): the host polls this
    // snapshot and posts its selection / annotation actions back. The capture domain owns
    // the per-window state; the command layer validates the wire shape before it is applied.
    'capture.canvas-state': () => {
      const domain = typeof getCaptureDomain === 'function' ? getCaptureDomain() : null
      if (!domain || typeof domain.canvasSnapshot !== 'function') return null
      return domain.canvasSnapshot()
    },

    'capture.canvas-action': (params) => {
      const domain = typeof getCaptureDomain === 'function' ? getCaptureDomain() : null
      if (!domain || typeof domain.applyCanvasAction !== 'function') {
        throw commandError('CAPTURE_UNAVAILABLE', 'capture domain is unavailable')
      }
      const action = text(params.action, 'action', 40)
      if (!CAPTURE_CANVAS_ACTIONS.includes(action)) {
        throw commandError('INVALID_ARGUMENT', `unknown capture canvas action: ${action}`)
      }
      if (action === 'selection-changed') {
        const selectionBounds = clampCaptureCanvasSelection(params.selectionBounds)
        if (!selectionBounds) {
          throw commandError('INVALID_ARGUMENT', 'selectionBounds must be four finite numbers with width and height at least 1')
        }
        return domain.applyCanvasAction({ action, selectionBounds })
      }
      if (action === 'annotation-added') {
        const annotation = normalizeCaptureCanvasAnnotation(params.annotation)
        if (!annotation) throw commandError('INVALID_ARGUMENT', 'annotation is not a valid capture canvas annotation')
        return domain.applyCanvasAction({ action, annotation })
      }
      return domain.applyCanvasAction({ action })
    },

    'long-capture.controller-state': () => {
      const domain = typeof getLongCaptureDomain === 'function' ? getLongCaptureDomain() : null
      if (!domain || typeof domain.controllerSnapshot !== 'function') return null
      return domain.controllerSnapshot()
    },

    'long-capture.controller-action': (params) => {
      const domain = typeof getLongCaptureDomain === 'function' ? getLongCaptureDomain() : null
      if (!domain || typeof domain.controllerAction !== 'function') {
        throw commandError('LONG_CAPTURE_UNAVAILABLE', 'long-capture controller is unavailable')
      }
      return domain.controllerAction(longCaptureControllerAction(params))
    },

    'record.editor-export': (params) => invokeRecord('editorExportFromBridge', optionalObject(params)),
    'record.editor-export-status': (params) =>
      invokeRecord('editorExportStatusFromBridge', optionalObject(params)),
    'record.editor-reload': (params) => invokeRecord('editorReloadFromBridge', optionalObject(params)),
    'record.editor-thumbnail': (params) => invokeRecord('editorThumbnailFromBridge', optionalObject(params)),
    'record.editor-open-webview': (params) => invokeRecord('editorOpenWebViewFromBridge', optionalObject(params)),
    'record.editor-save-draft': (params) => invokeRecord('editorSaveDraftFromBridge', optionalObject(params)),
    'record.editor-rename': (params) => invokeRecord('editorRenameFromBridge', optionalObject(params)),
    'record.editor-reveal': (params) => invokeRecord('editorRevealFromBridge', optionalObject(params)),
    'record.editor-cancel-export': (params) =>
      invokeRecord('editorCancelExportFromBridge', optionalObject(params)),
    'record.editor-salvage': (params) => invokeRecord('editorSalvageFromBridge', optionalObject(params)),
    'record.editor-cancel-salvage': (params) =>
      invokeRecord('editorCancelSalvageFromBridge', optionalObject(params)),
    'record.editor-rerecord': (params) => invokeRecord('editorRerecordFromBridge', optionalObject(params)),
    'record.editor-back': (params) => invokeRecord('editorBackFromBridge', optionalObject(params)),

    'record.control-state': () => invokeRecord('controlState', {}),
    'record.control-action': (params) => invokeRecord('controlAction', optionalObject(params)),
    'record.project-list': (params) => invokeRecord('projectList', optionalObject(params)),
    'record.project-open': (params) => invokeRecord('projectOpen', optionalObject(params)),
    'record.project-rename': (params) => invokeRecord('projectRename', optionalObject(params)),
    'record.project-delete': (params) => invokeRecord('projectDelete', optionalObject(params)),
    'record.project-reveal': (params) => invokeRecord('projectReveal', optionalObject(params)),
    'record.project-salvage': (params) => invokeRecord('projectSalvage', optionalObject(params)),
    'record.project-salvage-cancel': (params) => invokeRecord('projectSalvageCancel', optionalObject(params)),

    'workspace.revision': () => {
      const paths = dataRootPaths()
      if (!paths) return 'no-data-root'
      return [
        paths.root,
        statSignature(path.join(paths.config, 'config.json')),
        statSignature(path.join(paths.config, 'history.json')),
        statSignature(path.join(paths.history, 'history.json')),
        statSignature(path.join(paths.usage, 'usage.db')),
        statSignature(path.join(paths.clipboard, 'clipboard.sqlite3'))
      ].join('|')
    }
  }

  async function invoke(method, params = {}) {
    const handler = handlers[method]
    if (typeof handler !== 'function') throw commandError('BRIDGE_UNKNOWN_METHOD', `unknown method: ${method}`)
    return handler(plainObject(params))
  }

  return { handlers, invoke, workspaceRevision: handlers['workspace.revision'] }
}

module.exports = {
  commandError,
  createGuiCommands,
  statSignature
}
