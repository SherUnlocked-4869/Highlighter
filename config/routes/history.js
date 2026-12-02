// S14 / D2-2（Wave 8.5）：`config/config.js` 按路由拆分。
// 路由 history（截图历史）。

let historyQuery = ''
let historySource = ''
let historyTag = ''
let historyRenderVersion = 0
let historySearchTimer = null
let historySelectedIds = new Set()
let historyThumbnailObserver = null
let historyThumbnailQueue = new Map()
let historyThumbnailFlushScheduled = false
let historyThumbnailBatchRunning = false
// N02 follow-up (real-device verification, 2026-11-27): the search box used to run the full
// page render on every `input` event. During an IME composition Chromium fires `input` for each
// pinyin keystroke, and the rebuild replaced the focused <input>, aborting the composition and
// leaving only the raw letters in the box. `historySearchComposing` makes the box ignore those
// intermediate events; committed text is searched after compositionend (or on Enter).
let historySearchComposing = false

// B1.4 (history re-edit): `history:changed` used to rebuild the whole page, which
// threw away the scroll offset, the pages the user had loaded and the thumbnail
// cache. The list is now patched by document id instead, so these have to outlive
// a single render: the thumbnail cache is keyed by (documentId, revisionId)
// (plan §6.5.1) and `historyListState` describes the list currently on screen.
let historyThumbnailCache = new Map()
let historyListState = null
let historyRenderInFlight = null
let historyRefreshTimer = null
let historyRefreshRunning = false
let historyRefreshPending = false
let historyListRefreshPending = false
let historyStorageRefreshPending = false
let historyStatsCache = null
let historyLastDirectory = ''

const HISTORY_PAGE_SIZE = 40
// Mirror of HistoryService's MAX_HISTORY_PAGE_SIZE (main/services/history-service.js):
// an in-place refresh refetches exactly the pages the user already loaded, and the
// largest page the service accepts keeps the round-trip count down.
const HISTORY_MAX_PAGE_SIZE = 100
const HISTORY_THUMBNAIL_CACHE_LIMIT = 120
const HISTORY_THUMBNAIL_BATCH_LIMIT = 12
// One user action can push several history:changed events (batch delete); coalesce
// the burst so a refresh reads the list once and restores the scroll once.
const HISTORY_REFRESH_DELAY = 60

const HISTORY_SOURCE_LABELS = {
  // `region` is what the capture domain stores for a plain screenshot; `capture`
  // is the fallback HistoryService gives legacy rows with no source.
  capture: 'config.history.source.region',
  region: 'config.history.source.region',
  'long-capture': 'config.history.source.long-capture',
  'focused-window': 'config.history.source.focused-window',
  file: 'config.history.source.file',
  history: 'config.history.source.history',
  'quick-save': 'config.history.source.quick-save',
  'save-as': 'config.history.source.save-as'
}

// Plan §6.5.1 compatibility window: `item.id === item.documentId`, but both reads
// go through these helpers, so a record without the new fields still renders and
// still caches instead of collapsing every card onto one "undefined" key.
function historyDocumentId(item) {
  return String(item?.documentId ?? item?.id ?? '')
}

function historyRevisionId(item) {
  return String(item?.revisionId || item?.headRevisionId || '')
}

// The version starts at 1 and legacy rows have no field at all: `Math.trunc(Number(x)) || 1`
// keeps "version 1" noise off the card and falls back for junk values.
function historyVersion(item) {
  const version = Math.trunc(Number(item?.version)) || 1
  return version > 1 ? version : 1
}

// Thumbnail requests and the cache both identify the revision shown on the card.
function historyThumbnailKey(item) {
  return JSON.stringify([historyDocumentId(item), historyRevisionId(item), String(item?.filePath || '')])
}

function historySourceLabel(source) {
  const key = HISTORY_SOURCE_LABELS[source]
  return key ? t(key) : String(source ?? '')
}

// N02 (docs/reviews/2026-11-26-code-review-and-optimization-report.md §5.2): per-record tags.
// The limits mirror HistoryService.normalizeHistoryTags(), so the card only ever sends a
// shape the write path accepts; the chips therefore never disagree with the stored record.
const HISTORY_TAGS_MAX = 8
const HISTORY_TAG_MAX_LENGTH = 24

function historyItemTags(item) {
  const tags = Array.isArray(item?.tags) ? item.tags : []
  return tags.filter((tag) => typeof tag === 'string' && tag.trim()).map((tag) => tag.trim())
}

// One removable chip per tag. Inline styles are the route's existing escape hatch for small
// additions (no config.css change is in this ticket's write scope).
function historyTagChipsMarkup(tags) {
  return (Array.isArray(tags) ? tags : []).map((tag) => {
    const label = escapeHtml(t('config.history.tag-remove', { tag }))
    return `<span class="history-tag" style="display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border:1px solid var(--line-2);border-radius:var(--radius-pill);color:var(--text);background:var(--surface-2);font-size:11px">${escapeHtml(tag)}<button type="button" class="history-tag-remove" data-history-tag-remove="${escapeHtml(tag)}" aria-label="${label}" title="${label}" style="border:0;background:none;padding:0;color:var(--muted);font-size:12px;line-height:1;cursor:pointer">&times;</button></span>`
  }).join('')
}

function historyTagsMarkup(item) {
  return `<div class="history-tags action-group" data-history-tags style="padding:0 13px 7px;gap:5px"><span class="action-group" data-history-tag-chips style="gap:5px">${historyTagChipsMarkup(historyItemTags(item))}</span><input class="input" data-history-tag-input type="text" maxlength="${HISTORY_TAG_MAX_LENGTH}" placeholder="${escapeHtml(t('config.history.tags-placeholder'))}" style="max-width:150px;padding:2px 8px;font-size:11px"></div>`
}

function historyCurrentTags(card) {
  return [...(card?.querySelectorAll('[data-history-tag-remove]') || [])]
    .map((button) => String(button.dataset.historyTagRemove || ''))
    .filter(Boolean)
}

function historyBindTagChips(card) {
  if (!card) return
  for (const remove of card.querySelectorAll('[data-history-tag-remove]')) {
    remove.onclick = () => { void historyRemoveTag(card, remove.dataset.historyTagRemove) }
  }
}

function historyRenderCardTags(card, tags) {
  const chips = card?.querySelector('[data-history-tag-chips]')
  if (!chips) return
  chips.innerHTML = historyTagChipsMarkup(tags)
  historyBindTagChips(card)
}

// One write for add/remove: the answer carries the normalized list, so the chips are patched
// from the store's own answer instead of from the optimistic payload. The history:changed
// broadcast that follows re-renders the whole card (the signature below includes the tags).
async function historyWriteTags(card, tags) {
  const id = card?.dataset.historyDocument
  if (!id) return false
  let written
  try {
    written = await window.electronAPI.updateHistoryTags(id, tags)
  } catch (error) {
    toast(errorMessage(error) || t('config.history.tags-failed'))
    return false
  }
  if (!Array.isArray(written)) {
    toast(t('config.history.tags-failed'))
    return false
  }
  historyRenderCardTags(card, written)
  return true
}

async function historyAddTag(card, input) {
  if (!card || !input) return
  const tag = String(input.value || '').trim().replace(/\s+/g, ' ').slice(0, HISTORY_TAG_MAX_LENGTH)
  if (!tag) return
  const current = historyCurrentTags(card)
  const duplicate = current.some((existing) => existing.toLocaleLowerCase() === tag.toLocaleLowerCase())
  if (duplicate) {
    input.value = ''
    return
  }
  if (current.length >= HISTORY_TAGS_MAX) {
    toast(t('config.history.tags-limit', { max: HISTORY_TAGS_MAX }))
    return
  }
  const written = await historyWriteTags(card, [...current, tag])
  if (written) input.value = ''
}

async function historyRemoveTag(card, tag) {
  const value = String(tag || '')
  if (!value) return
  const next = historyCurrentTags(card).filter((existing) => existing !== value)
  await historyWriteTags(card, next)
}

// Everything the card actually shows. A card whose signature is unchanged is kept
// as-is on refresh (so its loaded thumbnail survives); only changed cards are
// re-created. Selection is deliberately excluded — it must not invalidate a card.
// N02: the tags are part of the signature so an edit re-renders the chips.
// N02 follow-up: the OCR status/length are too, otherwise a background recognition
// would patch the list without ever updating the badge on the card.
function historyCardSignature(item) {
  return [
    historyThumbnailKey(item),
    String(item?.id ?? ''),
    String(item?.createdAt ?? ''),
    String(item?.source ?? ''),
    String(item?.width ?? ''),
    String(item?.height ?? ''),
    String(historyVersion(item)),
    item?.longCapture ? '1' : '0',
    String(item?.ocrStatus ?? ''),
    String(item?.ocrTextLength ?? ''),
    Array.isArray(item?.tags) ? item.tags.join('\u0001') : ''
  ].join('|')
}

// N02 follow-up: the card's OCR status chip. The status is the effective one projected by
// HistoryService (a stale `pending` from a previous run already reads as unindexed), so this
// mapping only picks the copy. `done` carries the recognized character count; the empty-text
// case is deliberately not called "failed" because it is a valid result.
function historyOcrStatusLabel(item) {
  const status = String(item?.ocrStatus || '')
  if (status === 'done') return t('config.history.ocr-done', { count: Math.max(0, Number(item?.ocrTextLength) || 0) })
  if (status === 'empty') return t('config.history.ocr-empty')
  if (status === 'pending') return t('config.history.ocr-pending')
  if (status === 'failed') return t('config.history.ocr-failed')
  if (status === 'skipped') return t('config.history.ocr-skipped')
  return t('config.history.ocr-unindexed')
}

function historyOcrBadgeMarkup(item) {
  const status = String(item?.ocrStatus || '')
  const label = historyOcrStatusLabel(item)
  return `<span class="history-ocr" data-history-ocr="${escapeHtml(status || 'none')}" title="${escapeHtml(label)}">${escapeHtml(label)}</span>`
}

// N02 follow-up: a card that has no text index (or a failed/skipped one) gets an explicit
// action, so "not indexed" is something the user can fix instead of a dead end. Queued and
// done records have no action; recognition is already the indexer's job.
function historyOcrActionMarkup(item) {
  const status = String(item?.ocrStatus || '')
  if (status !== '' && status !== 'failed' && status !== 'skipped') return ''
  const id = escapeHtml(historyDocumentId(item))
  const label = status === 'failed' ? t('config.history.ocr-action-retry') : t('config.history.ocr-action')
  return `<button type="button" class="button subtle" data-history-action="ocr" data-id="${id}">${label}</button>`
}

function historyCardMarkup(item) {
  const documentId = historyDocumentId(item)
  const id = escapeHtml(documentId)
  const version = historyVersion(item)
  const selected = historySelectedIds.has(documentId)
  const versionBadge = version > 1 ? `<span class="history-version">${escapeHtml(t('config.history.version-badge', { version }))}</span>` : ''
  // The thumbnail is the primary "open" affordance: one click previews the original image
  // inside the app (the system-default application is deliberately not used). Plan §6.5.1 S8:
  // long captures have no editor yet, so only their tooltip explains that while the same click
  // still previews the image.
  const imageTitle = item?.longCapture ? t('config.history.long-capture-no-edit') : t('config.history.preview-hint')
  const editButton = item?.longCapture ? '' : `<button type="button" class="button subtle" data-history-action="edit" data-id="${id}">${t('config.history.action-edit')}</button>`
  // N02 follow-up: the badge lives on the thumbnail plate (bottom-left) so it is visible without
  // reading the meta row. The retry entry is the only remaining secondary action after the path
  // and delete actions moved into the visible row, so "more" is rendered only when it has content.
  const ocrBadge = historyOcrBadgeMarkup(item)
  const ocrAction = historyOcrActionMarkup(item)
  const moreMarkup = ocrAction
    ? `<button type="button" class="button subtle history-more-trigger" popovertarget="history-more-${id}">${t('config.common.more-actions')}</button>
      <div class="action-popover" id="history-more-${id}" popover>${ocrAction}</div>`
    : ''
  return `<article class="card history-item ${selected ? 'selected' : ''}" data-history-document="${id}" data-history-signature="${escapeHtml(historyCardSignature(item))}">
    <label class="history-select" title="${t('config.history.select-item')}"><input type="checkbox" aria-label="${t('config.history.select-item')}" data-history-select data-id="${id}" ${selected ? 'checked' : ''}></label>
    <button type="button" class="history-image" data-history-action="preview" data-id="${id}" aria-label="${escapeHtml(t('config.history.preview-action'))}" title="${escapeHtml(imageTitle)}"><img data-history-thumbnail="${id}" data-history-thumbnail-key="${escapeHtml(historyThumbnailKey(item))}" data-history-thumbnail-revision="${escapeHtml(historyRevisionId(item))}" loading="lazy" decoding="async" alt="">${ocrBadge}</button>
    <div class="history-meta"><span class="history-meta-time">${new Date(item.createdAt).toLocaleString()}</span><span class="history-meta-sub">${escapeHtml(historySourceLabel(item.source))} · ${escapeHtml(item.width)}×${escapeHtml(item.height)}</span>${versionBadge}</div>
    ${historyTagsMarkup(item)}
    <div class="history-actions action-group">
      ${editButton}<button type="button" class="button subtle" data-history-action="copy" data-id="${id}">${t('config.history.action-copy')}</button><button type="button" class="button subtle" data-history-action="address" data-id="${id}">${t('config.history.action-address')}</button><button type="button" class="button subtle danger" data-history-action="delete" data-id="${id}">${t('config.history.action-delete')}</button>${moreMarkup}
    </div>
  </article>`
}

function historyCreateCard(item) {
  const template = document.createElement('template')
  template.innerHTML = historyCardMarkup(item)
  return template.content.firstElementChild
}

// The CSS plate labels an unusable thumbnail through attr(data-unavailable), so
// the copy lives in the locale table rather than in config.css.
function historyMarkThumbnailUnavailable(imageElement) {
  const plate = imageElement.closest('.history-image')
  if (!plate) return
  plate.dataset.unavailable = t('config.history.thumbnail-unavailable')
  plate.classList.add('unavailable')
}

function historyCacheThumbnail(cacheKey, thumbnail) {
  historyThumbnailCache.delete(cacheKey)
  historyThumbnailCache.set(cacheKey, thumbnail)
  while (historyThumbnailCache.size > HISTORY_THUMBNAIL_CACHE_LIMIT) {
    const oldest = historyThumbnailCache.keys().next()
    if (oldest.done) break
    historyThumbnailCache.delete(oldest.value)
  }
}

function historyLoadThumbnail(imageElement) {
  const documentId = imageElement.dataset.historyThumbnail
  if (currentRoute !== 'history' || !documentId || imageElement.dataset.loaded === 'true') return
  const cacheKey = imageElement.dataset.historyThumbnailKey || documentId
  imageElement.dataset.loaded = 'true'
  const cached = historyLastDirectory === historyDirectoryKey() && historyThumbnailCache.get(cacheKey)
  if (cached && imageElement.isConnected) {
    historyApplyThumbnail(cacheKey, [imageElement], cached)
    return
  }
  const queued = historyThumbnailQueue.get(cacheKey)
  if (queued) {
    for (const image of queued.images) {
      if (!historyThumbnailTargetMatches(image, cacheKey)) queued.images.delete(image)
    }
    queued.images.add(imageElement)
    return
  }
  historyThumbnailQueue.set(cacheKey, {
    id: documentId, revisionId: imageElement.dataset.historyThumbnailRevision || '', images: new Set([imageElement])
  })
  historyScheduleThumbnailBatch()
}

function historyResetThumbnailQueue() {
  historyThumbnailQueue.clear()
  historyThumbnailQueue = new Map()
}

function historyScheduleThumbnailBatch() {
  if (historyThumbnailFlushScheduled || historyThumbnailBatchRunning || !historyThumbnailQueue.size) return
  historyThumbnailFlushScheduled = true
  // Coalesce the visible cards reported in one observer turn before issuing IPC.
  queueMicrotask(() => {
    historyThumbnailFlushScheduled = false
    void historyFlushThumbnailBatch()
  })
}

function historyThumbnailTargetMatches(imageElement, cacheKey) {
  const { historyThumbnailKey, historyThumbnail } = imageElement.dataset
  return imageElement.isConnected && (historyThumbnailKey || historyThumbnail) === cacheKey
}

function historyApplyThumbnail(cacheKey, images, thumbnail) {
  if (thumbnail) historyCacheThumbnail(cacheKey, thumbnail)
  for (const imageElement of images) {
    // Filtering may reuse the same connected card across render version bumps.
    if (!historyThumbnailTargetMatches(imageElement, cacheKey)) continue
    if (thumbnail) imageElement.src = thumbnail
    else historyMarkThumbnailUnavailable(imageElement)
  }
}

async function historyFlushThumbnailBatch() {
  if (currentRoute !== 'history' || historyThumbnailBatchRunning) return
  const queue = historyThumbnailQueue
  const directory = historyDirectoryKey()
  const batch = []
  for (const [cacheKey, request] of queue) {
    const { id, revisionId, images } = request
    for (const image of images) {
      if (!historyThumbnailTargetMatches(image, cacheKey)) images.delete(image)
    }
    const cached = historyLastDirectory === directory && historyThumbnailCache.get(cacheKey)
    if (!images.size || cached) {
      queue.delete(cacheKey)
      if (images.size) historyApplyThumbnail(cacheKey, images, cached)
      continue
    }
    batch.push({ cacheKey, id, revisionId, images })
    if (batch.length === HISTORY_THUMBNAIL_BATCH_LIMIT) break
  }
  if (!batch.length) return

  historyThumbnailBatchRunning = true
  try {
    let results
    try {
      results = await window.electronAPI.getHistoryThumbnails(batch.map(({ id, revisionId }) => ({ id, revisionId })))
    } catch {
      results = []
    }
    if (queue !== historyThumbnailQueue || currentRoute !== 'history' || directory !== historyDirectoryKey()) return
    batch.forEach(({ cacheKey, id, revisionId, images }, index) => {
      const result = Array.isArray(results) ? results[index] : null
      if (result?.id === id && result.revisionId === revisionId) {
        // The next list refresh owns the replacement card for a changed revision.
        if (result.status === 'stale') return
        if (result.status === 'ok' && result.dataUrl) {
          historyApplyThumbnail(cacheKey, images, result.dataUrl)
          return
        }
      }
      historyApplyThumbnail(cacheKey, images, '')
    })
  } finally {
    for (const { cacheKey } of batch) queue.delete(cacheKey)
    historyThumbnailBatchRunning = false
    historyScheduleThumbnailBatch()
  }
}

function historyObserveThumbnailElements(elements) {
  const images = [...(elements || [])]
  if (!images.length) return
  if (!('IntersectionObserver' in window)) {
    images.forEach(historyLoadThumbnail)
    return
  }
  if (!historyThumbnailObserver) {
    historyThumbnailObserver = new IntersectionObserver((entries, observer) => {
      if (observer !== historyThumbnailObserver) return
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return
        observer.unobserve(entry.target)
        historyLoadThumbnail(entry.target)
      })
    }, { root: view, rootMargin: '240px' })
  }
  images.forEach((imageElement) => historyThumbnailObserver.observe(imageElement))
}

function historyObserveThumbnailsIn(scope) {
  if (!scope) return
  historyObserveThumbnailElements(scope.querySelectorAll('[data-history-thumbnail]:not([data-loaded])'))
}

function historyUpdateLoadedCount(state) {
  if (!state?.loadedCount) return
  state.loadedCount.textContent = state.totalCount > state.items.length
    ? t('config.history.count-of-total', { loaded: state.items.length, total: state.totalCount })
    : t('config.history.count-total', { total: state.totalCount })
}

function historyUpdateSelectionControls(state) {
  if (!state?.selectedCount) return
  const count = historySelectedIds.size
  state.selectedCount.textContent = t('config.history.selected-count', { count })
  state.batchActions.hidden = count === 0
  state.selectAll.disabled = state.items.length === 0
  state.exportSelected.disabled = count === 0
  state.exportSelectedPdf.disabled = count === 0
  state.deleteSelected.disabled = count === 0
  state.selectAll.checked = state.items.length > 0 && count === state.items.length
  state.selectAll.indeterminate = count > 0 && count < state.items.length
}

// ---------------------------------------------------------------------------
// N02 follow-up: tag dropdown + OCR status bar
// ---------------------------------------------------------------------------

// Tag options for the filter dropdown: the localized "all tags" option first, then the distinct
// tags with their record counts (most used first, ordered by HistoryService.listTags). The label
// is built here rather than through a locale key because "tag (count)" needs no translation
// beyond the parenthesised number; the placeholder option carries the localized "all tags" copy.
function historyTagOptionsMarkup(tags) {
  return (Array.isArray(tags) ? tags : []).map((entry) => {
    const tag = String(entry?.tag || '')
    if (!tag) return ''
    const count = Math.max(0, Number(entry?.count) || 0)
    return `<option value="${escapeHtml(tag)}">${escapeHtml(count ? `${tag} (${count})` : tag)}</option>`
  }).join('')
}

function historyRenderTagOptions(state, tags) {
  const select = state?.tagSelect
  // `null` means the tag read failed: keep the current options instead of clearing the filter.
  if (!select || !Array.isArray(tags)) return
  const list = tags
  // The selected tag may have disappeared with its last record: fall back to "all tags" so the
  // filter cannot become an invisible, unsatisfiable constraint. Grouping in the store is
  // case-insensitive, so the selected value is canonicalized to the stored casing when it still
  // exists; otherwise the <select> would show "all tags" while the list stayed filtered.
  if (historyTag) {
    const wanted = historyTag.toLocaleLowerCase()
    const match = list.find((entry) => String(entry?.tag || '').toLocaleLowerCase() === wanted)
    historyTag = match ? String(match.tag || '') : ''
  }
  const signature = list.map((entry) => `${entry?.tag || ''}\u0001${Number(entry?.count) || 0}`).join('\u0002')
  if (select.dataset.signature !== signature) {
    select.innerHTML = `<option value="">${t('config.history.all-tags')}</option>${historyTagOptionsMarkup(list)}`
    select.dataset.signature = signature
  }
  if (select.value !== historyTag) select.value = historyTag
}

// What the page-level bar should say, in one testable place. Priority: an active queue first
// (so the user knows recognition is running), then "N captures have no text index" (with the
// index action); a fully indexed history hides the bar entirely instead of adding noise.
function historyOcrBarState(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null
  const summary = snapshot.summary && typeof snapshot.summary === 'object' ? snapshot.summary : null
  if (!summary) return null
  const queue = snapshot.queue && typeof snapshot.queue === 'object' ? snapshot.queue : {}
  const active = Math.max(0, Number(queue.pending) || 0) + (queue.running ? 1 : 0)
  const backlog = Math.max(0, Number(summary.unindexed) || 0) +
    Math.max(0, Number(summary.failed) || 0) +
    Math.max(0, Number(summary.skipped) || 0)
  const enabled = snapshot.enabled !== false
  if (active > 0) return { mode: 'progress', count: active, action: false }
  if (backlog > 0) return { mode: enabled ? 'backlog' : 'unavailable', count: backlog, action: enabled }
  return null
}

function historyRenderOcrBar(state, snapshot) {
  if (!state?.ocrBar) return
  const status = historyOcrBarState(snapshot)
  if (!status) {
    state.ocrBar.hidden = true
    return
  }
  state.ocrBar.hidden = false
  state.ocrBar.dataset.mode = status.mode
  if (state.ocrText) {
    state.ocrText.textContent = status.mode === 'progress'
      ? t('config.history.ocr-progress', { count: status.count })
      : status.mode === 'backlog'
        ? t('config.history.ocr-backlog', { count: status.count })
        : t('config.history.ocr-backlog-off', { count: status.count })
  }
  if (state.indexMissingOcr) state.indexMissingOcr.hidden = !status.action
}

// Refetch just the OCR status (cheap: one command-envelope round-trip, no disk probe) and update
// the bar. Used after a manual index request; background writes arrive through history:changed.
async function refreshHistoryOcrState(state = historyListState) {
  if (!state || !historyPageIsCurrent(state)) return
  const request = ++state.ocrRequest
  try {
    const snapshot = await window.electronAPI.getHistoryOcrState()
    if (!historyPageIsCurrent(state) || request !== state.ocrRequest) return
    historyRenderOcrBar(state, snapshot)
  } catch {
    // Keep the last known bar; the next push retries.
  }
}

// Metadata is scoped to the rendered page and directory. Filter changes reuse that page,
// so each response reconciles with the current selection rather than the original filter.
function historyDirectoryKey() {
  return settings?.screenshot?.historyDirectory || ''
}

function historyPageIsCurrent(state) {
  return currentRoute === 'history' && historyListState === state &&
    state.directory === historyDirectoryKey() && state.results.isConnected
}

async function refreshHistorySources(state) {
  const request = ++state.sourcesRequest
  const sources = await window.electronAPI.getHistorySources().catch(() => null)
  if (!historyPageIsCurrent(state) || request !== state.sourcesRequest || !Array.isArray(sources)) return
  const previousSource = historySource
  if (historySource && !sources.includes(historySource)) historySource = ''
  state.sourceSelect.innerHTML = `<option value="">${t('config.history.all-sources')}</option>${sources.map((source) =>
    `<option value="${escapeHtml(source)}">${escapeHtml(historySourceLabel(source))}</option>`
  ).join('')}`
  state.sourceSelect.value = historySource
  if (historySource !== previousSource && !historySearchTimer) void historyApplyFilters()
}

async function refreshHistoryTags(state) {
  const request = ++state.tagsRequest
  // A failed read leaves the current options and the selected tag intact.
  const tags = await window.electronAPI.getHistoryTags().catch(() => null)
  if (!historyPageIsCurrent(state) || request !== state.tagsRequest || !Array.isArray(tags)) return
  const previousTag = historyTag
  historyRenderTagOptions(state, tags)
  if (historyTag.toLocaleLowerCase() !== previousTag.toLocaleLowerCase() && !historySearchTimer) void historyApplyFilters()
}

function refreshHistoryMeta(state) {
  void refreshHistoryTags(state)
  void refreshHistoryOcrState(state)
}

function historyRenderStats(state, stats, status) {
  const values = state.stats.querySelectorAll('b')
  values[0].textContent = stats ? formatBytes(stats.totalBytes) : '—'
  values[1].textContent = stats?.availableCount ?? '—'
  values[2].textContent = stats?.missingCount ?? '—'
  values[3].textContent = stats?.orphanCount ?? '—'
  values[2].parentElement.classList.toggle('warning', Boolean(stats?.missingCount))
  values[3].parentElement.classList.toggle('warning', Boolean(stats?.orphanCount))
  state.orphanLabel.textContent = t('config.history.stats-orphan', { size: stats ? formatBytes(stats.orphanBytes) : '—' })
  state.statsStatus.textContent = status === 'loading' ? t('config.history.stats-loading') : ''
  state.statsError.textContent = status === 'error' ? t('config.history.stats-failed') : ''
  state.statsRetry.hidden = status !== 'error'
}

function refreshHistoryStats(state, { cached = false } = {}) {
  if (state.statsRead && (cached || !state.statsRead.cached)) return state.statsRead.promise
  const previous = historyStatsCache?.directory === state.directory ? historyStatsCache.stats : null
  historyRenderStats(state, previous, 'loading')
  const read = { cached, promise: null }
  state.statsRead = read
  const pending = cached ? window.electronAPI.getCachedHistoryStats() : window.electronAPI.getHistoryStats()
  read.promise = pending
    .then((stats) => {
      if (!historyPageIsCurrent(state) || state.statsRead !== read) return null
      historyStatsCache = { directory: state.directory, stats }
      historyRenderStats(state, stats, '')
      return stats
    })
    .catch(() => {
      if (historyPageIsCurrent(state) && state.statsRead === read) historyRenderStats(state, previous, 'error')
      return null
    })
    .finally(() => { if (state.statsRead === read) state.statsRead = null })
  return read.promise
}

function historyBindCard(state, card) {
  for (const checkbox of card.querySelectorAll('[data-history-select]')) {
    checkbox.onchange = () => {
      const id = checkbox.dataset.id
      if (checkbox.checked) historySelectedIds.add(id)
      else historySelectedIds.delete(id)
      checkbox.closest('.history-item')?.classList.toggle('selected', checkbox.checked)
      historyUpdateSelectionControls(state)
    }
  }
  for (const button of card.querySelectorAll('[data-history-action]')) {
    button.onclick = () => {
      const popup = button.closest('[popover]')
      if (popup) {
        popup.hidePopover()
        card.querySelector('.history-more-trigger')?.focus({ preventScroll: true })
      }
      void historyRunItemAction(button)
    }
  }
  // N02: Enter in the tag box adds, the chip's × removes. Both writes go through the same
  // history:list envelope exposed as updateHistoryTags() in preload.js.
  const tagInput = card.querySelector('[data-history-tag-input]')
  if (tagInput) {
    tagInput.onkeydown = (event) => {
      if (event.key !== 'Enter') return
      event.preventDefault()
      void historyAddTag(card, tagInput)
    }
  }
  historyBindTagChips(card)
}

function historyBindItems(state) {
  if (!state?.results) return
  for (const card of state.results.querySelectorAll('[data-history-document]')) historyBindCard(state, card)
}

// Renders `state.items` into `state.results` as a fresh grid. Used by the full render and by
// "load more" (append); filter/search changes go through historyRenderFilteredResults(), which
// diffs the existing cards so a query change never rebuilds the stats/filters/batch blocks
// (that rebuild is what made the page flash and stole the focused input during an IME
// composition).
function historyRenderLoadedItems(state, { append = false } = {}) {
  if (!state?.results) return
  if (!state.items.length) {
    state.results.innerHTML = '<div class="empty">' + t('config.history.empty') + '</div>'
  } else if (append && state.renderedCount > 0) {
    const newItems = state.items.slice(state.renderedCount)
    let grid = state.results.querySelector('.history-grid')
    if (!grid) {
      state.results.innerHTML = '<div class="history-grid"></div>'
      grid = state.results.querySelector('.history-grid')
    }
    grid.insertAdjacentHTML('beforeend', newItems.map(historyCardMarkup).join(''))
    historyObserveThumbnailsIn(grid)
  } else {
    state.results.innerHTML = `<div class="history-grid">${state.items.map(historyCardMarkup).join('')}</div>`
    historyObserveThumbnailsIn(state.results)
  }
  state.renderedCount = state.items.length
  historyUpdateLoadedCount(state)
  state.loadMore.hidden = !state.hasMore
  state.loadMore.disabled = false
  historyUpdateSelectionControls(state)
  historyBindItems(state)
}

// B1.4: the edit entry used to fire and forget — a game-mode rejection or a deleted
// file made the click completely silent. It now wraps the call in try/catch, checks
// the return value and locks the button (loading copy) for the duration, so a second
// click cannot open a second editor.
async function historyEditItem(button) {
  if (!button || button.disabled) return
  const id = button.dataset.id
  const label = button.textContent
  button.disabled = true
  button.dataset.loading = 'true'
  button.textContent = t('config.history.action-edit-loading')
  try {
    const opened = await window.electronAPI.editHistory(id)
    if (opened === false) toast(t('config.history.edit-failed'))
  } catch (error) {
    toast(errorMessage(error) || t('config.history.edit-failed'))
  } finally {
    // A refresh may already have replaced this button along with its card; a
    // detached node needs no restoring.
    if (button.isConnected) {
      button.disabled = false
      button.textContent = label
      delete button.dataset.loading
    }
  }
}

// N02 follow-up: one card's "recognize text" / "retry recognition" action. Like the edit
// entry, the button is locked and relabelled while the request is in flight so a second click
// cannot enqueue twice, and the result is checked instead of fire-and-forget.
async function historyIndexOcrItem(button) {
  if (!button || button.disabled) return
  const id = button.dataset.id
  if (!id) return
  const label = button.textContent
  button.disabled = true
  button.dataset.loading = 'true'
  button.textContent = t('config.history.ocr-action-running')
  let result = null
  try {
    result = await window.electronAPI.indexHistoryOcr({ ids: [id] })
  } catch (error) {
    toast(errorMessage(error) || t('config.history.ocr-index-failed'))
  } finally {
    if (button.isConnected) {
      button.disabled = false
      button.textContent = label
      delete button.dataset.loading
    }
  }
  if (!result) return
  if (result.disabled) toast(t('config.history.ocr-index-unavailable'))
  else if (!result.accepted) toast(t('config.history.ocr-nothing-to-index'))
  else {
    toast(t('config.history.ocr-index-started'))
    // Accepting a job does not write the store ("pending" is derived from the indexer's
    // in-memory job set), so re-read the list projection to show the badge immediately.
    void historyApplyFilters()
  }
  void refreshHistoryOcrState()
}

// ---------------------------------------------------------------------------
// In-app preview (single click on the thumbnail)
// ---------------------------------------------------------------------------

// Same-origin file URL for the original screenshot. The history list projection already carries
// `filePath`, so the window can show the record's own file instead of round-tripping the pixels
// through IPC. Only the path segments are encoded, so spaces or URL-reserved characters in a
// file name cannot break the request while the drive/UNC prefix stays literal for Chromium.
function historyFileUrl(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/')
  if (!normalized) return ''
  const encodeSegments = (value) => value.split('/').map((segment) => encodeURIComponent(segment)).join('/')
  const drive = /^([A-Za-z]:)(?:\/|$)/.exec(normalized)
  if (drive) return `file:///${drive[1]}/${encodeSegments(normalized.slice(drive[0].length))}`
  if (normalized.startsWith('//')) {
    const segments = normalized.slice(2).split('/')
    const host = segments.shift() || ''
    return `file://${encodeURIComponent(host)}/${encodeSegments(segments.join('/'))}`
  }
  return `file:///${encodeSegments(normalized.replace(/^\/+/, ''))}`
}

function historyFileName(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normalized) return ''
  return normalized.slice(normalized.lastIndexOf('/') + 1)
}

// The card on screen always has its item in the list currently loaded by the route, so the
// preview reads the record from there instead of asking the main process for it again.
function historyItemForPreview(documentId) {
  const wanted = String(documentId || '')
  if (!wanted) return null
  const items = Array.isArray(historyListState?.items) ? historyListState.items : []
  return items.find((item) => historyDocumentId(item) === wanted) || null
}

// The displayed zoom percentage of the preview image: it is laid out at natural size and only
// shrunk when one dimension would overflow the stage, so the badge never reports more than 100%.
// `hidden` stays on the node until the image has decoded.
function historyPreviewScalePercent(image, stage) {
  const naturalWidth = Number(image?.naturalWidth) || 0
  const naturalHeight = Number(image?.naturalHeight) || 0
  const width = Number(stage?.clientWidth) || 0
  const height = Number(stage?.clientHeight) || 0
  if (!naturalWidth || !naturalHeight || !width || !height) return 0
  return Math.max(1, Math.round(Math.min(1, width / naturalWidth, height / naturalHeight) * 100))
}

function historyPreviewMarkup(item) {
  const fileName = historyFileName(item?.filePath)
  const dimension = item?.width && item?.height ? `${item.width}×${item.height}` : ''
  const meta = [fileName, dimension].filter(Boolean).join(' · ')
  const closeLabel = escapeHtml(t('config.history.preview-close'))
  return `<div class="modal-head"><div><h3 id="historyPreviewTitle">${escapeHtml(t('config.history.preview-title'))}</h3><p id="historyPreviewMeta">${escapeHtml(meta)}</p></div><button type="button" class="button icon-button" commandfor="config-native-modal" command="close" aria-label="${closeLabel}">×</button></div>
    <div class="history-preview-stage" data-history-preview-stage>
      <img class="history-preview-image" data-history-preview-image decoding="async" alt="${escapeHtml(fileName || t('config.history.preview-title'))}">
      <p class="history-preview-unavailable" data-history-preview-error hidden>${escapeHtml(t('config.history.preview-unavailable'))}</p>
    </div>
    <div class="history-preview-foot"><span class="history-preview-hint">${escapeHtml(t('config.history.preview-hint-close'))}</span><span class="history-preview-scale" data-history-preview-scale hidden></span></div>`
}

// One modal at a time: `openModal()` owns the native <dialog> (Esc, light dismiss, focus return),
// so this only fills it. A missing record or a vanished file keeps the click explainable instead
// of opening an empty stage.
function historyOpenPreview(button) {
  const item = historyItemForPreview(button?.dataset?.id)
  const url = item ? historyFileUrl(item.filePath) : ''
  if (!item || !url) { toast(t('config.history.file-missing')); return }
  const dialog = openModal(historyPreviewMarkup(item), 'historyPreviewTitle', 'history-preview-dialog')
  const stage = dialog.querySelector('[data-history-preview-stage]')
  const image = dialog.querySelector('[data-history-preview-image]')
  const scale = dialog.querySelector('[data-history-preview-scale]')
  const failure = dialog.querySelector('[data-history-preview-error]')
  if (!image) return
  image.addEventListener('load', () => {
    const percent = historyPreviewScalePercent(image, stage)
    if (!scale || !percent) return
    scale.textContent = `${percent}%`
    scale.setAttribute('aria-label', t('config.history.preview-scale', { percent }))
    scale.hidden = false
  })
  image.addEventListener('error', () => {
    image.hidden = true
    if (failure) failure.hidden = false
  })
  image.src = url
}

async function historyRunItemAction(button) {
  const action = button.dataset.historyAction
  const id = button.dataset.id
  if (action === 'edit') { await historyEditItem(button); return }
  // Single click / Enter on the thumbnail opens the in-app preview instead of launching the
  // system-default image application.
  if (action === 'preview') { historyOpenPreview(button); return }
  // N02 follow-up: the card-level "recognize text" / "retry" entry. The badge and the card are
  // patched by the history:changed push that the indexer's `pending` write emits, so this only
  // has to report a refused request (OCR off, record gone).
  if (action === 'ocr') { await historyIndexOcrItem(button); return }
  if (action === 'copy') {
    try {
      const copied = await window.electronAPI.copyHistory(id)
      toast(copied ? t('config.history.copied') : t('config.history.too-large'))
    } catch (error) { toast(errorMessage(error) || t('config.history.too-large')) }
    return
  }
  if (action === 'address') {
    try {
      const copied = await window.electronAPI.copyHistoryPath(id)
      toast(copied ? t('config.history.address-copied') : t('config.history.file-missing'))
    } catch (error) { toast(errorMessage(error) || t('config.history.address-copy-failed')) }
    return
  }
  if (action === 'delete') {
    if (!confirm(t('config.history.confirm-delete-item'))) return
    try { historySelectedIds.delete(id); await window.electronAPI.deleteHistory(id) } catch (error) { toast(errorMessage(error) || t('config.history.delete-failed')) }
  }
}

// ---------------------------------------------------------------------------
// In-place refresh (B1.4)
// ---------------------------------------------------------------------------

// `#view` is the scroller (config.css `#view{flex:1;overflow:auto}`), so the offset
// has to be handed over explicitly across a patch — same shape as the usage
// dashboard (routes/usage.js usageCaptureViewState / usageRestoreViewState).
function historyRestoreScroll(scrollTop) {
  const applyScroll = () => { if (scrollTop > 0 && view.scrollTop !== scrollTop) view.scrollTop = scrollTop }
  // The patched grid has no geometry yet on the line after the swap, so a single
  // assignment can be clamped by the previous scrollHeight; re-apply next frame.
  applyScroll()
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(applyScroll)
}

// Selection survives a refresh. Only ids whose document disappeared from the list
// are dropped: a selection must not be clipped just because a row moved pages, and
// a document that is merely updated keeps its checkbox ticked.
function historySelectionAfterRefresh(selectedIds, previousIds, nextIds) {
  const next = new Set(nextIds)
  const gone = new Set([...previousIds].filter((id) => !next.has(id)))
  if (!gone.size) return selectedIds
  return new Set([...selectedIds].filter((id) => !gone.has(id)))
}

// Refetches exactly the pages the user already loaded (never more): an in-place
// refresh must not roll the list back to page one.
function historyCurrentFilters() {
  return { query: historyQuery, source: historySource, tag: historyTag }
}

async function historyLoadLoadedPages(targetCount, filters) {
  const items = []
  let cursor = ''
  let hasMore = true
  let totalCount = 0
  while (hasMore) {
    const page = await window.electronAPI.getHistory({
      ...filters,
      limit: Math.max(1, Math.min(HISTORY_MAX_PAGE_SIZE, targetCount - items.length)),
      ...(cursor ? { cursor } : {})
    })
    const pageItems = Array.isArray(page?.items) ? page.items : []
    items.push(...pageItems)
    totalCount = Math.max(items.length, Number(page?.totalCount) || 0)
    hasMore = page?.hasMore === true
    cursor = page?.nextCursor || ''
    if (!hasMore || !cursor || items.length >= targetCount || !pageItems.length) break
  }
  return { items, hasMore, totalCount, nextCursor: cursor }
}

// N02 follow-up: a background write (typically an OCR status flip) re-creates a card. If the
// user was half-way through typing a tag on that very card, the replacement must not throw the
// draft away; only the focused tag box carries one, because every other control has already
// fired its action by the time the push arrives.
function historyCaptureCardDraft(card) {
  if (!card) return null
  const active = document.activeElement
  if (!active || !card.contains(active)) return null
  if (typeof active.matches !== 'function' || !active.matches('[data-history-tag-input]')) return null
  return { value: active.value, start: active.selectionStart, end: active.selectionEnd }
}

function historyRestoreCardDraft(card, draft) {
  if (!card || !draft) return
  const input = card.querySelector?.('[data-history-tag-input]')
  if (!input) return
  input.value = draft.value
  input.focus({ preventScroll: true })
  try {
    input.setSelectionRange(draft.start, draft.end)
  } catch {
    // A non-text input type has no selection API; the value is already restored.
  }
}

// Swaps card bodies in place, keyed by document id. Untouched cards keep their
// element (and therefore their loaded thumbnail); only changed ones are re-created.
function historyPatchCards(state, items) {
  let grid = state.results.querySelector('.history-grid')
  if (!grid) {
    state.results.innerHTML = '<div class="history-grid"></div>'
    grid = state.results.querySelector('.history-grid')
  }
  const existing = new Map()
  for (const card of grid.querySelectorAll('[data-history-document]')) existing.set(card.dataset.historyDocument, card)
  const ordered = []
  for (const item of items) {
    const documentId = historyDocumentId(item)
    if (!documentId) continue
    const card = existing.get(documentId) || null
    let next = card
    if (!card || card.dataset.historySignature !== historyCardSignature(item)) {
      next = historyCreateCard(item)
      const draft = historyCaptureCardDraft(card)
      if (card) card.replaceWith(next)
      historyBindCard(state, next)
      historyObserveThumbnailsIn(next)
      historyRestoreCardDraft(next, draft)
    }
    existing.delete(documentId)
    ordered.push(next)
  }
  // A document deleted elsewhere leaves together with the card it owned.
  for (const stale of existing.values()) stale.remove()
  // Keep DOM order equal to list order: an updated document keeps its place, while
  // a new one (save-copy, next capture) can land at the head without a rebuild.
  let reference = null
  for (const card of ordered) {
    const expected = reference ? reference.nextElementSibling : grid.firstElementChild
    if (expected !== card) grid.insertBefore(card, reference ? reference.nextElementSibling : grid.firstElementChild)
    reference = card
  }
  // Selection is not part of the signature (it must not invalidate a thumbnail), so
  // it is synchronised explicitly after the patch.
  for (const card of ordered) {
    const selected = historySelectedIds.has(card.dataset.historyDocument)
    card.classList.toggle('selected', selected)
    const checkbox = card.querySelector('[data-history-select]')
    if (checkbox) checkbox.checked = selected
  }
}

// N02 follow-up: renders a changed filter result set through the same card diff the background
// refresh uses. Records that stay in the result keep their element (and already loaded
// thumbnail), so an incremental search does not flash every thumbnail on each keystroke.
function historyRenderFilteredResults(state) {
  if (!state?.results) return
  if (!state.items.length) {
    state.results.innerHTML = '<div class="empty">' + t('config.history.empty') + '</div>'
  } else {
    historyPatchCards(state, state.items)
  }
  state.renderedCount = state.items.length
  historyUpdateLoadedCount(state)
  state.loadMore.hidden = !state.hasMore
  state.loadMore.disabled = false
  historyUpdateSelectionControls(state)
}

// Refetch the same number of rows and patch the cards in place.
async function refreshHistoryList() {
  const state = historyListState
  if (!state || !historyPageIsCurrent(state)) return false
  const refreshVersion = historyRenderVersion
  if (state.version !== refreshVersion) return false
  const filters = state.filters ?? historyCurrentFilters()
  const previousIds = new Set(state.items.map((item) => historyDocumentId(item)))
  const targetCount = Math.max(HISTORY_PAGE_SIZE, state.items.length)
  let page
  try {
    page = await historyLoadLoadedPages(targetCount, filters)
  } catch {
    // Keep the cards already on screen; the next push retries.
    return false
  }
  // A full render (route re-entry, filter change) superseded this refresh.
  if (!historyPageIsCurrent(state) || refreshVersion !== historyRenderVersion) return false
  // A paging request may have completed during the refresh. Include those rows too.
  if (state.items.length > targetCount) return refreshHistoryList()
  // The list on screen now corresponds to this render generation; "load more" compares this
  // token after its own await and refuses to append rows fetched for a superseded filter.
  state.version = refreshVersion
  state.filters = filters
  // Read the offset after the fetch, right before the DOM mutation: the user may
  // have scrolled while the list was loading, and the patch must not rewind them.
  const scrollTop = view.scrollTop || 0
  const nextIds = new Set(page.items.map((item) => historyDocumentId(item)))
  historySelectedIds = historySelectionAfterRefresh(historySelectedIds, previousIds, nextIds)
  state.items = page.items
  state.renderedCount = page.items.length
  state.nextCursor = page.nextCursor
  state.hasMore = page.hasMore
  state.totalCount = page.totalCount
  if (!page.items.length) state.results.innerHTML = '<div class="empty">' + t('config.history.empty') + '</div>'
  else historyPatchCards(state, page.items)
  historyUpdateLoadedCount(state)
  state.loadMore.hidden = !state.hasMore
  state.loadMore.disabled = false
  historyUpdateSelectionControls(state)
  historyRestoreScroll(scrollTop)
  return true
}

function refreshHistoryOnChange(change) {
  if (currentRoute !== 'history') return
  historyRefreshPending = true
  historyListRefreshPending ||= change?.thumbnailOnly !== true
  historyStorageRefreshPending ||= change?.storageChanged !== false
  historyScheduleRefresh()
}

function historyScheduleRefresh() {
  if (currentRoute !== 'history' || !historyRefreshPending || historySearchTimer ||
      historyRenderInFlight || historyRefreshRunning || historyRefreshTimer) return
  historyRefreshTimer = setTimeout(() => {
    historyRefreshTimer = null
    void refreshHistoryInPlace()
  }, HISTORY_REFRESH_DELAY)
}

async function refreshHistoryInPlace() {
  if (currentRoute !== 'history' || historySearchTimer || historyRenderInFlight || historyRefreshRunning) return
  const storageChanged = historyStorageRefreshPending
  const listChanged = historyListRefreshPending
  historyRefreshPending = false
  historyListRefreshPending = false
  historyStorageRefreshPending = false
  const state = historyListState
  if (!state || !historyPageIsCurrent(state)) {
    await renderHistory()
    return
  }
  historyRefreshRunning = true
  try {
    if (listChanged) await refreshHistoryList()
    if (!historyPageIsCurrent(state)) return
    if (listChanged) refreshHistoryMeta(state)
    if (storageChanged && listChanged) void refreshHistorySources(state)
    if (storageChanged) void refreshHistoryStats(state, { cached: true })
  } finally {
    historyRefreshRunning = false
    historyScheduleRefresh()
  }
}

// ---------------------------------------------------------------------------
// Filter change (search text / source / tag) - results only
// ---------------------------------------------------------------------------

// N02 follow-up: one debounce for the search box. It is only armed for committed text, never
// during an IME composition, and it updates the result grid in place instead of rebuilding the
// page - the focused input (and the composition attached to it) survives every keystroke.
function historyScheduleSearch() {
  clearTimeout(historySearchTimer)
  historySearchTimer = setTimeout(() => {
    historySearchTimer = null
    void historyApplyFilters().finally(historyScheduleRefresh)
  }, 220)
}

// Re-queries the list for the current filters and swaps only the result grid. Stats, filters
// and the batch bar stay exactly as they are, so there is no loading flash and the search box
// keeps its focus, caret and IME composition.
async function historyApplyFilters() {
  if (currentRoute !== 'history') return
  const state = historyListState
  // Nothing to patch (first load failed, or the route is being entered): converge through the
  // full render instead of racing a half-built page.
  if (!state) { await renderHistory(); return }
  const renderVersion = ++historyRenderVersion
  const filters = historyCurrentFilters()
  try {
    const page = await window.electronAPI.getHistory({
      ...filters,
      limit: HISTORY_PAGE_SIZE
    })
    if (!historyPageIsCurrent(state) || renderVersion !== historyRenderVersion || historySearchTimer) return
    state.version = renderVersion
    state.filters = filters
    state.items = Array.isArray(page?.items) ? page.items : []
    state.renderedCount = 0
    state.nextCursor = page?.nextCursor || ''
    state.hasMore = page?.hasMore === true
    state.totalCount = Math.max(state.items.length, Number(page?.totalCount) || 0)
    const visibleIds = new Set(state.items.map((item) => historyDocumentId(item)))
    historySelectedIds = new Set([...historySelectedIds].filter((id) => visibleIds.has(id)))
    view.scrollTop = 0
    historyRenderFilteredResults(state)
  } catch (error) {
    if (historyPageIsCurrent(state) && renderVersion === historyRenderVersion && !historySearchTimer) {
      state.version = renderVersion
      if (state.renderedCount === 0) state.results.innerHTML = '<div class="empty">' + t('config.history.load-failed') + '</div>'
      toast(errorMessage(error) || t('config.history.load-failed'))
    }
  }
}

// ---------------------------------------------------------------------------
// Full render
// ---------------------------------------------------------------------------

async function renderHistory() {
  if (currentRoute !== 'history') return
  const renderVersion = ++historyRenderVersion
  // While the page is being rebuilt there is nothing to patch, so a push arriving
  // mid-render is folded into one refresh once it completes.
  historyListState = null
  historyRenderInFlight = renderVersion
  try {
    await renderHistoryPage(renderVersion)
  } finally {
    if (historyRenderInFlight === renderVersion) historyRenderInFlight = null
    historyScheduleRefresh()
  }
}

async function renderHistoryPage(renderVersion) {
  // U05: an in-flight render (or the debounced search below) may still complete after the user
  // navigated away; writing the history grid into the next page's DOM was the reported bug.
  if (currentRoute !== 'history') return
  historyThumbnailObserver?.disconnect()
  historyThumbnailObserver = null
  historyResetThumbnailQueue()
  const directory = historyDirectoryKey()
  if (directory !== historyLastDirectory) {
    historyLastDirectory = directory
    historyStatsCache = null
    historyThumbnailCache.clear()
    historySelectedIds.clear()
  }
  const headerActions = '<div class="page-head-actions action-group"><button class="button subtle" id="cleanupHistory">' + t('config.history.cleanup-invalid') + '</button><button class="button subtle danger" id="clearHistory">' + t('config.history.clear-all') + '</button></div>'
  const statsMarkup = `<div id="historyStats" class="history-stats card">
    <div><b>—</b><span>${t('config.history.stats-space')}</span></div>
    <div><b>—</b><span>${t('config.history.stats-available')}</span></div>
    <div><b>—</b><span>${t('config.history.stats-missing')}</span></div>
    <div><b>—</b><span id="historyOrphanLabel">${t('config.history.stats-orphan', { size: '—' })}</span></div>
    <div class="history-stats-feedback"><span id="historyStatsStatus"></span><span id="historyStatsError" role="status"></span><button type="button" class="button subtle" id="retryHistoryStats" hidden>${t('config.history.stats-retry')}</button></div>
  </div>`
  // Keep the active filters representable until their option requests finish.
  const selectedSource = historySource
    ? `<option value="${escapeHtml(historySource)}">${escapeHtml(historySourceLabel(historySource))}</option>`
    : ''
  const selectedTag = historyTag ? `<option value="${escapeHtml(historyTag)}">${escapeHtml(historyTag)}</option>` : ''
  const filtersMarkup = `<div class="history-filters card"><input class="input" id="historySearch" type="search" value="${escapeHtml(historyQuery)}" placeholder="${t('config.history.search-placeholder')}"><select id="historySource"><option value="">${t('config.history.all-sources')}</option>${selectedSource}</select><select id="historyTag" title="${escapeHtml(t('config.history.all-tags'))}"><option value="">${escapeHtml(t('config.history.all-tags'))}</option>${selectedTag}</select><span id="historyLoadedCount"></span></div>`
  const ocrBarMarkup = `<div class="history-ocr-bar card" id="historyOcrBar" hidden><span id="historyOcrStateText"></span><button class="button subtle" id="indexMissingOcr" hidden>${t('config.history.ocr-index-missing')}</button></div>`
  const batchMarkup = `<div class="history-batch action-group card"><label><input type="checkbox" id="selectAllHistory" disabled> ${t('config.history.select-all')}</label><span id="historySelectedCount" aria-live="polite">${t('config.history.selected-count', { count: 0 })}</span><div class="action-group" id="historyBatchActions" hidden><button class="button" id="exportSelectedHistory" disabled>${t('config.history.export-selected')}</button><button class="button" id="exportSelectedHistoryPdf" disabled>${t('config.history.export-pdf')}</button><button class="button danger" id="deleteSelectedHistory" disabled>${t('config.history.delete-selected')}</button></div></div>`
  view.innerHTML = `<div class="page">${pageHeader(t('config.route.history'), t('config.history.description'), headerActions)}${statsMarkup}${filtersMarkup}${ocrBarMarkup}${batchMarkup}<div id="historyResults"><div class="empty">${t('config.history.loading')}</div></div><div class="history-load-more"><button class="button" id="loadMoreHistory" hidden>${t('config.history.load-more')}</button></div></div>`

  const searchInput = document.getElementById('historySearch')
  const state = {
    directory,
    version: renderVersion,
    filters: null,
    sourcesRequest: 0,
    tagsRequest: 0,
    ocrRequest: 0,
    statsRead: null,
    items: [],
    renderedCount: 0,
    nextCursor: '',
    hasMore: false,
    totalCount: 0,
    sourceSelect: document.getElementById('historySource'),
    tagSelect: document.getElementById('historyTag'),
    selectAll: document.getElementById('selectAllHistory'),
    selectedCount: document.getElementById('historySelectedCount'),
    batchActions: document.getElementById('historyBatchActions'),
    exportSelected: document.getElementById('exportSelectedHistory'),
    exportSelectedPdf: document.getElementById('exportSelectedHistoryPdf'),
    deleteSelected: document.getElementById('deleteSelectedHistory'),
    loadedCount: document.getElementById('historyLoadedCount'),
    results: document.getElementById('historyResults'),
    loadMore: document.getElementById('loadMoreHistory'),
    ocrBar: document.getElementById('historyOcrBar'),
    ocrText: document.getElementById('historyOcrStateText'),
    indexMissingOcr: document.getElementById('indexMissingOcr'),
    stats: document.getElementById('historyStats'),
    orphanLabel: document.getElementById('historyOrphanLabel'),
    statsStatus: document.getElementById('historyStatsStatus'),
    statsError: document.getElementById('historyStatsError'),
    statsRetry: document.getElementById('retryHistoryStats')
  }
  historyListState = state
  state.sourceSelect.value = historySource
  state.tagSelect.value = historyTag
  // N02 follow-up: the search box is IME-aware and results-only.
  //  * `compositionstart` stops the debounce and suppresses `input` events until the IME
  //    commits; a full page rebuild in the middle of a composition is exactly what made the
  //    Chinese input fail and left only the pinyin letters in the box.
  //  * `compositionend` (and Enter outside a composition) searches the committed value.
  //  * `historyApplyFilters()` replaces the result grid only, so the input keeps focus/caret
  //    and the page does not flash a loading state on every keystroke.
  // A fresh input node starts clean: a composition cannot span a page rebuild.
  historySearchComposing = false
  searchInput.oninput = (event) => {
    // `isComposing` is the authoritative signal for an intermediate IME keystroke. The flag is
    // a backup for the short window after compositionstart; if an event arrives with
    // isComposing=false while the flag is still set, the composition ended without delivering
    // compositionend (window deactivate, node replacement), so recover instead of swallowing
    // every future keystroke.
    if (event?.isComposing === true) return
    historySearchComposing = false
    historyQuery = searchInput.value
    historyScheduleSearch()
  }
  searchInput.oncompositionstart = () => {
    historySearchComposing = true
    clearTimeout(historySearchTimer)
    historySearchTimer = null
  }
  searchInput.oncompositionend = () => {
    historySearchComposing = false
    historyQuery = searchInput.value
    historyScheduleSearch()
  }
  // Focus leaving with no compositionend would otherwise leave the flag stuck for the rest of
  // the page's life.
  searchInput.onblur = () => { historySearchComposing = false }
  searchInput.onkeydown = (event) => {
    if (event.key !== 'Enter') return
    // The IME owns Enter while a candidate window is open; entering a candidate must not run
    // a search (Chromium reports keyCode 229 on some IMEs where isComposing is still false).
    if (historySearchComposing || event.isComposing === true || event.keyCode === 229) return
    event.preventDefault()
    clearTimeout(historySearchTimer)
    historySearchTimer = null
    historyQuery = searchInput.value
    void historyApplyFilters().finally(historyScheduleRefresh)
  }
  state.sourceSelect.onchange = () => {
    historySource = state.sourceSelect.value
    void historyApplyFilters()
  }
  // N02 follow-up: picking a tag is an exact filter; it no longer has to be typed into the
  // free-text search box (which still substring-matches tags for compatibility).
  if (state.tagSelect) {
    state.tagSelect.onchange = () => {
      historyTag = state.tagSelect.value
      void historyApplyFilters()
    }
  }
  // N02 follow-up: page-level "index the captures that have no text yet". One click enqueues
  // every unindexed record; the per-card badges and the bar then update through history:changed.
  if (state.indexMissingOcr) {
    state.indexMissingOcr.onclick = async () => {
      if (state.indexMissingOcr.disabled) return
      state.indexMissingOcr.disabled = true
      try {
        const result = await window.electronAPI.indexHistoryOcr({ all: true })
        if (result?.disabled) toast(t('config.history.ocr-index-unavailable'))
        else if (Number(result?.accepted) > 0) {
          toast(t('config.history.ocr-index-queued', { count: result.accepted }))
          // Pending is derived from the indexer's in-memory job set; re-read the projection so
          // the cards flip to "recognizing" without a store write.
          void historyApplyFilters()
        } else toast(t('config.history.ocr-nothing-to-index'))
        void refreshHistoryOcrState(state)
      } catch (error) {
        toast(errorMessage(error) || t('config.history.ocr-index-failed'))
      } finally {
        if (state.indexMissingOcr.isConnected) state.indexMissingOcr.disabled = false
      }
    }
  }
  state.selectAll.onchange = () => {
    historySelectedIds = state.selectAll.checked ? new Set(state.items.map((item) => historyDocumentId(item))) : new Set()
    for (const checkbox of state.results.querySelectorAll('[data-history-select]')) {
      checkbox.checked = state.selectAll.checked
      checkbox.closest('.history-item')?.classList.toggle('selected', state.selectAll.checked)
    }
    historyUpdateSelectionControls(state)
  }
  state.exportSelected.onclick = async () => {
    let result
    try {
      result = await window.electronAPI.exportHistory([...historySelectedIds])
    } catch (error) {
      toast(errorMessage(error) || t('config.history.export-failed'))
      return
    }
    if (result.canceled) return
    const suffix = result.failures?.length ? t('config.history.failure-suffix', { count: result.failures.length }) : ''
    toast(t('config.history.exported', { count: result.exportedCount, failures: suffix }))
  }
  // Batch PDF: the main process renders one PDF page per selected capture and asks
  // for the destination itself, so this button follows the same cancel/failure
  // reporting shape as the copy export above.
  state.exportSelectedPdf.onclick = async () => {
    let result
    try {
      result = await window.electronAPI.exportHistoryPdf([...historySelectedIds])
    } catch (error) {
      toast(errorMessage(error) || t('config.history.export-pdf-failed'))
      return
    }
    if (result.canceled) return
    const suffix = result.failures?.length ? t('config.history.failure-suffix', { count: result.failures.length }) : ''
    toast(t('config.history.export-pdf-done', { count: result.exportedCount, failures: suffix }))
  }
  state.deleteSelected.onclick = async () => {
    if (!confirm(t('config.history.confirm-delete-selected', { count: historySelectedIds.size }))) return
    let result
    try {
      result = await window.electronAPI.deleteHistoryMany([...historySelectedIds])
    } catch (error) {
      toast(errorMessage(error) || t('config.history.delete-failed'))
      return
    }
    historySelectedIds.clear()
    const suffix = result.failures?.length ? t('config.history.failure-suffix', { count: result.failures.length }) : ''
    toast(t('config.history.deleted', { count: result.deletedCount, failures: suffix }))
    refreshHistoryOnChange()
  }
  state.loadMore.onclick = async () => {
    if (!state.hasMore || state.loadMore.disabled) return
    // This closure belongs to the full render that built the page, but a filter/search change
    // reuses the same state object and bumps state.version. Compare against that token (not the
    // closure's renderVersion) after the await: otherwise the first keystroke would make "load
    // more" permanently dead, and a superseded fetch could append rows for an old filter.
    const token = state.version
    const cursor = state.nextCursor
    const displayedItems = state.items
    if (historyRenderVersion !== token || historySearchTimer) return
    state.loadMore.disabled = true
    try {
      const page = await window.electronAPI.getHistory({
        ...state.filters,
        cursor,
        limit: HISTORY_PAGE_SIZE
      })
      if (!historyPageIsCurrent(state) || state.version !== token ||
          historyRenderVersion !== token || historySearchTimer ||
          state.items !== displayedItems || state.nextCursor !== cursor) return
      state.items = state.items.concat(Array.isArray(page?.items) ? page.items : [])
      state.nextCursor = page?.nextCursor || ''
      state.hasMore = page?.hasMore === true
      state.totalCount = Math.max(state.items.length, Number(page?.totalCount) || state.totalCount)
      historyRenderLoadedItems(state, { append: true })
    } catch (error) {
      if (historyPageIsCurrent(state) && state.items === displayedItems) {
        toast(errorMessage(error) || t('config.history.load-failed'))
      }
    } finally {
      if (historyPageIsCurrent(state) && state.items === displayedItems) state.loadMore.disabled = false
    }
  }
  state.statsRetry.onclick = () => { void refreshHistoryStats(state) }
  const cleanup = document.getElementById('cleanupHistory')
  cleanup.onclick = async () => {
    cleanup.disabled = true
    try {
      const stats = await refreshHistoryStats(state)
      if (!stats || !historyPageIsCurrent(state)) return
      if (!stats.missingCount && !stats.orphanCount) { toast(t('config.history.nothing-to-clean')); return }
      if (!confirm(t('config.history.confirm-cleanup', { missing: stats.missingCount, orphans: stats.orphanCount }))) return
      const result = await window.electronAPI.cleanupHistory()
      const suffix = result.failures?.length ? t('config.history.failure-suffix', { count: result.failures.length }) : ''
      toast(t('config.history.cleaned', { entries: result.removedEntries, files: result.removedFiles, failures: suffix }))
      refreshHistoryOnChange()
    } catch (error) {
      toast(errorMessage(error) || t('config.history.cleanup-failed'))
    } finally {
      cleanup.disabled = false
    }
  }
  document.getElementById('clearHistory').onclick = async () => {
    if (!confirm(t('config.history.confirm-clear-all'))) return
    try {
      historySelectedIds.clear()
      await window.electronAPI.clearHistory()
    } catch (error) {
      toast(errorMessage(error) || t('config.history.clear-failed'))
    } finally {
      refreshHistoryOnChange()
    }
  }
  const firstPage = historyApplyFilters()
  void refreshHistorySources(state)
  void refreshHistoryStats(state)
  refreshHistoryMeta(state)
  await firstPage
}

// D2-2（S14）：登记到主壳 renderRoute() 的分派表（config.html 里本文件先于 config.js 加载）。
// 包一层箭头函数：登记语句本身不解析被指的标识符，调用时才解析（与拆分前调用形态一致）。
// U05: called by the shell's navigate() when the history route is left. The debounced search
// timer belongs to this page and must not fire against another route's DOM.
function historyDeactivate() {
  historyResetThumbnailQueue()
  clearTimeout(historyRefreshTimer)
  historyRefreshTimer = null
  historyRefreshPending = false
  historyListRefreshPending = false
  historyStorageRefreshPending = false
  historyListState = null
  historyRenderInFlight = null
  if (historySearchTimer) {
    clearTimeout(historySearchTimer)
    historySearchTimer = null
  }
  // A composition belongs to the input we are leaving behind; the next entry starts clean.
  historySearchComposing = false
}

window.configRoutes = window.configRoutes || {}
window.configRoutes['renderHistory'] = () => renderHistory()
