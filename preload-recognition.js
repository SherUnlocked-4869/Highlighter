const { contextBridge, ipcRenderer } = require('electron')

// Feature 3: bounded identifiers/boxes for the document-recognition payloads. The main
// process validates everything again; this only stops obviously unbounded values.
function boundedId(value) {
  return typeof value === 'string' ? value.slice(0, 96) : ''
}

function boundedBox(value) {
  if (!value || typeof value !== 'object') return null
  const box = { x0: Number(value.x0), y0: Number(value.y0), x1: Number(value.x1), y1: Number(value.y1) }
  return Object.values(box).every(Number.isFinite) ? box : null
}

contextBridge.exposeInMainWorld('recognitionAPI', {
  // P0-1-T2：语言广播（主→渲染；sandbox preload 不能 require 本地文件，故内联）。
  onInterfaceLanguage: (callback) => {
    const handler = (_event, language) => callback(typeof language === 'string' && language.length <= 16 ? language : '')
    ipcRenderer.on('i18n:language', handler)
    return () => ipcRenderer.removeListener('i18n:language', handler)
  },
  ready: () => ipcRenderer.send('recognition:ready'),
  onInit: (callback) => {
    const handler = (_event, data) => callback(data)
    ipcRenderer.on('recognition:init', handler)
    return () => ipcRenderer.removeListener('recognition:init', handler)
  },
  recognizeTable: (dataUrl, scaleFactor) => ipcRenderer.invoke('recognition:table', { dataUrl, scaleFactor }),
  copyText: (text) => ipcRenderer.invoke('recognition:copy', text),
  // Table recognition → .xlsx (analysis plan §6.2①). The renderer sends the rows
  // it is displaying back; `merges` is optional and only passed when known.
  exportExcel: (rows, merges) => ipcRenderer.invoke('recognition:export-excel', { rows, merges }),
  // Result window → .pdf through the already-rendered window (plan §0.3 #4).
  exportPdf: (options) => ipcRenderer.invoke('recognition:export-pdf', options),
  // Feature 3 (spec section 3): document recognition. The renderer only describes edits;
  // the main process owns the vision request, the local crops and the exported files.
  documentRun: (payload = {}) => ipcRenderer.invoke('recognition:document-run', {
    requestId: boundedId(payload.requestId), local: payload.local === true, regions: Array.isArray(payload.regions)
      ? payload.regions.slice(0, 12).map((item) => Number.isInteger(item) ? item : {
        index: Number(item?.index),
        crop: Array.isArray(item?.crop) ? item.crop.slice(0, 4).map(Number) : undefined
      }) : []
  }),
  documentRetry: (payload = {}) => ipcRenderer.invoke('recognition:document-retry', { requestId: boundedId(payload.requestId), regionId: boundedId(payload.regionId) }),
  documentFigureFrame: (payload = {}) => ipcRenderer.invoke('recognition:document-figure-frame', { requestId: boundedId(payload.requestId), figureId: boundedId(payload.figureId), blockId: boundedId(payload.blockId), box: boundedBox(payload.box) }),
  documentInsertFigure: (payload = {}) => ipcRenderer.invoke('recognition:document-insert-figure', { requestId: boundedId(payload.requestId), regionId: boundedId(payload.regionId), afterBlockId: boundedId(payload.afterBlockId), box: boundedBox(payload.box) }),
  documentReplaceFigure: (payload = {}) => ipcRenderer.invoke('recognition:document-replace-figure', { requestId: boundedId(payload.requestId), blockId: boundedId(payload.blockId), box: boundedBox(payload.box) }),
  documentFormula: (payload = {}) => ipcRenderer.invoke('recognition:document-formula', { requestId: boundedId(payload.requestId), blockId: boundedId(payload.blockId), latex: typeof payload.latex === 'string' ? payload.latex.slice(0, 4000) : '' }),
  documentBlock: (payload = {}) => ipcRenderer.invoke('recognition:document-block', { requestId: boundedId(payload.requestId), blockId: boundedId(payload.blockId), patch: payload.patch && typeof payload.patch === 'object' ? payload.patch : {} }),
  documentMoveBlock: (payload = {}) => ipcRenderer.invoke('recognition:document-move-block', { requestId: boundedId(payload.requestId), blockId: boundedId(payload.blockId), targetIndex: Math.max(0, Math.round(Number(payload.targetIndex) || 0)) }),
  documentCancel: (payload = {}) => ipcRenderer.invoke('recognition:document-cancel', { requestId: boundedId(payload.requestId) }),
  documentExport: (payload = {}) => ipcRenderer.invoke('recognition:document-export', { requestId: boundedId(payload.requestId) }),
  documentCopyFigure: (payload = {}) => ipcRenderer.invoke('recognition:document-copy-figure', { requestId: boundedId(payload.requestId), figureId: boundedId(payload.figureId) }),
  documentSaveFigure: (payload = {}) => ipcRenderer.invoke('recognition:document-save-figure', { requestId: boundedId(payload.requestId), figureId: boundedId(payload.figureId) }),
  // Feature A (docs/plans/2026-10-25-snow-apps-feature-development-plan.md §4.1): the result bar's
  // open / copy-address / open-folder actions. Addressed by resultId - never by path.
  exportAction: (resultId, action) => ipcRenderer.invoke('export:perform-action', { resultId, action }),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
  close: () => ipcRenderer.send('recognition:close')
})
