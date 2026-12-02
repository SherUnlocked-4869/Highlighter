const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { readConfigSource } = require('./helpers/config-source')

const root = path.join(__dirname, '..')
const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8')
const config = readConfigSource()
const styles = fs.readFileSync(path.join(root, 'config', 'config.css'), 'utf8')
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8')
const windowActions = fs.readFileSync(path.join(root, 'main', 'services', 'window-actions.js'), 'utf8')
// H05: the history channel facade moved into the aggregated IPC module.
const ipcIndex = fs.readFileSync(path.join(root, 'main', 'ipc', 'index.js'), 'utf8')
const naming = fs.readFileSync(path.join(root, 'main', 'services', 'capture-naming.js'), 'utf8')

test('preload exposes fixed history management methods', () => {
  assert.match(preload, /getHistoryStats:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('history:stats'\)/)
  assert.match(preload, /getHistoryThumbnail:\s*\(id\)\s*=>\s*ipcRenderer\.invoke\('history:thumbnail', id\)/)
  assert.match(preload, /getHistoryThumbnails:\s*\(items\)\s*=>\s*ipcRenderer\.invoke\('history:thumbnail', \{ items \}\)/)
  assert.match(preload, /deleteHistoryMany:\s*\(ids\)\s*=>\s*ipcRenderer\.invoke\('history:delete-many', ids\)/)
  assert.match(preload, /exportHistory:\s*\(ids\)\s*=>\s*ipcRenderer\.invoke\('history:export', ids\)/)
  assert.match(preload, /cleanupHistory:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('history:cleanup'\)/)
  assert.match(preload, /copyHistoryPath:\s*\(id\)\s*=>\s*ipcRenderer\.invoke\('history:copy-path', id\)/)
  // The original image is opened by the in-app preview, never by the system default
  // application, so the preload must not expose an OS-open method any more.
  assert.doesNotMatch(preload, /openHistory/)
  assert.doesNotMatch(preload, /history:open'/)
})

test('history page renders storage statistics and batch controls', () => {
  assert.match(config, /window\.electronAPI\.getHistoryStats\(\)/)
  assert.match(config, /id="selectAllHistory"/)
  assert.match(config, /id="exportSelectedHistory"/)
  assert.match(config, /id="deleteSelectedHistory"/)
  assert.match(config, /data-history-select/)
  assert.match(config, /IntersectionObserver/)
  assert.match(config, /id="loadMoreHistory"/)
  assert.match(config, /limit:\s*HISTORY_PAGE_SIZE/)
  assert.match(config, /stats\.missingCount/)
  assert.match(config, /stats\.orphanCount/)
  assert.match(styles, /\.history-stats\{/)
  assert.match(styles, /\.history-batch\{/)
  assert.match(styles, /\.history-item\.selected\{/)
  // Thumbnails must fill the frame without stretching or cropping. The rule also
  // carries positioning and a hover transition, so match the properties rather
  // than the exact declaration order.
  assert.match(styles, /\.history-image img\{[^}]*display:block/)
  assert.match(styles, /\.history-image img\{[^}]*width:100%/)
  assert.match(styles, /\.history-image img\{[^}]*height:100%/)
  assert.match(styles, /\.history-image img\{[^}]*object-fit:contain/)
})

test('history statistics distinguish unknown from zero and discard late results after a directory change', async () => {
  const cells = Array.from({ length: 4 }, () => ({
    textContent: '',
    parentElement: { classList: { toggle() {} } }
  }))
  const state = {
    directory: 'original',
    stats: { querySelectorAll: () => cells },
    orphanLabel: {},
    statsStatus: {},
    statsError: {},
    statsRetry: {},
    results: { isConnected: true }
  }
  let resolveStats
  const read = new Promise((resolve) => { resolveStats = resolve })
  const context = vm.createContext({
    currentRoute: 'history',
    state,
    settings: { screenshot: { historyDirectory: 'original' } },
    window: { electronAPI: { getHistoryStats: () => read } },
    t: (key) => key,
    formatBytes: (bytes) => `${bytes} B`
  })
  vm.runInContext(fs.readFileSync(path.join(root, 'config', 'routes', 'history.js'), 'utf8'), context)
  const pending = vm.runInContext('historyListState = state; refreshHistoryStats(state)', context)
  assert.deepEqual(cells.map((cell) => cell.textContent), ['—', '—', '—', '—'])

  context.settings.screenshot.historyDirectory = 'new directory'
  const zero = { totalBytes: 0, availableCount: 0, missingCount: 0, orphanCount: 0, orphanBytes: 0 }
  resolveStats(zero)
  assert.equal(await pending, null)
  assert.deepEqual(cells.map((cell) => cell.textContent), ['—', '—', '—', '—'])

  state.directory = 'new directory'
  await vm.runInContext('refreshHistoryStats(state)', context)
  assert.deepEqual(cells.map((cell) => cell.textContent), ['0 B', 0, 0, 0])
  assert.equal(state.statsRetry.hidden, true)
})

function thumbnailDataUrl({ id, revisionId }) {
  return 'data:image/png;base64,' + Buffer.from(`${id}:${revisionId}`).toString('base64')
}

function thumbnailRenderer() {
  const calls = []
  let observer
  class TestObserver {
    constructor(callback) {
      this.callback = callback
      this.targets = new Set()
      observer = this
    }

    observe(target) { this.targets.add(target) }
    unobserve(target) { this.targets.delete(target) }
    disconnect() { this.targets.clear() }
  }
  const context = vm.createContext({
    currentRoute: 'history',
    settings: { screenshot: { historyDirectory: 'test-directory' } },
    view: {}, queueMicrotask, clearTimeout, IntersectionObserver: TestObserver,
    t: (key) => key,
    window: {
      IntersectionObserver: TestObserver,
      electronAPI: {
        getHistoryThumbnails(items) {
          const deferred = Promise.withResolvers()
          calls.push({ items: Array.from(items, ({ id, revisionId }) => ({ id, revisionId })), resolve: deferred.resolve })
          return deferred.promise
        }
      }
    }
  })
  vm.runInContext(fs.readFileSync(path.join(root, 'config', 'routes', 'history.js'), 'utf8'), context)
  vm.runInContext('historyLastDirectory = historyDirectoryKey()', context)
  return {
    context,
    calls,
    image(id, revisionId = '', filePath = '') {
      const plate = { dataset: {}, classList: { add() {} } }
      return {
        dataset: {
          historyThumbnail: id,
          historyThumbnailKey: context.historyThumbnailKey({ id, revisionId, filePath }),
          historyThumbnailRevision: revisionId
        },
        isConnected: true,
        closest: () => plate,
        plate
      }
    },
    observe(images) { context.historyObserveThumbnailElements(images) },
    intersect(visible, hidden = []) {
      const entries = [...visible.map((target) => ({ target, isIntersecting: true })),
        ...hidden.map((target) => ({ target, isIntersecting: false }))]
      for (const { target } of entries) assert.ok(observer.targets.has(target), 'visibility events originate from observed images')
      observer.callback(entries, observer)
    }
  }
}

const nextTurn = () => new Promise((resolve) => setImmediate(resolve))

function resolveThumbnails(call, statuses = {}) {
  call.resolve(call.items.map((item) => {
    const status = statuses[item.id] || 'ok'
    return { ...item, status, dataUrl: status === 'ok' ? thumbnailDataUrl(item) : '' }
  }))
}

test('history batches intersecting cards, paints current revisions and reuses their cached bytes', async () => {
  const renderer = thumbnailRenderer()
  const visible = Array.from({ length: 14 }, (_, index) => renderer.image(`capture-${index}`, 'v1'))
  const duplicate = renderer.image('capture-0', 'v1')
  const hidden = renderer.image('outside', 'v1')
  renderer.observe([...visible, duplicate, hidden])
  await nextTurn()
  assert.equal(renderer.calls.length, 0)
  renderer.intersect([...visible, duplicate], [hidden])
  await nextTurn()

  assert.equal(renderer.calls.length, 1)
  const first = renderer.calls[0]
  assert.deepEqual(first.items, visible.slice(0, 12).map((image) => ({ id: image.dataset.historyThumbnail, revisionId: 'v1' })))
  visible[1].isConnected = false
  visible[2].dataset.historyThumbnailKey = renderer.context.historyThumbnailKey({ id: 'capture-2', revisionId: 'v2' })
  visible[2].dataset.historyThumbnailRevision = 'v2'
  // The renderer keeps the card across a search refresh even when its list version advances.
  vm.runInContext('historyRenderVersion++', renderer.context)
  resolveThumbnails(first, { 'capture-3': 'stale', 'capture-4': 'missing' })
  await nextTurn()

  assert.equal(visible[0].src, thumbnailDataUrl(first.items[0]))
  assert.equal(duplicate.src, visible[0].src)
  for (const index of [1, 2, 3, 4]) assert.equal(visible[index].src, undefined)
  assert.equal(visible[3].plate.dataset.unavailable, undefined)
  assert.equal(visible[4].plate.dataset.unavailable, 'config.history.thumbnail-unavailable')
  assert.equal(renderer.calls.length, 2)
  assert.deepEqual(renderer.calls[1].items, [{ id: 'capture-12', revisionId: 'v1' }, { id: 'capture-13', revisionId: 'v1' }])
  const reentered = renderer.image('capture-0', 'v1')
  renderer.observe([reentered])
  renderer.intersect([reentered])
  await nextTurn()
  assert.equal(renderer.calls.length, 2)
  assert.equal(reentered.src, visible[0].src, 'a cache hit paints while an unrelated batch is still pending')
  assert.equal(hidden.src, undefined)
  resolveThumbnails(renderer.calls[1])
  await nextTurn()
})

test('history route exit discards pending thumbnail targets and late results before a new visit', async () => {
  const renderer = thumbnailRenderer()
  const old = renderer.image('reused-id', 'v1')
  const queued = renderer.image('already-offscreen', 'v1')
  renderer.observe([old, queued])
  renderer.intersect([old])
  await nextTurn()
  renderer.intersect([queued])
  await nextTurn()
  assert.equal(renderer.calls.length, 1)

  renderer.context.currentRoute = 'home'
  vm.runInContext('historyThumbnailObserver.disconnect(); historyThumbnailObserver = null; historyDeactivate()', renderer.context)
  renderer.context.currentRoute = 'history'
  const replacement = renderer.image('reused-id', 'v1')
  renderer.observe([replacement])
  renderer.intersect([replacement])
  await nextTurn()
  assert.equal(renderer.calls.length, 1)
  renderer.calls[0].resolve([{ id: 'reused-id', revisionId: 'v1', status: 'ok', dataUrl: 'data:old-thumbnail' }])
  await nextTurn()

  assert.equal(old.src, undefined)
  assert.equal(queued.src, undefined)
  assert.equal(replacement.src, undefined)
  assert.equal(renderer.calls.length, 2)
  assert.deepEqual(renderer.calls[1].items, [{ id: 'reused-id', revisionId: 'v1' }])
  resolveThumbnails(renderer.calls[1])
  await nextTurn()
  assert.equal(replacement.src, thumbnailDataUrl(renderer.calls[1].items[0]))
})

test('a new source for the same legacy row requests its own thumbnail during an outstanding batch', async () => {
  const renderer = thumbnailRenderer()
  const old = renderer.image('legacy-id', '', 'original.png')
  renderer.observe([old])
  renderer.intersect([old])
  await nextTurn()

  old.isConnected = false
  const replacement = renderer.image('legacy-id', '', 'new.png')
  renderer.observe([replacement])
  renderer.intersect([replacement])
  await nextTurn()
  assert.equal(renderer.calls.length, 1)
  resolveThumbnails(renderer.calls[0], { 'legacy-id': 'stale' })
  await nextTurn()

  assert.equal(replacement.src, undefined)
  assert.equal(replacement.plate.dataset.unavailable, undefined)
  assert.equal(renderer.calls.length, 2)
  assert.deepEqual(renderer.calls[1].items, [{ id: 'legacy-id', revisionId: '' }])
  resolveThumbnails(renderer.calls[1])
  await nextTurn()
  assert.equal(replacement.src, thumbnailDataUrl(renderer.calls[1].items[0]))
})

test('history action buttons keep readable color in dark mode', () => {
  // The buttons must take their color from a theme-aware token so they stay
  // legible in both themes, rather than hardcoding a value.
  assert.match(styles, /\.history-actions button\{[^}]*color:var\(--[\w-]+\)/)
  assert.doesNotMatch(styles, /\.history-actions button\{[^}]*color:\s*#/)
})

test('history page previews screenshots in-app instead of launching the system application', () => {
  // P0-1-T3（S1，批次 C）：按钮文案改为语言表取键，动作属性与键名一起断言。
  // The plate is the click target; the label comes from the locale table (the response
  // text is not a source literal).
  assert.match(config, /class="history-image" data-history-action="preview"/)
  assert.match(config, /aria-label="\$\{escapeHtml\(t\('config\.history\.preview-action'\)\)\}"/)
  assert.match(config, /function historyOpenPreview\(button\)/)
  assert.match(config, /openModal\(historyPreviewMarkup\(item\), 'historyPreviewTitle', 'history-preview-dialog'\)/)
  assert.match(config, /image\.src = url/)
  assert.match(styles, /\.history-image\{[^}]*cursor:zoom-in/)
  assert.match(styles, /dialog\.modal\.history-preview-dialog\{/)
  assert.match(styles, /\.history-preview-image\{[^}]*max-width:100%/)
  // The OS default application is gone from every layer.
  assert.doesNotMatch(config, /window\.electronAPI\.openHistory/)
  assert.doesNotMatch(ipcIndex, /shell\.openPath\(item\.filePath\)/)
})

test('history page copies a screenshot absolute path instead of revealing it', () => {
  assert.match(config, /data-history-action="address"[^>]*>\$\{t\('config\.history\.action-address'\)\}<\/button>/)
  assert.match(config, /window\.electronAPI\.copyHistoryPath\(id\)/)
  assert.match(config, /图片地址已复制/)
  assert.match(ipcIndex, /clipboard\.writeText\(path\.resolve\(item\.filePath\)\)/)
  assert.doesNotMatch(config, /data-history-action="reveal"[^>]*>定位<\/button>/)
  assert.doesNotMatch(preload, /history:reveal|revealHistory/)
})

test('path and delete actions sit in the visible action row, not behind "more"', () => {
  const card = /function historyCardMarkup\(item\) \{[\s\S]*?\n\}/.exec(config)[0]
  // The visible row keeps edit/copy plus the path and delete actions; only the
  // conditional OCR retry stays behind the "more" trigger.
  assert.match(card, /<div class="history-actions action-group">[\s\S]*?data-history-action="address"[\s\S]*?data-history-action="delete"[\s\S]*?\$\{moreMarkup\}/)
  const more = /const moreMarkup = ocrAction[\s\S]*?popover>\$\{ocrAction\}<\/div>`\s*: ''/.exec(card)
  assert.ok(more, 'the "more" popover is built from the OCR action alone')
  assert.doesNotMatch(more[0], /data-history-action="(?:address|delete)"/)
  // The item delete keeps its confirmation.
  assert.match(config, /confirm\(t\('config\.history\.confirm-delete-item'\)\)/)
})

test('capture file names use China Standard Time (UTC+8)', () => {
  // The generator moved to main/services/capture-naming.js so the writer and the
  // ownership matcher share one definition; assert the behaviour there and that
  // main.js still delegates to it.
  // The declaration may carry the extended signature (P0-7-T1 / P0-4-T6:
  // `(prefix, ext, nameSettings)`); the China wall-clock assertion is unchanged.
  assert.match(naming, /function makeCaptureName\(prefix = CAPTURE_PREFIX[\s\S]{0,300}?8 \* 60 \* 60 \* 1000/)
  assert.doesNotMatch(naming, /function makeCaptureName\(prefix = CAPTURE_PREFIX[\s\S]{0,300}?new Date\(\)\.toISOString\(\)\.replace/)
  // main.js's wrapper is a pass-through (prefix, ext, nameSettings) so the
  // history and long-capture paths can opt into the naming template while the
  // recorder keeps the legacy shape.
  assert.match(main, /function makeCaptureName\(prefix = CAPTURE_PREFIX[\s\S]{0,160}?captureNaming\.makeCaptureName\(prefix/)
  const { makeCaptureName, OWNED_CAPTURE_FILE, LONG_CAPTURE_PREFIX } = require('../main/services/capture-naming')
  const name = makeCaptureName(LONG_CAPTURE_PREFIX)
  assert.match(name, OWNED_CAPTURE_FILE, 'generated names must be recognized by the ownership matcher')
})

test('history page does not expose favorite controls or state', () => {
  assert.doesNotMatch(preload, /history:favorite|setHistoryFavorite/)
  assert.doesNotMatch(config, /historyFavorites|favorite-button|仅收藏|取消收藏/)
  assert.doesNotMatch(styles, /favorite-button|history-item\.favorite/)
  assert.doesNotMatch(main, /setFavorite/)
})

test('history page confirms destructive cleanup and reports partial failures', () => {
  // P0-1-T3（S1，批次 C）：确认文案迁到语言表，参数插值改为 t() 的 params。
  assert.match(config, /confirm\(t\('config\.history\.confirm-delete-selected', \{ count: historySelectedIds\.size \}\)\)/)
  assert.match(config, /window\.electronAPI\.deleteHistoryMany\(\[\.\.\.historySelectedIds\]\)/)
  assert.match(config, /未被引用的 Highlighter 文件/)
  assert.match(config, /window\.electronAPI\.cleanupHistory\(\)/)
  assert.match(config, /result\.failures\?\.length/)
})

test('main process owns the export directory picker', () => {
  // The picker moved to main/services/window-actions.js (main.js line budget);
  // the export flow still asks it for a screenshot-specific title. H05 moved the
  // history channel facade into main/ipc/index.js.
  const ipcIndex = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'index.js'), 'utf8')
  assert.match(ipcIndex, /title: '选择截图导出目录'/)
  assert.match(windowActions, /properties: \['openDirectory', 'createDirectory'\]/)
  assert.match(ipcIndex, /exportMany: \(ids, directory\) => getHistoryService\(\)\.exportMany\(ids, directory\)/)
})
