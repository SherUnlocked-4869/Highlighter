const test = require('node:test')
const assert = require('node:assert/strict')

const { buildNativeToolbarConfig, NATIVE_TOOLBAR_HEIGHT, SELF_APPLICATION_FILTERS } = require('../main/services/selection-toolbar-config')
const { DEFAULT_SELECTION_TOOLBAR, getToolbarWidth, getVisibleToolbarActionDefinitions } = require('../toolbar/toolbar-utils')
const { t } = require('../main/services/i18n-bootstrap')
const { createDefaultProviders } = require('../main/services/ai-providers')

function settingsWith(toolbar = {}, overrides = {}) {
  return {
    theme: 'system',
    mainColor: '#e5a44c',
    borderRadius: 13,
    selectionToolbar: { ...DEFAULT_SELECTION_TOOLBAR, ...toolbar },
    system: { gameMode: false },
    ...overrides
  }
}

test('native toolbar config resolves localised labels and the same width as the renderer', () => {
  const config = buildNativeToolbarConfig(settingsWith())
  assert.equal(config.enabled, true)
  assert.equal(config.gameMode, false)
  assert.equal(config.height, NATIVE_TOOLBAR_HEIGHT)
  // Labels are resolved for the native renderer: no i18n keys leak through.
  for (const action of config.actions) {
    assert.ok(action.label && !/^toolbar\./.test(action.label), `unresolved label for ${action.id}`)
    assert.equal(typeof action.icon, 'string')
    assert.ok(['local', 'ai'].includes(action.kind))
  }
  assert.deepEqual(config.actions.map((action) => action.id), ['copy', 'search', 'translate', 'explain'])
  // Width is the renderer's contract, not a second estimate: the same helper is
  // fed the same resolved labels the native renderer will draw.
  const resolved = getVisibleToolbarActionDefinitions(DEFAULT_SELECTION_TOOLBAR).map((action) => ({ ...action, label: t(action.label) }))
  assert.equal(config.width, getToolbarWidth(resolved))
  assert.deepEqual(config.filters, [...SELF_APPLICATION_FILTERS])
})

test('button toggles and order reach the native strip, and a disabled toolbar stays disabled', () => {
  const config = buildNativeToolbarConfig(settingsWith({ buttons: { search: false, copy: false } }))
  assert.deepEqual(config.actions.map((action) => action.id), ['translate', 'explain'])
  const reordered = buildNativeToolbarConfig(settingsWith({ order: ['explain', 'copy'] }))
  assert.deepEqual(reordered.actions.map((action) => action.id).slice(0, 2), ['explain', 'copy'])
  const disabled = buildNativeToolbarConfig(settingsWith({ enabled: false }))
  assert.equal(disabled.enabled, false)
  // The visibility helpers return no definitions for a disabled strip, exactly
  // like the Electron renderer; the `enabled` flag is what the host gates on.
  assert.deepEqual(disabled.actions, [])
  assert.equal(disabled.width, 0)
})

test('custom actions are resolved like the Electron strip', () => {
  const config = buildNativeToolbarConfig(settingsWith({
    buttons: { custom: true },
    order: ['copy', 'custom:summarise'],
    customActions: [{ id: 'summarise', name: '总结', prompt: 'summarise this' }]
  }))
  const custom = config.actions.find((action) => action.id === 'custom:summarise')
  assert.ok(custom, 'custom action reaches the host')
  assert.equal(custom.label, '总结')
  assert.equal(custom.icon, 'stars')
  assert.equal(custom.kind, 'ai')
})

test('appearance, game mode and malformed values are normalised', () => {
  const config = buildNativeToolbarConfig(settingsWith(
    {},
    { theme: 'dark', mainColor: 'not-a-colour', borderRadius: 500, system: { gameMode: true } }
  ))
  assert.equal(config.gameMode, true)
  assert.deepEqual(config.appearance, { theme: 'dark', mainColor: '#e5a44c', radius: 13 })
  const system = buildNativeToolbarConfig(settingsWith({}, { theme: 'sepia' }))
  assert.equal(system.appearance.theme, 'system')
  const radius = buildNativeToolbarConfig(settingsWith({}, { borderRadius: 7.6 }))
  assert.equal(radius.appearance.radius, 8)
  const accent = buildNativeToolbarConfig(settingsWith({}, { mainColor: '#2042A8' }))
  assert.equal(accent.appearance.mainColor, '#2042A8')
})

test('an empty toolbar still produces a valid zero-width policy', () => {
  const config = buildNativeToolbarConfig(settingsWith({
    buttons: { copy: false, search: false, translate: false, explain: false }
  }))
  assert.deepEqual(config.actions, [])
  assert.equal(config.width, 0)
  assert.equal(config.enabled, true)
})

test('missing settings fall back to the shipped defaults instead of throwing', () => {
  const config = buildNativeToolbarConfig({})
  assert.ok(Array.isArray(config.actions))
  assert.equal(config.appearance.mainColor, '#e5a44c')
  assert.equal(config.appearance.theme, 'system')
  assert.equal(config.gameMode, false)
  const providers = createDefaultProviders()
  assert.ok(providers && typeof providers === 'object')
})
