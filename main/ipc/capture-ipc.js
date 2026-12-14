function registerCaptureIpc({ ipcMain, controller }) {
  if (!ipcMain || !controller) throw new Error('Capture IPC requires ipcMain and controller')

  ipcMain.on('capture:ready', controller.ready)
  ipcMain.on('capture:render-ready', controller.renderReady)
  ipcMain.on('capture:render-error', controller.renderError)
  ipcMain.on('capture:close', controller.close)
  ipcMain.handle('capture:start-region-recording', controller.startRegionRecording)
  ipcMain.handle('capture:start-long', controller.startLong)
  ipcMain.handle('capture:smart-select', controller.smartSelect)
  ipcMain.handle('capture:copy', controller.copy)
  ipcMain.on('capture:save', controller.save)
  // Native capture toolbar: the renderer reports tool / undo / redo / selection state.
  ipcMain.on('capture:toolbar-state', controller.toolbarState)
  ipcMain.handle('capture:pin', controller.pin)
  ipcMain.handle('capture:pin-reannotate', controller.pinReannotate)
  // §2 live pin: capture toolbar entry opens a pin that follows its source window.
  ipcMain.handle('capture:start-live-pin', controller.startLivePin)
  ipcMain.handle('capture:open-recognition', controller.openRecognition)
  // Split editor entry (feature 5). The handler comes from
  // createImageSplitCaptureEntry() spread into the capture controller in main/ipc/index.js.
  // Conditional on purpose: a controller built without that spread (older tests, a partial
  // wiring) must not register an undefined listener; secureIpcMain.assertComplete() still
  // fails loudly at startup if the ipc-security surface landed without the handler.
  if (typeof controller.startSplit === 'function') ipcMain.handle('capture:start-split', controller.startSplit)
  ipcMain.handle('capture:record-history', controller.recordHistory)
  ipcMain.handle('capture:export-pdf', controller.exportPdf)
  // Batch 1 (docs/plans/2026-10-25-history-reedit-batch0-contracts.md §12): commit / status /
  // load for editable documents. All three authorise under the same `capture` role; the real
  // ownership check lives in captureDocumentService's session table, and the renderer sends only
  // a sessionId - never a path or an asset id.
  ipcMain.handle('capture:commit-document', controller.commitDocument)
  ipcMain.handle('capture:commit-status', controller.commitStatus)
  ipcMain.handle('capture:load-document', controller.loadDocument)

  ipcMain.on('long-capture:ready', controller.longReady)
  ipcMain.on('long-overlay:ready', controller.longOverlayReady)
  ipcMain.on('long-capture:overlay-active', controller.longOverlayActive)
  ipcMain.on('long-capture:state', controller.longState)
  ipcMain.handle('long-capture:add-strip', controller.longAddStrip)
  ipcMain.handle('long-capture:set-trim', controller.longSetTrim)
  ipcMain.handle('long-capture:set-selection-editing', controller.longSetSelectionEditing)
  ipcMain.on('long-overlay:bounds-changed', controller.longOverlayBoundsChanged)
  ipcMain.handle('long-capture:finish', controller.longFinish)
  ipcMain.on('long-capture:close', controller.longClose)

  ipcMain.on('recognition:ready', controller.recognitionReady)
  ipcMain.handle('recognition:table', controller.recognitionTable)
  ipcMain.handle('recognition:copy', controller.recognitionCopy)
  ipcMain.handle('recognition:export-excel', controller.recognitionExportExcel)
  ipcMain.handle('recognition:export-pdf', controller.recognitionExportPdf)
  ipcMain.on('recognition:close', controller.recognitionClose)
  // Feature 3 (spec section 3): document recognition channels. All of them are bound to the
  // 'recognition' page by main/services/ipc-security.js; the recognizer owns crops and files.
  ipcMain.handle('recognition:document-run', controller.recognitionDocumentRun)
  ipcMain.handle('recognition:document-retry', controller.recognitionDocumentRetry)
  ipcMain.handle('recognition:document-figure-frame', controller.recognitionDocumentFigureFrame)
  ipcMain.handle('recognition:document-insert-figure', controller.recognitionDocumentInsertFigure)
  ipcMain.handle('recognition:document-replace-figure', controller.recognitionDocumentReplaceFigure)
  ipcMain.handle('recognition:document-formula', controller.recognitionDocumentFormula)
  ipcMain.handle('recognition:document-block', controller.recognitionDocumentBlock)
  ipcMain.handle('recognition:document-move-block', controller.recognitionDocumentMoveBlock)
  ipcMain.handle('recognition:document-cancel', controller.recognitionDocumentCancel)
  ipcMain.handle('recognition:document-export', controller.recognitionDocumentExport)
  ipcMain.handle('recognition:document-copy-figure', controller.recognitionDocumentCopyFigure)
  ipcMain.handle('recognition:document-save-figure', controller.recognitionDocumentSaveFigure)
}

module.exports = {
  registerCaptureIpc
}
