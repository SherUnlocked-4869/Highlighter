'use strict'

// Native capture toolbar colour and width options (round 28).
//
// The Rust strip gained the WebView palette's seven colours and its three thickness
// levels. This file pins the contract around them: command validation, snapshot
// normalisation, the domain action forwarding + local echo, the capture page's
// handler wiring, and that the palette/width constants stay byte-identical to
// capture.html / capture/annotation-style.js.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { EventEmitter } = require('node:events')

const { readSource } = require('./helpers/source-read')
const { createGuiCommands } = require('../main/services/gui-commands')
const {
  createCaptureDomain,
  CAPTURE_TOOLBAR_WIDTHS,
  normalizeCaptureToolbarState
} = require('../main/domains/capture')
const { PRESET_COLORS, WIDTHS, DEFAULT_COLOR, DEFAULT_WIDTH } = require('../capture/annotation-style')

const root = path.join(__dirname, '..')

function createCommands(getCaptureDomain) {
  return createGuiCommands({
    app: { getVersion: () => '1.0.0', getPath: () => root },
    getPaths: () => null,
    getSettings: () => ({}),
    settingsService: {
      getPublicSettings: (value) => value,
      updateSettings: (patch) => ({ patch, settings: patch }),
      resetSettings: () => ({})
    },
    historyService: {},
    windowActions: {},
    functionRouter: {},
    getCaptureDomain
  })
}

test('capture.toolbar-action validates set-color and set-width and forwards normalised values', async () => {
  const calls = []
  const commands = createCommands(() => ({
    toolbarSnapshot: () => null,
    applyToolbarAction: (payload) => { calls.push(payload); return { ok: true, ...payload } }
  }))

  assert.deepEqual(await commands.invoke('capture.toolbar-action', { action: 'set-color', color: '#1687FF' }), {
    ok: true, action: 'set-color', color: '#1687ff'
  })
  assert.deepEqual(await commands.invoke('capture.toolbar-action', { action: 'set-width', width: 8 }), {
    ok: true, action: 'set-width', width: 8
  })
  assert.deepEqual(calls, [
    { action: 'set-color', color: '#1687ff' },
    { action: 'set-width', width: 8 }
  ])

  await assert.rejects(() => commands.invoke('capture.toolbar-action', { action: 'set-color' }), /color must be a string/)
  await assert.rejects(() => commands.invoke('capture.toolbar-action', { action: 'set-color', color: 'red' }), /#rrggbb/)
  await assert.rejects(() => commands.invoke('capture.toolbar-action', { action: 'set-color', color: '#12345' }), /#rrggbb/)
  await assert.rejects(() => commands.invoke('capture.toolbar-action', { action: 'set-color', color: '#1234567' }), /color must be a string/)
  await assert.rejects(() => commands.invoke('capture.toolbar-action', { action: 'set-width', width: 12 }), /width must be one of 2, 4, 8/)
  await assert.rejects(() => commands.invoke('capture.toolbar-action', { action: 'set-width', width: 'abc' }), /non-negative integer/)
  await assert.rejects(() => commands.invoke('capture.toolbar-action', { action: 'set-width' }), /non-negative integer/)
  await assert.rejects(() => commands.invoke('capture.toolbar-action', { action: 'set-width', width: -2 }), /non-negative integer/)
  assert.equal(calls.length, 2, 'invalid style requests never reach the domain')
})

test('the toolbar snapshot carries colour, width and styleEditable with safe fallbacks', () => {
  assert.deepEqual([...CAPTURE_TOOLBAR_WIDTHS], [...WIDTHS])
  assert.deepEqual([...CAPTURE_TOOLBAR_WIDTHS], [2, 4, 8])
  assert.equal(DEFAULT_COLOR, '#ff3b30')
  assert.equal(DEFAULT_WIDTH, 4)
  for (const width of WIDTHS) {
    const state = normalizeCaptureToolbarState({ tool: 'pen', color: '#1687ff', width, styleEditable: true })
    assert.equal(state.width, width)
    assert.equal(state.color, '#1687ff')
    assert.equal(state.styleEditable, true)
  }
  const fallback = normalizeCaptureToolbarState({ tool: 'pen', color: 'blue', width: 12, styleEditable: 1 })
  assert.equal(fallback.color, '#ff3b30')
  assert.equal(fallback.width, 4)
  assert.equal(fallback.styleEditable, false)
  assert.equal(normalizeCaptureToolbarState({ tool: 'pen', color: '#AABBCC' }).color, '#aabbcc')
})

function createHarness() {
  const created = []
  const domain = createCaptureDomain({
    app: { isPackaged: false },
    spawn: () => ({
      stdout: { setEncoding: () => {}, on: () => {} },
      stderr: { setEncoding: () => {}, on: () => {} },
      once: () => {},
      stdin: { write: () => {}, end: () => {} },
      kill: () => {}
    }),
    fs: { existsSync: () => false },
    path,
    screen: {
      getDisplayMatching: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }),
      getDisplayNearestPoint: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } }),
      getCursorScreenPoint: () => ({ x: 10, y: 10 }),
      dipToScreenRect: (_display, bounds) => bounds
    },
    BrowserWindow: { fromWebContents: (sender) => sender?.__window || created[created.length - 1] || null },
    nativeImage: { createFromBuffer: () => ({}) },
    clipboard: { writeImage: () => {} },
    dialog: { showErrorBox: () => {} },
    performance: { now: () => 0 },
    rootDirectory: root,
    isWin: false,
    createLocalWindow: () => {
      const win = Object.assign(new EventEmitter(), {
        isDestroyed: () => win._closed === true,
        setAlwaysOnTop: () => {},
        setPosition: () => {},
        setBounds: () => {},
        setResizable: () => {},
        setOpacity: () => {},
        showInactive: () => {},
        focus: () => {},
        close: () => {
          if (win._closed) return
          win.emit('close')
          win._closed = true
          win.emit('closed')
        },
        loadFile: () => Promise.resolve(),
        getContentBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
        getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
        _sent: []
      })
      win.webContents = {
        __window: win,
        send: (channel, payload) => win._sent.push({ channel, payload })
      }
      created.push(win)
      return win
    },
    getSettings: () => ({ screenshot: {} }),
    log: () => {},
    assertGameModeDisabled: () => {},
    getDisplayCapture: async () => ({ imageBuffer: Buffer.from([1]), sourceId: 's', scaleFactor: 1 }),
    pinDomain: { bringPinToFront: () => {}, pinFromCapture: () => ({}) },
    createRecordWindow: async () => {},
    createLongCaptureFromSelection: async () => {},
    createRecognitionWindow: () => {},
    persistHistory: () => {},
    saveImageBuffer: async () => '',
    imageDataToBuffer: (value) => (Buffer.isBuffer(value) ? value : Buffer.from(String(value || ''))),
    dataUrlToBuffer: () => Buffer.from([1]),
    bufferToDataUrl: () => 'data:image/png;base64,AA==',
    performanceMonitor: { record: () => {}, snapshot: () => {} }
  })
  return { domain, created }
}

test('applyToolbarAction forwards set-color/set-width and echoes them in the snapshot', async () => {
  const { domain } = createHarness()
  assert.deepEqual(domain.applyToolbarAction({ action: 'set-color', color: '#1687ff' }), { ok: false, code: 'no-active-capture' })
  const win = await domain.createCaptureWindow({ mode: 'image', imageBuffer: Buffer.from([1]) })
  win._sent.length = 0

  assert.deepEqual(domain.applyToolbarAction({ action: 'set-color', color: '#1687FF' }), {
    ok: true, action: 'set-color', color: '#1687ff'
  })
  assert.deepEqual(win._sent.at(-1), { channel: 'capture:toolbar-command', payload: { action: 'set-color', color: '#1687ff' } })
  assert.equal(domain.toolbarSnapshot().color, '#1687ff', 'the swatch moves on the next poll')

  assert.deepEqual(domain.applyToolbarAction({ action: 'set-width', width: 8 }), {
    ok: true, action: 'set-width', width: 8
  })
  assert.deepEqual(win._sent.at(-1), { channel: 'capture:toolbar-command', payload: { action: 'set-width', width: 8 } })
  assert.equal(domain.toolbarSnapshot().width, 8, 'the width highlight moves on the next poll')

  const sent = win._sent.length
  assert.deepEqual(domain.applyToolbarAction({ action: 'set-color', color: 'red' }), { ok: false, code: 'invalid-color' })
  assert.deepEqual(domain.applyToolbarAction({ action: 'set-color' }), { ok: false, code: 'invalid-color' })
  assert.deepEqual(domain.applyToolbarAction({ action: 'set-width', width: 12 }), { ok: false, code: 'invalid-width' })
  assert.deepEqual(domain.applyToolbarAction({ action: 'set-width' }), { ok: false, code: 'invalid-width' })
  assert.equal(win._sent.length, sent, 'rejected style actions are not forwarded')

  assert.deepEqual(domain.applyToolbarAction({ action: 'select-tool', tool: 'pen' }), {
    ok: true, action: 'select-tool', tool: 'pen'
  })
  assert.equal(domain.toolbarSnapshot().styleEditable, true, 'a style tool makes colour/width editable')
  assert.equal(domain.toolbarSnapshot().color, '#1687ff', 'the echoed colour survives the tool click')
  win.close()
  assert.deepEqual(domain.applyToolbarAction({ action: 'set-color', color: '#1687ff' }), { ok: false, code: 'no-active-capture' })
})

test('capture.js applies the style commands through the existing colour/width handlers', () => {
  const source = readSource('capture/capture.js')
  assert.match(source, /color: normalizeAnnotationColor\(style\.color\)/)
  assert.match(source, /width: resolveAnnotationWidth\(style\.width\)/)
  assert.match(source, /styleEditable: toolbarStyleTool\(\) !== ''/)
  assert.match(source, /state\.color, state\.width, state\.styleEditable \? 1 : 0\]\.join\('|'\)/)
  assert.match(source, /if \(command\.action === 'set-color'\) setAnnotationColor\(command\.color, true\)/)
  assert.match(source, /else if \(command\.action === 'set-width'\) setAnnotationWidth\(command\.width, true\)/)
  assert.match(source, /function setAnnotationColor\(color, persist = false\) \{[\s\S]*?reportToolbarState\(\)[\s\S]*?\n\}/)
  assert.match(source, /function setAnnotationWidth\(width, persist = false\) \{[\s\S]*?reportToolbarState\(\)[\s\S]*?\n\}/)
})

test('the native palette and width presets mirror capture.html and annotation-style.js', () => {
  const html = readSource('capture/capture.html')
  const htmlColors = [...html.matchAll(/data-annotation-color="(#[0-9a-f]{6})"/g)].map((match) => match[1])
  assert.deepEqual(htmlColors, PRESET_COLORS.map((preset) => preset.color))
  const htmlWidths = [...html.matchAll(/data-annotation-width="(\d+)"/g)].map((match) => Number(match[1]))
  assert.deepEqual(htmlWidths, [...WIDTHS])

  const toolbar = readSource('native/gui/src/aux_capture_toolbar.rs')
  // rustfmt wraps some PALETTE entries across lines: compare the whitespace-free text.
  const compactToolbar = toolbar.replace(/\s+/g, '')
  for (const preset of PRESET_COLORS) {
    const rgb = [0, 2, 4].map((offset) => '0x' + preset.color.slice(1 + offset, 3 + offset)).join(',')
    const entry = `("capture.palette.${preset.id}",Color32::from_rgb(${rgb}`
    assert.ok(compactToolbar.includes(entry + '))') || compactToolbar.includes(entry + '),)'), preset.id)
  }
  assert.match(toolbar, /pub const WIDTH_PRESETS: \[u16; 3\] = \[2, 4, 8\];/)
  assert.match(toolbar, /pub const DEFAULT_COLOR: Color32 = Color32::from_rgb\(0xff, 0x3b, 0x30\);/)
  assert.match(toolbar, /pub const DEFAULT_WIDTH: u16 = 4;/)
})

test('the native toolbar locale table owns every palette and width label key', () => {
  const locales = JSON.parse(fs.readFileSync(path.join(root, 'native/gui/assets/locales.json'), 'utf8'))
  const keys = [...PRESET_COLORS.map((preset) => `capture.palette.${preset.id}`), 'capture.toolbar.width-thin', 'capture.toolbar.width-medium', 'capture.toolbar.width-thick']
  for (const code of ['zh-CN', 'en-US']) {
    for (const key of keys) {
      assert.equal(typeof locales[code][key], 'string', `${code} ${key}`)
      assert.ok(locales[code][key].length > 0, `${code} ${key} is non-empty`)
    }
  }
})
