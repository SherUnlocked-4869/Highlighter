'use strict'

// Round 31 lets a pin whose persisted textAnnotations carry only an OCR scan
// supplement (no editable layers/ranges) go to the native pin host. The native
// pin's Annotate entry must follow that same eligibility rule: the old
// `!data.textAnnotations` gate turned annotate off for every OCR-supplement pin
// even though the round-31 eligibility helper keeps only editable layers/ranges
// on the WebView host.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const { createPinNativeSession } = require('../main/services/pin-native-session')
const { createPinDomain } = require('../main/domains/pin')

const root = path.join(__dirname, '..')
const IMAGE = Buffer.from([137, 80, 78, 71, 1, 2, 3, 4])

function box(x, y, width, height) {
  return [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }]
}

function createHarness(textAnnotationStore) {
  const session = createPinNativeSession()
  const opened = []
  const loads = []
  const display = {
    scaleFactor: 1,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 }
  }
  const domain = createPinDomain({
    BrowserWindow: { fromWebContents: (sender) => sender?.window || null },
    clipboard: { writeImage: () => {}, writeText: () => {} },
    nativeImage: {
      createFromBuffer: () => ({
        getSize: () => ({ width: 100, height: 50 }),
        toDataURL: () => 'data:image/png;base64,AA=='
      })
    },
    screen: {
      getDisplayMatching: () => display,
      getDisplayNearestPoint: () => display,
      getAllDisplays: () => [display],
      getPrimaryDisplay: () => display,
      getCursorScreenPoint: () => ({ x: 10, y: 10 })
    },
    Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
    path,
    rootDirectory: root,
    createLocalWindow: () => {
      const win = {
        isDestroyed: () => false,
        getBounds: () => ({ x: 0, y: 0, width: 100, height: 50 }),
        setBounds: () => {},
        setPosition: () => {},
        setContentSize: () => {},
        setAlwaysOnTop: () => {},
        setOpacity: () => {},
        setIgnoreMouseEvents: () => {},
        show: () => {},
        hide: () => {},
        showInactive: () => {},
        moveTop: () => {},
        focus: () => {},
        isVisible: () => true,
        loadFile: (file) => { loads.push(file); return Promise.resolve() },
        close: () => {},
        destroy: () => {},
        on: () => {}
      }
      win.webContents = { window: win, isDestroyed: () => false, send: () => {} }
      return win
    },
    getSettings: () => ({
      fixedContent: { opacity: 1, zoomWithMouse: true },
      plugins: { ocr: true },
      pinned: { clickThrough: false }
    }),
    saveImageBuffer: async () => 'saved',
    createRecognitionWindow: () => {},
    recognizePin: async () => ({ phase: 'result', result: { text: '', textBlocks: [] } }),
    getCreateCaptureWindow: () => async () => null,
    log: () => {},
    ipcMain: { on: () => {} },
    textAnnotationStore,
    getNativePinSession: () => session,
    canOpenNativePin: () => true,
    openNativePin: (payload) => { opened.push({ payload }); return true },
    closeNativePin: () => ({ ok: true })
  })
  return { domain, opened, loads }
}

test('an ocrSupplement-only pin stays native and keeps the Annotate entry', () => {
  const supplement = [{ text: 'hello', text_score: 0.8, box_points: box(10, 10, 50, 14) }]
  const layer = { schema: 1, layers: [], ranges: [], ocrSupplement: supplement }
  const harness = createHarness({ load: () => ({ annotations: layer }) })
  const win = harness.domain.createPinWindow(IMAGE, { source: 'capture' })
  assert.equal(win._nativePin, true, 'an ocrSupplement-only layer stays with the native pin')
  assert.equal(harness.loads.length, 0)
  assert.equal(harness.opened.length, 1)
  assert.equal(harness.opened[0].payload.annotate, true,
    'the read-only OCR layer must not disable the native Annotate entry')
  assert.equal(harness.opened[0].payload.ocrBlocks.length, 1)
})

test('editable text-annotation layers still stay on the WebView pin', () => {
  const layer = {
    schema: 1,
    layers: [{ id: 'text-1', kind: 'text', text: 'note', x: 1, y: 1 }],
    ranges: [],
    ocrSupplement: [{ text: 'hello', text_score: 0.8, box_points: box(10, 10, 50, 14) }]
  }
  const harness = createHarness({ load: () => ({ annotations: layer }) })
  const win = harness.domain.createPinWindow(IMAGE, { source: 'capture' })
  assert.equal(win._nativePin, undefined)
  assert.equal(harness.opened.length, 0)
  assert.equal(harness.loads.length, 1)
})
