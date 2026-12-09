const test = require('node:test')
const assert = require('node:assert/strict')
const { readSource } = require('./helpers/source-read')

// Read through the helper: these assertions span lines and must match the same
// bytes on every checkout (see test/helpers/source-read.js for the history).
const actionHtml = readSource('action/action.html')
const actionCss = readSource('action/action.css')
const actionScript = readSource('action/action.js')

function declarations(source, selector) {
  const index = source.indexOf(`${selector} {`)
  assert.ok(index >= 0, `${selector} must be declared`)
  const start = source.indexOf('{', index)
  return source.slice(start + 1, source.indexOf('}', start))
}

test('the selection preview caps at four lines and scrolls for the rest', () => {
  // A long selection used to stretch the preview until the answer was pushed
  // below the fold. The plate and the capped scroller are separate elements on
  // purpose: padding inside a scroll container is part of its scrollport, so a
  // single padded element lets the fifth line paint into the bottom padding and
  // the preview shows 4.5 lines instead of 4.
  assert.match(actionHtml, /<div class="source-box">\s*<div class="source" id="sourceText">/)

  const box = declarations(actionCss, '.content .source-box')
  assert.match(box, /padding: 12px 0;/)
  assert.match(box, /background: var\(--surface-2\);/)
  assert.match(box, /border: 1px solid var\(--line\);/)
  assert.match(box, /margin-bottom: 18px;/)

  const source = declarations(actionCss, '.content .source')
  const lineHeight = Number(source.match(/line-height: ([0-9.]+);/)?.[1])
  assert.ok(lineHeight > 0, 'the preview declares its own line height')
  // The cap must stay tied to the declared line box: changing one without the
  // other would silently show three or five lines.
  assert.match(
    source,
    new RegExp(`max-height: calc\\(4 \\* ${lineHeight}em\\);`),
    'the cap is four line boxes, not a pixel guess'
  )
  assert.match(source, /overflow-y: auto;/)
  // No vertical padding or border on the scroller: either would enlarge the
  // scrollport and let a fifth line peek out under the cap.
  assert.match(source, /padding: 0 14px;/)
  assert.doesNotMatch(source, /border:/)
})

test('a new selection starts its preview at the top', () => {
  // The result window is reused between selections. Without the reset, the next
  // long selection opens wherever the previous preview was left scrolled.
  assert.match(
    actionScript,
    /el\.sourceText\.textContent = data\.text[\s\S]{0,400}?el\.sourceText\.scrollTop = 0/
  )
})
