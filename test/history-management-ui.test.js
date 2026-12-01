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
