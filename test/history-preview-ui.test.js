'use strict'

// Screenshot-history in-app preview: the thumbnail is a single-click button that shows the
// original image inside a native modal <dialog>, never the system default application. The
// path/delete actions are expected on the card itself, not behind "more".
//
// Same idiom as test/history-reedit-ui.test.js: structural wiring is read from the route
// source, while the pure path/geometry helpers are lifted and evaluated so their behaviour
// (drive letters, spaces, URL-reserved file names, zoom percentage) is checked directly.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8')
const history = read('config/routes/history.js')
const shared = read('config/routes/shared.js')
const styles = read('config/config.css')
const preload = read('preload.js')
const historyIpc = read('main/ipc/history-ipc.js')
const ipcIndex = read('main/ipc/index.js')
const ipcSecurity = read('main/services/ipc-security.js')
const LANGUAGES = ['zh-CN', 'en-US', 'zh-TW']

const PREVIEW_KEYS = [
  'config.history.preview-action',
  'config.history.preview-hint',
  'config.history.preview-title',
  'config.history.preview-close',
  'config.history.preview-hint-close',
  'config.history.preview-scale',
  'config.history.preview-unavailable'
]

function sliceFunction (source, name) {
  const match = new RegExp(`(?:async )?function ${name} ?\\(`).exec(source)
  assert.ok(match, `expected function ${name}() in config/routes/history.js`)
  const open = source.indexOf('{', match.index)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    else if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(match.index, index + 1)
    }
  }
  throw new Error(`unbalanced braces while lifting ${name}()`)
}

function evaluateHelperSet (names) {
  const source = names.map((name) => sliceFunction(history, name)).join('\n')
  // eslint-disable-next-line no-new-func
  return new Function(`${source}\nreturn { ${names.join(', ')} }`)()
}

function functionBody (name) {
  return sliceFunction(history, name)
}

function localeTables () {
  globalThis.__LOCALES = {}
  for (const name of fs.readdirSync(path.join(root, 'shared', 'locales')).filter((entry) => entry.endsWith('.js')).sort()) {
    const file = path.join(root, 'shared', 'locales', name)
    delete require.cache[require.resolve(file)]
    require(file)
  }
  const tables = {}
  for (const language of LANGUAGES) tables[language] = globalThis.__LOCALES[language] || {}
  return tables
}

// --- single-click preview instead of the system application ----------------

test('the thumbnail is a single-click preview button and no system open channel remains', () => {
  const card = functionBody('historyCardMarkup')
  assert.match(card, /<button type="button" class="history-image" data-history-action="preview" data-id="\$\{id\}"/)
  assert.match(card, /aria-label="\$\{escapeHtml\(t\('config\.history\.preview-action'\)\)\}"/)
  // The dispatch entry runs the preview for the card action.
  const action = functionBody('historyRunItemAction')
  assert.match(action, /if \(action === 'preview'\) \{ historyOpenPreview\(button\); return \}/)
  assert.equal(action.includes("action === 'open'"), false)
  // The OS-default path is removed from the renderer, the preload, the IPC module and
  // the sender policy, so it cannot be reintroduced through a stale call site.
  assert.equal(history.includes('openHistory'), false)
  assert.equal(history.includes("config.history.action-open"), false)
  assert.equal(preload.includes('openHistory'), false)
  assert.equal(historyIpc.includes('history:open'), false)
  assert.equal(ipcIndex.includes('shell.openPath'), false)
  assert.equal(ipcSecurity.includes("'history:open'"), false)
})

test('the preview opens a native dialog with the original file, not the editor', () => {
  const open = functionBody('historyOpenPreview')
  // The shared helper owns the modal <dialog> (showModal + closedby + focus return);
  // the route only fills it and never hand-rolls an overlay.
  assert.match(open, /const dialog = openModal\(historyPreviewMarkup\(item\), 'historyPreviewTitle', 'history-preview-dialog'\)/)
  assert.equal(open.includes('editHistory'), false)
  assert.match(open, /const url = item \? historyFileUrl\(item\.filePath\) : ''/)
  assert.match(open, /image\.src = url/)
  // A record that disappeared between render and click stays explainable.
  assert.match(open, /if \(!item \|\| !url\) \{ toast\(t\('config\.history\.file-missing'\)\); return \}/)
  // A vanished file swaps the image for the unavailable copy instead of an empty stage.
  assert.match(open, /image\.addEventListener\('error', \(\) => \{[\s\S]{0,120}?failure\.hidden = false/)
  assert.match(open, /scale\.textContent = `\$\{percent\}%`/)
  // The dialog chrome comes from the existing modal system.
  assert.match(shared, /function openModal\(contentHtml, labelledBy, extraClassName = ''\)/)
  assert.match(shared, /dialog\.setAttribute\('closedby', 'any'\)/)
  assert.match(shared, /dialog\.showModal\(\)/)
  assert.match(styles, /dialog\.modal\.history-preview-dialog\{/)
  assert.match(styles, /\.history-preview-stage\{/)
  assert.match(styles, /\.history-preview-image\{[^}]*max-width:100%;max-height:100%/)
})

// --- pure helpers ----------------------------------------------------------

test('historyFileUrl keeps drive/UNC prefixes and encodes reserved characters', () => {
  const { historyFileUrl } = evaluateHelperSet(['historyFileUrl'])
  assert.equal(historyFileUrl('C:\\Users\\me\\Pictures\\shot.png'), 'file:///C:/Users/me/Pictures/shot.png')
  // Spaces, '#' and '%' are file-name characters; they must not be read as URL syntax.
  assert.equal(historyFileUrl('D:\\a b\\shot #1 100%.png'), 'file:///D:/a%20b/shot%20%231%20100%25.png')
  assert.equal(historyFileUrl('c:/lower/forward.png'), 'file:///c:/lower/forward.png')
  // UNC share: the host stays literal and the segments are encoded.
  assert.equal(historyFileUrl('\\\\server\\share\\a b.png'), 'file://server/share/a%20b.png')
  // POSIX-style absolute path (kept for the non-Windows test host).
  assert.equal(historyFileUrl('/home/me/shot one.png'), 'file:///home/me/shot%20one.png')
  assert.equal(historyFileUrl(''), '')
  assert.equal(historyFileUrl(null), '')
})

test('historyFileName returns only the last path segment', () => {
  const { historyFileName } = evaluateHelperSet(['historyFileName'])
  assert.equal(historyFileName('C:\\Users\\me\\shot.png'), 'shot.png')
  assert.equal(historyFileName('D:/a b/shot #1.png'), 'shot #1.png')
  assert.equal(historyFileName('C:\\dir\\'), 'dir')
  assert.equal(historyFileName(''), '')
})

test('historyPreviewScalePercent reports the contained display scale and never exceeds 100%', () => {
  const { historyPreviewScalePercent } = evaluateHelperSet(['historyPreviewScalePercent'])
  assert.equal(historyPreviewScalePercent({ naturalWidth: 4000, naturalHeight: 2000 }, { clientWidth: 1000, clientHeight: 1000 }), 25)
  // Height is the limiting dimension.
  assert.equal(historyPreviewScalePercent({ naturalWidth: 1000, naturalHeight: 4000 }, { clientWidth: 1000, clientHeight: 1000 }), 25)
  // Smaller than the stage: natural size, not upscaled.
  assert.equal(historyPreviewScalePercent({ naturalWidth: 400, naturalHeight: 300 }, { clientWidth: 1000, clientHeight: 1000 }), 100)
  // Unmeasurable inputs keep the badge hidden instead of printing NaN%.
  assert.equal(historyPreviewScalePercent({ naturalWidth: 0, naturalHeight: 0 }, { clientWidth: 1000, clientHeight: 1000 }), 0)
  assert.equal(historyPreviewScalePercent({ naturalWidth: 100, naturalHeight: 100 }, { clientWidth: 0, clientHeight: 0 }), 0)
})

// --- copy ------------------------------------------------------------------

test('the preview copy exists in all three locale tables', () => {
  const tables = localeTables()
  for (const key of PREVIEW_KEYS) {
    for (const language of LANGUAGES) {
      assert.equal(typeof tables[language][key], 'string', `${language} is missing ${key}`)
      assert.ok(tables[language][key].length > 0, `${language} has an empty value for ${key}`)
    }
  }
  // The zoom badge is parameterized like the version badge.
  for (const language of LANGUAGES) {
    assert.match(tables[language]['config.history.preview-scale'], /\{percent\}/)
  }
  // The removed system-open action leaves no orphan key behind.
  for (const language of LANGUAGES) {
    assert.equal(Object.hasOwn(tables[language], 'config.history.action-open'), false)
    assert.equal(Object.hasOwn(tables[language], 'config.history.open-failed'), false)
  }
})
