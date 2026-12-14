'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const { createGuiCommands } = require('../main/services/gui-commands')

function fakeSettings() {
  let settings = { language: 'zh-CN', theme: 'system', system: { nativeGuiMain: true } }
  const updates = []
  return {
    updates,
    service: {
      getPublicSettings: (value = settings) => ({ ...value }),
      updateSettings: (patch) => {
        updates.push(patch)
        settings = { ...settings, ...patch, system: { ...settings.system, ...(patch.system || {}) } }
        return { patch, settings }
      },
      resetSettings: () => settings,
      prepareProviderConnection: (provider) => provider
    }
  }
}

function create({ overrides = {} } = {}) {
  const settings = fakeSettings()
  const historyCalls = []
  const clipboardCommands = []
  const effects = []
  const commands = createGuiCommands({
    app: { getVersion: () => '5.2.1', getPath: () => 'C:/Users/test' },
    getPaths: () => ({ root: 'D:/data', config: 'D:/data/config', history: 'D:/data/history', usage: 'D:/data/usage', clipboard: 'D:/data/clipboard', logs: 'D:/data/logs' }),
    getSettings: () => ({ ai: { maxTokens: 100, temperature: 0.2, targetLanguage: '中文' }, system: { updateChannel: 'stable' } }),
    settingsService: settings.service,
    settingsEffects: { applyUpdate: (patch, next) => effects.push({ patch, next }) },
    assertWritable: () => {},
    historyService: {
      list: (filter) => ({ filter }),
      listSources: () => ['screen'],
      stats: (options) => ({ options }),
      delete: (id) => { historyCalls.push(['delete', id]); return true },
      deleteMany: (ids) => { historyCalls.push(['deleteMany', ids]); return { deleted: ids.length } },
      clear: () => true,
      cleanup: () => ({ removed: 1 }),
      exportMany: (ids, directory) => ({ ids, directory }),
      getItem: (id) => (id === 'missing' ? null : { id, filePath: 'D:/data/history/a.png', width: 100, height: 100 })
    },
    windowActions: {
      pickDirectory: async () => 'D:/export',
      openExternal: async (url) => ({ url }),
      openDataDirectory: async () => ({ ok: true }),
      openSaveDirectory: async () => ({ ok: true }),
      chooseDirectory: async () => 'D:/picked'
    },
    dataRootController: {
      get: () => ({ root: 'D:/data' }),
      open: () => true,
      change: () => true,
      backupCreate: (options) => options,
      backupInspect: (directory) => directory,
      backupRestore: (options) => options,
      backupDelete: (directory) => directory
    },
    resolveUpdateService: () => ({
      getStatus: () => ({ status: 'idle' }),
      check: () => ({ status: 'checking' }),
      download: () => ({ status: 'downloading' }),
      install: () => ({ status: 'installed' }),
      openDownloadPage: () => ({ opened: true })
    }),
    getInstallType: () => 'development',
    aiClient: {
      completeChat: (assignment, messages, options) => ({ assignment, messages, options }),
      translateText: (assignment, text, source, target) => ({ text, source, target }),
      testProviderConnection: (provider) => ({ ok: true, provider }),
      discoverProviderModels: (provider) => ({ models: [], provider })
    },
    resolveAiAssignment: () => ({ providerId: 'deepseek', model: 'm' }),
    usageFeature: {
      getStatus: () => ({ enabled: true }),
      refresh: () => ({ scanned: 2 }),
      clear: () => ({ ok: true }),
      handlers: { export: (args) => args, import: (args) => args }
    },
    clipboardDomain: {
      service: {
        command: (method, args) => { clipboardCommands.push([method, args]); return { method, args } },
        refresh: async () => ({ itemCount: 3, pinnedCount: 1, revision: 7 })
      },
      statusSnapshot: () => ({ itemCount: 3 }),
      applySettings: async () => {},
      bridgeClear: async (scope, operationId) => ({ scope, operationId })
    },
    deviceBattery: { snapshot: () => ({ status: 'ok' }), refresh: () => ({ status: 'refreshing' }) },
    searchController: {
      getStatus: () => ({ ready: true }),
      query: (_event, params) => params,
      openPath: () => ({ ok: true }),
      revealPath: () => ({ ok: true }),
      copyPath: () => ({ ok: true })
    },
    ocrController: {
      ocrStatus: () => ({ available: true }),
      ocr: () => ({
        imageWidth: 120,
        imageHeight: 90,
        textBlocks: [{
          text: 'hello',
          box_points: [
            { x: 10, y: 10 },
            { x: 60, y: 10 },
            { x: 60, y: 30 },
            { x: 10, y: 30 }
          ]
        }]
      })
    },
    recordController: {
      workbenchState: async () => ({ active: null }),
      workbenchWindows: async () => [],
      workbenchStart: async (_event, payload) => ({ started: payload }),
      workbenchFocus: async () => ({ focused: true }),
      projectList: async (_event, payload) => ({ payload }),
      projectRename: async (_event, payload) => ({ payload }),
      projectDelete: async (_event, payload) => ({ payload }),
      projectReveal: async (_event, payload) => ({ payload }),
      projectSalvage: async (_event, payload) => ({ payload }),
      projectSalvageCancel: async (_event, payload) => ({ payload })
    },
    functionRouter: { executeFunction: async (name, payload) => ({ name, payload }) },
    clipboard: { writeText: () => {}, writeImage: () => {} },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false }) },
    log: () => {},
    getGuiHost: () => null,
    ...overrides
  })
  return { commands, settings, historyCalls, clipboardCommands, effects }
}

test('settings.update writes through the same facade and returns public settings', async () => {
  const { commands, settings, effects } = create()
  const result = await commands.invoke('settings.update', { patch: { theme: 'dark' } })
  assert.equal(result.theme, 'dark')
  assert.deepEqual(settings.updates[0], { theme: 'dark' })
  assert.equal(effects.length, 1)
})

test('history actions validate ids and route to the history facade', async () => {
  const { commands, historyCalls } = create()
  assert.equal(await commands.invoke('history.delete', { id: 'a' }), true)
  assert.deepEqual(await commands.invoke('history.delete-many', { ids: ['a', 'b'] }), { deleted: 2 })
  assert.deepEqual(await commands.invoke('history.export', { ids: ['a'] }), { ids: ['a'], directory: 'D:/export' })
  await assert.rejects(() => commands.invoke('history.export', { ids: [] }), /ids/)
  await assert.rejects(() => commands.invoke('history.copy', { id: 'missing' }), /not found/)
  assert.deepEqual(historyCalls, [['delete', 'a'], ['deleteMany', ['a', 'b']]])
})

test('clipboard commands reuse the service contract and generate operation ids', async () => {
  const { commands, clipboardCommands } = create()
  await commands.invoke('clipboard.list', { search: 'x', kind: 'text', pinnedOnly: false, limit: 20 })
  assert.equal(clipboardCommands[0][0], 'list')
  assert.equal(clipboardCommands[0][1].limit, 20)
  await commands.invoke('clipboard.copy', { id: 'id-1' })
  assert.match(clipboardCommands[1][1].operationId, /^[0-9a-f-]{36}$/)
  const cleared = await commands.invoke('clipboard.clear', { scope: 'all' })
  assert.equal(cleared.scope, 'all')
  assert.equal(cleared.status.itemCount, 3)
  const paused = await commands.invoke('clipboard.set-paused', { paused: true })
  assert.equal(paused.itemCount, 3)
})

test('usage, update, device and record reads are exposed', async () => {
  const { commands } = create()
  assert.deepEqual(await commands.invoke('usage.refresh', {}), { scanned: 2 })
  assert.deepEqual(await commands.invoke('update.status', {}), { status: 'idle' })
  assert.deepEqual(await commands.invoke('device-battery.snapshot', {}), { status: 'ok' })
  assert.deepEqual(await commands.invoke('record.workbench-state', {}), { active: null })
  assert.deepEqual(await commands.invoke('record.project-list', { offset: 0, limit: 10 }), { payload: { offset: 0, limit: 10 } })
})

test('unknown methods fail with a stable code', async () => {
  const { commands } = create()
  await assert.rejects(() => commands.invoke('nope', {}), (error) => error.code === 'BRIDGE_UNKNOWN_METHOD')
})

test('workspace.revision changes when a tracked file changes', async () => {
  const fs = require('node:fs')
  const os = require('node:os')
  const path = require('node:path')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-revision-'))
  fs.mkdirSync(path.join(root, 'config'), { recursive: true })
  fs.mkdirSync(path.join(root, 'history'), { recursive: true })
  fs.mkdirSync(path.join(root, 'usage'), { recursive: true })
  fs.mkdirSync(path.join(root, 'clipboard'), { recursive: true })
  const config = path.join(root, 'config', 'config.json')
  fs.writeFileSync(config, '{}')
  const { commands } = create({
    overrides: {
      getPaths: () => ({
        root,
        config: path.join(root, 'config'),
        history: path.join(root, 'history'),
        usage: path.join(root, 'usage'),
        clipboard: path.join(root, 'clipboard'),
        logs: path.join(root, 'logs')
      })
    }
  })
  const first = await commands.invoke('workspace.revision', {})
  await new Promise((resolve) => setTimeout(resolve, 25))
  fs.writeFileSync(config, '{"settings":{}}')
  const second = await commands.invoke('workspace.revision', {})
  assert.notEqual(first, second)
  fs.rmSync(root, { recursive: true, force: true })
})

test('image-split smart cuts use the shared profile search', async () => {
  const fs = require('node:fs')
  const os = require('node:os')
  const path = require('node:path')
  const sharp = require('sharp')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-smart-cuts-'))
  const file = path.join(root, 'source.png')
  await sharp({ create: { width: 120, height: 90, channels: 3, background: '#ffffff' } })
    .png()
    .toFile(file)
  const { commands } = create()
  const result = await commands.invoke('image-split.smart-cuts', {
    filePath: file,
    width: 120,
    height: 90,
    axis: 'vertical',
    count: 3
  })
  assert.ok(Array.isArray(result.positions))
  assert.ok(result.positions.length >= 1)
  assert.ok(result.positions.every((at) => at > 0 && at < 120))
  fs.rmSync(root, { recursive: true, force: true })
})

test('image-split OCR boxes map back to source coordinates', async () => {
  const fs = require('node:fs')
  const os = require('node:os')
  const path = require('node:path')
  const sharp = require('sharp')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-ocr-boxes-'))
  const file = path.join(root, 'source.png')
  await sharp({ create: { width: 120, height: 90, channels: 3, background: '#ffffff' } })
    .png()
    .toFile(file)
  const { commands } = create()
  const result = await commands.invoke('image-split.ocr-boxes', {
    filePath: file,
    width: 120,
    height: 90
  })
  assert.equal(result.boxes.length, 1)
  assert.equal(result.boxes[0].x0, 10)
  assert.equal(result.boxes[0].y0, 10)
  assert.equal(result.boxes[0].x1, 60)
  assert.equal(result.boxes[0].y1, 30)
  fs.rmSync(root, { recursive: true, force: true })
})

test('native action bridge polls events and routes follow-ups', async () => {
  const { createActionNativeSession } = require('../main/services/action-native-session')
  const session = createActionNativeSession()
  const streamId = session.newStreamId()
  session.push(streamId, 'stream:data', { content: 'hello' })
  const asked = []
  const { commands: base } = create()
  const { commands } = create({
    overrides: {
      selectionDomain: {
        askNativeAction: (id, question) => {
          asked.push([id, question])
          return { ok: true }
        },
        stopNativeAction: () => true,
        closeNativeAction: () => true
      },
      getNativeActionSession: () => session
    }
  })
  const polled = await commands.invoke('action.poll', { streamId, since: 0 })
  assert.equal(polled.events.length, 1)
  assert.equal(polled.events[0].channel, 'stream:data')
  const reply = await commands.invoke('action.ask', { streamId, question: 'why?' })
  assert.deepEqual(reply, { ok: true })
  assert.deepEqual(asked, [[streamId, 'why?']])
  assert.equal((await base.invoke('action.poll', { streamId, since: 0 })).closed, true)
})


test('pin.poll, pin.action and pin.set-click-through drive the registered native pin session', async () => {
  const { createPinNativeSession } = require('../main/services/pin-native-session')
  const session = createPinNativeSession()
  const calls = []
  session.register('pin-1', {
    act: async (action, params) => { calls.push([action, params]); return { ok: true, action } }
  })
  const { commands } = create({ overrides: { getNativePinSession: () => session } })
  session.enqueue('pin-1', { type: 'show' })
  const polled = await commands.invoke('pin.poll', { pinId: 'pin-1', since: 0 })
  assert.deepEqual(polled.commands.map((command) => command.type), ['show'])
  assert.equal(polled.cursor, 1)
  assert.deepEqual(await commands.invoke('pin.action', { pinId: 'pin-1', action: 'ready' }), { ok: true, action: 'ready' })
  assert.equal(calls[0][0], 'ready')
  const clicked = await commands.invoke('pin.set-click-through', { pinId: 'pin-1', clickThrough: true })
  assert.equal(calls[1][0], 'click-through')
  assert.equal(calls[1][1].enabled, true)
  assert.deepEqual(clicked, { ok: true, action: 'click-through' })
  const legacy = await commands.invoke('pin.set-click-through', { clickThrough: true })
  assert.deepEqual(legacy, { ok: true, clickThrough: true }, 'a session-less call keeps the old echo shape')
})


test('record.control-state and record.control-action route to the recording controller', async () => {
  const actions = []
  const state = { status: 'recording', elapsedMs: 1200, microphoneMuted: false, stateVersion: 3, mode: 'display', microphone: true }
  const { commands } = create({
    overrides: {
      recordController: {
        controlState: async () => state,
        controlAction: async (_event, params) => {
          actions.push(params)
          return { ok: true }
        }
      }
    }
  })
  assert.deepEqual(await commands.invoke('record.control-state', {}), state)
  assert.deepEqual(await commands.invoke('record.control-action', { action: 'pause' }), { ok: true })
  assert.deepEqual(await commands.invoke('record.control-action', { action: 'set-microphone-muted', value: true }), { ok: true })
  assert.deepEqual(actions, [{ action: 'pause' }, { action: 'set-microphone-muted', value: true }])
})

test('long-capture overlay bridge commands read the domain snapshot and apply bounds', async () => {
  const calls = []
  const snapshot = { displayBounds: { x: 0, y: 0, width: 1920, height: 1080 }, selectionBounds: { x: 10, y: 10, width: 300, height: 200 }, editing: true, lockedAxis: '', active: false }
  const { commands } = create({
    overrides: {
      getLongCaptureDomain: () => ({
        overlaySnapshot: () => snapshot,
        applyOverlayBounds: (bounds) => { calls.push(bounds); return { ...snapshot.selectionBounds, ...bounds } }
      })
    }
  })
  assert.deepEqual(await commands.invoke('long-capture.overlay-state', {}), snapshot)
  assert.deepEqual(await commands.invoke('long-capture.overlay-bounds', { x: 20, y: 30, width: 400, height: 250 }), { x: 20, y: 30, width: 400, height: 250 })
  assert.deepEqual(calls, [{ x: 20, y: 30, width: 400, height: 250 }])
  const none = create({ overrides: { getLongCaptureDomain: () => null } })
  assert.equal(await none.commands.invoke('long-capture.overlay-state', {}), null)
  assert.equal(await none.commands.invoke('long-capture.overlay-bounds', {}), null)
})

test('record.editor-export routes to the recording controller bridge method', async () => {
  const calls = []
  const { commands } = create({
    overrides: {
      recordController: {
        editorExportFromBridge: async (_event, params) => {
          calls.push(params)
          return { status: 'accepted', task: { taskId: 't1' }, targetPath: 'D:/videos/a.mp4' }
        }
      }
    }
  })
  const payload = { projectId: 'p1', startMs: 1000, endMs: 5000, format: 'mp4', resolution: '720p', quality: 'high' }
  const answer = await commands.invoke('record.editor-export', payload)
  assert.deepEqual(calls, [payload])
  assert.equal(answer.status, 'accepted')
  await assert.rejects(() => commands.invoke('record.editor-export', 'nope'), /object/)
})

test('record.editor-export-status routes to the recording controller bridge method', async () => {
  const calls = []
  const { commands } = create({
    overrides: {
      recordController: {
        editorExportStatusFromBridge: async (_event, params) => {
          calls.push(params)
          return { ok: true, task: { taskId: 't1', state: 'running' } }
        }
      }
    }
  })
  const answer = await commands.invoke('record.editor-export-status', { projectId: 'p1', taskId: 't1' })
  assert.equal(answer.ok, true)
  assert.deepEqual(calls, [{ projectId: 'p1', taskId: 't1' }])

})

test('record.editor-reload routes to the recording controller bridge method', async () => {
  const calls = []
  const { commands } = create({
    overrides: {
      recordController: {
        editorReloadFromBridge: async (_event, params) => {
          calls.push(params)
          return { ok: true }
        }
      }
    }
  })
  const answer = await commands.invoke('record.editor-reload', { projectId: 'p1' })
  assert.equal(answer.ok, true)
  assert.deepEqual(calls, [{ projectId: 'p1' }])
})

test('record.editor-thumbnail routes to the recording controller bridge method', async () => {
  const calls = []
  const { commands } = create({
    overrides: {
      recordController: {
        editorThumbnailFromBridge: async (_event, params) => {
          calls.push(params)
          return { ok: true }
        }
      }
    }
  })
  await commands.invoke('record.editor-thumbnail', { projectId: 'p1', timeMs: 0 })
  assert.deepEqual(calls, [{ projectId: 'p1', timeMs: 0 }])
})
