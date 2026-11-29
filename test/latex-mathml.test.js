const test = require('node:test')
const assert = require('node:assert/strict')

const latexMathml = require('../shared/latex-mathml')

function render(source, options) {
  return latexMathml.renderMathML(source, options)
}

function renderOk(source, options) {
  const result = render(source, options)
  assert.equal(result.ok, true, 'expected a rendered formula, got ' + JSON.stringify(result))
  return result
}

// 验收公式（spec §3 验收标准）：x = (−b ± √(b²−4ac))/(2a)
const ACCEPTANCE_LATEX = 'x=\\frac{-b\\pm\\sqrt{b^{2}-4ac}}{2a}'

test('the acceptance fraction renders as mfrac with a sqrt numerator', () => {
  const { mathml } = renderOk(ACCEPTANCE_LATEX)
  assert.match(mathml, /^<math xmlns="http:\/\/www\.w3\.org\/1998\/Math\/MathML">/)
  assert.match(mathml, /<mfrac>/)
  assert.match(mathml, /<msqrt>/)
  assert.match(mathml, /<msup><mi>b<\/mi><mn>2<\/mn><\/msup>/)
  assert.match(mathml, /<mo>±<\/mo>/)
  // The denominator is 2a: the multiplication is implicit, so two sibling tokens.
  assert.match(mathml, /<mfrac><mrow>[\s\S]*<\/mrow><mrow><mn>2<\/mn><mi>a<\/mi><\/mrow><\/mfrac>/)
})

test('display mode adds the block attribute and inline mode does not', () => {
  assert.match(renderOk('a+b', { display: 'block' }).mathml, /^<math xmlns="[^"]+" display="block">/)
  assert.doesNotMatch(renderOk('a+b').mathml, /display=/)
})

test('subscripts, superscripts and both on one base', () => {
  assert.match(renderOk('x^{2}').mathml, /<msup><mi>x<\/mi><mn>2<\/mn><\/msup>/)
  assert.match(renderOk('x_{i}').mathml, /<msub><mi>x<\/mi><mi>i<\/mi><\/msub>/)
  assert.match(renderOk('x_{i}^{2}').mathml, /<msubsup><mi>x<\/mi><mi>i<\/mi><mn>2<\/mn><\/msubsup>/)
  assert.match(renderOk('x^2').mathml, /<msup>/)
})

test('sqrt with and without an explicit root index', () => {
  assert.match(renderOk('\\sqrt{x}').mathml, /<msqrt><mi>x<\/mi><\/msqrt>/)
  assert.match(renderOk('\\sqrt[3]{x}').mathml, /<mroot><mi>x<\/mi><mn>3<\/mn><\/mroot>/)
})

test('big operators keep their scripts', () => {
  const { mathml } = renderOk('\\sum_{i=0}^{n} a_i')
  assert.match(mathml, /<mo>∑<\/mo>/)
  assert.match(mathml, /<msubsup>/)
  assert.match(renderOk('\\int_0^1 f(x) dx').mathml, /<mo>∫<\/mo>/)
  assert.match(renderOk('\\prod_{k=1}^{n} k').mathml, /<mo>∏<\/mo>/)
})

test('left/right pairs render their delimiters and keep the body', () => {
  const { mathml } = renderOk('\\left( \\frac{1}{2} \\right)^{2}')
  assert.match(mathml, /<mrow><mo>\(<\/mo><mfrac>/)
  assert.match(mathml, /<mo>\)<\/mo><\/mrow><mn>2<\/mn><\/msup>/)
})

test('matrix, pmatrix and bmatrix use a real mtable', () => {
  for (const environment of ['matrix', 'pmatrix', 'bmatrix']) {
    const source = '\\begin{' + environment + '}a&b\\\\c&d\\end{' + environment + '}'
    const { mathml } = renderOk(source)
    assert.match(mathml, /<mtable>/)
    assert.equal((mathml.match(/<mtr>/g) || []).length, 2)
    assert.equal((mathml.match(/<mtd>/g) || []).length, 4)
  }
  assert.match(renderOk('\\begin{pmatrix}a&b\\end{pmatrix}').mathml, /<mo>\(<\/mo><mtable>/)
  assert.match(renderOk('\\begin{bmatrix}a&b\\end{bmatrix}').mathml, /<mo>\[<\/mo><mtable>/)
})

test('common symbol commands map to fixed operator text', () => {
  assert.match(renderOk('a \\times b').mathml, /<mo>×<\/mo>/)
  assert.match(renderOk('a \\leq b').mathml, /<mo>≤<\/mo>/)
  assert.match(renderOk('\\alpha + \\beta').mathml, /<mi>α<\/mi>/)
  assert.match(renderOk('\\infty').mathml, /<mo>∞<\/mo>/)
  assert.match(renderOk('\\sin x').mathml, /<mi>sin<\/mi>/)
})

test('\\text keeps whitespace and is escaped as mtext', () => {
  const { mathml } = renderOk('\\text{hello world}')
  assert.match(mathml, /<mtext>hello world<\/mtext>/)
  const escaped = renderOk('\\text{<script>alert(1)</script>}').mathml
  assert.doesNotMatch(escaped, /<script/i)
  assert.match(escaped, /&lt;script&gt;/)
})

test('attributes are never taken from the formula source', () => {
  const { mathml } = renderOk(ACCEPTANCE_LATEX)
  assert.doesNotMatch(mathml, /href=|class=|style=|onerror=|onclick=/i)
  assert.doesNotMatch(mathml, /<script/i)
})

test('forbidden commands are rejected and the source is preserved', () => {
  for (const source of [
    '\\href{javascript:alert(1)}{x}',
    '\\class{evil}{x}',
    '\\style{color:red}{x}',
    '\\htmlClass{evil}{x}',
    '\\includegraphics{file:///etc/passwd}'
  ]) {
    const result = render(source)
    assert.equal(result.ok, false, source)
    assert.equal(result.code, 'forbidden-command', source)
    assert.equal(result.latex, source)
  }
})

test('unsupported commands fail instead of silently dropping content', () => {
  const result = render('\\unknowncommand{x}')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'unsupported-command')
  assert.match(result.message, /unknowncommand/)
  assert.equal(result.latex, '\\unknowncommand{x}')
})

test('syntax errors name their code and keep the source', () => {
  assert.equal(render('').code, 'empty')
  assert.equal(render('\\frac{1}{2').code, 'missing-close')
  assert.equal(render('\\left( x').code, 'unmatched-left')
  assert.equal(render('\\right)').code, 'unmatched-right')
  assert.equal(render('\\begin{unknown}a\\end{unknown}').code, 'unsupported-environment')
  assert.equal(render('x^').code, 'missing-script')
})

test('over-long and over-deep formulas are rejected with explicit codes', () => {
  const tooLong = 'x'.repeat(latexMathml.LIMITS.maxLength + 1)
  assert.equal(render(tooLong).code, 'too-long')
  let nested = 'x'
  for (let index = 0; index < latexMathml.LIMITS.maxDepth + 4; index += 1) nested = '{' + nested + '}'
  assert.equal(render(nested).code, 'too-deep')
})

test('validateMathML reports the same error as renderMathML', () => {
  assert.deepEqual(latexMathml.validateMathML('a+b'), { ok: true, errors: [] })
  const invalid = latexMathml.validateMathML('\\frac{1}')
  assert.equal(invalid.ok, false)
  assert.equal(invalid.errors.length, 1)
  assert.equal(invalid.errors[0].code, 'missing-argument')
})

test('LIMITS, supported commands and forbidden commands are exported', () => {
  assert.equal(typeof latexMathml.LIMITS.maxLength, 'number')
  assert.ok(latexMathml.SUPPORTED_COMMANDS.includes('frac'))
  assert.ok(latexMathml.SUPPORTED_COMMANDS.includes('sqrt'))
  assert.ok(latexMathml.FORBIDDEN_COMMANDS.includes('href'))
  assert.match(latexMathml.escapeXml('<&>'), /^&lt;&amp;&gt;$/)
})

// ---- delimiter/alias coverage and explicit errors (spec §3 acceptance) ------------------

test('unbraced scripts on big operators stay one msubsup', () => {
  assert.match(renderOk('\\int_0^1 f(x) dx').mathml, /<msubsup><mo>∫<\/mo><mn>0<\/mn><mn>1<\/mn><\/msubsup>/)
  assert.match(renderOk('\\sum_{i=1}^n i').mathml, /<msubsup><mo>∑<\/mo><mrow><mi>i<\/mi><mo>=<\/mo><mn>1<\/mn><\/mrow><mi>n<\/mi><\/msubsup>/)
})

test('mode commands before a script stay transparent', () => {
  assert.match(renderOk('\\sum\\limits_{i=1}^n i').mathml, /<msubsup><mo>∑<\/mo>/)
})

test('the preview covers the common formula commands', () => {
  const cases = [
    ['\\frac{a}{b}', '<mfrac>'],
    ['\\sqrt{x}', '<msqrt>'],
    ['\\sqrt[3]{x}', '<mroot>'],
    ['x^{2}', '<msup>'],
    ['x_{i}', '<msub>'],
    ['x_{i}^{2}', '<msubsup>'],
    ['a \\pm b', '<mo>±</mo>'],
    ['a \\times b', '<mo>×</mo>'],
    ['a \\cdot b', '<mo>·</mo>'],
    ['a \\le b', '<mo>≤</mo>'],
    ['a \\ge b', '<mo>≥</mo>'],
    ['a \\ne b', '<mo>≠</mo>'],
    ['\\int_0^1 x dx', '<mo>∫</mo>'],
    ['\\sum_{i=1}^n i', '<mo>∑</mo>'],
    ['\\lim_{x \\to 0} x', '<mi>lim</mi>'],
    ['\\begin{pmatrix}a&b\\\\c&d\\end{pmatrix}', '<mtable>']
  ]
  for (const [source, marker] of cases) {
    assert.ok(renderOk(source).mathml.includes(marker), 'missing ' + marker + ' in ' + source)
  }
})

test('delimiter commands, fraction aliases and CJK text render', () => {
  assert.match(renderOk('\\lvert x \\rvert').mathml, /<mo>\|<\/mo>/)
  assert.match(renderOk('\\lVert v \\rVert').mathml, /<mo>‖<\/mo>/)
  assert.match(renderOk('\\dfrac{1}{2} + \\tfrac{3}{4}').mathml, /<mfrac>/)
  assert.match(renderOk('\\text{质量}').mathml, /<mtext>质量<\/mtext>/)
})

test('unsupported commands and environments stay explicit errors, never throws', () => {
  for (const source of ['\\unknowncommand{x}', '\\begin{cases}a&b\\end{cases}']) {
    let result = null
    assert.doesNotThrow(() => { result = render(source) })
    assert.equal(result.ok, false)
    assert.equal(typeof result.message, 'string')
    assert.equal(result.latex, source)
  }
})
