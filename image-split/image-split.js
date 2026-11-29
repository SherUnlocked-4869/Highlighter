'use strict'

// Image-split editor renderer.
//
// The pure geometry lives in shared/image-split.js (loaded before this file); this
// script owns only the canvas view, the parameter rail and the export receipt. The
// preview is always drawn from bounded tiles requested through the preload API, so
// even a 200x70000 source image is never turned into one giant canvas.

/* global t, setLanguage, applyTranslations, Image */

const splitApi = window.imageSplitAPI
const canvas = document.getElementById('canvas')
const context = canvas.getContext('2d')
const viewport = document.getElementById('viewport')
const rulerTop = document.getElementById('rulerTop')
const rulerLeft = document.getElementById('rulerLeft')
const emptyState = document.getElementById('empty')
const statusElement = document.getElementById('status')
const imageSizeElement = document.getElementById('imageSize')
const formatElement = document.getElementById('format')
const countInput = document.getElementById('count')
const unitSelect = document.getElementById('unit')
const stepInput = document.getElementById('step')
const positionInput = document.getElementById('position')
const applyPositionButton = document.getElementById('applyPosition')
const undoButton = document.getElementById('undo')
const redoButton = document.getElementById('redo')
const resetButton = document.getElementById('reset')
const restoreEqualButton = document.getElementById('restoreEqual')
const adoptButton = document.getElementById('adopt')
const toggleBoxesButton = document.getElementById('toggleBoxes')
const selectAllInput = document.getElementById('selectAll')
const selectedCountElement = document.getElementById('selectedCount')
const warningsElement = document.getElementById('warnings')
const exportButton = document.getElementById('export')
const progressBar = document.getElementById('progressBar')
const progressText = document.getElementById('progressText')
const fitButton = document.getElementById('fit')
const actualSizeButton = document.getElementById('actualSize')
const openButton = document.getElementById('open')
const closeButton = document.getElementById('close')
const modeConfirm = document.getElementById('modeConfirm')
const modeKeepButton = document.getElementById('modeKeep')
const modeRecomputeButton = document.getElementById('modeRecompute')
const modeButtons = Array.prototype.slice.call(document.querySelectorAll('[data-mode]'))
const axisButtons = Array.prototype.slice.call(document.querySelectorAll('[data-axis]'))

const HIT_PX = 10
const HISTORY_LIMIT = 50
const TILE_DEBOUNCE_MS = 90
const FULL_PREVIEW_EDGE = 2048
const DEFAULT_PARAMS = {
  vertical: { count: 2, step: 300, unit: 'pixels' },
  horizontal: { count: 3, step: 300, unit: 'pixels' }
}

let initData = null
let info = null
let state = null
let layout = { scale: 1, offsetX: 0, offsetY: 0 }
let devicePixelRatioValue = 1
let fullPreview = null
let viewTile = null
let lastTileKey = ''
let tileLoading = false
let tileTimer = 0
let selectedCut = { axis: '', index: -1 }
let drag = null
let hoverCut = null
let showBoxes = false
let ocrBoxes = []
let ocrWarning = ''
let profilesLoaded = { vertical: false, horizontal: false }
let smartRequest = null
let analyzedBands = ''
let history = []
let future = []
let exporting = false
let retryPlan = null
let retryLayout = ''
let progress = null
let statusState = { key: 'image-split.status.loading' }
let pendingMode = ''
let suppressControls = false
let renderPending = false

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value
}

function viewSize() {
  return { width: Math.max(1, viewport.clientWidth), height: Math.max(1, viewport.clientHeight) }
}

function cssVar(name, fallback) {
  try {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
    return value || fallback
  } catch {
    return fallback
  }
}

const colors = {
  primary: () => cssVar('--split-primary', '#e5a44c'),
  text: () => cssVar('--split-text', '#ece9e4'),
  dim: () => cssVar('--split-dim', '#a8a29a'),
  warn: () => cssVar('--split-warn', '#f0a33a'),
  line: () => cssVar('--split-line', '#3a3a42'),
  surface: () => cssVar('--split-surface', '#26262b'),
  bg: () => cssVar('--split-bg', '#1b1b1e')
}

// ---------------------------------------------------------------- coordinates

function imageToScreen(x, y) {
  return { x: layout.offsetX + x * layout.scale, y: layout.offsetY + y * layout.scale }
}

function screenToImage(x, y) {
  return { x: (x - layout.offsetX) / layout.scale, y: (y - layout.offsetY) / layout.scale }
}

function clampView() {
  if (!info) return
  const view = viewSize()
  const width = info.width * layout.scale
  const height = info.height * layout.scale
  if (width <= view.width) layout.offsetX = (view.width - width) / 2
  else layout.offsetX = clamp(layout.offsetX, view.width - width, 0)
  if (height <= view.height) layout.offsetY = (view.height - height) / 2
  else layout.offsetY = clamp(layout.offsetY, view.height - height, 0)
}

function fitToWindow() {
  if (!info) return
  const view = viewSize()
  layout.scale = Math.max(0.002, Math.min(view.width / info.width, view.height / info.height, 1))
  clampView()
}

function setZoom(nextScale, anchorX, anchorY) {
  if (!info) return
  const view = viewSize()
  const anchor = typeof anchorX === 'number' ? { x: anchorX, y: anchorY } : { x: view.width / 2, y: view.height / 2 }
  const source = screenToImage(anchor.x, anchor.y)
  layout.scale = clamp(nextScale, 0.002, 8)
  layout.offsetX = anchor.x - source.x * layout.scale
  layout.offsetY = anchor.y - source.y * layout.scale
  clampView()
  scheduleRender()
  scheduleTile()
}

// ------------------------------------------------------------ preview loading

function decodeImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('The preview image could not be decoded'))
    image.src = dataUrl
  })
}

async function loadFullPreview() {
  try {
    const tile = await splitApi.preview({ x0: 0, y0: 0, x1: info.width, y1: info.height, maxEdge: FULL_PREVIEW_EDGE })
    fullPreview = { image: await decodeImage(tile.dataUrl), meta: tile }
  } catch (error) {
    fullPreview = null
    setErrorStatus([{ code: 'decode-failed', message: String(error && error.message ? error.message : error) }])
  }
}

function scheduleTile() {
  if (!info) return
  clearTimeout(tileTimer)
  tileTimer = setTimeout(requestViewTile, TILE_DEBOUNCE_MS)
}

async function requestViewTile() {
  if (!info || !fullPreview || tileLoading || !state) return
  const previewScale = fullPreview.meta.width / info.width
  if (layout.scale <= previewScale * 1.05) {
    viewTile = null
    lastTileKey = ''
    scheduleRender()
    return
  }
  const view = viewSize()
  const topLeft = screenToImage(0, 0)
  const bottomRight = screenToImage(view.width, view.height)
  const padX = Math.max(8, (bottomRight.x - topLeft.x) * 0.12)
  const padY = Math.max(8, (bottomRight.y - topLeft.y) * 0.12)
  const x0 = clamp(Math.floor(topLeft.x - padX), 0, info.width - 1)
  const y0 = clamp(Math.floor(topLeft.y - padY), 0, info.height - 1)
  const x1 = clamp(Math.ceil(bottomRight.x + padX), x0 + 1, info.width)
  const y1 = clamp(Math.ceil(bottomRight.y + padY), y0 + 1, info.height)
  const key = x0 + ':' + y0 + ':' + x1 + ':' + y1
  if (key === lastTileKey && viewTile) return
  tileLoading = true
  try {
    const tile = await splitApi.preview({ x0, y0, x1, y1, maxEdge: FULL_PREVIEW_EDGE })
    viewTile = { image: await decodeImage(tile.dataUrl), meta: tile }
    lastTileKey = key
  } catch {
    viewTile = null
  }
  tileLoading = false
  scheduleRender()
}

// --------------------------------------------------------------------- render

function scheduleRender() {
  if (renderPending) return
  renderPending = true
  requestAnimationFrame(() => {
    renderPending = false
    render()
  })
}

function resizeCanvases() {
  const view = viewSize()
  devicePixelRatioValue = window.devicePixelRatio || 1
  canvas.width = Math.max(1, Math.round(view.width * devicePixelRatioValue))
  canvas.height = Math.max(1, Math.round(view.height * devicePixelRatioValue))
  const topWidth = Math.max(1, Math.round(rulerTop.clientWidth * devicePixelRatioValue))
  const topHeight = Math.max(1, Math.round(rulerTop.clientHeight * devicePixelRatioValue))
  if (rulerTop.width !== topWidth) rulerTop.width = topWidth
  if (rulerTop.height !== topHeight) rulerTop.height = topHeight
  const leftWidth = Math.max(1, Math.round(rulerLeft.clientWidth * devicePixelRatioValue))
  const leftHeight = Math.max(1, Math.round(rulerLeft.clientHeight * devicePixelRatioValue))
  if (rulerLeft.width !== leftWidth) rulerLeft.width = leftWidth
  if (rulerLeft.height !== leftHeight) rulerLeft.height = leftHeight
}

function render() {
  if (!info || !state) {
    const view = viewSize()
    context.setTransform(devicePixelRatioValue, 0, 0, devicePixelRatioValue, 0, 0)
    context.clearRect(0, 0, view.width, view.height)
    return
  }
  const view = viewSize()
  context.setTransform(devicePixelRatioValue, 0, 0, devicePixelRatioValue, 0, 0)
  context.clearRect(0, 0, view.width, view.height)
  drawImageLayer()
  if (showBoxes) drawOcrBoxes()
  drawBlocks()
  drawCuts()
  drawRulers()
}

function drawImageLayer() {
  if (fullPreview && fullPreview.image) {
    const image = fullPreview.image
    const origin = imageToScreen(0, 0)
    const width = info.width * layout.scale
    const height = info.height * layout.scale
    context.imageSmoothingEnabled = layout.scale < 1
    context.drawImage(image, 0, 0, image.width, image.height, origin.x, origin.y, width, height)
  }
  if (viewTile && viewTile.image) {
    const meta = viewTile.meta
    const origin = imageToScreen(meta.x0, meta.y0)
    const width = (meta.x1 - meta.x0) * layout.scale
    const height = (meta.y1 - meta.y0) * layout.scale
    context.imageSmoothingEnabled = false
    context.drawImage(viewTile.image, 0, 0, viewTile.image.width, viewTile.image.height, origin.x, origin.y, width, height)
  }
}

function drawOcrBoxes() {
  if (!ocrBoxes.length) return
  context.save()
  context.strokeStyle = 'rgba(110, 170, 255, 0.7)'
  context.lineWidth = 1
  for (const box of ocrBoxes) {
    const topLeft = imageToScreen(box.x0, box.y0)
    const size = imageToScreen(box.x1, box.y1)
    context.strokeRect(topLeft.x, topLeft.y, size.x - topLeft.x, size.y - topLeft.y)
  }
  context.restore()
}

function blockLabel(block) {
  return t('image-split.block.label', { index: block.index + 1, width: block.width, height: block.height })
}

function drawBlocks() {
  const blocks = imageSplit.blocks(state)
  const primary = colors.primary()
  for (const block of blocks) {
    const topLeft = imageToScreen(block.x0, block.y0)
    const bottomRight = imageToScreen(block.x1, block.y1)
    const width = bottomRight.x - topLeft.x
    const height = bottomRight.y - topLeft.y
    if (width < 1 || height < 1) continue
    const visible = bottomRight.x > 0 && bottomRight.y > 0 && topLeft.x < viewSize().width && topLeft.y < viewSize().height
    if (!visible) continue
    if (block.selected) {
      context.save()
      context.fillStyle = 'rgba(229, 164, 76, 0.16)'
      context.fillRect(topLeft.x, topLeft.y, width, height)
      context.restore()
    }
    if (width >= 52 && height >= 22) {
      const label = blockLabel(block)
      context.save()
      context.font = '11px "Segoe UI", "Microsoft YaHei", system-ui, sans-serif'
      const textWidth = context.measureText(label).width
      context.fillStyle = block.selected ? 'rgba(229, 164, 76, 0.9)' : 'rgba(0, 0, 0, 0.55)'
      context.fillRect(topLeft.x + 3, topLeft.y + 3, textWidth + 8, 16)
      context.fillStyle = block.selected ? '#1a1205' : colors.text()
      context.fillText(label, topLeft.x + 7, topLeft.y + 15)
      context.restore()
    }
    context.save()
    context.strokeStyle = primary
    context.globalAlpha = 0.55
    context.lineWidth = 1
    context.strokeRect(topLeft.x + 0.5, topLeft.y + 0.5, Math.max(0, width - 1), Math.max(0, height - 1))
    context.restore()
    // Selection tick: drawn like a checkbox so the hover target and the exported
    // set are visually one thing.
    context.save()
    const boxSize = 13
    const boxX = topLeft.x + 4
    const boxY = topLeft.y + 22
    context.strokeStyle = primary
    context.lineWidth = 1.2
    context.strokeRect(boxX, boxY, boxSize, boxSize)
    if (block.selected) {
      context.fillStyle = primary
      context.fillRect(boxX, boxY, boxSize, boxSize)
      context.strokeStyle = '#1a1205'
      context.lineWidth = 1.8
      context.beginPath()
      context.moveTo(boxX + 2.5, boxY + 6.5)
      context.lineTo(boxX + 5.2, boxY + 9.5)
      context.lineTo(boxX + 10.5, boxY + 3.5)
      context.stroke()
    }
    context.restore()
  }
}

function cutStyle(cut, selected) {
  if (cut.kind === 'unsafe' && cut.confirmed !== true) return { color: colors.warn(), width: selected ? 2 : 1, dash: [6, 4] }
  if (selected) return { color: colors.primary(), width: 2, dash: [] }
  if (cut.kind === 'manual') return { color: colors.text(), width: 1, dash: [] }
  if (cut.kind === 'paragraph') return { color: colors.primary(), width: 1, dash: [] }
  return { color: colors.dim(), width: 1, dash: [] }
}

function drawCuts() {
  const view = viewSize()
  const axes = [
    { axis: 'vertical', origin: layout.offsetX, crossOrigin: layout.offsetY, crossLength: info.height * layout.scale },
    { axis: 'horizontal', origin: layout.offsetY, crossOrigin: layout.offsetX, crossLength: info.width * layout.scale }
  ]
  for (const entry of axes) {
    const cuts = state.cuts[entry.axis]
    cuts.forEach((cut, index) => {
      const selected = selectedCut.axis === entry.axis && selectedCut.index === index
      const hovered = !!hoverCut && hoverCut.axis === entry.axis && hoverCut.index === index
      const style = cutStyle(cut, selected || hovered)
      const at = entry.origin + cut.position * layout.scale
      context.save()
      context.strokeStyle = style.color
      context.lineWidth = style.width
      context.setLineDash(style.dash)
      context.beginPath()
      if (entry.axis === 'vertical') {
        context.moveTo(at + 0.5, Math.max(0, entry.crossOrigin))
        context.lineTo(at + 0.5, Math.min(view.height, entry.crossOrigin + entry.crossLength))
      } else {
        context.moveTo(Math.max(0, entry.crossOrigin), at + 0.5)
        context.lineTo(Math.min(view.width, entry.crossOrigin + entry.crossLength), at + 0.5)
      }
      context.stroke()
      context.restore()
      if (selected || hovered) {
        const label = cut.kind === 'unsafe' && cut.confirmed !== true
          ? t('image-split.cut.unsafe')
          : cut.kind === 'paragraph'
            ? t('image-split.cut.paragraph')
            : cut.kind === 'manual'
              ? t('image-split.cut.manual')
              : t('image-split.cut.line')
        context.save()
        context.font = '10px "Segoe UI", "Microsoft YaHei", system-ui, sans-serif'
        const textWidth = context.measureText(label).width
        let labelX = entry.axis === 'vertical' ? at + 8 : Math.max(4, entry.crossOrigin + 6)
        let labelY = entry.axis === 'vertical' ? Math.max(14, entry.crossOrigin + 12) : at - 6
        if (entry.axis === 'vertical' && labelX + textWidth > view.width) labelX = at - textWidth - 8
        if (labelY < 12) labelY = 12
        context.fillStyle = 'rgba(0, 0, 0, 0.65)'
        context.fillRect(labelX - 2, labelY - 10, textWidth + 6, 13)
        context.fillStyle = style.color
        context.fillText(label, labelX + 1, labelY)
        context.restore()
      }
    })
  }
}

function niceStep(rawStep) {
  const steps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000, 20000, 25000, 50000, 100000]
  for (const step of steps) if (step >= rawStep) return step
  return steps[steps.length - 1]
}

function drawRulers() {
  drawRuler('top')
  drawRuler('left')
}

function drawRuler(side) {
  const horizontal = side === 'top'
  const element = horizontal ? rulerTop : rulerLeft
  const dpr = devicePixelRatioValue
  const width = horizontal ? viewport.clientWidth : 22
  const height = horizontal ? 22 : viewport.clientHeight
  const limit = horizontal ? width : height
  const origin = horizontal ? layout.offsetX : layout.offsetY
  const sourceLength = horizontal ? info.width : info.height
  const ctx = element.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, width, height)
  ctx.fillStyle = colors.surface()
  ctx.fillRect(0, 0, width, height)
  const step = niceStep(56 / layout.scale)
  const first = Math.max(0, Math.floor((0 - origin) / layout.scale / step) * step)
  ctx.font = '9px "Segoe UI", "Microsoft YaHei", system-ui, sans-serif'
  ctx.fillStyle = colors.dim()
  ctx.strokeStyle = colors.line()
  ctx.lineWidth = 1
  for (let source = first; source <= sourceLength; source += step) {
    const at = Math.round(origin + source * layout.scale) + 0.5
    if (at < 0 || at > limit) continue
    ctx.beginPath()
    if (horizontal) {
      ctx.moveTo(at, 14)
      ctx.lineTo(at, 22)
      ctx.stroke()
      ctx.fillText(String(source), at + 2, 10)
    } else {
      ctx.moveTo(14, at)
      ctx.lineTo(22, at)
      ctx.stroke()
      ctx.save()
      ctx.translate(9, at - 2)
      ctx.rotate(-Math.PI / 2)
      ctx.fillText(String(source), 0, 0)
      ctx.restore()
    }
  }
  // Cut markers on the ruler so the user can see which edge a line is anchored to.
  const cuts = horizontal ? state.cuts.vertical : state.cuts.horizontal
  ctx.fillStyle = colors.primary()
  cuts.forEach((cut, index) => {
    const at = origin + cut.position * layout.scale
    if (at < 0 || at > limit) return
    const selected = selectedCut.axis === (horizontal ? 'vertical' : 'horizontal') && selectedCut.index === index
    ctx.beginPath()
    if (horizontal) {
      ctx.moveTo(at, selected ? 4 : 7)
      ctx.lineTo(at - 3, 13)
      ctx.lineTo(at + 3, 13)
    } else {
      ctx.moveTo(selected ? 4 : 7, at)
      ctx.lineTo(13, at - 3)
      ctx.lineTo(13, at + 3)
    }
    ctx.closePath()
    ctx.fill()
  })
}

// ------------------------------------------------------------------ selection

function snapshotState() {
  return {
    mode: state.mode,
    axis: state.axis,
    params: JSON.parse(JSON.stringify(state.params)),
    cuts: JSON.parse(JSON.stringify(state.cuts)),
    manual: JSON.parse(JSON.stringify(state.manual)),
    selected: state.selected.slice()
  }
}

function restoreSnapshot(snapshot) {
  state.mode = snapshot.mode
  state.axis = snapshot.axis
  state.params = JSON.parse(JSON.stringify(snapshot.params))
  state.cuts = JSON.parse(JSON.stringify(snapshot.cuts))
  state.manual = JSON.parse(JSON.stringify(snapshot.manual))
  state.selected = snapshot.selected.slice()
  syncControlsFromState()
  scheduleRender()
  if (state.mode === 'smart') ensureSmartData()
}

function pushHistory(snapshot) {
  if (!state) return
  history.push(snapshot || snapshotState())
  if (history.length > HISTORY_LIMIT) history.shift()
  future = []
  syncHistoryButtons()
}

function undo() {
  if (!state || !history.length) return
  const snapshot = history.pop()
  future.push(snapshotState())
  restoreSnapshot(snapshot)
  syncHistoryButtons()
}

function redo() {
  if (!state || !future.length) return
  const snapshot = future.pop()
  history.push(snapshotState())
  restoreSnapshot(snapshot)
  syncHistoryButtons()
}

function syncHistoryButtons() {
  undoButton.disabled = history.length === 0
  redoButton.disabled = future.length === 0
}

function syncSelectionUi() {
  const total = state ? imageSplit.blocks(state).length : 0
  const selected = state ? state.selected.length : 0
  selectAllInput.checked = total > 0 && selected === total
  selectAllInput.indeterminate = selected > 0 && selected < total
  selectedCountElement.textContent = t('image-split.selection.count', { selected, total })
  const planCount = state ? imageSplit.exportPlan(state).length : 0
  openButton.disabled = exporting
  exportButton.disabled = !exporting && (planCount === 0 || (state?.mode === 'smart' && smartRequest !== null))
  exportButton.textContent = exporting
    ? t('image-split.action.cancel')
    : retryPlan && retryPlan.length
      ? t('image-split.action.retry')
      : t('image-split.action.export')
}

function renderWarnings() {
  const items = []
  if (state) {
    for (const axis of ['vertical', 'horizontal']) {
      state.cuts[axis].forEach((cut, index) => {
        if (cut.kind === 'unsafe' && cut.confirmed !== true) items.push({ axis, index, position: cut.position })
      })
    }
  }
  warningsElement.replaceChildren()
  for (const item of items) {
    const row = document.createElement('li')
    row.textContent = t('image-split.warning.unsafe', { position: item.position })
    if (selectedCut.axis === item.axis && selectedCut.index === item.index) row.classList.add('selected')
    row.addEventListener('click', () => {
      selectedCut = { axis: item.axis, index: item.index }
      syncControlsFromState()
      scheduleRender()
    })
    warningsElement.appendChild(row)
  }
}

// ---------------------------------------------------------------- status text

function renderStatus() {
  statusElement.classList.remove('error', 'warn')
  if (statusState && statusState.raw !== undefined) {
    statusElement.textContent = statusState.raw
    return
  }
  statusElement.textContent = t(statusState.key, statusState.params)
}

function setStatusKey(key, params) {
  statusState = { key, params }
  renderStatus()
}

function errorText(error) {
  if (!error) return ''
  const key = 'image-split.error.' + error.code
  const params = {
    value: error.params && error.params.value !== undefined ? error.params.value : '',
    max: error.params && error.params.max !== undefined ? error.params.max : '',
    width: error.params && error.params.width !== undefined ? error.params.width : '',
    height: error.params && error.params.height !== undefined ? error.params.height : '',
    maxEdge: error.params && error.params.maxEdge !== undefined ? error.params.maxEdge : '',
    maxPixels: error.params && error.params.maxPixels !== undefined ? error.params.maxPixels : '',
    detail: error.params && error.params.detail !== undefined ? error.params.detail : error.message || ''
  }
  const translated = t(key, params)
  if (translated !== key) return translated
  return error.message || error.code
}

function setErrorStatus(errors) {
  const first = errors && errors.length ? errors[0] : { code: 'export-failed' }
  statusState = { raw: errorText(first) }
  statusElement.textContent = statusState.raw
  statusElement.classList.remove('warn')
  statusElement.classList.add('error')
}

// ------------------------------------------------------------ control surface

function currentParamsAxis() {
  return state.axis === 'grid' ? 'horizontal' : state.axis
}

function syncControlsFromState() {
  if (!state || suppressControls) return
  suppressControls = true
  for (const button of modeButtons) button.classList.toggle('active', button.dataset.mode === state.mode)
  for (const button of axisButtons) button.classList.toggle('active', button.dataset.axis === state.axis)
  const params = state.params[currentParamsAxis()]
  countInput.value = String(params.count)
  unitSelect.value = params.unit
  stepInput.value = String(params.step)
  const precise = state.mode === 'precise'
  countInput.disabled = precise
  unitSelect.disabled = !precise
  stepInput.disabled = !precise
  restoreEqualButton.hidden = state.mode !== 'equal'
  const hasCut = selectedCut.index >= 0 && selectedCut.axis && state.cuts[selectedCut.axis][selectedCut.index]
  positionInput.disabled = !hasCut
  applyPositionButton.disabled = !hasCut
  positionInput.value = hasCut ? String(state.cuts[selectedCut.axis][selectedCut.index].position) : ''
  const unsafe = hasCut && state.cuts[selectedCut.axis][selectedCut.index].kind === 'unsafe' && state.cuts[selectedCut.axis][selectedCut.index].confirmed !== true
  adoptButton.classList.toggle('visible', !!unsafe)
  toggleBoxesButton.classList.toggle('active', showBoxes)
  toggleBoxesButton.textContent = t(showBoxes ? 'image-split.action.hide-boxes' : 'image-split.action.show-boxes')
  syncHistoryButtons()
  syncSelectionUi()
  renderWarnings()
  suppressControls = false
}

function applyParamsPatch(patch) {
  if (!state) return
  pushHistory()
  const result = imageSplit.setParams(state, { axis: state.axis, ...patch })
  if (result.errors.length) {
    history.pop()
    syncHistoryButtons()
    setErrorStatus(result.errors)
    return
  }
  syncControlsFromState()
  scheduleRender()
  if (state.mode === 'smart') ensureSmartData()
}

function smartBands(model) {
  return imageSplit.axesInUse(model).flatMap((axis) => {
    const length = axis === 'vertical' ? model.width : model.height
    const count = model.params[axis].count
    return imageSplit.nominalPositions(length, count).map((position) => ({ axis, position, radius: Math.ceil(length / count * .2) + 32 }))
  })
}

async function ensureSmartData() {
  if (!state || state.mode !== 'smart' || smartRequest) return
  const model = state
  const bands = smartBands(model)
  const key = JSON.stringify(bands)
  const needed = imageSplit.axesInUse(model).filter((axis) => !profilesLoaded[axis])
  if (key === analyzedBands && !needed.length) return
  const request = {}
  smartRequest = request
  const current = () => state === model && smartRequest === request
  setStatusKey('image-split.status.analyzing')
  syncSelectionUi()
  try {
    for (const axis of needed) {
      const profile = await splitApi.profiles({ axis, strips: 8 })
      if (!current()) return
      imageSplit.setProfiles(model, { [axis]: profile })
      profilesLoaded[axis] = true
    }
    if (model.mode !== 'smart' || key !== JSON.stringify(smartBands(model))) return
    if (key !== analyzedBands) {
      const result = await splitApi.ocrBoxes(bands).catch(() => null)
      if (!current() || model.mode !== 'smart' || key !== JSON.stringify(smartBands(model))) return
      ocrBoxes = Array.isArray(result?.boxes) ? result.boxes : []
      ocrWarning = result ? result.warning || '' : 'ocr-unavailable'
      analyzedBands = key
      imageSplit.setOcrBoxes(model, ocrBoxes)
    }
    setStatusKey(ocrWarning ? 'image-split.status.ocr-unavailable' : 'image-split.status.profile-ready')
  } catch (error) {
    if (current()) setErrorStatus([{ code: 'decode-failed', message: String(error?.message || error) }])
  } finally {
    if (current()) {
      smartRequest = null
      if (model.mode === 'smart' && key !== JSON.stringify(smartBands(model))) void ensureSmartData()
      syncControlsFromState()
      scheduleRender()
    }
  }
}

function selectCut(axis, index) {
  selectedCut = { axis, index }
  syncControlsFromState()
  scheduleRender()
}

function hitCut(px, py) {
  if (!state) return null
  const candidates = []
  const axes = [
    { axis: 'vertical', at: px, origin: layout.offsetX, cross: py, crossOrigin: layout.offsetY, crossLength: info ? info.height * layout.scale : 0 },
    { axis: 'horizontal', at: py, origin: layout.offsetY, cross: px, crossOrigin: layout.offsetX, crossLength: info ? info.width * layout.scale : 0 }
  ]
  for (const entry of axes) {
    if (entry.cross < entry.crossOrigin - HIT_PX || entry.cross > entry.crossOrigin + entry.crossLength + HIT_PX) continue
    state.cuts[entry.axis].forEach((cut, index) => {
      const distance = Math.abs(entry.at - (entry.origin + cut.position * layout.scale))
      if (distance <= HIT_PX) candidates.push({ axis: entry.axis, index, distance })
    })
  }
  candidates.sort((left, right) => left.distance - right.distance)
  return candidates[0] || null
}

function blockAt(x, y) {
  if (!state) return null
  return imageSplit.blocks(state).find((block) => x >= block.x0 && x < block.x1 && y >= block.y0 && y < block.y1) || null
}

function deleteSelectedCut() {
  if (!state || selectedCut.index < 0) return
  pushHistory()
  const result = imageSplit.removeCut(state, selectedCut.axis, selectedCut.index)
  if (result.errors.length) {
    history.pop()
    setErrorStatus(result.errors)
    return
  }
  selectedCut = { axis: '', index: -1 }
  syncControlsFromState()
  scheduleRender()
}

function moveSelectedCut(delta) {
  if (!state || selectedCut.index < 0) return
  const cut = state.cuts[selectedCut.axis][selectedCut.index]
  pushHistory()
  const result = imageSplit.setCut(state, selectedCut.axis, selectedCut.index, cut.position + delta)
  if (result.errors.length) {
    history.pop()
    setErrorStatus(result.errors)
    return
  }
  syncControlsFromState()
  scheduleRender()
}

// ---------------------------------------------------------------- interactions

function localPoint(event) {
  const rect = canvas.getBoundingClientRect()
  return { x: event.clientX - rect.left, y: event.clientY - rect.top }
}

function finishDrag() {
  if (!drag) return
  canvas.classList.remove('dragging')
  const before = drag.snapshot
  const current = snapshotState()
  if (JSON.stringify(before.cuts) === JSON.stringify(current.cuts)) {
    history.pop()
    syncHistoryButtons()
  }
  drag = null
  syncControlsFromState()
  scheduleRender()
}

canvas.addEventListener('pointerdown', (event) => {
  if (!state || event.button !== 0) return
  const point = localPoint(event)
  const hit = hitCut(point.x, point.y)
  if (hit) {
    selectCut(hit.axis, hit.index)
    canvas.setPointerCapture(event.pointerId)
    canvas.classList.add('dragging')
    pushHistory()
    drag = { pointerId: event.pointerId, axis: hit.axis, index: hit.index, snapshot: snapshotState() }
    return
  }
  const source = screenToImage(point.x, point.y)
  const block = blockAt(source.x, source.y)
  if (block) {
    pushHistory()
    imageSplit.toggleBlock(state, block.index)
    syncSelectionUi()
    renderWarnings()
    scheduleRender()
  }
})

canvas.addEventListener('pointermove', (event) => {
  if (!state) return
  const point = localPoint(event)
  if (drag) {
    const displayX = point.x - layout.offsetX
    const displayY = point.y - layout.offsetY
    const result = drag.axis === 'vertical'
      ? imageSplit.setCut(state, 'vertical', drag.index, displayX, { unit: 'pixels', scale: layout.scale })
      : imageSplit.setCut(state, 'horizontal', drag.index, displayY, { unit: 'pixels', scale: layout.scale })
    if (result.errors.length) {
      setErrorStatus(result.errors)
      return
    }
    setStatusKey('image-split.status.manual')
    syncControlsFromState()
    scheduleRender()
    return
  }
  const hit = hitCut(point.x, point.y)
  hoverCut = hit
  canvas.classList.toggle('over-cut', !!hit)
  if (hit) scheduleRender()
})

canvas.addEventListener('pointerup', finishDrag)
canvas.addEventListener('pointercancel', finishDrag)

function addCutAt(axis, clientX, clientY, rulerElement, horizontal) {
  if (!state) return
  const rect = rulerElement.getBoundingClientRect()
  const display = horizontal ? clientX - rect.left - layout.offsetX : clientY - rect.top - layout.offsetY
  pushHistory()
  const result = imageSplit.addCut(state, axis, display, { unit: 'pixels', scale: layout.scale })
  if (result.errors.length) {
    history.pop()
    syncHistoryButtons()
    setErrorStatus(result.errors)
    return
  }
  selectedCut = { axis, index: result.index }
  syncControlsFromState()
  scheduleRender()
}

rulerTop.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return
  addCutAt('vertical', event.clientX, event.clientY, rulerTop, true)
})

rulerLeft.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return
  addCutAt('horizontal', event.clientX, event.clientY, rulerLeft, false)
})

viewport.addEventListener('wheel', (event) => {
  if (!state) return
  event.preventDefault()
  if (event.ctrlKey || event.metaKey) {
    const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12
    const point = localPoint(event)
    setZoom(layout.scale * factor, point.x, point.y)
    return
  }
  layout.offsetX -= event.deltaX
  layout.offsetY -= event.deltaY
  clampView()
  scheduleRender()
  scheduleTile()
}, { passive: false })

document.addEventListener('keydown', (event) => {
  const tag = String(event.target && event.target.tagName ? event.target.tagName : '').toLowerCase()
  if (tag === 'input' || tag === 'select' || tag === 'textarea') return
  const key = String(event.key || '')
  if ((event.ctrlKey || event.metaKey) && key.toLowerCase() === 'z') {
    event.preventDefault()
    if (event.shiftKey) redo()
    else undo()
    return
  }
  if ((event.ctrlKey || event.metaKey) && key.toLowerCase() === 'y') {
    event.preventDefault()
    redo()
    return
  }
  if (key === 'Delete' || key === 'Backspace') {
    if (selectedCut.index >= 0) {
      event.preventDefault()
      deleteSelectedCut()
    }
    return
  }
  if (key === 'Escape') {
    if (!modeConfirm.hidden) {
      modeConfirm.hidden = true
      pendingMode = ''
      return
    }
    selectedCut = { axis: '', index: -1 }
    syncControlsFromState()
    scheduleRender()
    return
  }
  if (key.indexOf('Arrow') === 0 && selectedCut.index >= 0) {
    event.preventDefault()
    const base = event.shiftKey ? 10 : 1
    if (key === 'ArrowLeft' || key === 'ArrowUp') moveSelectedCut(-base)
    else moveSelectedCut(base)
  }
})

// ------------------------------------------------------------------ parameter UI

function requestMode(mode, options) {
  if (!state || mode === state.mode) return
  const before = snapshotState()
  const result = imageSplit.setMode(state, mode, options)
  if (result.needsConfirm) {
    pendingMode = mode
    modeConfirm.hidden = false
    return
  }
  if (result.errors.length) {
    restoreSnapshot(before)
    setErrorStatus(result.errors)
    return
  }
  pushHistory(before)
  syncControlsFromState()
  scheduleRender()
  if (state.mode === 'smart') ensureSmartData()
}

for (const button of modeButtons) button.addEventListener('click', () => requestMode(button.dataset.mode))

for (const button of axisButtons) {
  button.addEventListener('click', () => {
    if (!state || button.dataset.axis === state.axis) return
    pushHistory()
    const result = imageSplit.setParams(state, { axis: button.dataset.axis })
    if (result.errors.length) {
      history.pop()
      syncHistoryButtons()
      setErrorStatus(result.errors)
      return
    }
    selectedCut = { axis: '', index: -1 }
    syncControlsFromState()
    scheduleRender()
    if (state.mode === 'smart') ensureSmartData()
  })
}

function applyCountFromControls() {
  if (!state) return
  const value = Number(countInput.value)
  applyParamsPatch({ count: value })
}

countInput.addEventListener('change', applyCountFromControls)
countInput.addEventListener('keydown', (event) => { if (event.key === 'Enter') applyCountFromControls() })
unitSelect.addEventListener('change', () => applyParamsPatch({ unit: unitSelect.value }))
stepInput.addEventListener('change', () => applyParamsPatch({ step: Number(stepInput.value) }))
stepInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') applyParamsPatch({ step: Number(stepInput.value) })
})

function applyPositionFromInput() {
  if (!state || selectedCut.index < 0) return
  const value = Number(positionInput.value)
  pushHistory()
  const result = imageSplit.setCut(state, selectedCut.axis, selectedCut.index, value)
  if (result.errors.length) {
    history.pop()
    syncHistoryButtons()
    setErrorStatus(result.errors)
    return
  }
  setStatusKey('image-split.status.manual')
  syncControlsFromState()
  scheduleRender()
}

applyPositionButton.addEventListener('click', applyPositionFromInput)
positionInput.addEventListener('keydown', (event) => { if (event.key === 'Enter') applyPositionFromInput() })

undoButton.addEventListener('click', undo)
redoButton.addEventListener('click', redo)

function resetCuts() {
  if (!state) return
  pushHistory()
  const result = imageSplit.resetCuts(state)
  if (result.errors.length) {
    history.pop()
    syncHistoryButtons()
    setErrorStatus(result.errors)
    return
  }
  selectedCut = { axis: '', index: -1 }
  syncControlsFromState()
  scheduleRender()
  if (state.mode === 'smart') ensureSmartData()
}

resetButton.addEventListener('click', resetCuts)
restoreEqualButton.addEventListener('click', resetCuts)

adoptButton.addEventListener('click', () => {
  if (!state || selectedCut.index < 0) return
  pushHistory()
  const result = imageSplit.confirmCut(state, selectedCut.axis, selectedCut.index)
  if (result.errors.length) {
    history.pop()
    syncHistoryButtons()
    setErrorStatus(result.errors)
    return
  }
  setStatusKey('image-split.status.adopted', { position: state.cuts[selectedCut.axis][selectedCut.index].position })
  syncControlsFromState()
  scheduleRender()
})

toggleBoxesButton.addEventListener('click', () => {
  showBoxes = !showBoxes
  if (showBoxes) ensureSmartData()
  syncControlsFromState()
  scheduleRender()
})

selectAllInput.addEventListener('change', () => {
  if (!state) return
  imageSplit.selectAll(state, selectAllInput.checked)
  syncSelectionUi()
  renderWarnings()
  scheduleRender()
})

fitButton.addEventListener('click', () => {
  fitToWindow()
  scheduleRender()
  scheduleTile()
})

actualSizeButton.addEventListener('click', () => setZoom(1))

openButton.addEventListener('click', async () => {
  try {
    const result = await splitApi.open()
    if (!result || result.canceled) return
    if (result.init) initialize(result.init)
  } catch (error) {
    setErrorStatus([{ code: 'open-failed', params: { detail: String(error && error.message ? error.message : error) } }])
  }
})

closeButton.addEventListener('click', () => splitApi.close())

// --------------------------------------------------------------------- export

function updateProgress() {
  if (progress) {
    progressBar.style.width = Math.round((100 * progress.done) / Math.max(1, progress.total)) + '%'
    progressText.textContent = t('image-split.status.exporting', { done: progress.done, total: progress.total })
  } else {
    progressBar.style.width = '0%'
    progressText.textContent = ''
  }
}

async function exportSelected() {
  if (!state || exporting || (state.mode === 'smart' && smartRequest)) return
  const fullPlan = imageSplit.exportPlan(state)
  const layoutKey = JSON.stringify(fullPlan)
  if (retryLayout !== layoutKey) retryPlan = null
  const plan = retryPlan && retryPlan.length ? retryPlan.slice() : fullPlan
  if (!plan.length) {
    setStatusKey('image-split.status.no-selection')
    return
  }
  exporting = true
  progress = { done: 0, total: plan.length }
  syncSelectionUi()
  updateProgress()
  try {
    const result = await splitApi.exportBlocks({ plan, retry: !!retryPlan?.length })
    if (result && result.canceled) {
      setStatusKey('image-split.status.export-cancelled', { written: 0 })
    } else if (result && result.busy) {
      setErrorStatus([{ code: 'export-failed', message: 'An export is already running' }])
    } else if (result && result.ok === false) {
      setErrorStatus([{ code: result.code || 'export-failed' }])
    } else if (result) {
      const written = result.written.length
      if (result.failed.length) {
        const pendingIndices = {}
        for (const failure of result.failed) if (failure.code !== 'invalid-block') pendingIndices[failure.index] = true
        retryPlan = plan.filter((entry) => pendingIndices[entry.index] === true)
        retryLayout = layoutKey
        setStatusKey('image-split.status.export-partial', {
          written,
          pending: retryPlan.length,
          detail: result.failed.map((failure) => failure.code).join(', ')
        })
      } else {
        retryPlan = null
        setStatusKey('image-split.status.export-done', { count: written, directory: result.directoryName || '' })
      }
    }
  } catch (error) {
    setErrorStatus([{ code: 'export-failed', params: { detail: String(error && error.message ? error.message : error) } }])
  }
  exporting = false
  progress = null
  syncSelectionUi()
  updateProgress()
}

exportButton.addEventListener('click', () => {
  if (exporting) {
    splitApi.cancel()
    return
  }
  exportSelected()
})

splitApi.onProgress((payload) => {
  if (!payload) return
  progress = { done: Number(payload.done) || 0, total: Number(payload.total) || 1 }
  updateProgress()
})

modeKeepButton.addEventListener('click', () => {
  modeConfirm.hidden = true
  const mode = pendingMode
  pendingMode = ''
  if (!mode) return
  requestMode(mode, { keepManual: true })
})

modeRecomputeButton.addEventListener('click', () => {
  modeConfirm.hidden = true
  const mode = pendingMode
  pendingMode = ''
  if (!mode) return
  requestMode(mode, { force: true })
})

// ---------------------------------------------------------------- initialization

function disableInteractions() {
  selectedCountElement.textContent = ''
  exportButton.disabled = true
  progressBar.style.width = '0%'
  progressText.textContent = ''
}

async function initialize(message) {
  smartRequest = null
  analyzedBands = ''
  initData = message || {}
  applyTranslations()
  if (initData.theme === 'dark') document.body.classList.add('dark')
  else if (initData.theme && initData.theme !== 'dark') document.body.classList.remove('dark')
  if (!initData.ok) {
    info = null
    state = null
    emptyState.hidden = false
    emptyState.textContent = errorText({
      code: initData.code || 'decode-failed',
      params: {
        width: initData.width,
        height: initData.height,
        maxEdge: initData.limits && initData.limits.maxEdge,
        maxPixels: initData.limits && initData.limits.maxPixels
      },
      message: initData.message
    })
    disableInteractions()
    setStatusKey('image-split.empty.no-image')
    return
  }
  info = { width: initData.width, height: initData.height, format: initData.format }
  imageSizeElement.textContent = info.width + ' x ' + info.height
  formatElement.textContent = String(info.format || 'png').toUpperCase()
  const defaultAxis = info.height > info.width * 1.2 ? 'horizontal' : 'vertical'
  state = imageSplit.createState({
    width: info.width,
    height: info.height,
    mode: initData.mode,
    axis: defaultAxis,
    params: DEFAULT_PARAMS
  })
  imageSplit.selectAll(state, true)
  selectedCut = { axis: '', index: -1 }
  history = []
  future = []
  profilesLoaded = { vertical: false, horizontal: false }
  ocrBoxes = []
  ocrWarning = ''
  retryPlan = null
  fullPreview = null
  viewTile = null
  lastTileKey = ''
  emptyState.hidden = true
  fitToWindow()
  resizeCanvases()
  syncControlsFromState()
  setStatusKey('image-split.status.ready')
  await loadFullPreview()
  if (state.mode === 'smart') await ensureSmartData()
  scheduleRender()
  scheduleTile()
}

splitApi.onInit((message) => {
  initialize(message).catch((error) => {
    setErrorStatus([{ code: 'decode-failed', message: String(error && error.message ? error.message : error) }])
  })
})

splitApi.onInterfaceLanguage((language) => {
  setLanguage(language)
  applyTranslations()
  if (state && !suppressControls) syncControlsFromState()
  renderStatus()
  renderWarnings()
  if (showBoxes) syncControlsFromState()
  scheduleRender()
})

const resizeObserver = new ResizeObserver(() => {
  resizeCanvases()
  clampView()
  scheduleRender()
  scheduleTile()
})
resizeObserver.observe(viewport)

applyTranslations()
renderStatus()
splitApi.ready()
