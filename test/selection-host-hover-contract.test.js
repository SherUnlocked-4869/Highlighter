const test = require('node:test')
const assert = require('node:assert/strict')

const { readSource } = require('./helpers/source-read')

const windowSource = readSource('native/selection-host/src/window.rs')
const themeSource = readSource('native/selection-host/src/theme.rs')
const toolbarHtml = readSource('toolbar/toolbar.html')

// 2026-12-09 real-device regression: the native port painted the hover fill but
// dropped the two other cues `toolbar.html` gives (the 1px `--glass-line` border
// and the primary button's brightness filter), and the strip kept the arrow
// cursor over clickable buttons. On a light glass background the white-on-white
// fill alone is almost invisible, so hover read as "nothing happens".
test('native toolbar hover keeps the CSS interaction contract', () => {
  // Reference contract in the Electron strip.
  assert.match(toolbarHtml, /\.toolbar \.btn:hover \{ border-color: var\(--glass-line\);/)
  assert.match(toolbarHtml, /\.toolbar \.btn\.pri:hover \{ filter: brightness\(1\.06\);/)
  assert.match(toolbarHtml, /\.toolbar \.btn \{[\s\S]*?cursor: pointer;/)

  // Native paint must mirror all three cues.
  assert.match(windowSource, /theme\.button_face_hover/)
  assert.match(windowSource, /theme\.glass_line/)
  assert.match(windowSource, /theme\.primary\.brighten\(1\.06\)/)
  assert.match(windowSource, /WM_SETCURSOR/)
  assert.match(windowSource, /window\.hit_test\(point\.x, point\.y\)\.is_some\(\)/)
  assert.match(windowSource, /IDC_HAND/)
  // The brightness helper is the CSS filter equivalent, not an ad-hoc literal.
  assert.match(themeSource, /pub fn brighten\(self, factor: f64\)/)
  assert.match(themeSource, /Rgba::rgb\(0xf3, 0xae, 0x51\)/)
})
