const test = require('node:test')
const assert = require('node:assert/strict')
const { registerHistoryIpc } = require('../main/ipc/history-ipc')

function createIpcMain() {
  const handlers = new Map()
  return {
    handlers,
    handle: (channel, handler) => handlers.set(channel, handler)
  }
}

test('history IPC registers query, batch management, and file actions', async () => {
  const ipcMain = createIpcMain()
  const item = { id: '1', filePath: 'capture.png' }
  const historyService = {
    list: (filter) => [filter],
    getThumbnail: (id) => `thumbnail:${id}`,
    getThumbnails: async (items) => items.map((item) => ({
      ...item, dataUrl: `thumbnail:${item.id}`, status: 'ok'
    })),
    listSources: () => ['capture'],
    stats: () => ({ totalCount: 1 }),
    delete: () => true,
    deleteMany: (ids) => ({ deletedCount: ids.length }),
    exportMany: (ids, directory) => ({ exportedCount: ids.length, directory }),
    cleanup: () => ({ removedEntries: 0 }),
    clear: () => true,
    getItem: (id) => id === item.id ? item : null
  }
  registerHistoryIpc({
    ipcMain,
    historyService,
    copyItem: () => 'copied',
    copyPathItem: () => 'path-copied',
    editItem: () => 'edited',
    chooseExportDirectory: async () => 'C:\\Exports'
  })
  assert.deepEqual([...ipcMain.handlers.keys()], [
    'history:list',
    'history:thumbnail',
    'history:sources',
    'history:stats',
    'history:delete',
    'history:delete-many',
    'history:clear',
    'history:cleanup',
    'history:export',
    'history:copy',
    'history:edit',
    'history:copy-path',
    // P0 (2026-10-18 snow migration §12.3): multi-select batch -> one multi-page PDF.
    'history:export-pdf'
  ])
  assert.deepEqual(ipcMain.handlers.get('history:list')(null, { query: 'test' }), [{ query: 'test' }])
  const thumbnail = ipcMain.handlers.get('history:thumbnail')
  assert.equal(thumbnail(null, '1'), 'thumbnail:1')
  assert.deepEqual(await thumbnail(null, { items: [{ id: '1', revisionId: 'v3' }, { id: 'legacy', revisionId: '' }] }), [
    { id: '1', revisionId: 'v3', dataUrl: 'thumbnail:1', status: 'ok' },
    { id: 'legacy', revisionId: '', dataUrl: 'thumbnail:legacy', status: 'ok' }
  ])
  assert.equal(ipcMain.handlers.get('history:copy')(null, '1'), 'copied')
  assert.equal(ipcMain.handlers.get('history:copy')(null, 'missing'), false)
  // The history page previews the original image inside the app, so there is no
  // system-application open channel any more.
  assert.equal(ipcMain.handlers.has('history:open'), false)
  assert.equal(ipcMain.handlers.get('history:copy-path')(null, '1'), 'path-copied')
  assert.equal(ipcMain.handlers.get('history:copy-path')(null, 'missing'), false)
  assert.equal(ipcMain.handlers.get('history:delete-many')(null, ['1']).deletedCount, 1)
  assert.equal((await ipcMain.handlers.get('history:export')(null, ['1'])).directory, 'C:\\Exports')
})
