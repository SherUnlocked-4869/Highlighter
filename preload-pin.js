const { contextBridge, ipcRenderer } = require('electron')

// N05: the only commands the workspace surface accepts. Keep the list in sync with
// WORKSPACE_COMMAND_TYPES in main/domains/pin/index.js; an unknown type is dropped
// here so a wedged renderer cannot reach the main process with a made-up action.
const WORKSPACE_COMMAND_TYPES = Object.freeze([
  'workspace-save',
  'workspace-restore',
  'workspace-restore-latest',
  'workspace-delete',
  'workspace-suspend',
  'workspace-resume',
  'workspace-list'
])
const MAX_SNAPSHOT_NAME = 64
const SNAPSHOT_ID = /^[a-z0-9-]{1,64}$/

// DEV-02 (offscreen current-view export): the bounded envelope the renderer sends back.
// The bytes are an ArrayBuffer from canvas.toBlob()->arrayBuffer(); accepted shapes are
// ArrayBuffer and any ArrayBuffer view. Everything is re-validated in the main process
// (window identity + request id + PNG header + size); this layer only enforces the
// channel's own limits so a wedged renderer cannot push an unbounded payload.
const MAX_VIEW_EXPORT_PNG_BYTES = 32 * 1024 * 1024
const MAX_VIEW_EXPORT_DIMENSION = 16384
const VIEW_EXPORT_REQUEST_ID = /^[a-z0-9-]{1,64}$/
const VIEW_EXPORT_ERROR_CODE = /^[a-z0-9-]{1,48}$/
const VIEW_EXPORT_RESULT_TYPE = 'view-export-result'

// N05 / DEV-08: the pin renderer's onion-mode state echo and the main->renderer diff
// frames. Same bounded-envelope rules: a fixed mode vocabulary in, bounded frame
// dimensions/bytes out. No new IPC channel.
const ONION_MODES = Object.freeze(['off', 'difference', 'flash', 'real-diff'])
const ONION_ACTIONS = Object.freeze(['off', 'toggle-difference', 'toggle-flash'])
const MAX_DIFF_FRAME_PIXELS = 16000000
const MAX_DIFF_FRAME_DIMENSION = 16384
const ONION_STATE_TYPE = 'onion-state'

function normalizeOnionState(value) {
  if (!value || typeof value !== 'object' || value.type !== ONION_STATE_TYPE) return null
  const mode = typeof value.mode === 'string' && ONION_MODES.includes(value.mode) ? value.mode : ''
  if (!mode) return null
  return { type: ONION_STATE_TYPE, mode }
}

function normalizeScreenDiffFrame(value) {
  if (!value || typeof value !== 'object') return null
  const width = Math.round(Number(value.width))
  const height = Math.round(Number(value.height))
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null
  if (width <= 0 || height <= 0 || width > MAX_DIFF_FRAME_DIMENSION || height > MAX_DIFF_FRAME_DIMENSION) return null
  if (width * height > MAX_DIFF_FRAME_PIXELS) return null
  const pixels = value.pixels
  if (!(pixels instanceof ArrayBuffer) && !ArrayBuffer.isView(pixels)) return null
  const length = pixels.byteLength ?? pixels.length
  if (length !== width * height * 4) return null
  const rect = value.dipRect && typeof value.dipRect === 'object'
    ? {
        x: Number(value.dipRect.x) || 0,
        y: Number(value.dipRect.y) || 0,
        width: Math.max(0, Number(value.dipRect.width) || 0),
        height: Math.max(0, Number(value.dipRect.height) || 0)
      }
    : null
  return {
    sequence: Math.max(0, Math.round(Number(value.sequence) || 0)),
    width,
    height,
    dipRect: rect,
    scaleFactor: Math.max(0.25, Number(value.scaleFactor) || 1),
    pixels
  }
}

function viewExportPngBytes(value) {
  if (value instanceof ArrayBuffer) return value
  if (ArrayBuffer.isView(value)) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
  }
  return null
}

function normalizeViewExportResult(value) {
  if (!value || typeof value !== 'object') return null
  if (value.type !== VIEW_EXPORT_RESULT_TYPE) return null
  const requestId = typeof value.requestId === 'string' && VIEW_EXPORT_REQUEST_ID.test(value.requestId)
    ? value.requestId
    : ''
  if (!requestId) return null
  if (value.ok !== true) {
    const code = typeof value.code === 'string' && VIEW_EXPORT_ERROR_CODE.test(value.code) ? value.code : 'failed'
    return { type: VIEW_EXPORT_RESULT_TYPE, requestId, ok: false, code }
  }
  const png = viewExportPngBytes(value.png)
  if (!png || !png.byteLength || png.byteLength > MAX_VIEW_EXPORT_PNG_BYTES) return null
  const width = Math.round(Number(value.width))
  const height = Math.round(Number(value.height))
  const validSize = Number.isFinite(width) && Number.isFinite(height) &&
    width > 0 && height > 0 && width <= MAX_VIEW_EXPORT_DIMENSION && height <= MAX_VIEW_EXPORT_DIMENSION
  if (!validSize) return null
  return {
    type: VIEW_EXPORT_RESULT_TYPE,
    requestId,
    ok: true,
    png,
    width,
    height,
    ocrOverlay: value.ocrOverlay === true
  }
}

function normalizeWorkspaceCommand(value) {
  if (!value || typeof value !== 'object') return null
  const type = typeof value.type === 'string' ? value.type : ''
  if (!WORKSPACE_COMMAND_TYPES.includes(type)) return null
  const name = typeof value.name === 'string'
    ? value.name.replace(/\s+/g, ' ').trim().slice(0, MAX_SNAPSHOT_NAME)
    : ''
  const id = typeof value.id === 'string' && SNAPSHOT_ID.test(value.id) ? value.id : ''
  return { type, name, id }
}

contextBridge.exposeInMainWorld('pinAPI', {  // P0-1-T2：语言广播（主→渲染；sandbox preload 不能 require 本地文件，故内联）。
  onInterfaceLanguage: (callback) => {
    const handler = (_event, language) => callback(typeof language === 'string' && language.length <= 16 ? language : '')
    ipcRenderer.on('i18n:language', handler)
    return () => ipcRenderer.removeListener('i18n:language', handler)
  },
  ready: () => ipcRenderer.send('pin:ready'),
  renderReady: () => ipcRenderer.send('pin:render-ready'),
  onInit: (callback) => {
    const handler = (_event, data) => callback(data)
    ipcRenderer.on('pin:init', handler)
    return () => ipcRenderer.removeListener('pin:init', handler)
  },
  onUpdate: (callback) => {
    const handler = (_event, data) => callback(data)
    ipcRenderer.on('pin:update', handler)
    return () => ipcRenderer.removeListener('pin:update', handler)
  },
  onRecognition: (callback) => {
    const handler = (_event, data) => callback(data)
    ipcRenderer.on('pin:recognition', handler)
    return () => ipcRenderer.removeListener('pin:recognition', handler)
  },
  openParagraphReview: (reviewId, paragraphId) => ipcRenderer.invoke('ocr:paragraph-open', { reviewId, paragraphId }),
  onParagraphRevised: (callback) => ipcRenderer.on('ocr:paragraph-revised', (_event, state) => callback(state)),
  onParagraphFocus: (callback) => ipcRenderer.on('ocr:paragraph-focus', (_event, state) => callback(state)),
  close: () => ipcRenderer.send('pin:close'),
  copy: () => ipcRenderer.send('pin:copy'),
  save: () => ipcRenderer.send('pin:save'),
  contextMenu: (imageBounds) => ipcRenderer.send('pin:context-menu', imageBounds),
  liveControl(action, options = {}) {
    if (!['shown', 'staged', 'pause', 'resume', 'freeze', 'fluid', 'rate', 'reselect'].includes(action)) return
    ipcRenderer.send('pin:context-menu', null, { type: 'live-pin', action,
      generation: Number(options.generation), sequence: Number(options.sequence), rate: Number(options.rate) })
  },
  onLiveStatus(callback) { ipcRenderer.on('pin:live-status', (_event, value) => callback(value)) },
  onLiveCropPreview(callback) { ipcRenderer.on('pin:live-crop-preview', (_event, value) => callback(value)) },
  onLiveFrame(callback) { ipcRenderer.on('pin:live-frame', (_event, value) => callback(value)) },
  openAnnotation: () => ipcRenderer.send('pin:context-menu', null, { type: 'annotation-open' }),
  onAnnotationIntent: (callback) => ipcRenderer.on('pin:annotation-intent', () => callback()),
  onAnnotationScanIntent: (callback) => ipcRenderer.on('pin:annotation-scan-intent', () => callback()),
  onAnnotationScanResult: (callback) => ipcRenderer.on('pin:annotation-scan-result', (_event, result) => callback(result)),
  scanAnnotationRegion(digest, rect) {
    if (typeof digest === 'string' && digest.length <= 64 && Array.isArray(rect) && rect.length === 4 && rect.every(Number.isSafeInteger)) {
      ipcRenderer.send('pin:context-menu', null, { type: 'annotation-scan', digest, rect })
    }
  },
  exportAnnotation: (action) => {
    if (['copy', 'save'].includes(action)) ipcRenderer.send('pin:context-menu', null, { type: 'annotation-export', action })
  },
  updateAnnotations: (digest, payload) => {
    if (/^[0-9a-f]{64}$/.test(digest) && (payload === null || (Array.isArray(payload?.ranges) && payload.ranges.length <= 2000))) {
      ipcRenderer.send('pin:context-menu', null, { type: 'text-annotations', digest, payload })
    }
  },
  resize: (factor, anchor) => ipcRenderer.send('pin:resize', { factor, anchor }),
  // P0 (plan §9.2-②): Ctrl+wheel changes opacity by 0.05 per notch. `direction`
  // is +1 for wheel-up (more opaque) and -1 for wheel-down; the main process
  // clamps to 0.25-1 and answers with the pin:opacity-changed receipt.
  adjustOpacity: (direction) => ipcRenderer.send('pin:set-opacity', Number(direction) < 0 ? -1 : 1),
  // P1 (plan §9.3): quarter-turn rotation. The renderer never applies the angle
  // itself on request - the main process owns _pinData.rotation and resizes the
  // window to the rotated bounding box, then echoes pin:rotation-changed.
  rotate: (delta = 90) => ipcRenderer.send('pin:rotate', delta),
  onRotationChanged: (callback) => {
    const handler = (_event, rotation) => callback(rotation)
    ipcRenderer.on('pin:rotation-changed', handler)
    return () => ipcRenderer.removeListener('pin:rotation-changed', handler)
  },
  // P0 (plan §0.3 #4): export the rendered pin window as a PDF; resolves to the
  // saved path, or null when the save dialog was cancelled.
  exportPdf: () => ipcRenderer.invoke('pin:export-pdf'),
  beginMove: () => ipcRenderer.send('pin:move-start'),
  move: () => ipcRenderer.send('pin:move'),
  // A07: the release point decides whether to snap; Alt bypasses it for this drag.
  endMove: (altKey = false) => ipcRenderer.send('pin:move-end', { altKey: altKey === true }),
  onZoomChanged: (callback) => {
    const handler = (_event, zoom) => callback(zoom)
    ipcRenderer.on('pin:zoom-changed', handler)
    return () => ipcRenderer.removeListener('pin:zoom-changed', handler)
  },
  // Main -> renderer receipt for the opacity (wheel and context-menu radio items).
  onOpacityChanged: (callback) => {
    const handler = (_event, percent) => callback(percent)
    ipcRenderer.on('pin:opacity-changed', handler)
    return () => ipcRenderer.removeListener('pin:opacity-changed', handler)
  },
  // N05 (review section 5.5): workspace snapshots. The pin renderer already owns a
  // single authorized renderer -> main listener (`pin:context-menu`); adding a new
  // channel would require editing the frozen IPC policy table in
  // main/services/ipc-security.js, so the bounded command travels in that channel's
  // optional second argument. No path ever crosses this boundary: the main process
  // only receives a command name, a snapshot name and an opaque snapshot id.
  workspaceCommand: (command) => {
    const normalized = normalizeWorkspaceCommand(command)
    if (!normalized) return false
    ipcRenderer.send('pin:context-menu', null, normalized)
    return true
  },
  // Main -> renderer: a menu item asked this window to open its naming overlay.
  onWorkspaceNameRequest: (callback) => {
    const handler = () => callback()
    ipcRenderer.on('pin:workspace-name-request', handler)
    return () => ipcRenderer.removeListener('pin:workspace-name-request', handler)
  },
  // Main -> renderer receipt for a workspace command (save/delete/list/restore
  // failure). Send-only on the main side, so it needs no sender policy.
  onWorkspaceResult: (callback) => {
    const handler = (_event, result) => callback(result && typeof result === 'object' ? result : null)
    ipcRenderer.on('pin:workspace-result', handler)
    return () => ipcRenderer.removeListener('pin:workspace-result', handler)
  },
  // DEV-02: main asks the renderer to compose the current view offscreen. The request
  // carries only the correlation id; the renderer answers through `viewExportResult`
  // below. Main -> renderer messages need no sender policy entry.
  onViewExportRequest: (callback) => {
    const handler = (_event, request) => {
      if (!request || typeof request !== 'object' || typeof request.requestId !== 'string') return
      if (!VIEW_EXPORT_REQUEST_ID.test(request.requestId)) return
      callback({ requestId: request.requestId, ...(request.full === true ? { full: true } : {}),
        ...(request.snapshot ? { snapshot: request.snapshot } : {}) })
    }
    ipcRenderer.on('pin:view-export-request', handler)
    return () => ipcRenderer.removeListener('pin:view-export-request', handler)
  },
  // DEV-02: the offscreen PNG rides the pin window's existing authorized renderer ->
  // main channel as a bounded command envelope in its optional second argument. This
  // mirrors the N05 workspace-command extension (handoff section 5.2 style 3), so the
  // frozen IPC policy table and its channel lists stay untouched.
  viewExportResult: (value) => {
    const normalized = normalizeViewExportResult(value)
    if (!normalized) return false
    ipcRenderer.send('pin:context-menu', null, normalized)
    return true
  },
  // DEV-08: the renderer's authoritative onion mode (its Ctrl+Shift+D/F shortcuts can
  // change it without the menu). Same envelope, same channel.
  onionState: (value) => {
    const normalized = normalizeOnionState(value)
    if (!normalized) return false
    ipcRenderer.send('pin:context-menu', null, normalized)
    return true
  },
  // Main -> renderer: ask for a shipped onion mode (off/difference/flash).
  onOnionCommand: (callback) => {
    const handler = (_event, payload) => {
      const action = payload && typeof payload.action === 'string' && ONION_ACTIONS.includes(payload.action)
        ? payload.action
        : ''
      if (action) callback({ action })
    }
    ipcRenderer.on('pin:onion-command', handler)
    return () => ipcRenderer.removeListener('pin:onion-command', handler)
  },
  // Main -> renderer: authoritative mode receipt. `real-diff` is owned by the main
  // process; the reason is a bounded code used only for the failure toast.
  onOnionMode: (callback) => {
    const handler = (_event, payload) => {
      const mode = payload && typeof payload.mode === 'string' && ONION_MODES.includes(payload.mode)
        ? payload.mode
        : 'off'
      const reason = payload && typeof payload.reason === 'string' && payload.reason.length <= 48
        ? payload.reason
        : ''
      callback({ mode, reason })
    }
    ipcRenderer.on('pin:onion-mode', handler)
    return () => ipcRenderer.removeListener('pin:onion-mode', handler)
  },
  // Main -> renderer: one bounded RGBA frame of the pixels UNDER the pin.
  onScreenDiffFrame: (callback) => {
    const handler = (_event, payload) => {
      const frame = normalizeScreenDiffFrame(payload)
      if (frame) callback(frame)
    }
    ipcRenderer.on('pin:screen-diff-frame', handler)
    return () => ipcRenderer.removeListener('pin:screen-diff-frame', handler)
  },
  // Explicit boolean, never a toggle: the renderer's corner badge and the main
  // process' batch exit can both fire, and a flip would land on the wrong state.
  setClickThrough: (enabled) => ipcRenderer.send('pin:set-click-through', enabled === true),
  // Main -> renderer receipt. Sent for every applied change, including the ones
  // this renderer did not request (batch exit from the shortcut/tray).
  onClickThroughChanged: (callback) => {
    const handler = (_event, enabled) => callback(enabled === true)
    ipcRenderer.on('pin:click-through-changed', handler)
    return () => ipcRenderer.removeListener('pin:click-through-changed', handler)
  }
})
