const path = require('path')
const { pathToFileURL } = require('url')
const {
  getSecureWindowRegistration,
  isAllowedLocalUrl
} = require('./window-security')

const IPC_SURFACES = Object.freeze([
  {
    role: 'main',
    page: 'config/config.html',
    handles: [
      'shell:open-external',
      'app:execute-function',
      'app:get-info',
      'app:get-display-diagnostics',
      'diagnostics:preview',
      'diagnostics:export',
      'update:status',
      'update:check',
      'update:download',
      'update:install',
      'update:open-download-page',
      'dialog:choose-directory',
      'app:open-data-directory',
      'app:open-save-directory',
      'app:get-proxy-status',
      'ai:complete',
      'ai:translate',
      'data-root:get',
      'data-root:open',
      'data-root:change',
      // D04: local backup create/inspect/restore/delete from the settings window.
      'data-root:backup-create',
      'data-root:backup-inspect',
      'data-root:backup-restore',
      'data-root:backup-delete',
      // N06 (review section 5.6): single-file backup archives. Both handlers own
      // their native save/open dialog in main, so the renderer submits only the
      // module ids and an in-memory password - never a path.
      'data-root:backup-export-archive',
      'data-root:backup-import-archive',
      'history:list',
      'history:thumbnail',
      'history:sources',
      'history:stats',
      'history:delete',
      'history:delete-many',
      'history:clear',
      'history:cleanup',
      'history:export',
      // P0 (2026-10-18 snow migration §12.3): the history page's multi-select
      // batch goes to one multi-page PDF instead of a copy per file.
      'history:export-pdf',
      'history:copy',
      'history:edit',
      'history:copy-path',
      'settings:get',
      'settings:update',
      'settings:reset',
      'config:test-connection',
      'coding-plan:create-provider',
      'shortcuts:status',
      'ocr:status',
      'search:status', 'clipboard:status', 'clipboard:prepare-clear', 'clipboard:commit-clear',
      // Local AI CLI usage statistics (settings window -> main, read-only). The
      // scan-progress push is main -> renderer only, so it has no sender policy.
      'usage:status', 'usage:refresh', 'usage:summary', 'usage:daily',
      'usage:hourly', 'usage:breakdown', 'usage:heatmap', 'usage:clear',
      // B07: report exchange (export/import). Registered by main/services/usage-feature.js on
      // the usage page's own surface, so they only exist while that feature is installed.
      'usage:export', 'usage:import',
      'device-battery:snapshot', 'device-battery:refresh',
      // R1-R3 recording workbench (docs/plans/2026-11-03-recording-r1-r3-contracts.md §8/§9.1):
      // the main window may read the workbench state, start a recording and manage the recording
      // records. It NEVER learns a source/target path: `record:project-reveal` and the export
      // target are resolved by the main process from the project id / save dialog.
      'record:workbench-state',
      'record:workbench-start',
      'record:workbench-focus',
      // R4 (docs/plans/2026-11-03-recording-r4-contracts.md §2.1): the recordable-window list. The
      // payload is empty and the answer carries opaque single-use tokens only - the workbench never
      // learns a desktopCapturer source id.
      'record:workbench-windows',
      'record:project-list',
      'record:project-open',
      'record:project-rename',
      'record:project-delete',
      'record:project-reveal',
      // D03: salvage the decodable part of a damaged recording and cancel its remux. Both stay on
      // the workbench role; the answer is path-free and the recovered asset is attached in main.
      'record:project-salvage',
      'record:project-salvage-cancel'
    ],
    listeners: ['window:minimize', 'window:close', 'window:renderer-state']
  },
  {
    role: 'clipboard',
    page: 'clipboard/clipboard.html',
    handles: ['clipboard:list', 'clipboard:detail', 'clipboard:previews', 'clipboard:copy', 'clipboard:paste', 'clipboard:set-pinned', 'clipboard:delete', 'clipboard:prepare-clear', 'clipboard:commit-clear', 'clipboard:status', 'clipboard:set-paused',
      // N02 (docs/reviews/2026-11-26-code-review-and-optimization-report.md section 5.2):
      // one-click image actions. Every answer is a value-only receipt: the main process
      // reads the pixels and owns the save dialog, so the page never learns or submits a
      // path, a URL or a byte buffer.
      'clipboard:image-ocr', 'clipboard:image-table', 'clipboard:image-pin', 'clipboard:copy-text'],
    listeners: ['clipboard:ready', 'clipboard:interactive', 'clipboard:close']
  },
  {
    role: 'toolbar',
    page: 'toolbar/toolbar.html',
    listeners: ['toolbar:action']
  },
  {
    role: 'action',
    page: 'action/action.html',
    handles: ['shell:open-external', 'chat:copy'],
    listeners: ['stream:cancel', 'stream:finish', 'window:toggle-pin', 'chat:ask']
  },
  {
    role: 'capture',
    page: 'capture/capture.html',
    handles: [
      'capture:start-region-recording',
      'capture:start-long',
      'capture:smart-select',
      'capture:copy',
      'capture:pin',
      'capture:pin-reannotate',
      'capture:open-recognition',
      'capture:record-history',
      'capture:export-pdf',
      // Batch 1: commit / status / load for editable documents
      // (docs/plans/2026-10-25-history-reedit-batch0-contracts.md §12). Write access for these
      // three channels does NOT come from the existing record-history grant: intent, session
      // ownership, idempotency and atomic publish are all validated by captureDocumentService.
      'capture:commit-document',
      'capture:commit-status',
      'capture:load-document',
      'capture:ocr',
      'capture:translate',
      'ocr:paragraph-open',
      // P1 (2026-10-18 snow migration §6.2②): screenshot → Markdown/HTML through
      // a vision-capable AI model.
      'capture:convert-image',
      // Feature 5: open the split-image editor from the capture toolbar's pin menu.
      'capture:start-split',
      // Feature 2: the capture toolbar's live-pin entry.
      'capture:start-live-pin',
      // Feature A (docs/plans/2026-10-25-snow-apps-feature-development-plan.md §4.2): perform a
      // system action on an *already registered* export result. The payload is a resultId + an
      // action name - never a path - so the main process keeps ownership of every filesystem
      // decision. Ownership/expiry are re-checked by exportResultService on every call, which is
      // why one shared channel is safe to expose to more than one role.
      'export:perform-action',
      // Feature B (plan §5.2): the capture overlay asks the main process to resolve "the last
      // region" or "this preset" into a real rectangle. The overlay never submits desktop
      // coordinates; the main process derives them from the confirmed display. The last-region
      // *write* stays a domain-internal action (plan §5.2) - there is deliberately no channel
      // that accepts one.
      'region:resolve',
      'region:get-preferences',
      'region:save-preset',
      'region:delete-preset',
      'settings:update'
    ],
    listeners: [
      'capture:ready',
      'capture:render-ready',
      'capture:render-error',
      'capture:close',
      'capture:save',
      // Native capture toolbar: the renderer reports tool / undo / redo / selection state.
      'capture:toolbar-state'
    ]
  },
  {
    role: 'long-capture',
    page: 'long-capture/long-capture.html',
    handles: [
      'long-capture:add-strip',
      'long-capture:set-trim',
      'long-capture:set-selection-editing',
      'long-capture:finish'
    ],
    listeners: [
      'long-capture:ready',
      'long-capture:overlay-active',
      'long-capture:state',
      'long-capture:close'
    ]
  },
  {
    role: 'long-overlay',
    page: 'long-capture/overlay.html',
    listeners: ['long-overlay:ready', 'long-overlay:bounds-changed']
  },
  {
    // Feature 5 (spec section 5): the split-image editor is a normal window owned by the
    // long-capture domain. Its channels never accept a path from the renderer: the main
    // process owns the dialog, the export directory and the image source.
    role: 'image-split',
    page: 'image-split/image-split.html',
    handles: [
      'image-split:preview',
      'image-split:profiles',
      'image-split:ocr-boxes',
      'image-split:open',
      'image-split:save-dialog',
      'image-split:export'
    ],
    listeners: ['image-split:ready', 'image-split:cancel', 'image-split:close']
  },
  {
    role: 'pin',
    page: 'pin/pin.html',
    // P1 (2026-10-18 snow migration): exporting the already-rendered pin window
    // to PDF is a main-side print of *this window*, so it is an invoke.
    handles: ['pin:export-pdf', 'ocr:paragraph-open'],
    listeners: [
      'pin:ready',
      'pin:render-ready',
      'pin:close',
      'pin:copy',
      'pin:save',
      'pin:context-menu',
      'pin:resize',
      'pin:move-start',
      'pin:move',
      'pin:move-end',
      'pin:set-click-through',
      // Ctrl+wheel opacity and the quarter-turn rotation request. Both are one-way
      // fire-and-forget: the main process owns the window state and echoes it back
      // through pin:update / pin:opacity-changed / pin:rotation-changed.
      'pin:set-opacity',
      'pin:rotate'
    ]
  },
  {
    role: 'recognition',
    page: 'recognition/recognition.html',
    handles: [
      'shell:open-external',
      'recognition:table',
      'recognition:copy',
      // P1 (2026-10-18 snow migration §6.2①): table -> real .xlsx workbook.
      'recognition:export-excel',
      // P0 white-pickup (§0.3 #4): the already-rendered result window -> PDF.
      'recognition:export-pdf',
      // Feature 3 (spec section 3): document recognition. Every payload is geometry/text
      // only; the recognizer owns the source image, the crops and the output files.
      'recognition:document-run',
      'recognition:document-retry',
      'recognition:document-figure-frame',
      'recognition:document-insert-figure',
      'recognition:document-replace-figure',
      'recognition:document-formula',
      'recognition:document-block',
      'recognition:document-move-block',
      'recognition:document-cancel',
      'recognition:document-export',
      'recognition:document-copy-figure',
      'recognition:document-save-figure',
      // Feature A (plan §4.1): the result bar's open / copy-address / open-folder actions. Same
      // resultId-addressed contract as the capture window, so a result window cannot name a path.
      'export:perform-action'
    ],
    listeners: ['recognition:ready', 'recognition:close']
  },
  {
    role: 'search',
    page: 'search/search.html',
    handles: [
      'search:query',
      'search:status',
      'search:ensure-ready',
      'search:open-path',
      'search:reveal-path',
      'search:copy-path',
      'search:file-icon',
      'settings:update'
    ],
    listeners: ['search:ready', 'search:close', 'search:state']
  },
  {
    role: 'record',
    page: 'record/record.html',
    handles: [
      'record:set-annotation-command',
      'record:start-session',
      'record:append-chunk',
      'record:finish-session',
      // Legacy MP4 save. Kept until every production caller has migrated to `record:export`
      // (plan §8.3); it no longer deletes the recording session.
      'record:save-mp4',
      'record:cancel-session',
      'record:set-frame-state',
      'record:resize-preview',
      'record:restart',
      // Feature E (plan §8.3): trim + MP4/GIF export. The renderer submits a range and a
      // format only — the source path comes from the session, the target path from a
      // main-process save dialog — so these channels cannot be used as a generic file
      // writer. Ownership is re-checked per call against the record window's session id.
      'record:probe-session',
      'record:export',
      // Status/cancel are taskId-addressed and owner-checked by recording-export-service.js,
      // which is why one shared `record:export-status` is enough to recover a lost receipt.
      'record:export-status',
      'record:cancel-export',
      'record:close-preview',
      // Feature A (plan §4.1/§4.2): the recorder shows the same result bar after an export as
      // the capture and recognition windows. The payload is a resultId + action name, never a
      // path, so the shared channel is safe to expose to this role as well.
      'export:perform-action',
      // R2 (contracts §9.2): the control bar reports its own authoritative state and the result
      // of a main-process-initiated command (tray / global shortcut). `record:get-state` is the
      // pull fallback for a lost push; the pushes themselves (`record:command`,
      // `record:state-changed`) are main -> renderer and therefore have no sender policy.
      'record:get-state'
    ],
    listeners: ['record:ready', 'record:performance', 'record:close', 'record:state', 'record:command-result']
  },
  {
    // R3 (contracts §8/§9.3): the standalone editor window. It owns draft writes and export
    // submission for ONE project, and it never receives a path it could act on: `sourceUrl` and
    // the export target are derived by the main process.
    role: 'record-editor',
    page: 'record/editor.html',
    handles: [
      'record-editor:save-draft',
      'record-editor:export',
      'record-editor:export-status',
      'record-editor:cancel-export',
      'record-editor:rename',
      'record-editor:rerecord',
      'record-editor:reveal',
      'record-editor:back',
      'record-editor:reload',
      // R5 (docs/plans/2026-11-03-recording-r5-contracts.md §2.2): the project's event track.
      // Owner-checked like every other editor channel; the payload is a projectId only and the
      // answer carries data, never a path.
      'record-editor:events',
      // D03: salvage / cancel the remux from the recovery banner. Owner-checked like the rest.
      'record-editor:salvage',
      'record-editor:cancel-salvage',
      // B08: pin the frame currently shown in the editor timeline. The payload is an encoded
      // PNG (source pixels only) plus data-only metadata - never a path - and the main process
      // bounds/re-validates the bytes and enforces the pin budget before forwarding to the
      // existing pin window pipeline.
      'record:pin-frame',
      // Feature A receipt actions, same resultId-addressed contract as the other result bars.
      'export:perform-action'
    ],
    listeners: ['record-editor:ready', 'record-editor:close', 'record-editor:window']
  },
  {
    role: 'record-frame',
    page: 'record/frame.html',
    listeners: ['record-frame:ready', 'record-frame:snapshot']
  }
])

function buildIpcPolicies(rootDirectory) {
  if (typeof rootDirectory !== 'string' || !path.isAbsolute(rootDirectory)) {
    throw new TypeError('IPC security requires an absolute application root')
  }

  const policies = new Map()
  for (const surface of IPC_SURFACES) {
    const pagePath = path.resolve(rootDirectory, surface.page)
    for (const [kind, channels] of [
      ['handle', surface.handles || []],
      ['on', surface.listeners || []]
    ]) {
      for (const channel of channels) {
        const existing = policies.get(channel)
        if (existing && existing.kind !== kind) throw new Error(`IPC channel kind conflict: ${channel}`)
        const policy = existing || { channel, kind, pages: [] }
        policy.pages.push({ role: surface.role, pagePath })
        policies.set(channel, policy)
      }
    }
  }
  return policies
}

function sameLocalPath(left, right) {
  return isAllowedLocalUrl(pathToFileURL(left).href, [right])
}

function createSecureIpcMain({
  ipcMain,
  BrowserWindow,
  rootDirectory,
  authorizeRole = () => true,
  onBlocked = () => {}
}) {
  if (!ipcMain?.handle || !ipcMain?.on) throw new TypeError('IPC security requires ipcMain')
  if (typeof BrowserWindow?.fromWebContents !== 'function') {
    throw new TypeError('IPC security requires BrowserWindow.fromWebContents')
  }

  const policies = buildIpcPolicies(rootDirectory)
  const registrations = new Map()

  function deny(channel, reason, details = {}) {
    try { onBlocked({ channel, reason, ...details }) } catch {}
    return { allowed: false }
  }

  function authorize(channel, event) {
    const policy = policies.get(channel)
    const sender = event?.sender
    if (!sender || (typeof sender.isDestroyed === 'function' && sender.isDestroyed())) {
      return deny(channel, 'missing-or-destroyed-sender')
    }

    const senderFrame = event.senderFrame
    if (!senderFrame || senderFrame !== sender.mainFrame) return deny(channel, 'non-top-level-frame')

    const registration = getSecureWindowRegistration(sender)
    if (!registration) return deny(channel, 'unregistered-window')

    const win = BrowserWindow.fromWebContents(sender)
    if (!win || win !== registration.window || (typeof win.isDestroyed === 'function' && win.isDestroyed())) {
      return deny(channel, 'invalid-window-owner')
    }

    if (!isAllowedLocalUrl(senderFrame.url, [registration.pagePath])) {
      return deny(channel, 'sender-url-mismatch')
    }

    const allowedPage = policy.pages.find(({ pagePath }) => sameLocalPath(registration.pagePath, pagePath))
    if (!allowedPage) return deny(channel, 'page-not-allowed')

    let ownerAllowed = false
    try { ownerAllowed = authorizeRole(allowedPage.role, win, event) === true } catch {}
    if (!ownerAllowed) return deny(channel, 'window-owner-mismatch', { role: allowedPage.role, win })

    return { allowed: true, role: allowedPage.role, win }
  }

  function register(kind, channel, listener) {
    if (typeof channel !== 'string' || typeof listener !== 'function') {
      throw new TypeError('IPC registration requires a channel and listener')
    }
    const policy = policies.get(channel)
    if (!policy) throw new Error(`IPC channel has no sender policy: ${channel}`)
    if (policy.kind !== kind) throw new Error(`IPC channel uses the wrong registration kind: ${channel}`)
    if (registrations.has(channel)) throw new Error(`IPC channel registered more than once: ${channel}`)
    registrations.set(channel, kind)

    if (kind === 'handle') {
      ipcMain.handle(channel, (event, ...args) => {
        if (!authorize(channel, event).allowed) throw new Error('IPC sender not authorized')
        return listener(event, ...args)
      })
      return
    }

    ipcMain.on(channel, (event, ...args) => {
      if (!authorize(channel, event).allowed) return
      return listener(event, ...args)
    })
  }

  return {
    handle: (channel, listener) => register('handle', channel, listener),
    on: (channel, listener) => register('on', channel, listener),
    assertComplete() {
      const missing = [...policies.keys()].filter((channel) => !registrations.has(channel))
      if (missing.length) throw new Error(`IPC channels missing registrations: ${missing.join(', ')}`)
      return true
    }
  }
}

module.exports = {
  IPC_SURFACES,
  buildIpcPolicies,
  createSecureIpcMain
}
