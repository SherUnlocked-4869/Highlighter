const test = require('node:test')
const assert = require('node:assert/strict')

const doc = require('../shared/document-recognition')

const ACCEPTANCE_LATEX = 'x=\\frac{-b\\pm\\sqrt{b^{2}-4ac}}{2a}'

function structuredAnswer(overrides = {}) {
  return {
    md_results: '# 标题\n\n正文内容',
    page_size: { width: 400, height: 200 },
    layout_details: [
      [
        { category: 'title', bbox: [10, 10, 390, 40], text: '标题' },
        { category: 'text', bbox: [10, 50, 390, 80], text: '正文内容' },
        { category: 'equation', bbox: [10, 90, 390, 130], latex: 'x=1' },
        { category: 'image', bbox: [50, 25, 250, 125], image_url: 'figure.png' },
        { category: 'caption', bbox: [50, 130, 250, 150], text: '图注' }
      ]
    ],
    ...overrides
  }
}

test('page-pixel layout boxes map back onto the source selection', () => {
  const mapped = doc.mapPageBoxToSelection(
    { x0: 50, y0: 25, x1: 250, y1: 125 },
    { page: { width: 400, height: 200 }, selection: { width: 800, height: 400 }, coordSpace: 'page-pixels' }
  )
  assert.deepEqual(mapped, { ok: true, x0: 100, y0: 50, x1: 500, y1: 250, width: 400, height: 200 })
})

test('a source-pixel box is half-open and trims to the requested width', () => {
  const mapped = doc.mapPageBoxToSelection(
    { x0: 50, y0: 25, x1: 245, y1: 125 },
    { page: { width: 400, height: 200 }, selection: { width: 800, height: 400 }, coordSpace: 'page-pixels' }
  )
  assert.equal(mapped.x1, 490)
  assert.equal(mapped.width, 390)
  assert.equal(mapped.y1, 250)
  assert.equal(mapped.height, 200)
})

test('normalized boxes scale directly onto the selection', () => {
  const mapped = doc.mapPageBoxToSelection(
    [0.125, 0.125, 0.625, 0.625],
    { page: { width: 400, height: 200 }, selection: { width: 800, height: 400 }, coordSpace: 'normalized' }
  )
  assert.deepEqual(mapped, { ok: true, x0: 100, y0: 50, x1: 500, y1: 250, width: 400, height: 200 })
})

test('left/top floor and right/bottom ceil a fractional mapping', () => {
  const mapped = doc.mapPageBoxToSelection(
    [0.1, 0.1, 0.9, 0.9],
    { page: { width: 100, height: 100 }, selection: { width: 10, height: 10 }, coordSpace: 'normalized' }
  )
  assert.deepEqual(mapped, { ok: true, x0: 1, y0: 1, x1: 9, y1: 9, width: 8, height: 8 })
})

test('the mapper rejects every box shape the contract calls invalid', () => {
  const base = { page: { width: 400, height: 200 }, selection: { width: 800, height: 400 } }
  assert.equal(doc.mapPageBoxToSelection({ x0: 0, y0: 0, x1: 10, y1: 10 }, { ...base, coordSpace: 'points' }).code, 'unknown-coord-space')
  assert.equal(doc.mapPageBoxToSelection({ x0: 10, y0: 10, x1: 10, y1: 20 }, { ...base, coordSpace: 'page-pixels' }).code, 'zero-area')
  assert.equal(doc.mapPageBoxToSelection({ x0: -1, y0: 0, x1: 10, y1: 10 }, { ...base, coordSpace: 'page-pixels' }).code, 'out-of-bounds')
  assert.equal(doc.mapPageBoxToSelection({ x0: 0, y0: 0, x1: 401, y1: 10 }, { ...base, coordSpace: 'page-pixels' }).code, 'out-of-bounds')
  assert.equal(doc.mapPageBoxToSelection({ x0: 0, y0: 0, x1: 1.5, y1: 1 }, { ...base, coordSpace: 'normalized' }).code, 'out-of-bounds')
  assert.equal(doc.mapPageBoxToSelection({ x0: 0, y0: 0, x1: 10 }, { ...base, coordSpace: 'page-pixels' }).code, 'invalid-box')
  assert.equal(doc.mapPageBoxToSelection({ x0: 0, y0: 0, x1: 10, y1: 10 }, { selection: { width: 800, height: 400 }, coordSpace: 'page-pixels' }).code, 'missing-page-size')
  assert.equal(doc.mapPageBoxToSelection({ x0: 0, y0: 0, x1: 10, y1: 10 }, { page: { width: 400, height: 200 }, selection: { width: 0, height: 0 }, coordSpace: 'page-pixels' }).code, 'invalid-size')
})

test('a structured layout answer becomes ordered blocks and figures', () => {
  const result = doc.normalizeLayoutResponse(structuredAnswer(), { sourceWidth: 800, sourceHeight: 400 })
  assert.equal(result.page.width, 400)
  assert.equal(result.page.height, 200)
  assert.deepEqual(result.blocks.map((block) => block.type), ['heading', 'paragraph', 'formula', 'figure', 'caption'])
  assert.deepEqual(result.blocks.map((block) => block.id), ['block-001', 'block-002', 'block-003', 'block-004', 'block-005'])
  assert.equal(result.blocks[0].level, 2)
  assert.equal(result.blocks[2].latex, 'x=1')
  assert.equal(result.blocks[2].display, 'block')
  assert.equal(result.blocks[3].figureId, 'figure-001')
  assert.deepEqual(result.blocks[3].bbox, { x0: 100, y0: 50, x1: 500, y1: 250 })
  assert.deepEqual(result.figures, [{ id: 'figure-001', bbox: { x0: 100, y0: 50, x1: 500, y1: 250 }, ref: 'figure.png', issues: [], regionId: null }])
  assert.equal(result.blocks[4].text, '图注')
  assert.equal(result.blocks[3].issues.length, 0)
})

test('a markdown-only answer falls back to text blocks with framed-on-demand figures', () => {
  const answer = { md_results: '# 标题\n\n正文内容\n\n$$\nx=1\n$$\n\n![流程图](figure.png)' }
  const result = doc.normalizeLayoutResponse(answer, { sourceWidth: 800, sourceHeight: 400 })
  assert.ok(result.warnings.some((warning) => warning.code === 'text-only-fallback'))
  assert.equal(result.blocks[0].type, 'heading')
  assert.equal(result.blocks[0].text, '标题')
  assert.ok(result.blocks.some((block) => block.type === 'formula' && block.latex === 'x=1'))
  const figure = result.blocks.find((block) => block.type === 'figure')
  assert.ok(figure)
  assert.equal(figure.figureId, 'figure-001')
  assert.equal(figure.bbox, null)
  assert.ok(figure.issues.includes('missing-bbox'))
})

test('JSON wrapped in prose and a code fence is still parsed', () => {
  const answer = 'Here is the layout:\n\n```json\n' + JSON.stringify(structuredAnswer()) + '\n```\n'
  const result = doc.normalizeLayoutResponse(answer, { sourceWidth: 800, sourceHeight: 400 })
  assert.equal(result.blocks.length, 5)
  assert.ok(!result.warnings.some((warning) => warning.code === 'text-only-fallback'))
})

test('invalid boxes keep a re-framable placeholder and report the reason', () => {
  const answer = {
    layout_details: [[
      { category: 'image', bbox: [50, 25, 250, 125], coord_space: 'page-pixels' },
      { category: 'image', bbox: [50, 25, 50, 125], coord_space: 'page-pixels' },
      { category: 'image', bbox: [50, 25, 999, 125], coord_space: 'page-pixels' },
      { category: 'image', bbox: [0.1, 0.1, 0.5, 0.5], coord_space: 'banana' },
      { category: 'image' }
    ]]
  }
  const result = doc.normalizeLayoutResponse(answer, { sourceWidth: 800, sourceHeight: 400 })
  assert.equal(result.blocks.length, 5)
  assert.equal(result.blocks[0].issues.length, 0)
  assert.ok(result.blocks[1].issues.includes('zero-area'))
  assert.equal(result.blocks[1].bbox, null)
  assert.ok(result.blocks[2].issues.includes('out-of-bounds'))
  assert.ok(result.blocks[3].issues.includes('unknown-coordinate-space'))
  assert.ok(result.blocks[4].issues.includes('missing-bbox'))
  assert.deepEqual(result.figures.map((figure) => figure.id), ['figure-001', 'figure-002', 'figure-003', 'figure-004', 'figure-005'])
})

test('an explicit normalized unit is accepted and a missing page size falls back to the selection', () => {
  const answer = { layout_details: [{ category: 'image', bbox: [0.125, 0.125, 0.625, 0.625], coord_space: 'normalized' }] }
  const result = doc.normalizeLayoutResponse(answer, { sourceWidth: 800, sourceHeight: 400 })
  assert.ok(result.warnings.some((warning) => warning.code === 'page-size-fallback'))
  assert.deepEqual(result.blocks[0].bbox, { x0: 100, y0: 50, x1: 500, y1: 250 })
})

test('an inferred coordinate unit is reported once as a warning', () => {
  const answer = { page_size: { width: 400, height: 200 }, layout_details: [{ category: 'image', bbox: [50, 25, 250, 125] }] }
  const result = doc.normalizeLayoutResponse(answer, { sourceWidth: 800, sourceHeight: 400 })
  assert.equal(result.blocks[0].bbox.x0, 100)
  assert.equal(result.warnings.filter((warning) => warning.code === 'inferred-coord-space').length, 1)
  assert.ok(!result.blocks[0].issues.includes('inferred-coord-space'))
})

test('unknown block categories stay usable as paragraphs with an issue', () => {
  const answer = { page_size: { width: 400, height: 200 }, layout_details: [{ category: 'sidebar', bbox: [0, 0, 10, 10], text: 'aside' }] }
  const result = doc.normalizeLayoutResponse(answer, { sourceWidth: 400, sourceHeight: 200 })
  assert.equal(result.blocks[0].type, 'paragraph')
  assert.ok(result.blocks[0].issues.includes('unknown-type'))
})

test('the block ceiling is explicit', () => {
  const layout = []
  for (let index = 0; index < doc.LIMITS.maxBlocks + 5; index += 1) {
    layout.push({ category: 'text', bbox: [0, 0, 1, 1], text: 't' + index })
  }
  const result = doc.normalizeLayoutResponse({ page_size: { width: 10, height: 10 }, layout_details: layout }, { sourceWidth: 10, sourceHeight: 10 })
  assert.equal(result.blocks.length, doc.LIMITS.maxBlocks)
  assert.ok(result.warnings.some((warning) => warning.code === 'too-many-blocks'))
})

test('markdown composition uses relative figure references', () => {
  const blocks = [
    { order: 1, type: 'heading', level: 2, text: '标题' },
    { order: 2, type: 'paragraph', text: '正文' },
    { order: 3, type: 'formula', latex: 'x=1', display: 'block' },
    { order: 4, type: 'caption', text: '图注' },
    { order: 5, type: 'figure', figureId: 'figure-001', bbox: { x0: 0, y0: 0, x1: 10, y1: 10 }, text: '流程图' }
  ]
  const markdown = doc.composeMarkdown(blocks, { assetBaseName: '报告' })
  assert.equal(markdown, '## 标题\n\n正文\n\n$$\nx=1\n$$\n\n图注\n\n![流程图](报告_images/figure-001.png)\n')
})

test('markdown composition respects an explicit asset directory and inline formulas', () => {
  const blocks = [
    { order: 1, type: 'paragraph', text: '由', issues: [] },
    { order: 2, type: 'formula', latex: 'a+b', display: 'inline' },
    { order: 3, type: 'figure', figureId: 'figure-002', bbox: { x0: 0, y0: 0, x1: 4, y1: 4 } }
  ]
  const markdown = doc.composeMarkdown(blocks, { assetBaseName: 'doc', assetDirectoryName: 'assets' })
  assert.equal(markdown, '由\n\n$a+b$\n\n![figure-002](assets/figure-002.png)\n')
})

test('an unframed figure composes as a pending placeholder instead of a broken reference', () => {
  const markdown = doc.composeMarkdown([{ order: 1, type: 'figure', figureId: 'figure-001', bbox: null }], { assetBaseName: 'doc' })
  assert.equal(markdown, '<!-- figure pending -->\n')
})

test('figure file names are stable and path-safe', () => {
  assert.equal(doc.figureFileName('figure-001', 0), 'figure-001.png')
  assert.equal(doc.figureFileName('figure-012', 0), 'figure-012.png')
  assert.equal(doc.figureFileName('', 2), 'figure-003.png')
  assert.equal(doc.figureFileName(undefined, 0), 'figure-001.png')
})

test('the acceptance formula linearizes with parenthesized fraction parts', () => {
  assert.equal(doc.linearizeLatex(ACCEPTANCE_LATEX), 'x = (-b ± √(b² - 4ac)) / (2a)')
  assert.equal(doc.linearizeLatex('x=\\frac{-b\\pm\\sqrt{b^{2}-4ac}}{3a}'), 'x = (-b ± √(b² - 4ac)) / (3a)')
})

test('linearization covers roots, scripts, matrices and text', () => {
  assert.equal(doc.linearizeLatex('\\frac{1}{2}'), '(1) / (2)')
  assert.equal(doc.linearizeLatex('\\sqrt{x}'), '√(x)')
  assert.equal(doc.linearizeLatex('x^{n}'), 'xⁿ')
  assert.equal(doc.linearizeLatex('x^{n+1}'), 'x^(n + 1)')
  assert.equal(doc.linearizeLatex('\\begin{pmatrix}a&b\\\\c&d\\end{pmatrix}'), '[a, b; c, d]')
  assert.equal(doc.linearizeLatex('\\text{hello world}'), 'hello world')
  assert.equal(doc.linearizeLatex('a \\times b'), 'a × b')
  assert.equal(doc.linearizeLatex(''), '')
})

test('validateLatex accepts the acceptance formula and names every failure', () => {
  assert.deepEqual(doc.validateLatex(ACCEPTANCE_LATEX), { ok: true, errors: [] })
  assert.equal(doc.validateLatex('').ok, false)
  assert.equal(doc.validateLatex('').errors[0].code, 'empty')
  const unbalanced = doc.validateLatex('\\frac{1}{2')
  assert.equal(unbalanced.ok, false)
  assert.ok(unbalanced.errors.some((error) => error.code === 'unbalanced-braces'))
  const forbidden = doc.validateLatex('\\href{https://example.com}{x}')
  assert.ok(forbidden.errors.some((error) => error.code === 'forbidden-command'))
  const unknown = doc.validateLatex('\\unknown{x}')
  assert.ok(unknown.errors.some((error) => error.code === 'unknown-command'))
  const leftRight = doc.validateLatex('\\left( x')
  assert.ok(leftRight.errors.some((error) => error.code === 'unbalanced-left-right'))
  assert.equal(doc.validateLatex('x'.repeat(doc.LIMITS.maxLatexLength + 1)).errors[0].code, 'too-long')
})

test('LIMITS and block vocabulary match the plan contract', () => {
  assert.deepEqual(doc.LIMITS, { maxSelections: 12, maxConcurrency: 2, maxBlocks: 400, maxLatexLength: 4000, maxMarkdownChars: 200000 })
  assert.deepEqual([...doc.BLOCK_TYPES], ['heading', 'paragraph', 'formula', 'figure', 'caption'])
  assert.deepEqual([...doc.COORD_SPACES], ['page-pixels', 'normalized'])
})

// ---- formula delimiters, layout fallback and linear text (spec §3 acceptance) ------------

const BACKSLASH = String.fromCharCode(92)

test('markdown fallback parses every common LaTeX delimiter into formula blocks', () => {
  const markdown = [
    'intro',
    '',
    '$$',
    'a+b',
    '$$',
    '',
    BACKSLASH + '[',
    'c-d',
    BACKSLASH + ']',
    '',
    'known $x$ and ' + BACKSLASH + '(y' + BACKSLASH + ') inline',
    '',
    BACKSLASH + 'begin{equation}',
    'E=mc^2',
    BACKSLASH + 'end{equation}'
  ].join('\n')
  const blocks = doc.parseMarkdownBlocks(markdown)
  const formulas = blocks.filter((block) => block.type === 'formula')
  assert.deepEqual(formulas.map((block) => block.latex), ['a+b', 'c-d', 'x', 'y', 'E=mc^2'])
  assert.deepEqual(formulas.map((block) => block.display), ['block', 'block', 'inline', 'inline', 'block'])
  const text = blocks.filter((block) => block.type === 'paragraph').map((block) => block.text)
  assert.ok(text.includes('intro'))
  assert.ok(text.includes('known'))
  assert.ok(text.includes('inline'))
})

test('an unclosed display formula keeps its content and every following block', () => {
  const bracket = doc.parseMarkdownBlocks('before\n\n' + BACKSLASH + '[\nx=1\n\nafter')
  assert.deepEqual(bracket.map((block) => block.type), ['paragraph', 'formula', 'paragraph'])
  assert.equal(bracket[1].latex, 'x=1')
  assert.ok(bracket[1].issues.includes('unclosed-formula'))
  assert.equal(bracket[2].text, 'after')
  const dollar = doc.parseMarkdownBlocks('before\n\n$$\nx=1\n\nafter')
  assert.ok(dollar[1].issues.includes('unclosed-formula'))
  assert.equal(dollar[2].text, 'after')
})

test('currency-like dollar text stays a paragraph instead of becoming a formula', () => {
  const blocks = doc.parseMarkdownBlocks('price $5 and $10 total')
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'paragraph')
  assert.equal(blocks[0].issues.length, 0)
})

test('a layout formula without LaTeX falls back to its recognized text as the source', () => {
  const answer = {
    page_size: { width: 400, height: 200 },
    layout_details: [[
      { category: 'equation', bbox: [10, 10, 390, 40], text: 'x + y = 1' },
      { category: 'equation', bbox: [10, 50, 390, 80], text: '$$a+b$$' },
      { category: 'equation', bbox: [10, 90, 390, 120], text: BACKSLASH + '[c-d' + BACKSLASH + ']' },
      { category: 'equation', bbox: [10, 130, 390, 160] }
    ]]
  }
  const result = doc.normalizeLayoutResponse(answer, { sourceWidth: 800, sourceHeight: 400 })
  const [plain, wrapped, bracket, empty] = result.blocks
  assert.equal(plain.latex, 'x + y = 1')
  assert.ok(plain.issues.includes('text-as-latex'))
  assert.equal(wrapped.latex, 'a+b')
  assert.equal(wrapped.display, 'block')
  assert.equal(bracket.latex, 'c-d')
  assert.equal(bracket.display, 'block')
  assert.ok(empty.issues.includes('missing-latex'))
})

test('layout LaTeX carrying a delimiter is unwrapped and keeps inline/display', () => {
  const answer = {
    page_size: { width: 400, height: 200 },
    layout_details: [[
      { category: 'equation', bbox: [10, 10, 390, 40], latex: '$$a+b$$' },
      { category: 'equation', bbox: [10, 50, 390, 80], latex: '$c$' },
      { category: 'equation', bbox: [10, 90, 390, 120], latex: BACKSLASH + 'begin{equation}d' + BACKSLASH + 'end{equation}' }
    ]]
  }
  const result = doc.normalizeLayoutResponse(answer, { sourceWidth: 800, sourceHeight: 400 })
  assert.deepEqual(result.blocks.map((block) => block.latex), ['a+b', 'c', 'd'])
  assert.deepEqual(result.blocks.map((block) => block.display), ['block', 'inline', 'block'])
  assert.deepEqual(doc.normalizeFormulaSource('plain'), { latex: 'plain', display: '', wrapped: false })
})

test('linearization keeps fraction, root, limit and script structure unambiguous', () => {
  assert.equal(doc.linearizeLatex(BACKSLASH + 'frac{' + BACKSLASH + 'sqrt{x+1}}{2y}'), '(√(x + 1)) / (2y)')
  assert.equal(doc.linearizeLatex(BACKSLASH + 'left(' + BACKSLASH + 'frac{a}{b}' + BACKSLASH + 'right)^2'), '((a) / (b))²')
  assert.equal(doc.linearizeLatex(BACKSLASH + 'sum_{i=1}^{n} i^2'), '∑_(i = 1)ⁿ i²')
  assert.equal(doc.linearizeLatex(BACKSLASH + 'int_0^1 f(x)' + BACKSLASH + ',dx'), '∫₀¹ f(x) dx')
  assert.equal(doc.linearizeLatex(BACKSLASH + 'frac{a}{b^{2}}'), '(a) / (b²)')
  assert.equal(doc.linearizeLatex(BACKSLASH + 'lim_{x' + BACKSLASH + 'to 0}' + BACKSLASH + 'frac{' + BACKSLASH + 'sin x}{x}'), 'lim_(x → 0) (sin x) / (x)')
  assert.equal(doc.linearizeLatex(BACKSLASH + 'dfrac{1}{2}'), '(1) / (2)')
})
