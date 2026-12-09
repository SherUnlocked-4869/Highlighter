const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { BACKEND_LEGACY, BACKEND_RUST, resolveSelectionBackend } = require('../main/services/selection-backend')

const ROOT = path.join(__dirname, '..')
const HOST_RELATIVE = path.join('native', 'selection-host', 'bin', 'HighlighterSelectionHost.exe')

function toolSettings(overrides = {}) {
  return {
    selectionToolbar: { enabled: true, clipboardFallback: false, ...overrides.selectionToolbar },
    ...overrides
  }
}

function tempRootWithHost() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'selection-backend-'))
  const target = path.join(root, HOST_RELATIVE)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, 'stub')
  return { root, target }
}

test('the native host is selected when the executable exists and the config is supported', (t) => {
  const { root, target } = tempRootWithHost()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const result = resolveSelectionBackend({
    settings: toolSettings(),
    rootDirectory: root,
    env: {}
  })
  assert.equal(result.backend, BACKEND_RUST)
  assert.equal(result.reason, 'native')
  assert.equal(path.resolve(result.executablePath), path.resolve(target))
})

test('clipboard-history lease users are served by the native host too', () => {
  const { root } = tempRootWithHost()
  try {
    const result = resolveSelectionBackend({
      settings: toolSettings(),
      clipboardNeedsSelectionHook: true,
      rootDirectory: root,
      env: { HIGHLIGHTER_SELECTION_HOST: '' }
    })
    assert.equal(result.backend, BACKEND_RUST)
    assert.equal(result.reason, 'native')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('copy-fallback users are served by the native host too', () => {
  const { root } = tempRootWithHost()
  try {
    const result = resolveSelectionBackend({
      settings: toolSettings({ selectionToolbar: { clipboardFallback: true } }),
      rootDirectory: root,
      env: {}
    })
    assert.equal(result.backend, BACKEND_RUST)
    assert.equal(result.reason, 'native')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a missing executable falls back to the legacy host', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'selection-backend-empty-'))
  try {
    const result = resolveSelectionBackend({
      settings: toolSettings(),
      rootDirectory: empty,
      env: { HIGHLIGHTER_SELECTION_BACKEND: '' }
    })
    assert.equal(result.backend, BACKEND_LEGACY)
    assert.equal(result.reason, 'host-missing')
  } finally {
    fs.rmSync(empty, { recursive: true, force: true })
  }
})

test('HIGHLIGHTER_SELECTION_BACKEND=legacy wins even with a built host', (t) => {
  const { root } = tempRootWithHost()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const result = resolveSelectionBackend({
    settings: toolSettings(),
    rootDirectory: root,
    env: { HIGHLIGHTER_SELECTION_BACKEND: 'legacy' }
  })
  assert.equal(result.backend, BACKEND_LEGACY)
  assert.equal(result.reason, 'forced-legacy')
})

test('the packaged layout is probed through resourcesPath', () => {
  const resources = fs.mkdtempSync(path.join(os.tmpdir(), 'selection-backend-resources-'))
  try {
    const target = path.join(resources, 'native', 'selection-host', 'HighlighterSelectionHost.exe')
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, 'stub')
    const result = resolveSelectionBackend({
      settings: toolSettings(),
      rootDirectory: ROOT,
      resourcesPath: resources,
      isPackaged: true,
      env: {}
    })
    assert.equal(result.backend, BACKEND_RUST)
    assert.equal(path.resolve(result.executablePath), path.resolve(target))
  } finally {
    fs.rmSync(resources, { recursive: true, force: true })
  }
})
