const { contextBridge, ipcRenderer } = require('electron')

// Image-split editor preload. Same shape as preload-long-capture.js: the window is
// sandboxed and context-isolated, so the renderer only ever sees these names.
// Every argument is re-validated by the main-process controller; this file only
// trims obviously-wrong values so a renderer bug cannot push unbounded payloads.
function boundedNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function listen(channel, callback) {
  const handler = (_event, payload) => callback(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

contextBridge.exposeInMainWorld('imageSplitAPI', {
  ready: () => ipcRenderer.send('image-split:ready'),
  onInit: (callback) => listen('image-split:init', callback),
  onProgress: (callback) => listen('image-split:progress', callback),
  // P0-1-T2: the language broadcast is main -> renderer and is deliberately not an
  // IPC_SURFACES entry; the window re-renders its own copy from the locale tables.
  onInterfaceLanguage: (callback) => {
    const handler = (_event, language) => callback(typeof language === 'string' && language.length <= 16 ? language : '')
    ipcRenderer.on('i18n:language', handler)
    return () => ipcRenderer.removeListener('i18n:language', handler)
  },
  preview: (payload = {}) => ipcRenderer.invoke('image-split:preview', {
    x0: boundedNumber(payload.x0),
    y0: boundedNumber(payload.y0),
    x1: boundedNumber(payload.x1),
    y1: boundedNumber(payload.y1),
    maxEdge: boundedNumber(payload.maxEdge)
  }),
  profiles: (payload = {}) => ipcRenderer.invoke('image-split:profiles', {
    axis: payload.axis === 'vertical' ? 'vertical' : 'horizontal',
    strips: boundedNumber(payload.strips)
  }),
  ocrBoxes: (bands) => ipcRenderer.invoke('image-split:ocr-boxes',
    Array.isArray(bands) ? bands.slice(0, 100).map(({ axis, position, radius }) => ({
      axis, position: boundedNumber(position), radius: boundedNumber(radius)
    })) : []),
  open: () => ipcRenderer.invoke('image-split:open'),
  saveDialog: () => ipcRenderer.invoke('image-split:save-dialog'),
  exportBlocks: (payload = {}) => ipcRenderer.invoke('image-split:export', {
    retry: payload.retry === true,
    plan: Array.isArray(payload.plan)
      ? payload.plan.slice(0, 100).map((entry) => ({
          index: boundedNumber(entry?.index),
          x0: boundedNumber(entry?.x0),
          y0: boundedNumber(entry?.y0),
          width: boundedNumber(entry?.width),
          height: boundedNumber(entry?.height)
        }))
      : [],
    baseName: typeof payload.baseName === 'string' ? payload.baseName.slice(0, 80) : ''
  }),
  cancel: () => ipcRenderer.send('image-split:cancel'),
  close: () => ipcRenderer.send('image-split:close')
})
