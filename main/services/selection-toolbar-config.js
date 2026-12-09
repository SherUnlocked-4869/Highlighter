'use strict'

// Builds the presentation policy the native selection host needs on its hot path.
//
// The main process stays the authority for settings; the native host never reads
// a setting file or asks a question during a selection. Everything the strip
// needs — resolved button labels, total width, theme, accent, game mode, the
// self-application filter — is pushed as one object on start and after every
// settings change (main/domains/settings-effects).
//
// The same `getToolbarWidth` / `getVisibleToolbarActionDefinitions` helpers the
// Electron toolbar uses are reused here, so the native strip and the fallback
// cannot disagree about which buttons exist or how wide the window is.

const {
  getToolbarWidth,
  getVisibleToolbarActionDefinitions
} = require('../../toolbar/toolbar-utils')
const { t } = require('./i18n-bootstrap')

// Mirrors `shouldFilterApp` in main.js: Highlighter's own process names (and the
// CJK display name) must never raise the strip over its own UI.
const SELF_APPLICATION_FILTERS = Object.freeze(['highlighter', 'huacizhushou', '划词助手'])
const NATIVE_TOOLBAR_HEIGHT = 40
const NATIVE_TOOLBAR_DEFAULT_ACCENT = '#e5a44c'
const NATIVE_TOOLBAR_DEFAULT_RADIUS = 13
const TOOLBAR_ICON_PATTERN = /^[a-z0-9-]+$/

function resolveActionLabel(action) {
  return { ...action, label: t(action.label) }
}

// Native range for `BorderRadius` in the settings page; a malformed value would
// only cost a visual mismatch, so it falls back instead of failing the push.
function normalizeRadius(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0 || number > 40) return NATIVE_TOOLBAR_DEFAULT_RADIUS
  return Math.round(number)
}

function normalizeAccent(value) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : NATIVE_TOOLBAR_DEFAULT_ACCENT
}

function buildNativeToolbarConfig(settings) {
  const toolbarConfig = settings?.selectionToolbar || {}
  const actions = getVisibleToolbarActionDefinitions(toolbarConfig).map(resolveActionLabel)
  return {
    enabled: toolbarConfig.enabled !== false,
    gameMode: settings?.system?.gameMode === true,
    actions: actions.map((action) => ({
      id: String(action.id),
      label: String(action.label),
      icon: TOOLBAR_ICON_PATTERN.test(action.icon || '') ? action.icon : 'stars',
      kind: action.kind === 'ai' ? 'ai' : 'local'
    })),
    width: getToolbarWidth(actions),
    height: NATIVE_TOOLBAR_HEIGHT,
    appearance: {
      theme: ['light', 'dark'].includes(settings?.theme) ? settings.theme : 'system',
      mainColor: normalizeAccent(settings?.mainColor),
      radius: normalizeRadius(settings?.borderRadius)
    },
    filters: [...SELF_APPLICATION_FILTERS],
    debug: false
  }
}

module.exports = {
  NATIVE_TOOLBAR_DEFAULT_ACCENT,
  NATIVE_TOOLBAR_DEFAULT_RADIUS,
  NATIVE_TOOLBAR_HEIGHT,
  SELF_APPLICATION_FILTERS,
  buildNativeToolbarConfig
}
