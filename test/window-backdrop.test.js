/*
 * The native window backdrop contract.
 *
 * A frameless window paints its own backgroundColor behind anything the page
 * leaves transparent. The native colour matches `--bg` and is re-applied when
 * the resolved theme changes. The config page fills its native frame without
 * drawing a second set of window corners inside it.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const {
  WINDOW_BACKDROP,
  isDarkTheme,
  resolveWindowBackdrop,
  windowBackdropColor,
  trackWindowBackdrop,
  applyWindowBackdrop,
  applyWindowBackdropToTracked,
  trackedWindowCount
} = require('../main/services/window-backdrop')

const root = path.join(__dirname, '..')
const tokens = fs.readFileSync(path.join(root, 'shared/tokens.css'), 'utf8')
const configCss = fs.readFileSync(path.join(root, 'config/config.css'), 'utf8')
const searchCss = fs.readFileSync(path.join(root, 'search/search.css'), 'utf8')
const mainSource = fs.readFileSync(path.join(root, 'main.js'), 'utf8')
const settingsEffects = fs.readFileSync(path.join(root, 'main/domains/settings-effects/index.js'), 'utf8')

// The declarations of one flat CSS rule, so a guard can rule out a property
// without depending on how the stylesheet is formatted around it.
function cssRule(sheet, selector) {
  const start = sheet.indexOf(selector)
  assert.ok(start >= 0, `${selector} is declared`)
  const open = sheet.indexOf('{', start)
  const close = sheet.indexOf('}', open)
  assert.ok(open > start && close > open, `${selector} has a declaration block`)
  return sheet.slice(start, close + 1)
}

function tokenBackground(sheet, selector) {
  const block = selector === ':root'
    ? sheet.slice(sheet.indexOf(':root {'), sheet.indexOf('body.dark {'))
    : sheet.slice(sheet.indexOf('body.dark {'))
  const match = block.match(/--bg:\s*(#[0-9a-fA-F]{6})/)
  assert.ok(match, `${selector} declares --bg`)
  return match[1].toLowerCase()
}

test('the native backdrop is the shared --bg token in both themes', () => {
  // A literal here would silently drift from the design system again; the whole
  // point is that the native colour and the CSS surface cannot disagree.
  assert.equal(WINDOW_BACKDROP.light, tokenBackground(tokens, ':root'))
  assert.equal(WINDOW_BACKDROP.dark, tokenBackground(tokens, 'body.dark'))
})

test('the resolved backdrop follows explicit themes and the system setting', () => {
  const dark = { shouldUseDarkColors: true }
  const light = { shouldUseDarkColors: false }

  assert.deepEqual(resolveWindowBackdrop({ theme: 'dark' }, light), { dark: true, color: WINDOW_BACKDROP.dark })
  assert.deepEqual(resolveWindowBackdrop({ theme: 'light' }, dark), { dark: false, color: WINDOW_BACKDROP.light })
  assert.deepEqual(resolveWindowBackdrop({ theme: 'system' }, dark), { dark: true, color: WINDOW_BACKDROP.dark })
  assert.deepEqual(resolveWindowBackdrop({ theme: 'system' }, light), { dark: false, color: WINDOW_BACKDROP.light })
  // An unknown or missing theme is 'system', not 'light' — the app's default.
  assert.deepEqual(resolveWindowBackdrop({}, dark), { dark: true, color: WINDOW_BACKDROP.dark })
  assert.equal(isDarkTheme({ theme: 'bogus' }, dark), true)
})

test('re-applying the backdrop only touches a window whose colour differs', () => {
  const calls = []
  const win = {
    color: WINDOW_BACKDROP.light,
    isDestroyed: () => false,
    getBackgroundColor() { return this.color },
    setBackgroundColor(color) { calls.push(color); this.color = color }
  }

  applyWindowBackdrop(win, { theme: 'light' }, null)
  assert.deepEqual(calls, [], 'no native call when the colour already matches')

  assert.equal(applyWindowBackdrop(win, { theme: 'dark' }, null), WINDOW_BACKDROP.dark)
  assert.deepEqual(calls, [WINDOW_BACKDROP.dark])

  // A window that rejects the call (e.g. it is being torn down) is not fatal.
  const throwing = {
    isDestroyed: () => false,
    getBackgroundColor() { return WINDOW_BACKDROP.light },
    setBackgroundColor() { throw new Error('Object has been destroyed') }
  }
  assert.equal(applyWindowBackdrop(throwing, { theme: 'dark' }, null), null)
  assert.equal(applyWindowBackdrop(null, { theme: 'dark' }, null), null)
  assert.equal(applyWindowBackdrop({ isDestroyed: () => true }, { theme: 'dark' }, null), null)
})

test('a theme change repaints every tracked window and only those', () => {
  // The repaint walks an explicit registry rather than BrowserWindow.getAllWindows():
  // the toolbar, record frame and capture overlays are `transparent:true` and must
  // keep their colour. Electron cannot be used to filter them — getBackgroundColor()
  // drops the alpha channel, so '#00000000', '#00ffffff' and an opaque window all
  // report an opaque-looking RGB value.
  function fakeWindow(startColor) {
    const listeners = new Map()
    return {
      color: startColor,
      painted: [],
      isDestroyed: () => false,
      getBackgroundColor() { return this.color },
      setBackgroundColor(color) { this.painted.push(color); this.color = color },
      on: (event, handler) => { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(handler) },
      once: (event, handler) => { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(handler) },
      emit: (event) => { for (const handler of listeners.get(event) || []) handler() }
    }
  }

  const before = trackedWindowCount()
  const config = trackWindowBackdrop(fakeWindow(WINDOW_BACKDROP.light))
  const action = trackWindowBackdrop(fakeWindow(WINDOW_BACKDROP.light))
  // Not tracked: a transparent overlay would be turned opaque by a repaint.
  const overlay = fakeWindow('#00000000')
  assert.equal(trackedWindowCount(), before + 2)

  const repainted = applyWindowBackdropToTracked({ theme: 'dark' }, null)
  assert.equal(repainted, 2)
  assert.deepEqual(config.painted, [WINDOW_BACKDROP.dark])
  assert.deepEqual(action.painted, [WINDOW_BACKDROP.dark])
  assert.deepEqual(overlay.painted, [], 'an untracked window is never repainted')

  // A second repaint with the same theme writes nothing.
  assert.equal(applyWindowBackdropToTracked({ theme: 'dark' }, null), 0)

  // Closing a window drops it from the registry, so a recreated one (search,
  // recognition) can never grow the set without bound.
  config.emit('closed')
  assert.equal(trackedWindowCount(), before + 1)
  assert.equal(applyWindowBackdropToTracked({ theme: 'light' }, null), 1)
  assert.deepEqual(action.painted, [WINDOW_BACKDROP.dark, WINDOW_BACKDROP.light])
  action.emit('closed')
  assert.equal(trackedWindowCount(), before)
})

test('the main window takes the shared opaque backdrop, like the other windows', () => {
  // The settings window is opaque again (2026-10-24, second pass): the translucent
  // version it had for a day was rejected. The original intent of this guard still
  // holds — no literal that drifts from the design system — so it asserts the shared
  // helper and keeps the pre-Nightshift literal banned.
  const createBlock = mainSource.slice(mainSource.indexOf('function createMainWindow'))
  const options = createBlock.slice(0, createBlock.indexOf('webPreferences'))
  assert.match(options, /backgroundColor:\s*windowBackdropColor\(getSettings\(\), nativeTheme\)/,
    'the native backdrop comes from the shared helper')
  assert.doesNotMatch(options, /backgroundColor:\s*'#00000000'/,
    'the settings window is not a transparent window')
  assert.doesNotMatch(options, /transparent:\s*true/, 'the settings window is opaque')
  assert.doesNotMatch(mainSource, /backgroundColor: '#f5f5f5'/, 'the pre-Nightshift literal must not come back')
})

test('the backdrop is repainted on a settings update, a reset and an OS theme flip', () => {
  // Three paths change the resolved theme: the appearance settings effect (which
  // covers a settings update and a reset through the same broadcast), and the OS
  // flipping while theme === 'system'. Each repaints every live window, because a
  // theme change is global and any window can still be open.
  assert.match(settingsEffects, /id: 'appearance'[\s\S]*broadcastActionAppearance\(settings\)/)
  assert.match(
    mainSource,
    /broadcastActionAppearance: \(settings\) => \{ applyWindowBackdropToTracked\(settings, nativeTheme\)/,
    'the appearance broadcast repaints every tracked backdrop in the same tick as the renderers'
  )
  assert.match(
    mainSource,
    /nativeTheme\.on\('updated',[\s\S]*applyWindowBackdropToTracked\(getSettings\(\), nativeTheme\)/,
    'an OS theme flip repaints every tracked backdrop'
  )
})

test('the config page paints an opaque theme background', () => {
  const cssCode = configCss.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.match(cssCode, /html,body\{[^}]*background:var\(--bg\)/)
})

test('every window that owns a native backdrop takes it from the shared helper', () => {
  // Each of these used to carry its own literal (#f5f5f5, #f5f6f8, #121316,
  // #18181b). A literal is invisible to the design system: it cannot follow the
  // theme and it drifts silently, which is exactly how the four white arcs
  // appeared. Assert the helper is used and the old literals are gone.
  const owners = [
    ['main/domains/search/index.js', /backgroundColor: windowBackdropColor\(getSettings\(\), nativeTheme\)/],
    ['main/domains/recognition/index.js', /backgroundColor: windowBackdropColor\(settings\)/],
    ['main/domains/clipboard/index.js', /backgroundColor: windowBackdropColor\(settings, nativeTheme\)/],
    ['main/services/selection-window-manager.js', /backgroundColor: windowBackdropColor\(this\.getSettings\(\), this\.nativeTheme\)/]
  ]
  for (const [file, expected] of owners) {
    const source = fs.readFileSync(path.join(root, file), 'utf8')
    assert.match(source, /require\(['"][./]*services\/window-backdrop['"]\)|require\(['"]\.\/window-backdrop['"]\)/, `${file} imports the shared helper`)
    assert.match(source, expected, `${file} resolves its backdrop through the helper`)
    assert.match(source, /trackWindowBackdrop\(/, `${file} opts the window into the theme-change repaint`)
    assert.doesNotMatch(source, /backgroundColor:\s*['"]#[0-9a-fA-F]{6}/, `${file} must not hardcode a backdrop colour`)
    assert.doesNotMatch(source, /backgroundColor:\s*[^,\n]*#(?:f5f5f5|f5f6f8|121316|18181b)/i, `${file} must not keep the pre-Nightshift literal`)
  }
  // main.js is an owner again (2026-10-24): the settings window is opaque after the
  // translucent experiment was rejected twice, so it takes the shared backdrop and
  // opts into the theme-change repaint like every other opaque window.
  const mainCreate = mainSource.slice(mainSource.indexOf('function createMainWindow'))
  assert.match(mainCreate.slice(0, mainCreate.indexOf('win.once(')),
    /trackWindowBackdrop\(win\)/, 'the settings window is tracked')
  assert.match(mainCreate, /backgroundColor: windowBackdropColor\(getSettings\(\), nativeTheme\)/)
})

test('the on-demand windows are registered for the theme-change repaint', () => {
  // Search and the selection result windows are created after the app starts, so
  // they can be alive when the theme flips. They do not repaint themselves: they
  // opt into the registry, and the appearance broadcast walks it, so there is
  // exactly one repaint path to reason about.
  const searchDomain = fs.readFileSync(path.join(root, 'main/domains/search/index.js'), 'utf8')
  assert.match(searchDomain, /searchWindow = trackWindowBackdrop\(win\)/, 'the search window is tracked')
  const manager = fs.readFileSync(path.join(root, 'main/services/selection-window-manager.js'), 'utf8')
  assert.match(manager, /trackWindowBackdrop\(win\)/, 'each result window is tracked')
})

test('the recognition window tells its renderer which theme to paint', () => {
  // The page toggles body.dark from the init payload; without `theme` an explicit
  // light/dark setting was ignored and the result page followed the OS instead.
  const domain = fs.readFileSync(path.join(root, 'main/domains/recognition/index.js'), 'utf8')
  assert.match(domain, /win\._recognitionInit = isDocument[\s\S]{0,2000}theme: settings\.theme/)
})

// ── the settings window is opaque (2026-10-24, second pass) ─────────────────
//
// A translucent version was built first (transparent window, page-drawn shadow,
// frame inset) and the user rejected it twice: "too clear, it hurts reading the
// page", then "frosted is still too see-through — remove it, keep the main
// interface consistent with the design draft". The prototype's glass face sits over
// the prototype's DRAWN desk; a real window has the user's desktop behind it. So the
// settings window is back on the same contract as every other opaque window: native
// backdrop colour, OS shadow, page paints --bg and fills the window.
//
// These tests are the inverse of the ones that protected the translucent version.
// They exist so a future edit cannot quietly reintroduce a transparency path — the
// frame inset, the page-drawn window shadow and the "not tracked by the backdrop
// module" exception all have to stay gone. `tokens` and `mainSource` already exist
// at the top of this file; reuse them.
test('the settings window is opaque and sized to its content', () => {
  const createBlock = mainSource.slice(mainSource.indexOf('function createMainWindow'))
  const options = createBlock.slice(0, createBlock.indexOf('webPreferences'))
  assert.doesNotMatch(options, /transparent:\s*true/, 'the settings window is opaque')
  assert.doesNotMatch(options, /roundedCorners:\s*false/, 'native rounding stays enabled')
  assert.doesNotMatch(options, /hasShadow:\s*false/, 'the OS provides the shadow')
  assert.doesNotMatch(options, /backgroundColor:\s*'#00000000'/, 'the native backdrop is not clear')
  assert.match(options, /backgroundColor:\s*windowBackdropColor\(getSettings\(\), nativeTheme\)/,
    'the native backdrop comes from the shared helper')
  // Sized to its content, not grown by a frame inset for a page-drawn shadow.
  assert.match(options, /width:\s*1120\b/)
  assert.match(options, /height:\s*760\b/)
  assert.match(options, /minWidth:\s*880\b/)
  assert.match(options, /minHeight:\s*620\b/)
})

test('the transparent-window scaffolding is gone', () => {
  // The frame inset, the page-drawn window shadow and the module constant that sized
  // the window for them all belonged to the rejected design. Leaving any of them
  // behind is how the "temporary" frame margin comes back.
  const backdrop = require('../main/services/window-backdrop')
  assert.equal(backdrop.MAIN_WINDOW_FRAME_INSET, undefined,
    'the frame inset constant is gone')
  assert.doesNotMatch(tokens, /--win-frame-inset/)
  assert.doesNotMatch(tokens, /--win-shadow/)
})

test('the window shells fill the frame without drawing a second one', () => {
  // Both opaque windows used to draw a rounded card inside the native frame. The
  // CSS radius cut four transparent wedges at the corners and --shadow-3 fell into
  // them — visible as four arcs that did not match the window face (the settings
  // window was fixed in feb5b59, the search window on 2026-11-27). The OS alone
  // owns the window shape now: no shell may reintroduce a CSS outline.
  const cases = [
    { label: 'the settings shell', css: configCss, selector: '.window-shell{' },
    { label: 'the search shell', css: searchCss, selector: '.search-shell {' }
  ]
  for (const { label, css, selector } of cases) {
    const shellRule = cssRule(css, selector)
    assert.match(shellRule, /inset:\s*0\b/, `${label} fills the window (no frame margin)`)
    assert.match(shellRule, /background:\s*var\(--bg\)/, `${label} paints the base surface`)
    assert.doesNotMatch(shellRule, /\b(?:border(?:-[\w-]+)?|box-shadow)\s*:/,
      `${label}: the native window is the only source of corners, border and shadow`)
    assert.doesNotMatch(shellRule, /backdrop-filter/, `${label} is not a glass film`)
  }
  // The page paints what the native backdrop paints: both are the --bg token, so a
  // transparent corner could never show a different surface.
  const bodyRule = cssRule(searchCss, '\nbody {')
  assert.match(bodyRule, /background:\s*var\(--bg\)/, 'the search page paints the theme background')
})

test('the search window keeps native rounding and the OS shadow', () => {
  // The search page no longer clips its own corners, so the native frame has to
  // stay the one that rounds the window. The window must also remain opaque: a
  // transparent window loses the OS rounding and the shadow.
  const searchDomain = fs.readFileSync(path.join(root, 'main/domains/search/index.js'), 'utf8')
  const createBlock = searchDomain.slice(searchDomain.indexOf('function createSearchWindow'))
  const options = createBlock.slice(0, createBlock.indexOf('webPreferences'))
  assert.doesNotMatch(options, /transparent:\s*true/, 'the search window is opaque')
  assert.doesNotMatch(options, /roundedCorners:\s*false/, 'native rounding stays enabled')
  assert.doesNotMatch(options, /hasShadow:\s*false/, 'the OS provides the shadow')
  assert.doesNotMatch(options, /backgroundColor:\s*['"]#[0-9a-fA-F]{6}/,
    'the search window must not hardcode a backdrop colour')
})

test('the settings window is tracked by the opaque-backdrop module', () => {
  // An opaque window must be in the registry: applyWindowBackdropToTracked is the
  // only path that repaints the native backdrop on a theme flip.
  const createBlock = mainSource.slice(mainSource.indexOf('function createMainWindow'))
  const body = createBlock.slice(0, createBlock.indexOf('win.once('))
  assert.match(body, /mainWindow = trackWindowBackdrop\(win\)/,
    'the settings window is tracked by the opaque-backdrop module')
})
