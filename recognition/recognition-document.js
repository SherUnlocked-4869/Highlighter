'use strict'

// Document-recognition mode of the recognition result window (spec §3 / plan §3.7-§3.8).
//
// The main-process recognizer returns a versioned result: ordered blocks (heading / paragraph /
// formula / figure / caption), each figure's source-pixel frame and its local PNG data URL.
// This module owns the view only:
//   * source pane 45% / result pane 55% (splitter draggable, 720px breakpoint switches to the
//     Source / Result tabs), 2px numbered frames linked to the blocks, block selection;
//   * formula source editing in 14px monospace with a live MathML preview and LaTeX / linear
//     text copy actions;
//   * figure framing: drag a rectangle on the source image to attach/replace a frame, handles
//     to adjust one (Enter applies, Escape restores), view original size, copy / save PNG;
//   * block type re-judgement, up/down insertion position, per-region retry, Markdown copy and
//     export.
//
// All strings go through the i18n table loaded by recognition.html; this file contains no
// hard-coded interface text. DOM is built with createElement/textContent (only the whitelisted
// MathML string from shared/latex-mathml.js is assigned as HTML).
;(function exposeRecognitionDocument(root) {
  const BLOCK_TYPES = ['heading', 'paragraph', 'formula', 'figure', 'caption']
  const MIN_DRAW_PX = 4
  const DEFAULT_SPLIT_PERCENT = 45
  const MIN_SPLIT_PERCENT = 30
  const MAX_SPLIT_PERCENT = 70
  const COPY_MARKDOWN_BASE = 'document'

  function createElement(documentRef, tag, className, text) {
    const element = documentRef.createElement(tag)
    if (className) element.className = className
    if (text !== undefined) element.textContent = String(text)
    return element
  }

  function clamp(value, minimum, maximum) {
    return Math.min(Math.max(value, minimum), maximum)
  }

  function ratioPercent(value, total) {
    if (!(total > 0)) return '0%'
    return (clamp(value, 0, total) / total * 100).toFixed(3) + '%'
  }

  function debounce(callback, delay) {
    let timer = null
    return (...args) => {
      if (timer) root.clearTimeout(timer)
      timer = root.setTimeout(() => {
        timer = null
        callback(...args)
      }, delay)
    }
  }

  function createDocumentView(options = {}) {
    const documentRef = options.document || root.document
    const api = options.api || null
    if (!documentRef || !api) return null
    const translate = typeof options.translate === 'function' ? options.translate : (key) => key
    const notifyState = typeof options.onState === 'function' ? options.onState : () => {}
    const notifyExported = typeof options.onExported === 'function' ? options.onExported : () => {}
    const notifyError = typeof options.onError === 'function' ? options.onError : () => {}

    const elements = {
      view: documentRef.getElementById('documentView'),
      panes: documentRef.getElementById('documentPanes'),
      sourcePane: documentRef.getElementById('documentSourcePane'),
      sourceStage: documentRef.getElementById('documentSourceStage'),
      sourceImage: documentRef.getElementById('documentSourceImage'),
      sourceFrames: documentRef.getElementById('documentSourceFrames'),
      sourceSize: documentRef.getElementById('documentSourceSize'),
      regionSelect: documentRef.getElementById('documentRegionSelect'),
      splitter: documentRef.getElementById('documentSplitter'),
      blocks: documentRef.getElementById('documentBlocks'),
      resultMeta: documentRef.getElementById('documentResultMeta'),
      tabs: documentRef.getElementById('documentTabs'),
      copyMarkdown: documentRef.getElementById('documentCopyMarkdown'),
      exportMarkdown: documentRef.getElementById('documentExportMarkdown')
    }
    if (!elements.view || !elements.blocks || !elements.sourceImage) return null

    const state = {
      init: null,
      requestId: '',
      result: null,
      regionId: '',
      selectedBlockId: '',
      frameEdit: null,
      draw: null,
      busy: false,
      activePane: 'source'
    }

    function t(key, params) {
      return translate(key, params)
    }

    function regions() {
      return state.init && Array.isArray(state.init.regions) ? state.init.regions : []
    }

    function currentRegion() {
      const list = regions()
      return list.find((region) => region.id === state.regionId) || list[0] || null
    }

    function blockById(blockId) {
      if (!state.result) return null
      return state.result.blocks.find((block) => block.id === blockId) || null
    }

    function figureForBlock(block) {
      if (!block || !block.figureId || !state.result) return null
      return state.result.figures.find((figure) => figure.id === block.figureId) || null
    }

    function makeStatusLine(text) {
      return createElement(documentRef, 'div', 'document-status-line', text)
    }

    function issueLabel(code) {
      const key = 'recognition.document.warning.' + code
      const label = t(key)
      return label === key ? String(code) : label
    }

    function codeMessage(code) {
      const known = ['no-vision', 'vision-failed', 'invalid-latex', 'unframed-figure', 'write-failed',
        'invalid-image', 'invalid-request', 'unavailable']
      if (code && known.includes(code)) return t('recognition.document.error.' + code)
      return t('recognition.document.error.failed', { code: String(code || 'unknown') })
    }

    function reportError(error) {
      const detail = error && error.message ? error.message : String(error || '')
      notifyError({ message: detail || codeMessage('unknown') })
    }

    function reportCode(code) {
      notifyError({ message: codeMessage(code) })
    }

    function notify(stateValue) {
      try {
        notifyState(stateValue)
      } catch (error) {
        reportError(error)
      }
    }

    // Applies a recognizer answer without losing the node the user is typing in. Formula
    // edits use this path: the result object is replaced, the DOM is not rebuilt until the
    // next structural action.
    function applyQuiet(response) {
      if (!response || response.ok !== true || !response.result) return false
      state.result = response.result
      notify(state.result)
      return true
    }

    function applyResponse(response) {
      if (!response) return
      if (response.ok === false) {
        reportCode(response.code)
        return
      }
      if (!response.result) return
      state.result = response.result
      const list = state.result.regions || []
      if (list.length && !list.some((region) => region.id === state.regionId)) state.regionId = list[0].id
      notify(state.result)
      render()
    }

    async function mutate(promise) {
      try {
        applyResponse(await promise)
      } catch (error) {
        reportError(error)
      }
    }

    function setBusy(busy) {
      state.busy = busy
      if (elements.copyMarkdown) elements.copyMarkdown.disabled = busy
      if (elements.exportMarkdown) elements.exportMarkdown.disabled = busy
    }

    // ---------- source pane ----------

    function positionFramesLayer() {
      const stage = elements.sourceStage
      const image = elements.sourceImage
      if (!stage || !image) return
      const stageRect = stage.getBoundingClientRect()
      const imageRect = image.getBoundingClientRect()
      if (!imageRect.width || !imageRect.height) return
      const frames = elements.sourceFrames
      frames.style.left = (imageRect.left - stageRect.left + stage.scrollLeft) + 'px'
      frames.style.top = (imageRect.top - stageRect.top + stage.scrollTop) + 'px'
      frames.style.width = imageRect.width + 'px'
      frames.style.height = imageRect.height + 'px'
      frames.style.right = 'auto'
      frames.style.bottom = 'auto'
    }

    function renderFrames() {
      const frames = elements.sourceFrames
      const region = currentRegion()
      frames.replaceChildren()
      frames.classList.toggle('is-drawing', state.draw !== null)
      elements.view.classList.toggle('is-drawing', state.draw !== null)
      if (!state.result || !region) return
      positionFramesLayer()
      for (const block of state.result.blocks) {
        if (block.regionId !== region.id || !block.bbox) continue
        if (!(region.width > 0) || !(region.height > 0)) continue
        const frame = createElement(documentRef, 'div', 'document-frame')
        frame.dataset.type = block.type
        frame.dataset.blockId = block.id
        frame.style.left = ratioPercent(block.bbox.x0, region.width)
        frame.style.top = ratioPercent(block.bbox.y0, region.height)
        frame.style.width = ratioPercent(block.bbox.x1 - block.bbox.x0, region.width)
        frame.style.height = ratioPercent(block.bbox.y1 - block.bbox.y0, region.height)
        frame.append(createElement(documentRef, 'span', 'document-frame-number', String(block.order)))
        frame.addEventListener('click', (event) => {
          event.stopPropagation()
          selectBlock(block.id)
        })
        if (state.selectedBlockId === block.id) frame.classList.add('is-selected')
        frames.append(frame)
      }
      if (state.frameEdit) renderFrameEditOverlay(frames, region)
    }

    function selectRegion(regionId) {
      const list = regions()
      const region = list.find((item) => item.id === regionId) || list[0] || null
      if (!region) return
      state.regionId = region.id
      if (elements.regionSelect) elements.regionSelect.value = region.id
      const source = String(region.dataUrl || '')
      if (elements.sourceImage.getAttribute('src') !== source) {
        elements.sourceImage.onload = () => {
          positionFramesLayer()
          renderFrames()
        }
        elements.sourceImage.src = source
      }
      if (elements.sourceSize) {
        elements.sourceSize.textContent = region.width > 0 && region.height > 0
          ? t('recognition.document.figure.size', { width: region.width, height: region.height })
          : ''
      }
      renderFrames()
    }

    function updateActivePane(pane) {
      state.activePane = pane === 'result' ? 'result' : 'source'
      if (elements.panes) elements.panes.dataset.activePane = state.activePane
      if (!elements.tabs) return
      for (const tab of elements.tabs.querySelectorAll('[data-document-tab]')) {
        tab.setAttribute('aria-selected', String(tab.dataset.documentTab === state.activePane))
      }
    }

    function selectBlock(blockId) {
      const block = blockById(blockId)
      if (!block) return
      state.selectedBlockId = blockId
      if (block.regionId && block.regionId !== state.regionId) selectRegion(block.regionId)
      renderFrames()
      for (const node of elements.blocks.querySelectorAll('.document-block')) {
        node.classList.toggle('is-selected', node.dataset.blockId === blockId)
      }
      const node = elements.blocks.querySelector('[data-block-id="' + blockId + '"]')
      if (node) {
        node.classList.add('is-selected')
        if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
      }
      if (elements.view.classList.contains('is-narrow')) updateActivePane('result')
    }

    // ---------- drawing on the source image ----------

    function currentRegionPoint(event) {
      const region = currentRegion()
      const image = elements.sourceImage
      if (!region || !image || !(region.width > 0) || !(region.height > 0)) return null
      const rect = image.getBoundingClientRect()
      if (!rect.width || !rect.height) return null
      const x = Math.round((event.clientX - rect.left) / rect.width * region.width)
      const y = Math.round((event.clientY - rect.top) / rect.height * region.height)
      return { x: clamp(x, 0, region.width), y: clamp(y, 0, region.height) }
    }

    function drawBox() {
      const draw = state.draw
      if (!draw || !draw.start || !draw.current) return null
      const region = currentRegion()
      if (!region) return null
      const box = {
        x0: Math.min(draw.start.x, draw.current.x),
        y0: Math.min(draw.start.y, draw.current.y),
        x1: Math.max(draw.start.x, draw.current.x),
        y1: Math.max(draw.start.y, draw.current.y)
      }
      if (box.x1 - box.x0 < MIN_DRAW_PX || box.y1 - box.y0 < MIN_DRAW_PX) return null
      return {
        x0: clamp(box.x0, 0, region.width),
        y0: clamp(box.y0, 0, region.height),
        x1: clamp(box.x1, 0, region.width),
        y1: clamp(box.y1, 0, region.height)
      }
    }

    function renderDrawPreview() {
      const preview = elements.sourceFrames.querySelector('.document-draw-preview')
      const draw = state.draw
      const region = currentRegion()
      if (!preview || !draw || !draw.start || !draw.current || !region) return
      const box = {
        x0: Math.min(draw.start.x, draw.current.x),
        y0: Math.min(draw.start.y, draw.current.y),
        x1: Math.max(draw.start.x, draw.current.x),
        y1: Math.max(draw.start.y, draw.current.y)
      }
      preview.style.left = ratioPercent(box.x0, region.width)
      preview.style.top = ratioPercent(box.y0, region.height)
      preview.style.width = ratioPercent(box.x1 - box.x0, region.width)
      preview.style.height = ratioPercent(box.y1 - box.y0, region.height)
    }

    function startDraw(kind, target = {}) {
      const list = regions()
      const targetRegion = target.regionId ? list.find((region) => region.id === target.regionId) : null
      if (targetRegion && targetRegion.id !== state.regionId) selectRegion(targetRegion.id)
      state.frameEdit = null
      state.draw = { kind, target: { ...target }, start: null, current: null }
      renderFrames()
      if (elements.sourceStage && typeof elements.sourceStage.focus === 'function') elements.sourceStage.focus()
    }

    function cancelDraw() {
      state.draw = null
      renderFrames()
    }

    async function finishDraw(box) {
      const draw = state.draw
      state.draw = null
      elements.view.classList.remove('is-drawing')
      if (!draw) return
      if (draw.kind === 'replace') {
        return mutate(api.documentReplaceFigure({ requestId: state.requestId, blockId: draw.target.blockId, box }))
      }
      if (draw.kind === 'insert') {
        return mutate(api.documentInsertFigure({
          requestId: state.requestId,
          regionId: draw.target.regionId,
          afterBlockId: draw.target.afterBlockId,
          box
        }))
      }
      if (draw.target.figureId) {
        return mutate(api.documentFigureFrame({
          requestId: state.requestId,
          figureId: draw.target.figureId,
          blockId: draw.target.blockId,
          box
        }))
      }
      return mutate(api.documentReplaceFigure({ requestId: state.requestId, blockId: draw.target.blockId, box }))
    }

    function onStagePointerDown(event) {
      if (!state.draw || event.button !== 0) return
      const point = currentRegionPoint(event)
      if (!point) return
      state.draw.start = point
      state.draw.current = point
      const preview = createElement(documentRef, 'div', 'document-draw-preview')
      elements.sourceFrames.append(preview)
      if (elements.sourceStage.setPointerCapture) {
        try {
          elements.sourceStage.setPointerCapture(event.pointerId)
        } catch {
          // A pointer without capture still moves; the document listeners below handle it.
        }
      }
      renderDrawPreview()
      event.preventDefault()
    }

    function onStagePointerMove(event) {
      if (!state.draw || !state.draw.start) return
      const point = currentRegionPoint(event)
      if (!point) return
      state.draw.current = point
      renderDrawPreview()
    }

    function onStagePointerUp(event) {
      if (!state.draw || !state.draw.start) return
      const point = currentRegionPoint(event)
      if (point) state.draw.current = point
      const box = drawBox()
      const preview = elements.sourceFrames.querySelector('.document-draw-preview')
      if (preview) preview.remove()
      if (!box) {
        state.draw.start = null
        state.draw.current = null
        return
      }
      finishDraw(box)
    }

    // ---------- frame adjust (edge handles, Enter applies, Escape restores) ----------

    function startFrameEdit(block) {
      const figure = figureForBlock(block)
      if (!figure || !figure.bbox) {
        startDraw('frame', { figureId: figure ? figure.id : '', blockId: block.id, regionId: block.regionId })
        return
      }
      state.draw = null
      state.frameEdit = {
        figureId: figure.id,
        blockId: block.id,
        regionId: figure.regionId,
        box: { ...figure.bbox },
        node: null
      }
      renderFrames()
    }

    function renderFrameEditOverlay(frames, region) {
      const edit = state.frameEdit
      const overlay = createElement(documentRef, 'div', 'document-frame-edit')
      overlay.style.left = ratioPercent(edit.box.x0, region.width)
      overlay.style.top = ratioPercent(edit.box.y0, region.height)
      overlay.style.width = ratioPercent(edit.box.x1 - edit.box.x0, region.width)
      overlay.style.height = ratioPercent(edit.box.y1 - edit.box.y0, region.height)
      for (const handle of ['nw', 'ne', 'sw', 'se']) {
        const node = createElement(documentRef, 'div', 'document-frame-handle')
        node.dataset.handle = handle
        node.addEventListener('pointerdown', (event) => beginHandleDrag(event, handle))
        overlay.append(node)
      }
      edit.node = overlay
      frames.append(overlay)
      const actions = createElement(documentRef, 'div', 'document-figure-actions')
      const apply = createElement(documentRef, 'button', '', t('recognition.document.figure.apply'))
      apply.type = 'button'
      apply.addEventListener('click', applyFrameEdit)
      const cancel = createElement(documentRef, 'button', '', t('recognition.document.figure.cancel'))
      cancel.type = 'button'
      cancel.addEventListener('click', cancelFrameEdit)
      actions.append(apply, cancel)
      actions.style.position = 'absolute'
      actions.style.left = ratioPercent(edit.box.x0, region.width)
      actions.style.top = 'calc(' + ratioPercent(edit.box.y1, region.height) + ' + 6px)'
      actions.style.pointerEvents = 'auto'
      actions.dataset.frameEditActions = 'true'
      frames.append(actions)
    }

    function updateFrameEditOverlay() {
      const edit = state.frameEdit
      const region = currentRegion()
      if (!edit || !edit.node || !region) return
      edit.node.style.left = ratioPercent(edit.box.x0, region.width)
      edit.node.style.top = ratioPercent(edit.box.y0, region.height)
      edit.node.style.width = ratioPercent(edit.box.x1 - edit.box.x0, region.width)
      edit.node.style.height = ratioPercent(edit.box.y1 - edit.box.y0, region.height)
    }

    function beginHandleDrag(event, handle) {
      const edit = state.frameEdit
      const region = currentRegion()
      if (!edit || !region) return
      const start = currentRegionPoint(event)
      if (!start) return
      const startBox = { ...edit.box }
      event.preventDefault()
      event.stopPropagation()
      const onMove = (moveEvent) => {
        const point = currentRegionPoint(moveEvent)
        if (!point) return
        const dx = point.x - start.x
        const dy = point.y - start.y
        const box = { ...startBox }
        if (handle.includes('w')) box.x0 = clamp(startBox.x0 + dx, 0, box.x1 - MIN_DRAW_PX)
        if (handle.includes('e')) box.x1 = clamp(startBox.x1 + dx, box.x0 + MIN_DRAW_PX, region.width)
        if (handle.includes('n')) box.y0 = clamp(startBox.y0 + dy, 0, box.y1 - MIN_DRAW_PX)
        if (handle.includes('s')) box.y1 = clamp(startBox.y1 + dy, box.y0 + MIN_DRAW_PX, region.height)
        edit.box = box
        updateFrameEditOverlay()
      }
      const onUp = () => {
        documentRef.removeEventListener('pointermove', onMove)
        documentRef.removeEventListener('pointerup', onUp)
      }
      documentRef.addEventListener('pointermove', onMove)
      documentRef.addEventListener('pointerup', onUp)
    }

    async function applyFrameEdit() {
      const edit = state.frameEdit
      if (!edit) return
      const box = { ...edit.box }
      state.frameEdit = null
      renderFrames()
      await mutate(api.documentFigureFrame({
        requestId: state.requestId,
        figureId: edit.figureId,
        blockId: edit.blockId,
        box
      }))
    }

    function cancelFrameEdit() {
      state.frameEdit = null
      renderFrames()
    }

    // ---------- result pane ----------

    function buildBlockText(block) {
      const text = createElement(documentRef, 'div', 'document-block-text', block.text || '')
      text.setAttribute('contenteditable', 'true')
      text.setAttribute('spellcheck', 'false')
      text.setAttribute('role', 'textbox')
      text.setAttribute('aria-label', t('recognition.document.type.' + block.type))
      text.addEventListener('blur', () => {
        const value = text.textContent || ''
        if (value === (block.text || '')) return
        mutate(api.documentBlock({ requestId: state.requestId, blockId: block.id, patch: { text: value } }))
      })
      return text
    }

    function renderFormulaPreview(preview, latex) {
      preview.replaceChildren()
      const source = String(latex == null ? '' : latex).trim()
      if (!source) {
        preview.append(createElement(documentRef, 'div', 'document-formula-error', t('recognition.document.formula.empty')))
        return
      }
      const mathml = root.latexMathml
      if (!mathml || typeof mathml.renderMathML !== 'function') {
        preview.append(createElement(documentRef, 'div', 'document-formula-source-fallback', source))
        return
      }
      const rendered = mathml.renderMathML(source, { display: 'block' })
      if (rendered.ok) {
        preview.innerHTML = rendered.mathml
        return
      }
      // Never leave the card blank: keep the failing source visible next to the reason so
      // an unsupported command can still be copied or repaired in the editor.
      preview.append(createElement(documentRef, 'div', 'document-formula-error',
        t('recognition.document.formula.preview-failed') + ' · ' + String(rendered.code || '')))
      preview.append(createElement(documentRef, 'div', 'document-formula-source-fallback', source))
    }

    function linearTextOf(block) {
      const composer = root.documentRecognition
      if (composer && typeof composer.linearizeLatex === 'function') return composer.linearizeLatex(block.latex || '')
      return block.linearText || ''
    }

    async function saveFormula(blockId, textarea, preview, errorLine) {
      const latex = textarea.value
      try {
        const response = await api.documentFormula({ requestId: state.requestId, blockId, latex })
        if (response && response.ok === false) {
          textarea.classList.add('is-invalid')
          errorLine.textContent = response.code === 'invalid-latex'
            ? t('recognition.document.error.invalid-latex')
            : codeMessage(response.code)
          return
        }
        textarea.classList.remove('is-invalid')
        errorLine.textContent = ''
        if (applyQuiet(response)) {
          const updated = blockById(blockId)
          renderFormulaPreview(preview, updated ? updated.latex : latex)
        }
      } catch (error) {
        reportError(error)
      }
    }

    function buildFormulaBlock(block) {
      const grid = createElement(documentRef, 'div', 'document-formula')
      const sourceSide = createElement(documentRef, 'div', 'document-formula-source-side')
      sourceSide.append(createElement(documentRef, 'span', 'document-formula-label', t('recognition.document.formula.edit-label')))
      const textarea = createElement(documentRef, 'textarea', 'document-formula-source')
      // A layout answer that only transcribed the formula still has a source in block.text;
      // show it instead of an empty editor or an empty preview card.
      const source = String(block.latex || block.text || '')
      textarea.value = source
      textarea.setAttribute('aria-label', t('recognition.document.formula.edit-label'))
      const errorLine = createElement(documentRef, 'div', 'document-formula-error')
      sourceSide.append(textarea, errorLine)
      const actions = createElement(documentRef, 'div', 'document-formula-actions')
      const copyLatex = createElement(documentRef, 'button', '', t('recognition.document.formula.copy-latex'))
      copyLatex.type = 'button'
      copyLatex.addEventListener('click', () => copyText(textarea.value))
      const copyLinear = createElement(documentRef, 'button', '', t('recognition.document.formula.copy-linear'))
      copyLinear.type = 'button'
      copyLinear.addEventListener('click', () => {
        const current = blockById(block.id) || block
        const draft = textarea.value
        // Copy the linear form of what is on screen, not a stale saved source.
        copyText(current.latex === draft && current.linearText ? current.linearText : linearTextOf({ latex: draft }))
      })
      actions.append(copyLatex, copyLinear)
      sourceSide.append(actions)

      const previewSide = createElement(documentRef, 'div', 'document-formula-preview-side')
      previewSide.append(createElement(documentRef, 'span', 'document-formula-label', t('recognition.document.formula.preview-label')))
      const preview = createElement(documentRef, 'div', 'document-formula-preview')
      previewSide.append(preview)
      renderFormulaPreview(preview, source)
      // The preview is local and immediate; only persisting the source and the linear text
      // is debounced, so a slow recognizer never makes the card look frozen or blank.
      const scheduleSave = debounce(() => saveFormula(block.id, textarea, preview, errorLine), 250)
      textarea.addEventListener('input', () => {
        renderFormulaPreview(preview, textarea.value)
        scheduleSave()
      })
      grid.append(sourceSide, previewSide)
      return grid
    }

    function buildFigureBlock(block) {
      const wrapper = createElement(documentRef, 'figure', 'document-figure')
      const figure = figureForBlock(block)
      if (!figure || figure.status !== 'ok' || !figure.imageDataUrl) {
        const pending = createElement(documentRef, 'div', 'document-figure-pending')
        pending.append(createElement(documentRef, 'span', '', t('recognition.document.figure.pending')))
        const manual = createElement(documentRef, 'button', '', t('recognition.document.figure.manual'))
        manual.type = 'button'
        manual.addEventListener('click', () => startDraw('frame', {
          figureId: figure ? figure.id : '',
          blockId: block.id,
          regionId: block.regionId
        }))
        pending.append(manual)
        wrapper.append(pending)
        return wrapper
      }
      const viewport = createElement(documentRef, 'div', 'document-figure-viewport')
      const image = createElement(documentRef, 'img', 'document-figure-image')
      image.src = figure.imageDataUrl
      image.alt = block.text || figure.id
      image.draggable = false
      viewport.append(image)
      wrapper.append(viewport)
      wrapper.append(createElement(documentRef, 'div', 'document-figure-meta',
        t('recognition.document.figure.size', { width: figure.width, height: figure.height })))
      const actions = createElement(documentRef, 'div', 'document-figure-actions')
      const zoom = createElement(documentRef, 'button', '', t('recognition.document.figure.view-original'))
      zoom.type = 'button'
      zoom.addEventListener('click', () => {
        const original = wrapper.classList.toggle('is-original')
        zoom.textContent = t(original ? 'recognition.document.figure.fit' : 'recognition.document.figure.view-original')
      })
      const adjust = createElement(documentRef, 'button', '', t('recognition.document.figure.adjust'))
      adjust.type = 'button'
      adjust.addEventListener('click', () => startFrameEdit(block))
      const copy = createElement(documentRef, 'button', '', t('recognition.document.figure.copy'))
      copy.type = 'button'
      copy.addEventListener('click', () => copyFigure(figure.id))
      const save = createElement(documentRef, 'button', '', t('recognition.document.figure.save'))
      save.type = 'button'
      save.addEventListener('click', () => saveFigure(figure.id))
      actions.append(zoom, adjust, copy, save)
      wrapper.append(actions)
      return wrapper
    }

    function buildBlockControls(block) {
      const controls = createElement(documentRef, 'div', 'document-block-controls')
      const typeSelect = createElement(documentRef, 'select', 'document-block-type')
      typeSelect.setAttribute('aria-label', t('recognition.document.block.type-label'))
      for (const type of BLOCK_TYPES) {
        const option = createElement(documentRef, 'option', '', t('recognition.document.type.' + type))
        option.value = type
        if (type === block.type) option.selected = true
        typeSelect.append(option)
      }
      typeSelect.addEventListener('change', () => {
        mutate(api.documentBlock({ requestId: state.requestId, blockId: block.id, patch: { type: typeSelect.value } }))
      })
      const total = state.result ? state.result.blocks.length : block.order
      const up = createElement(documentRef, 'button', '', t('recognition.document.block.move-up'))
      up.type = 'button'
      up.disabled = block.order <= 1
      up.addEventListener('click', () => mutate(api.documentMoveBlock({
        requestId: state.requestId,
        blockId: block.id,
        targetIndex: block.order - 2
      })))
      const down = createElement(documentRef, 'button', '', t('recognition.document.block.move-down'))
      down.type = 'button'
      down.disabled = block.order >= total
      down.addEventListener('click', () => mutate(api.documentMoveBlock({
        requestId: state.requestId,
        blockId: block.id,
        targetIndex: block.order
      })))
      controls.append(typeSelect, up, down)
      if (block.type !== 'figure') {
        const replace = createElement(documentRef, 'button', '', t('recognition.document.figure.replace'))
        replace.type = 'button'
        replace.addEventListener('click', () => startDraw('replace', { blockId: block.id, regionId: block.regionId }))
        controls.append(replace)
      }
      const insert = createElement(documentRef, 'button', '', t('recognition.document.figure.insert'))
      insert.type = 'button'
      insert.addEventListener('click', () => startDraw('insert', { afterBlockId: block.id, regionId: block.regionId }))
      controls.append(insert)
      return controls
    }

    function buildBlock(block) {
      const wrapper = createElement(documentRef, 'article', 'document-block document-block-' + block.type)
      wrapper.dataset.blockId = block.id
      wrapper.dataset.type = block.type
      wrapper.setAttribute('role', 'listitem')
      if (state.selectedBlockId === block.id) wrapper.classList.add('is-selected')
      wrapper.addEventListener('click', (event) => {
        if (event.target === wrapper) selectBlock(block.id)
      })
      const head = createElement(documentRef, 'div', 'document-block-head')
      head.append(createElement(documentRef, 'span', 'document-block-type-chip', t('recognition.document.type.' + block.type)))
      head.append(createElement(documentRef, 'span', 'document-block-order', '#' + block.order))
      head.append(buildBlockControls(block))
      wrapper.append(head)
      if (block.type === 'formula') wrapper.append(buildFormulaBlock(block))
      else if (block.type === 'figure') wrapper.append(buildFigureBlock(block))
      else wrapper.append(buildBlockText(block))
      if (block.issues && block.issues.length) {
        wrapper.append(createElement(documentRef, 'div', 'document-block-issues',
          block.issues.map((code) => issueLabel(code)).join(' · ')))
      }
      return wrapper
    }

    function buildRegionBanner() {
      if (!state.result) return null
      const failedRegions = state.result.regions.filter((region) => region.status === 'failed' || region.lastError)
      if (!failedRegions.length) return null
      const banner = createElement(documentRef, 'div', 'document-region-banner')
      for (const region of failedRegions) {
        const row = createElement(documentRef, 'div', 'document-region-banner-row')
        const code = (region.lastError && region.lastError.code) || region.error || 'unknown'
        row.append(createElement(documentRef, 'span', '', t('recognition.document.block.region-error', { code })))
        const retry = createElement(documentRef, 'button', '', t('recognition.document.block.retry'))
        retry.type = 'button'
        retry.addEventListener('click', () => {
          retry.disabled = true
          mutate(api.documentRetry({ requestId: state.requestId, regionId: region.id }))
        })
        row.append(retry)
        banner.append(row)
      }
      return banner
    }

    function buildWarningLine() {
      if (!state.result || !Array.isArray(state.result.warnings) || !state.result.warnings.length) return null
      const codes = []
      for (const warning of state.result.warnings) {
        if (!warning || !warning.code || codes.includes(warning.code)) continue
        codes.push(warning.code)
      }
      if (!codes.length) return null
      return createElement(documentRef, 'div', 'document-block-issues', codes.map((code) => issueLabel(code)).join(' · '))
    }

    function renderRegionOptions() {
      if (!elements.regionSelect) return
      const list = regions()
      elements.regionSelect.replaceChildren()
      elements.regionSelect.classList.toggle('hidden', list.length <= 1)
      list.forEach((region, index) => {
        const option = createElement(documentRef, 'option', '',
          region.label || t('recognition.document.source.region-option', { number: index + 1 }))
        option.value = region.id
        elements.regionSelect.append(option)
      })
      if (state.regionId) elements.regionSelect.value = state.regionId
    }

    function render() {
      renderRegionOptions()
      renderFrames()
      const container = elements.blocks
      container.replaceChildren()
      const banner = buildRegionBanner()
      if (banner) container.append(banner)
      const warnings = buildWarningLine()
      if (warnings) container.append(warnings)
      const list = state.result ? state.result.blocks : []
      if (!list.length) {
        container.append(makeStatusLine(t('recognition.document.result.empty')))
      } else {
        const fragment = documentRef.createDocumentFragment()
        for (const block of list) fragment.append(buildBlock(block))
        container.append(fragment)
      }
      if (elements.resultMeta && state.result) {
        elements.resultMeta.textContent = t('recognition.document.summary.blocks', {
          blocks: list.length,
          figures: state.result.figures.length
        })
      }
      if (state.frameEdit) updateFrameEditOverlay()
    }

    // ---------- actions ----------

    async function copyText(value) {
      try {
        await api.copyText(String(value == null ? '' : value))
      } catch (error) {
        reportError(error)
      }
    }

    async function copyFigure(figureId) {
      try {
        const copied = await api.documentCopyFigure({ requestId: state.requestId, figureId })
        if (!copied) reportCode('invalid-image')
      } catch (error) {
        reportError(error)
      }
    }

    async function saveFigure(figureId) {
      try {
        const receipt = await api.documentSaveFigure({ requestId: state.requestId, figureId })
        if (receipt) notifyExported(receipt)
      } catch (error) {
        reportError(error)
      }
    }

    async function copyMarkdown() {
      if (!state.result || state.busy) return
      const composer = root.documentRecognition
      if (!composer || typeof composer.composeMarkdown !== 'function') return
      const markdown = composer.composeMarkdown(state.result.blocks, {
        assetBaseName: COPY_MARKDOWN_BASE,
        assetDirectoryName: COPY_MARKDOWN_BASE + '_images'
      })
      await copyText(markdown)
    }

    async function exportMarkdown() {
      if (!state.result || state.busy) return
      setBusy(true)
      try {
        const exported = await api.documentExport({ requestId: state.requestId })
        if (!exported) return
        if (exported.ok === false) {
          reportCode(exported.code)
          return
        }
        if (exported.receipt) notifyExported(exported.receipt)
      } catch (error) {
        reportError(error)
      } finally {
        setBusy(false)
      }
    }

    // ---------- mounting ----------

    function mount(initData) {
      state.init = initData && typeof initData === 'object' ? initData : {}
      const list = regions()
      state.regionId = list.length ? list[0].id : ''
      state.requestId = 'document-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
      renderRegionOptions()
      if (state.regionId) selectRegion(state.regionId)
      updateActivePane('source')
      const selections = list.map((_region, index) => index)
      const confirmation = documentRef.createElement('section')
      const provider = state.init.provider
      confirmation.append(makeStatusLine(provider
        ? t('recognition.document.review.destination', { name: provider.name, model: provider.model })
        : t('recognition.document.error.no-provider')))
      const rows = documentRef.createElement('ol')
      const confirm = documentRef.createElement('button')
      confirm.type = 'button'
      confirm.textContent = t(provider ? 'recognition.document.review.submit' : 'recognition.document.review.local')
      const add = documentRef.createElement('button')
      add.type = 'button'
      add.textContent = t('recognition.document.review.add')
      const preview = documentRef.createElement('div')
      preview.className = 'document-frame-box'
      let drawing = false
      let start = null
      const position = (event) => {
        const box = elements.sourceImage.getBoundingClientRect()
        const clamp = (value) => Math.max(0, Math.min(1, value))
        return [clamp((event.clientX - box.x) / box.width), clamp((event.clientY - box.y) / box.height)]
      }
      const showCrop = (crop) => {
        preview.style.left = (crop[0] * 100) + '%'
        preview.style.top = (crop[1] * 100) + '%'
        preview.style.width = ((crop[2] - crop[0]) * 100) + '%'
        preview.style.height = ((crop[3] - crop[1]) * 100) + '%'
        elements.sourceFrames.replaceChildren(preview)
      }
      const area = (point) => [Math.min(start[0], point[0]), Math.min(start[1], point[1]),
        Math.max(start[0], point[0]), Math.max(start[1], point[1])]
      const begin = (event) => {
        if (!drawing || event.button !== 0 || event.target !== elements.sourceImage) return
        start = position(event)
        event.preventDefault()
      }
      const move = (event) => { if (start) showCrop(area(position(event))) }
      const end = (event) => {
        if (!start) return
        const crop = area(position(event))
        const index = list.findIndex(({ id }) => id === state.regionId)
        start = null
        drawing = false
        elements.view.classList.remove('is-drawing')
        if (index >= 0 && crop[2] - crop[0] >= .01 && crop[3] - crop[1] >= .01 && selections.length < 12) {
          selections.push({ index, crop })
          renderSelections()
        }
      }
      const clearDrawing = () => {
        elements.sourceStage.removeEventListener('pointerdown', begin)
        documentRef.removeEventListener('pointermove', move)
        documentRef.removeEventListener('pointerup', end)
        elements.view.classList.remove('is-drawing')
        preview.remove()
      }
      elements.sourceStage.addEventListener('pointerdown', begin)
      documentRef.addEventListener('pointermove', move)
      documentRef.addEventListener('pointerup', end)
      add.onclick = () => { drawing = true; elements.view.classList.add('is-drawing'); updateActivePane('source') }
      function renderSelections() {
        rows.replaceChildren()
        for (const [order, selection] of selections.entries()) {
          const index = typeof selection === 'number' ? selection : selection.index
          const row = documentRef.createElement('li')
          const label = documentRef.createElement('button')
          label.type = 'button'
          label.textContent = t('recognition.document.region.number', { number: order + 1 })
          label.onclick = () => {
            selectRegion(list[index].id)
            if (selection.crop) showCrop(selection.crop)
            else preview.remove()
          }
          row.append(label)
          for (const [offset, direction] of [[-1, 'up'], [1, 'down']]) {
            const move = documentRef.createElement('button')
            move.type = 'button'
            move.textContent = t('recognition.document.review.' + direction)
            move.disabled = order + offset < 0 || order + offset >= selections.length
            move.onclick = () => {
              selections.splice(order, 1)
              selections.splice(order + offset, 0, selection)
              renderSelections()
            }
            row.append(move)
          }
          const remove = documentRef.createElement('button')
          remove.type = 'button'
          remove.textContent = t('recognition.document.review.remove')
          remove.onclick = () => { selections.splice(order, 1); renderSelections() }
          row.append(remove)
          rows.append(row)
        }
        confirm.disabled = selections.length === 0
        add.disabled = selections.length >= 12
      }
      const reset = documentRef.createElement('button')
      reset.type = 'button'
      reset.textContent = t('recognition.document.review.reset')
      reset.onclick = () => { selections.splice(0, selections.length, ...list.map((_region, index) => index)); renderSelections() }
      confirmation.append(rows, add, reset, confirm)
      elements.blocks.replaceChildren(confirmation)
      renderSelections()
      confirm.onclick = () => {
        if (!selections.length || state.busy) return
        clearDrawing()
        void analyzeSelections(list, selections.slice(), !provider)
      }
    }

    async function analyzeSelections(list, selection, local) {
      elements.blocks.replaceChildren(makeStatusLine(t('recognition.document.status.analyzing')))
      notify({
        status: 'running',
        blocks: [],
        figures: [],
        regions: selection.map((item) => ({ ...list[typeof item === 'number' ? item : item.index], status: 'running' }))
      })
      setBusy(true)
      try {
        const response = await api.documentRun({ requestId: state.requestId, regions: selection, local })
        if (Array.isArray(response?.previewRegions)) {
          state.init = { ...state.init, regions: response.previewRegions }
          state.regionId = response.previewRegions[0]?.id || ''
          renderRegionOptions()
          if (state.regionId) selectRegion(state.regionId)
        }
        applyResponse(response)
      } catch (error) {
        reportError(error)
      } finally {
        setBusy(false)
      }
    }

    function refreshLanguage() {
      renderRegionOptions()
      if (state.result) {
        notify(state.result)
        render()
      } else if (state.busy) {
        elements.blocks.replaceChildren(makeStatusLine(t('recognition.document.status.analyzing')))
      }
      updateActivePane(state.activePane)
    }

    function unmount() {
      state.result = null
      state.draw = null
      state.frameEdit = null
      elements.view.classList.remove('is-drawing')
    }

    // ---------- wiring ----------

    const drawHandler = (event) => onStagePointerDown(event)
    elements.sourceStage.addEventListener('pointerdown', drawHandler)
    documentRef.addEventListener('pointermove', onStagePointerMove)
    documentRef.addEventListener('pointerup', onStagePointerUp)
    documentRef.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        if (state.draw) {
          cancelDraw()
          event.preventDefault()
        } else if (state.frameEdit) {
          cancelFrameEdit()
          event.preventDefault()
        }
        return
      }
      if (event.key === 'Enter' && state.frameEdit) {
        applyFrameEdit()
        event.preventDefault()
      }
    })
    if (elements.regionSelect) {
      elements.regionSelect.addEventListener('change', () => selectRegion(elements.regionSelect.value))
    }
    if (elements.copyMarkdown) elements.copyMarkdown.addEventListener('click', copyMarkdown)
    if (elements.exportMarkdown) elements.exportMarkdown.addEventListener('click', exportMarkdown)
    if (elements.splitter) {
      elements.splitter.addEventListener('pointerdown', (event) => {
        event.preventDefault()
        const panesRect = elements.panes.getBoundingClientRect()
        if (!panesRect.width) return
        const onMove = (moveEvent) => {
          const ratio = (moveEvent.clientX - panesRect.left) / panesRect.width * 100
          elements.view.style.setProperty('--document-split', clamp(ratio, MIN_SPLIT_PERCENT, MAX_SPLIT_PERCENT).toFixed(2) + '%')
        }
        const onUp = () => {
          documentRef.removeEventListener('pointermove', onMove)
          documentRef.removeEventListener('pointerup', onUp)
        }
        documentRef.addEventListener('pointermove', onMove)
        documentRef.addEventListener('pointerup', onUp)
      })
      elements.splitter.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        const computed = root.getComputedStyle ? root.getComputedStyle(elements.view) : null
        const current = computed ? Number.parseFloat(computed.getPropertyValue('--document-split')) : NaN
        const base = Number.isFinite(current) ? current : DEFAULT_SPLIT_PERCENT
        const next = clamp(base + (event.key === 'ArrowLeft' ? -2 : 2), MIN_SPLIT_PERCENT, MAX_SPLIT_PERCENT)
        elements.view.style.setProperty('--document-split', next + '%')
      })
    }
    if (root.matchMedia) {
      const query = root.matchMedia('(max-width: 719px)')
      const updateNarrow = () => {
        elements.view.classList.toggle('is-narrow', !!query.matches)
        updateActivePane(state.activePane)
      }
      updateNarrow()
      if (typeof query.addEventListener === 'function') query.addEventListener('change', updateNarrow)
      else if (typeof query.addListener === 'function') query.addListener(updateNarrow)
    }
    if (elements.tabs) {
      for (const tab of elements.tabs.querySelectorAll('[data-document-tab]')) {
        tab.addEventListener('click', () => updateActivePane(tab.dataset.documentTab))
      }
    }
    updateActivePane('source')

    return { mount, refreshLanguage, unmount }
  }

  root.recognitionDocument = { createDocumentView }
})(typeof globalThis === 'object' ? globalThis : window)
