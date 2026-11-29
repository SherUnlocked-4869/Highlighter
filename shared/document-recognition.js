'use strict'

// Document-recognition model shared by the main-process service, the recognition window
// and the tests. Contract: docs/plans/2026-11-29-screenshot-and-pin-feature-spec.md §3 and
// docs/plans/2026-11-29-screenshot-and-pin-feature-implementation-plan.md §3.7.
//
// Everything here is pure: no Electron, no DOM, no sharp. The service owns the pixels and
// the files; this module owns the geometry, the ordering, the Markdown and the formula
// source transformations, so every deterministic acceptance item (coordinate mapping,
// Markdown relative references, LaTeX/linear equivalence) is testable in plain node.
//
// UMD because recognition.html loads it as a classic script while node:test requires it.
;(function exposeDocumentRecognition(root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  else if (root) root.documentRecognition = api
})(typeof globalThis === 'object' ? globalThis : (typeof window !== 'undefined' ? window : null), () => {
  const LIMITS = Object.freeze({
    maxSelections: 12,
    maxConcurrency: 2,
    maxBlocks: 400,
    maxLatexLength: 4000,
    maxMarkdownChars: 200000
  })

  const BLOCK_TYPES = Object.freeze(['heading', 'paragraph', 'formula', 'figure', 'caption'])
  const COORD_SPACES = Object.freeze(['page-pixels', 'normalized'])

  function isFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value)
  }

  function pad3(value) {
    return String(Math.max(0, Math.trunc(value))).padStart(3, '0')
  }

  function asNumber(value) {
    const number = Number(value)
    return Number.isFinite(number) ? number : NaN
  }

  // ---------- coordinate mapping ----------

  // Accepts the three shapes a layout response uses: [x0,y0,x1,y1], {x0,y0,x1,y1} and
  // {x,y,width,height}. Numbers are converted but not validated here; the mapper decides.
  function toBox(value) {
    if (Array.isArray(value) && value.length >= 4) {
      return { x0: asNumber(value[0]), y0: asNumber(value[1]), x1: asNumber(value[2]), y1: asNumber(value[3]) }
    }
    if (!value || typeof value !== 'object') return null
    if ('x0' in value || 'y0' in value || 'x1' in value || 'y1' in value) {
      return { x0: asNumber(value.x0), y0: asNumber(value.y0), x1: asNumber(value.x1), y1: asNumber(value.y1) }
    }
    if ('x' in value || 'y' in value || 'width' in value || 'height' in value) {
      const x = asNumber(value.x)
      const y = asNumber(value.y)
      const width = asNumber(value.width)
      const height = asNumber(value.height)
      return { x0: x, y0: y, x1: x + width, y1: y + height }
    }
    return null
  }

  /**
   * Map one layout box from the service page coordinate space back onto the source
   * selection image. Left/top are floored, right/bottom are ceiled, and the result is a
   * half-open interval [x0,x1) × [y0,y1) in source pixels.
   *
   * @param {object|number[]} box
   * @param {{ page?: {width:number,height:number},
   *           selection: {width:number,height:number},
   *           coordSpace: 'page-pixels'|'normalized' }} options
   * @returns {{ ok:true, x0:number, y0:number, x1:number, y1:number, width:number, height:number } |
   *           { ok:false, code:string }}
   */
  function mapPageBoxToSelection(box, options = {}) {
    const coordSpace = String(options.coordSpace || '').trim().toLowerCase()
    if (!COORD_SPACES.includes(coordSpace)) return { ok: false, code: 'unknown-coord-space' }
    const selection = options.selection || {}
    const page = options.page || {}
    const selectionWidth = Math.round(asNumber(selection.width))
    const selectionHeight = Math.round(asNumber(selection.height))
    if (!(selectionWidth > 0) || !(selectionHeight > 0)) return { ok: false, code: 'invalid-size' }
    const value = toBox(box)
    if (!value) return { ok: false, code: 'invalid-box' }
    const { x0, y0, x1, y1 } = value
    if (![x0, y0, x1, y1].every((item) => Number.isFinite(item))) return { ok: false, code: 'invalid-box' }
    if (!(x1 > x0) || !(y1 > y0)) return { ok: false, code: 'zero-area' }

    let pageWidth = 1
    let pageHeight = 1
    if (coordSpace === 'page-pixels') {
      pageWidth = asNumber(page.width)
      pageHeight = asNumber(page.height)
      if (!(pageWidth > 0) || !(pageHeight > 0)) return { ok: false, code: 'missing-page-size' }
      if (x0 < 0 || y0 < 0 || x1 > pageWidth || y1 > pageHeight) return { ok: false, code: 'out-of-bounds' }
    } else if (x0 < 0 || y0 < 0 || x1 > 1 || y1 > 1) {
      return { ok: false, code: 'out-of-bounds' }
    }

    const scaleX = selectionWidth / pageWidth
    const scaleY = selectionHeight / pageHeight
    let left = Math.floor(x0 * scaleX)
    let top = Math.floor(y0 * scaleY)
    let right = Math.ceil(x1 * scaleX)
    let bottom = Math.ceil(y1 * scaleY)
    left = Math.min(Math.max(left, 0), selectionWidth)
    top = Math.min(Math.max(top, 0), selectionHeight)
    right = Math.min(Math.max(right, 0), selectionWidth)
    bottom = Math.min(Math.max(bottom, 0), selectionHeight)
    if (!(right > left) || !(bottom > top)) return { ok: false, code: 'zero-area' }
    return { ok: true, x0: left, y0: top, x1: right, y1: bottom, width: right - left, height: bottom - top }
  }

  // ---------- layout response parsing ----------

  function stripCodeFence(text) {
    const value = String(text || '').trim()
    const fenced = /^```[a-zA-Z0-9-]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(value)
    return fenced ? fenced[1].trim() : value
  }

  function tryParseJson(text) {
    const value = stripCodeFence(text)
    try {
      return JSON.parse(value)
    } catch {
      const start = value.indexOf('{')
      const end = value.lastIndexOf('}')
      if (start === -1 || end <= start) return null
      try {
        return JSON.parse(value.slice(start, end + 1))
      } catch {
        return null
      }
    }
  }

  /**
   * Turn whatever the vision model returned into the structured payload this module
   * understands. JSON (plain or fenced, possibly wrapped in prose) is parsed; anything else
   * is kept as md_results so the text-only fallback below can still build blocks.
   */
  function parseLayoutPayload(raw) {
    if (typeof raw === 'string') {
      const parsed = tryParseJson(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
      if (Array.isArray(parsed)) return { layout_details: parsed }
      return { md_results: String(raw) }
    }
    if (Array.isArray(raw)) return { layout_details: raw }
    if (!raw || typeof raw !== 'object') return { md_results: '' }
    // Some adapters wrap the answer ({ data: {...} } / { result: {...} }); unwrap only when
    // the wrapper itself has no layout or markdown of its own.
    const wrapped = raw.result || raw.data || raw.output
    if (wrapped && typeof wrapped === 'object' && raw.layout_details === undefined && raw.md_results === undefined) {
      return parseLayoutPayload(wrapped)
    }
    return raw
  }

  function sizeFrom(value) {
    if (!value) return null
    if (Array.isArray(value) && value.length >= 2) {
      const width = Math.round(asNumber(value[0]))
      const height = Math.round(asNumber(value[1]))
      return width > 0 && height > 0 ? { width, height } : null
    }
    if (typeof value !== 'object') return null
    const width = Math.round(asNumber(value.width ?? value.w ?? value.page_width))
    const height = Math.round(asNumber(value.height ?? value.h ?? value.page_height))
    return width > 0 && height > 0 ? { width, height } : null
  }

  function resolvePage(payload, options) {
    const candidates = [
      payload.page_size,
      payload.pageSize,
      payload.page,
      Array.isArray(payload.pages) ? payload.pages[0] : null,
      payload.image_size,
      payload.imageSize,
      payload.size,
      payload.width !== undefined && payload.height !== undefined ? { width: payload.width, height: payload.height } : null
    ]
    for (const candidate of candidates) {
      const size = sizeFrom(candidate)
      if (size) return { width: size.width, height: size.height, fallback: false }
    }
    const optionWidth = Math.round(asNumber(options.pageWidth))
    const optionHeight = Math.round(asNumber(options.pageHeight))
    if (optionWidth > 0 && optionHeight > 0) return { width: optionWidth, height: optionHeight, fallback: false }
    const sourceWidth = Math.round(asNumber(options.sourceWidth))
    const sourceHeight = Math.round(asNumber(options.sourceHeight))
    if (sourceWidth > 0 && sourceHeight > 0) return { width: sourceWidth, height: sourceHeight, fallback: true }
    return { width: 0, height: 0, fallback: true }
  }

  function layoutItems(payload) {
    const candidates = [
      payload.layout_details,
      payload.layoutDetails,
      payload.layout,
      payload.blocks,
      payload.items,
      payload.elements,
      payload.regions
    ]
    for (const candidate of candidates) {
      if (!Array.isArray(candidate)) continue
      const flat = []
      for (const entry of candidate) {
        if (Array.isArray(entry)) flat.push(...entry)
        else if (entry && typeof entry === 'object') flat.push(entry)
      }
      if (flat.length) return flat
    }
    return []
  }

  const TYPE_ALIASES = Object.freeze({
    title: 'heading',
    heading: 'heading',
    header: 'heading',
    headline: 'heading',
    section_title: 'heading',
    text: 'paragraph',
    paragraph: 'paragraph',
    body: 'paragraph',
    plain_text: 'paragraph',
    list: 'paragraph',
    list_item: 'paragraph',
    table: 'paragraph',
    equation: 'formula',
    formula: 'formula',
    math: 'formula',
    latex: 'formula',
    inline_equation: 'formula',
    interline_equation: 'formula',
    display_formula: 'formula',
    image: 'figure',
    figure: 'figure',
    picture: 'figure',
    diagram: 'figure',
    chart: 'figure',
    flowchart: 'figure',
    illustration: 'figure',
    img: 'figure',
    caption: 'caption',
    figure_caption: 'caption',
    image_caption: 'caption',
    table_caption: 'caption'
  })

  function normalizeType(value) {
    const text = String(value == null ? '' : value).trim().toLowerCase()
    if (!text) return { type: 'paragraph', unknown: false }
    if (Object.hasOwn(TYPE_ALIASES, text)) return { type: TYPE_ALIASES[text], unknown: false }
    const heading = /^h([1-6])$/.exec(text)
    if (heading) return { type: 'heading', level: Number(heading[1]), unknown: false }
    return { type: 'paragraph', unknown: true }
  }

  function normalizeCoordSpace(value) {
    const text = String(value == null ? '' : value).trim().toLowerCase().replace(/[\s_]+/g, '-')
    if (['page-pixels', 'page-pixel', 'pixels', 'pixel', 'px', 'image-pixels', 'absolute'].includes(text)) return 'page-pixels'
    if (['normalized', 'normalised', 'normalized-1000', 'relative', 'ratio', '0-1'].includes(text)) return 'normalized'
    return ''
  }

  function inferCoordSpace(box) {
    if (!box) return ''
    const values = [box.x0, box.y0, box.x1, box.y1]
    if (values.every((item) => item >= 0 && item <= 1)) return 'normalized'
    return 'page-pixels'
  }

  function readFigureRef(item) {
    const candidates = [item.image_ref, item.imageRef, item.image_url, item.imageUrl, item.image, item.url, item.ref, item.src]
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
      if (candidate && typeof candidate === 'object') {
        const nested = candidate.url || candidate.src || candidate.ref
        if (typeof nested === 'string' && nested.trim()) return nested.trim()
      }
    }
    return ''
  }

  function readItemBox(item) {
    const candidates = [item.bbox_2d, item.bbox2d, item.bbox, item.box, item.rect, item.region]
    for (const candidate of candidates) {
      if (candidate === undefined || candidate === null) continue
      const box = toBox(candidate)
      if (box) return box
    }
    return null
  }

  function normalizeLayoutItem(item) {
    const issues = []
    const typeInfo = normalizeType(item.category ?? item.type ?? item.label ?? item.block_type ?? item.role)
    const type = typeInfo.type
    if (typeInfo.unknown) issues.push('unknown-type')
    let text = String(item.text ?? item.content ?? item.markdown ?? item.md ?? item.value ?? '').trim()
    let latex = String(item.latex ?? item.latex_source ?? item.math ?? item.formula_source ?? '').trim()
    let formulaWrapper = null
    if (latex) {
      const normalized = normalizeFormulaSource(latex)
      if (normalized.wrapped) {
        latex = normalized.latex
        formulaWrapper = normalized
      }
    }
    if (!latex && type === 'formula' && text) {
      const normalized = normalizeFormulaSource(text)
      if (normalized.wrapped) {
        latex = normalized.latex
        formulaWrapper = normalized
        text = ''
      } else {
        // The layout answer transcribed the formula but never returned its source. Using
        // the recognized text as the editable source keeps the card non-blank and lets the
        // user repair it; the issue tells them it is a fallback.
        latex = text.slice(0, LIMITS.maxLatexLength)
        issues.push('text-as-latex')
      }
    }
    if (!latex && type === 'formula') issues.push('missing-latex')
    let level = undefined
    if (type === 'heading') {
      const rawLevel = Math.round(asNumber(item.level ?? item.heading_level ?? item.headingLevel ?? typeInfo.level ?? 2))
      level = Number.isFinite(rawLevel) ? Math.min(6, Math.max(1, rawLevel)) : 2
    }
    let display
    if (type === 'formula') {
      if (formulaWrapper && formulaWrapper.display) {
        display = formulaWrapper.display
      } else {
        const rawDisplay = String(item.display ?? item.formula_type ?? item.equation_type ?? '').toLowerCase()
        display = rawDisplay === 'inline' || rawDisplay === 'display-inline' || item.inline === true ? 'inline' : 'block'
      }
    }
    const box = readItemBox(item)
    const rawCoordSpace = item.coord_space ?? item.coordinate_space ?? item.coordSpace ?? item.coord ?? item.unit ?? item.coordinates_space ?? item.space
    const coordSpaceIsExplicit = rawCoordSpace !== undefined && rawCoordSpace !== null && String(rawCoordSpace).trim() !== ''
    let coordSpace = normalizeCoordSpace(rawCoordSpace)
    let inferredCoordSpace = false
    if (!coordSpace && coordSpaceIsExplicit) {
      // An explicit unit that matches neither convention is exactly the "unknown unit"
      // case the contract rejects: the box is dropped and the window asks for a manual
      // frame instead of guessing what the service meant.
      issues.push('unknown-coordinate-space')
    } else if (!coordSpace && box !== null) {
      // The answer did not state its unit. Inferring is what lets a page-pixel layout work
      // with a service that omits `coord_space`; the response reports the inference once.
      coordSpace = inferCoordSpace(box)
      inferredCoordSpace = true
    }
    return {
      type,
      text,
      latex,
      level,
      display,
      figureRef: type === 'figure' ? readFigureRef(item) : '',
      box,
      coordSpace,
      inferredCoordSpace,
      issues
    }
  }

  // ---------- formula delimiters (Markdown fallback and layout answers) ----------

  // A vision model often answers with one of the common LaTeX delimiter spellings instead
  // of the bare source the prompt asks for, both inside \`md_results\` and in a layout item.
  // One helper unwraps every spelling and keeps the inline/display marker; the Markdown
  // fallback and the layout normalizer both use it.
  const BACKSLASH = String.fromCharCode(92)
  const LATEX_WRAPPERS = Object.freeze([
    { open: '$$', close: '$$', display: 'block' },
    { open: BACKSLASH + '[', close: BACKSLASH + ']', display: 'block' },
    { open: BACKSLASH + '(', close: BACKSLASH + ')', display: 'inline' },
    { open: '$', close: '$', display: 'inline' }
  ])
  const EQUATION_ENVIRONMENTS = Object.freeze(['equation', 'equation*', 'displaymath'])

  function matchEnvironmentFormula(value) {
    for (const environment of EQUATION_ENVIRONMENTS) {
      const open = BACKSLASH + 'begin{' + environment + '}'
      const close = BACKSLASH + 'end{' + environment + '}'
      if (value.startsWith(open) && value.endsWith(close) && value.length > open.length + close.length) {
        return { latex: value.slice(open.length, value.length - close.length).trim(), display: 'block' }
      }
    }
    return null
  }

  function matchWrappedFormula(value) {
    for (const wrapper of LATEX_WRAPPERS) {
      if (!value.startsWith(wrapper.open) || !value.endsWith(wrapper.close)) continue
      if (value.length <= wrapper.open.length + wrapper.close.length) continue
      const inner = value.slice(wrapper.open.length, value.length - wrapper.close.length).trim()
      if (!inner) continue
      if (wrapper.open === '$' && (inner.includes('$') || inner.includes('\n'))) continue
      return { latex: inner, display: wrapper.display }
    }
    return matchEnvironmentFormula(value)
  }

  /**
   * Unwrap $$...$$, \[...\], \(...\), $...$ or an equation environment and keep the
   * inline/display marker. A bare source is returned unchanged.
   */
  function normalizeFormulaSource(source) {
    const value = String(source == null ? '' : source).trim()
    const wrapped = matchWrappedFormula(value)
    if (wrapped) {
      return { latex: wrapped.latex.slice(0, LIMITS.maxLatexLength), display: wrapped.display, wrapped: true }
    }
    return { latex: value.slice(0, LIMITS.maxLatexLength), display: '', wrapped: false }
  }

  function matchBlockMathOpen(trimmed) {
    if (trimmed.startsWith('$$')) return { kind: 'delimiter', close: '$$', rest: trimmed.slice(2) }
    const bracketOpen = BACKSLASH + '['
    if (trimmed.startsWith(bracketOpen)) {
      return { kind: 'delimiter', close: BACKSLASH + ']', rest: trimmed.slice(bracketOpen.length) }
    }
    for (const environment of EQUATION_ENVIRONMENTS) {
      const open = BACKSLASH + 'begin{' + environment + '}'
      if (trimmed.startsWith(open)) return { kind: 'environment', environment, rest: trimmed.slice(open.length) }
    }
    return null
  }

  // Reads a display formula that started on line "cursor". A delimiter left open at the end
  // of the document (or at a blank line) becomes a formula with the recoverable
  // "unclosed-formula" issue, so the transcribed math is never dropped.
  function readBlockMath(lines, open, cursor) {
    const close = open.kind === 'environment' ? BACKSLASH + 'end{' + open.environment + '}' : open.close
    const rest = open.rest
    if (rest) {
      const sameLine = rest.indexOf(close)
      if (sameLine !== -1 && !rest.slice(sameLine + close.length).trim()) {
        return { latex: rest.slice(0, sameLine).trim(), issues: [], nextCursor: cursor }
      }
    }
    const collected = rest.trim() ? [rest] : []
    let nextCursor = cursor
    let closed = false
    while (nextCursor + 1 < lines.length) {
      nextCursor += 1
      const nextLine = lines[nextCursor]
      const index = nextLine.indexOf(close)
      if (index !== -1) {
        const before = nextLine.slice(0, index).trim()
        if (before) collected.push(before)
        closed = true
        break
      }
      if (!nextLine.trim()) break
      collected.push(nextLine)
    }
    const latex = collected.join('\n').trim()
    const issues = []
    if (!closed) issues.push('unclosed-formula')
    if (!latex) issues.push('missing-latex')
    return { latex, issues, nextCursor }
  }

  function lineLooksLikeFormula(source) {
    if (!source || source.length > 200) return false
    if (/[\u4e00-\u9fff]/.test(source) && !source.includes(BACKSLASH)) return false
    if (source.includes(BACKSLASH)) return true
    return /[A-Za-z0-9^_{}=<>+*/-]/.test(source)
  }

  function findDollarClose(line, from) {
    for (let index = from; index < line.length; index += 1) {
      if (line[index] !== '$') continue
      if (line[index - 1] === BACKSLASH) continue
      if (line[index + 1] === '$') continue
      if (index === from) continue
      if (/\s/.test(line[index - 1])) continue
      return index
    }
    return -1
  }

  // Splits one Markdown line into text and inline-math segments. Inline math is only
  // accepted when the delimiters are closed on the same line and the body looks like math,
  // so currency text such as "$5" is left alone instead of becoming a formula.
  function splitInlineFormulaLine(line) {
    const segments = []
    const issues = []
    let text = ''
    let cursor = 0
    let formulas = 0
    const flushText = () => {
      if (!text) return
      segments.push({ kind: 'text', value: text })
      text = ''
    }
    const noteUnclosed = () => {
      if (!issues.includes('unclosed-formula')) issues.push('unclosed-formula')
    }
    while (cursor < line.length) {
      const char = line[cursor]
      if (char === BACKSLASH && cursor + 1 < line.length) {
        const next = line[cursor + 1]
        if (next === '(' || next === '[') {
          const close = next === '(' ? BACKSLASH + ')' : BACKSLASH + ']'
          const closeIndex = line.indexOf(close, cursor + 2)
          if (closeIndex === -1) {
            noteUnclosed()
          } else {
            const latex = line.slice(cursor + 2, closeIndex).trim()
            if (latex) {
              flushText()
              formulas += 1
              segments.push({ kind: 'formula', latex, display: next === '(' ? 'inline' : 'block' })
              cursor = closeIndex + close.length
              continue
            }
          }
          text += char
          cursor += 1
          continue
        }
        text += char
        if (next === BACKSLASH || next === ')' || next === ']' || next === '(' || next === '[') {
          text += next
          cursor += 2
          continue
        }
        cursor += 1
        continue
      }
      if (char === '$') {
        if (line[cursor + 1] === '$') {
          const closeIndex = line.indexOf('$$', cursor + 2)
          if (closeIndex !== -1) {
            const latex = line.slice(cursor + 2, closeIndex).trim()
            if (latex) {
              flushText()
              formulas += 1
              segments.push({ kind: 'formula', latex, display: 'block' })
              cursor = closeIndex + 2
              continue
            }
          }
          text += '$$'
          cursor += 2
          continue
        }
        const afterOpening = line[cursor + 1]
        const closeIndex = afterOpening && !/\s/.test(afterOpening) ? findDollarClose(line, cursor + 1) : -1
        if (closeIndex !== -1) {
          const latex = line.slice(cursor + 1, closeIndex)
          if (lineLooksLikeFormula(latex)) {
            flushText()
            formulas += 1
            segments.push({ kind: 'formula', latex: latex.trim(), display: 'inline' })
            cursor = closeIndex + 1
            continue
          }
        } else if (line.slice(cursor + 1).includes(BACKSLASH) || /[\\^_{}]/.test(line.slice(cursor + 1))) {
          noteUnclosed()
        }
        text += char
        cursor += 1
        continue
      }
      text += char
      cursor += 1
    }
    flushText()
    return { segments, issues, formulas }
  }

  // Markdown fallback: the model answered with prose only (no layout_details). Headings,
  // formula delimiters ($$...$$, \[...\], \(...\), $...$) and image references become
  // blocks; every box stays null so the window shows "framed on demand" placeholders. An
  // unclosed display delimiter keeps its content as a formula with the recoverable
  // "unclosed-formula" issue. Used by spec §3 A2 ("model returns Markdown only").
  function parseMarkdownBlocks(markdown, options = {}) {
    const text = String(markdown || '').replace(/\r\n?/g, '\n')
    const lines = text.split('\n')
    const blocks = []
    let index = 0
    const imagePattern = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
    function push(type, extra = {}) {
      index += 1
      blocks.push({
        id: 'block-' + pad3((Number(options.startIndex) || 0) + index),
        order: (Number(options.startIndex) || 0) + index,
        type,
        bbox: null,
        issues: [],
        ...extra
      })
    }
    let paragraph = []
    function flushParagraph(extraIssues) {
      if (!paragraph.length) return
      const value = paragraph.join('\n').trim()
      paragraph = []
      if (!value) return
      push('paragraph', { text: value })
      if (extraIssues && extraIssues.length) blocks[blocks.length - 1].issues.push(...extraIssues)
    }
    for (let cursor = 0; cursor < lines.length; cursor += 1) {
      const line = lines[cursor]
      const trimmed = line.trim()
      if (!trimmed) {
        flushParagraph()
        continue
      }
      if (trimmed.startsWith('```')) {
        flushParagraph()
        const fence = trimmed.slice(3).trim()
        const code = []
        cursor += 1
        while (cursor < lines.length && !lines[cursor].trim().startsWith('```')) {
          code.push(lines[cursor])
          cursor += 1
        }
        push('paragraph', { text: (fence ? '```' + fence + '\n' : '```\n') + code.join('\n') + '\n```' })
        continue
      }
      const blockMath = matchBlockMathOpen(trimmed)
      if (blockMath) {
        flushParagraph()
        const read = readBlockMath(lines, blockMath, cursor)
        push('formula', { latex: read.latex, display: 'block', issues: read.issues })
        cursor = read.nextCursor
        continue
      }
      const heading = /^(#{1,6})\s+(.*\S)\s*$/.exec(trimmed)
      if (heading && !trimmed.includes('![')) {
        flushParagraph()
        push('heading', { text: heading[2], level: heading[1].length })
        continue
      }
      imagePattern.lastIndex = 0
      const images = [...trimmed.matchAll(imagePattern)]
      if (images.length === 1 && trimmed === images[0][0]) {
        flushParagraph()
        push('figure', { text: images[0][1].trim(), figureRef: images[0][2], issues: ['missing-bbox'] })
        continue
      }
      const inline = splitInlineFormulaLine(trimmed)
      if (inline.formulas > 0 || inline.issues.length > 0) {
        flushParagraph()
        let pending = inline.issues.slice()
        for (const segment of inline.segments) {
          if (segment.kind === 'formula') {
            push('formula', { latex: segment.latex, display: segment.display })
          } else if (segment.value.trim()) {
            push('paragraph', { text: segment.value.trim() })
          } else {
            continue
          }
          if (pending.length) {
            blocks[blocks.length - 1].issues.push(...pending)
            pending = []
          }
        }
        if (pending.length && blocks.length) blocks[blocks.length - 1].issues.push(...pending)
        continue
      }
      if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
        paragraph.push(trimmed)
        continue
      }
      paragraph.push(trimmed)
    }
    flushParagraph()
    return blocks
  }

  function applyMarkdownFallback(payload, blocks, figures, warnings) {
    const markdown = typeof payload.md_results === 'string'
      ? payload.md_results
      : (typeof payload.md === 'string' ? payload.md : '')
    if (!markdown.trim()) return false
    const mdBlocks = parseMarkdownBlocks(markdown)
    if (!mdBlocks.length) return false
    // Layout figures keep their ids and boxes; they pair up with the image references of
    // the Markdown in document order, which is what a text-only answer can still match.
    const pending = figures.slice()
    const merged = []
    let figureCount = figures.reduce((highest, figure) => {
      const number = Number.parseInt(String(figure.id || '').replace(/^figure-/, ''), 10)
      return Number.isFinite(number) ? Math.max(highest, number) : highest
    }, 0)
    for (const block of mdBlocks) {
      if (block.type === 'figure') {
        const layoutFigure = pending.shift()
        if (layoutFigure) {
          block.figureId = layoutFigure.id
          block.bbox = layoutFigure.bbox
          block.issues = layoutFigure.bbox ? [] : ['missing-bbox']
        } else {
          // A text-only answer has no layout boxes at all: every referenced image still
          // gets a stable id and a framed-on-demand placeholder so it can be framed later.
          figureCount += 1
          const figureId = 'figure-' + pad3(figureCount)
          block.figureId = figureId
          block.bbox = null
          block.issues = ['missing-bbox']
          figures.push({ id: figureId, bbox: null, ref: block.figureRef || '', issues: ['missing-bbox'], regionId: null })
        }
      }
      merged.push(block)
    }
    for (const leftover of pending) {
      merged.push({
        id: 'block-' + pad3(merged.length + 1),
        order: merged.length + 1,
        type: 'figure',
        figureId: leftover.id,
        bbox: leftover.bbox,
        bbox_2d: undefined,
        issues: leftover.bbox ? [] : ['missing-bbox']
      })
    }
    blocks.length = 0
    blocks.push(...merged.slice(0, LIMITS.maxBlocks))
    blocks.forEach((block, position) => {
      block.order = position + 1
      block.id = 'block-' + pad3(position + 1)
    })
    if (merged.length > LIMITS.maxBlocks) warnings.push({ code: 'too-many-blocks' })
    warnings.push({ code: 'text-only-fallback' })
    return true
  }

  /**
   * Normalize a vision layout answer into ordered document blocks.
   *
   * @param {object|string} raw           the model answer (JSON, fenced JSON or Markdown)
   * @param {{ pageWidth?:number, pageHeight?:number,
   *           sourceWidth?:number, sourceHeight?:number }} options
   * @returns {{ blocks: Array, figures: Array, warnings: Array, page: {width:number,height:number}, source: {width:number,height:number} }}
   */
  function normalizeLayoutResponse(raw, options = {}) {
    const warnings = []
    const payload = parseLayoutPayload(raw)
    const sourceWidth = Math.round(asNumber(options.sourceWidth))
    const sourceHeight = Math.round(asNumber(options.sourceHeight))
    const source = { width: sourceWidth > 0 ? sourceWidth : 0, height: sourceHeight > 0 ? sourceHeight : 0 }
    const page = resolvePage(payload, { ...options, sourceWidth: source.width, sourceHeight: source.height })
    if (page.fallback) warnings.push({ code: 'page-size-fallback' })
    const pageDims = { width: page.width, height: page.height }
    const items = layoutItems(payload)
    const blocks = []
    const figures = []
    let figureCount = 0
    const pushBlock = (block) => {
      if (blocks.length >= LIMITS.maxBlocks) {
        if (!warnings.some((warning) => warning.code === 'too-many-blocks')) warnings.push({ code: 'too-many-blocks' })
        return false
      }
      blocks.push(block)
      return true
    }
    for (const item of items) {
      const normalized = normalizeLayoutItem(item)
      const issues = [...normalized.issues]
      if (normalized.inferredCoordSpace && !warnings.some((warning) => warning.code === 'inferred-coord-space')) {
        warnings.push({ code: 'inferred-coord-space' })
      }
      let bbox = null
      if (normalized.box) {
        if (!(source.width > 0) || !(source.height > 0)) {
          issues.push('missing-source-size')
        } else if (!normalized.coordSpace) {
          if (!issues.includes('unknown-coordinate-space')) issues.push('unknown-coordinate-space')
        } else if (normalized.coordSpace === 'page-pixels' && !(pageDims.width > 0) && !page.fallback) {
          issues.push('missing-page-size')
        } else {
          const mapped = mapPageBoxToSelection(normalized.box, {
            page: pageDims,
            selection: source,
            coordSpace: normalized.coordSpace
          })
          if (mapped.ok) bbox = { x0: mapped.x0, y0: mapped.y0, x1: mapped.x1, y1: mapped.y1 }
          else issues.push(mapped.code)
        }
      } else if (!issues.length) {
        issues.push('missing-bbox')
      }
      const block = {
        id: 'block-' + pad3(blocks.length + 1),
        order: blocks.length + 1,
        type: normalized.type,
        bbox,
        issues
      }
      if (normalized.text) block.text = normalized.text
      if (normalized.latex) block.latex = normalized.latex
      if (normalized.level) block.level = normalized.level
      if (normalized.display) block.display = normalized.display
      if (normalized.type === 'figure') {
        figureCount += 1
        const figureId = 'figure-' + pad3(figureCount)
        block.figureId = figureId
        const figure = { id: figureId, bbox, ref: normalized.figureRef, issues: [...issues], regionId: null }
        figures.push(figure)
      }
      if (!pushBlock(block)) break
    }
    if (!items.length) applyMarkdownFallback(payload, blocks, figures, warnings)
    if (!blocks.length) warnings.push({ code: 'empty-result' })
    return { blocks, figures, warnings, page: { width: pageDims.width, height: pageDims.height }, source }
  }

  // ---------- Markdown composition ----------

  function isFramed(block) {
    const box = block && (block.bbox || block.frame)
    if (!box) return false
    const { x0, y0, x1, y1 } = toBox(box) || {}
    return [x0, y0, x1, y1].every((item) => Number.isFinite(item)) && x1 > x0 && y1 > y0
  }

  function figureFileName(figureId, index) {
    if (typeof figureId === 'string' && /^figure-\d{3,}$/.test(figureId)) return figureId + '.png'
    return 'figure-' + pad3((Number(index) || 0) + 1) + '.png'
  }

  function sanitizeAssetDirectoryName(value) {
    return String(value || '')
      .replace(/[\\/:*?"<>|]+/g, '_')
      .replace(/^\.+/, '')
      .trim()
  }

  /**
   * Compose the Markdown document. Figures are referenced with a path relative to the
   * document file: {@code 报告.md -> 报告_images/figure-001.png}.
   *
   * @param {Array} blocks
   * @param {{ assetBaseName?:string, assetDirectoryName?:string }} options
   * @returns {string}
   */
  function composeMarkdown(blocks, options = {}) {
    const list = Array.isArray(blocks) ? blocks.slice() : []
    list.sort((left, right) => (Number(left?.order) || 0) - (Number(right?.order) || 0))
    const assetBaseName = sanitizeAssetDirectoryName(options.assetBaseName || 'document')
    const assetDirectoryName = sanitizeAssetDirectoryName(options.assetDirectoryName || assetBaseName + '_images') || 'document_images'
    const parts = []
    let figureIndex = 0
    for (const block of list) {
      if (!block || typeof block !== 'object') continue
      const type = BLOCK_TYPES.includes(block.type) ? block.type : 'paragraph'
      const text = String(block.text == null ? '' : block.text).trim()
      if (type === 'heading') {
        if (!text) continue
        const level = Math.min(6, Math.max(1, Math.round(asNumber(block.level) || 2)))
        parts.push('#'.repeat(level) + ' ' + text)
        continue
      }
      if (type === 'paragraph' || type === 'caption') {
        if (!text) continue
        parts.push(text)
        continue
      }
      if (type === 'formula') {
        const latex = String(block.latex == null ? '' : block.latex).trim() || text
        if (!latex) continue
        if (block.display === 'inline') parts.push('$' + latex + '$')
        else parts.push('$$\n' + latex + '\n$$')
        continue
      }
      figureIndex += 1
      if (!isFramed(block)) {
        parts.push('<!-- figure pending -->')
        continue
      }
      const fileName = figureFileName(block.figureId, figureIndex - 1)
      const alt = text || block.figureId || 'figure'
      parts.push('![' + alt + '](' + assetDirectoryName + '/' + fileName + ')')
    }
    if (!parts.length) return ''
    return parts.join('\n\n') + '\n'
  }

  // ---------- LaTeX source helpers ----------

  const LATEX_SYMBOLS = Object.freeze({
    pm: '±', mp: '∓', times: '×', div: '÷', cdot: '·', ast: '∗',
    leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈', equiv: '≡',
    sim: '∼', simeq: '≃', propto: '∝', infty: '∞', partial: '∂', nabla: '∇',
    forall: '∀', exists: '∃', emptyset: '∅', in: '∈', notin: '∉', subset: '⊂',
    subseteq: '⊆', supset: '⊃', supseteq: '⊇', cup: '∪', cap: '∩', setminus: '∖',
    to: '→', rightarrow: '→', leftarrow: '←', leftrightarrow: '↔', Rightarrow: '⇒',
    mapsto: '↦', uparrow: '↑', downarrow: '↓', ldots: '…', cdots: '⋯', dots: '…',
    degree: '°', angle: '∠', triangle: '△', perp: '⊥', parallel: '∥',
    sum: '∑', prod: '∏', coprod: '∐', int: '∫', iint: '∬', iiint: '∭', oint: '∮',
    therefore: '∴', because: '∵', prime: '′',
    lvert: '|', rvert: '|', vert: '|', lVert: '‖', rVert: '‖', Vert: '‖',
    langle: '⟨', rangle: '⟩', lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉', mid: '|',
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
    zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
    lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ',
    tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
    Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
    Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω'
  })

  const LATEX_FUNCTIONS = Object.freeze([
    'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan',
    'sinh', 'cosh', 'tanh', 'log', 'ln', 'lg', 'exp', 'lim', 'max', 'min',
    'sup', 'inf', 'det', 'gcd', 'mod', 'bmod'
  ])

  const LATEX_STRUCTURAL = Object.freeze([
    'frac', 'dfrac', 'tfrac', 'sqrt', 'left', 'right', 'begin', 'end',
    'text', 'textrm', 'mbox', 'textbf', 'textsf', 'texttt',
    'mathrm', 'mathbf', 'mathit', 'mathsf', 'mathtt', 'mathcal', 'mathbb', 'operatorname',
    'hat', 'bar', 'vec', 'dot', 'ddot', 'tilde', 'overline', 'underline',
    'quad', 'qquad', 'enspace', 'thinspace', 'displaystyle', 'textstyle', 'limits', 'nolimits'
  ])

  const LATEX_ENVIRONMENTS = Object.freeze(['matrix', 'pmatrix', 'bmatrix'])

  const LATEX_FORBIDDEN = Object.freeze([
    'href', 'url', 'class', 'style', 'id', 'cssId', 'htmlClass', 'htmlStyle', 'htmlId',
    'includegraphics', 'script', 'tag', 'label', 'ref', 'color', 'textcolor', 'colorbox',
    'fcolorbox', 'def', 'newcommand', 'renewcommand', 'input', 'include', 'verb',
    'phantom', 'hspace', 'vspace', 'rule'
  ])

  const LATEX_KNOWN = new Set([
    ...Object.keys(LATEX_SYMBOLS),
    ...LATEX_FUNCTIONS,
    ...LATEX_STRUCTURAL,
    ...LATEX_ENVIRONMENTS,
    ...LATEX_FORBIDDEN,
    ',', ';', ':', '!', ' ', '{', '}', '|', '%', '&', '#', '$', '_', '\\'
  ])

  const SUPERSCRIPTS = Object.freeze({
    '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
    '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', n: 'ⁿ', i: 'ⁱ'
  })
  const SUBSCRIPTS = Object.freeze({
    '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
    '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎',
    a: 'ₐ', e: 'ₑ', h: 'ₕ', i: 'ᵢ', k: 'ₖ', l: 'ₗ', m: 'ₘ', n: 'ₙ', o: 'ₒ', p: 'ₚ',
    r: 'ᵣ', s: 'ₛ', t: 'ₜ', u: 'ᵤ', v: 'ᵥ', x: 'ₓ'
  })

  function tokenizeLatex(source) {
    const tokens = []
    let index = 0
    while (index < source.length) {
      const char = source[index]
      if (/\s/.test(char)) {
        index += 1
        tokens.push({ kind: 'space' })
        continue
      }
      if (char === '\\') {
        index += 1
        if (index >= source.length) throw Object.assign(new Error('trailing backslash'), { code: 'trailing-backslash' })
        if (/[A-Za-z]/.test(source[index])) {
          let name = ''
          while (index < source.length && /[A-Za-z]/.test(source[index])) {
            name += source[index]
            index += 1
          }
          tokens.push({ kind: 'command', name })
        } else {
          tokens.push({ kind: 'command', name: source[index] })
          index += 1
        }
        continue
      }
      if (char === '{') { tokens.push({ kind: 'open' }); index += 1; continue }
      if (char === '}') { tokens.push({ kind: 'close' }); index += 1; continue }
      if (char === '^') { tokens.push({ kind: 'sup' }); index += 1; continue }
      if (char === '_') { tokens.push({ kind: 'sub' }); index += 1; continue }
      if (char === '&') { tokens.push({ kind: 'amp' }); index += 1; continue }
      if (char === '[') { tokens.push({ kind: 'open-bracket' }); index += 1; continue }
      if (char === ']') { tokens.push({ kind: 'close-bracket' }); index += 1; continue }
      if (/[0-9]/.test(char)) {
        let value = ''
        while (index < source.length && /[0-9.]/.test(source[index])) {
          value += source[index]
          index += 1
        }
        tokens.push({ kind: 'number', value })
        continue
      }
      if (/[A-Za-z]/.test(char)) { tokens.push({ kind: 'ident', value: char }); index += 1; continue }
      tokens.push({ kind: 'operator', value: char })
      index += 1
    }
    return tokens
  }

  function createLatexParser(tokens) {
    return { tokens, index: 0, depth: 0 }
  }

  function latexPeek(parser) {
    return parser.tokens[parser.index]
  }

  function latexSkipSpaces(parser) {
    while (latexPeek(parser) && latexPeek(parser).kind === 'space') parser.index += 1
  }

  function latexCount(parser) {
    parser.depth += 1
    if (parser.depth > 64) throw Object.assign(new Error('formula nests too deeply'), { code: 'too-deep' })
  }

  function renderLatexItems(items) {
    let output = ''
    let previous = null
    for (const item of items) {
      if (item.kind === 'space') {
        output += ' '
        continue
      }
      if (item.kind === 'comma') {
        output = output.trimEnd() + ', '
        previous = { kind: 'comma' }
        continue
      }
      if (item.kind === 'open') {
        output += item.text
        previous = { kind: 'open' }
        continue
      }
      if (item.kind === 'close') {
        output = output.trimEnd() + item.text
        previous = { kind: 'close' }
        continue
      }
      if (item.kind === 'operator') {
        const rendered = renderLatexItem(item)
        const unary = (item.text === '-' || item.text === '+')
          && (!previous || previous.kind === 'operator' || previous.kind === 'open' || previous.kind === 'comma')
        if (unary) output = output.trimEnd() + rendered
        else output = output.trimEnd() + ' ' + rendered + ' '
        previous = { kind: 'operator' }
        continue
      }
      // operand-like item: fractions, roots, functions, matrices and plain tokens render here.
      output += renderLatexItem(item)
      // "sin x" must not collapse to "sinx".
      if (item.kind === 'function') output += ' '
      previous = { kind: 'operand' }
    }
    return output.replace(/\s+/g, ' ').trim()
  }

  function superscriptText(text) {
    if (!text || text.length > 4) return null
    let mapped = ''
    for (const char of text) {
      if (!Object.hasOwn(SUPERSCRIPTS, char)) return null
      mapped += SUPERSCRIPTS[char]
    }
    return mapped
  }

  function subscriptText(text) {
    if (!text || text.length > 4) return null
    let mapped = ''
    for (const char of text) {
      if (!Object.hasOwn(SUBSCRIPTS, char)) return null
      mapped += SUBSCRIPTS[char]
    }
    return mapped
  }

  function renderLatexScripts(text, scripts) {
    let value = text
    if (!scripts) return value
    const sub = scripts.sub ? renderLatexItems(scripts.sub) : ''
    const sup = scripts.sup ? renderLatexItems(scripts.sup) : ''
    if (sub) value += subscriptText(sub) || '_(' + sub + ')'
    if (sup) value += superscriptText(sup) || '^(' + sup + ')'
    return value
  }

  function renderLatexItem(item) {
    if (item.kind === 'frac') {
      return renderLatexScripts('(' + renderLatexItems(item.numerator) + ') / (' + renderLatexItems(item.denominator) + ')', item.scripts)
    }
    if (item.kind === 'sqrt') {
      return renderLatexScripts('√(' + renderLatexItems(item.radicand) + ')', item.scripts)
    }
    if (item.kind === 'matrix') {
      const rows = item.rows.map((row) => row.map((cell) => renderLatexItems(cell)).join(', '))
      return renderLatexScripts('[' + rows.join('; ') + ']', item.scripts)
    }
    if (item.kind === 'group') return renderLatexScripts(renderLatexItems(item.items), item.scripts)
    return renderLatexScripts(String(item.text == null ? '' : item.text), item.scripts)
  }

  function parseLatexArgument(parser, allowScripts = true) {
    latexSkipSpaces(parser)
    const token = latexPeek(parser)
    if (!token) throw Object.assign(new Error('missing argument'), { code: 'missing-argument' })
    if (token.kind === 'open') {
      parser.index += 1
      const items = parseLatexItems(parser, { stopKinds: new Set(['close']) })
      const closing = latexPeek(parser)
      if (!closing || closing.kind !== 'close') {
        throw Object.assign(new Error('missing closing brace'), { code: 'missing-close' })
      }
      parser.index += 1
      return items
    }
    const items = []
    // A script argument must not absorb the next script: \int_0^1 keeps 0 and 1 separate.
    const item = parseLatexItem(parser, allowScripts)
    if (item) items.push(item)
    return items
  }

  function parseLatexItem(parser, allowScripts = true) {
    const token = latexPeek(parser)
    if (!token) return null
    parser.index += 1
    let item = null
    if (token.kind === 'open') {
      item = { kind: 'group', items: parseLatexItems(parser, { stopKinds: new Set(['close']) }) }
      const closing = latexPeek(parser)
      if (!closing || closing.kind !== 'close') throw Object.assign(new Error('missing closing brace'), { code: 'missing-close' })
      parser.index += 1
    } else if (token.kind === 'close') {
      throw Object.assign(new Error('unexpected closing brace'), { code: 'unexpected-close' })
    } else if (token.kind === 'command') {
      item = parseLatexCommand(parser, token)
    } else if (token.kind === 'number') {
      item = { kind: 'operand', text: token.value }
    } else if (token.kind === 'ident') {
      item = { kind: 'operand', text: token.value }
    } else if (token.kind === 'operator') {
      if ('([{'.includes(token.value)) item = { kind: 'open', text: token.value }
      else if (')]}'.includes(token.value)) item = { kind: 'close', text: token.value }
      else if (token.value === ',') item = { kind: 'comma' }
      else item = { kind: 'operator', text: token.value }
    } else if (token.kind === 'space') {
      return { kind: 'space' }
    } else if (token.kind === 'sup' || token.kind === 'sub') {
      throw Object.assign(new Error('script without a base'), { code: 'missing-base' })
    } else {
      return null
    }
    if (allowScripts && item && item.kind !== 'space' && item.kind !== 'comma') {
      const scripts = { sup: null, sub: null }
      while (latexPeek(parser) && (latexPeek(parser).kind === 'sup' || latexPeek(parser).kind === 'sub')) {
        const scriptToken = latexPeek(parser)
        parser.index += 1
        const content = parseLatexArgument(parser, false)
        if (scriptToken.kind === 'sup') scripts.sup = content
        else scripts.sub = content
      }
      if (scripts.sup || scripts.sub) item.scripts = scripts
    }
    return item
  }

  function parseLatexItems(parser, options = {}) {
    latexCount(parser)
    const stopKinds = options.stopKinds || null
    const stopCommands = options.stopCommands || null
    const items = []
    while (parser.index < parser.tokens.length) {
      const token = latexPeek(parser)
      if (token.kind === 'space') { parser.index += 1; continue }
      if (stopKinds && stopKinds.has(token.kind)) break
      if (token.kind === 'command' && stopCommands && stopCommands.has(token.name)) break
      if (token.kind === 'close') throw Object.assign(new Error('unexpected closing brace'), { code: 'unexpected-close' })
      const item = parseLatexItem(parser)
      if (item) items.push(item)
    }
    parser.depth -= 1
    return items
  }

  function readLatexRawArgument(parser, commandName) {
    latexSkipSpaces(parser)
    let token = latexPeek(parser)
    if (!token || token.kind !== 'open') {
      throw Object.assign(new Error('\\' + commandName + ' needs an argument'), { code: 'missing-argument' })
    }
    parser.index += 1
    let text = ''
    let depth = 1
    while (parser.index < parser.tokens.length) {
      token = parser.tokens[parser.index]
      parser.index += 1
      if (token.kind === 'open') { depth += 1; text += '{'; continue }
      if (token.kind === 'close') {
        depth -= 1
        if (depth === 0) return text
        text += '}'
        continue
      }
      if (token.kind === 'space') { text += ' '; continue }
      if (token.kind === 'command') { text += '\\' + token.name; continue }
      text += String(token.value == null ? '^' : token.value)
    }
    throw Object.assign(new Error('\\' + commandName + ' is missing its closing brace'), { code: 'missing-close' })
  }

  function parseLatexEnvironment(parser, environment) {
    const rows = []
    let cells = []
    while (true) {
      const cellItems = parseLatexItems(parser, {
        stopKinds: new Set(['amp']),
        stopCommands: new Set(['\\', 'end'])
      })
      cells.push(cellItems)
      const token = latexPeek(parser)
      if (!token) throw Object.assign(new Error('matrix is missing \\end'), { code: 'missing-end' })
      if (token.kind === 'amp') { parser.index += 1; continue }
      if (token.kind === 'command' && token.name === 'end') {
        parser.index += 1
        const closing = readLatexRawArgument(parser, 'end').trim()
        if (closing !== environment) throw Object.assign(new Error('mismatched environment'), { code: 'mismatched-environment' })
        rows.push(cells)
        break
      }
      parser.index += 1
      rows.push(cells)
      cells = []
    }
    if (rows.length > 1) {
      const last = rows[rows.length - 1]
      if (last.length === 1 && last[0].length === 0) rows.pop()
    }
    return { kind: 'matrix', rows }
  }

  const LATEX_DELIMITER_NAMES = Object.freeze({
    '{': '{', '}': '}', '|': '|', lvert: '|', rvert: '|', vert: '|',
    lVert: '‖', rVert: '‖', Vert: '‖', langle: '⟨', rangle: '⟩',
    lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉'
  })

  function readLatexDelimiter(parser, side) {
    latexSkipSpaces(parser)
    const delimiter = latexPeek(parser)
    if (!delimiter) throw Object.assign(new Error(BACKSLASH + side + ' has no delimiter'), { code: 'missing-delimiter' })
    parser.index += 1
    const text = delimiter.kind === 'command'
      ? (LATEX_DELIMITER_NAMES[delimiter.name] || '')
      : String(delimiter.value || '')
    return text === '.' ? '' : text
  }

  function parseLatexCommand(parser, token) {
    const name = token.name
    if (LATEX_FORBIDDEN.includes(name)) {
      throw Object.assign(new Error('command \\' + name + ' is not allowed'), { code: 'forbidden-command' })
    }
    if (Object.hasOwn(LATEX_SYMBOLS, name)) {
      const symbol = LATEX_SYMBOLS[name]
      const isOperator = '±∓×÷·∗≤≥≠≈≡∼≃∝∞∈∉⊂⊆⊃⊇∪∩∖→←↔⇒↦↑↓…⋯°∠△⊥∥∑∏∐∫∬∭∮∴∵′'.includes(symbol)
      return isOperator ? { kind: 'operator', text: symbol } : { kind: 'operand', text: symbol }
    }
    if (LATEX_FUNCTIONS.includes(name)) return { kind: 'function', text: name }
    if (name === 'frac' || name === 'dfrac' || name === 'tfrac') {
      const numerator = parseLatexArgument(parser)
      const denominator = parseLatexArgument(parser)
      return { kind: 'frac', numerator, denominator }
    }
    if (name === 'sqrt') {
      latexSkipSpaces(parser)
      let rootIndex = null
      const next = latexPeek(parser)
      if (next && next.kind === 'open-bracket') {
        parser.index += 1
        rootIndex = parseLatexItems(parser, { stopKinds: new Set(['close-bracket']) })
        const closing = latexPeek(parser)
        if (!closing || closing.kind !== 'close-bracket') {
          throw Object.assign(new Error('root index is missing its closing bracket'), { code: 'missing-close-bracket' })
        }
        parser.index += 1
      }
      let radicand = parseLatexArgument(parser)
      if (rootIndex) radicand = [{ kind: 'operand', text: '[' + renderLatexItems(rootIndex) + ']' }, ...radicand]
      return { kind: 'sqrt', radicand }
    }
    if (name === 'left') {
      const literal = readLatexDelimiter(parser, 'left')
      const body = parseLatexItems(parser, { stopCommands: new Set(['right']) })
      const closingToken = latexPeek(parser)
      if (!closingToken || closingToken.kind !== 'command' || closingToken.name !== 'right') {
        throw Object.assign(new Error(BACKSLASH + 'left has no matching ' + BACKSLASH + 'right'), { code: 'unmatched-left' })
      }
      parser.index += 1
      const closing = readLatexDelimiter(parser, 'right')
      return { kind: 'group', items: [{ kind: 'open', text: literal }, ...body, { kind: 'close', text: closing }] }
    }
    if (name === 'right') throw Object.assign(new Error(BACKSLASH + 'right has no matching ' + BACKSLASH + 'left'), { code: 'unmatched-right' })
    if (name === 'begin') {
      const environment = readLatexRawArgument(parser, 'begin').trim()
      if (!LATEX_ENVIRONMENTS.includes(environment)) {
        throw Object.assign(new Error('unsupported environment "' + environment + '"'), { code: 'unsupported-environment' })
      }
      return parseLatexEnvironment(parser, environment)
    }
    if (name === 'end') throw Object.assign(new Error('\\end has no matching \\begin'), { code: 'unmatched-end' })
    if (name === 'text' || name === 'textrm' || name === 'mbox' || name === 'textbf' || name === 'textsf' || name === 'texttt') {
      return { kind: 'text', text: readLatexRawArgument(parser, name) }
    }
    if (['mathrm', 'mathbf', 'mathit', 'mathsf', 'mathtt', 'mathcal', 'mathbb', 'operatorname',
      'hat', 'bar', 'vec', 'dot', 'ddot', 'tilde', 'overline', 'underline'].includes(name)) {
      const argument = parseLatexArgument(parser)
      return { kind: 'group', items: argument }
    }
    if (name === ',' || name === ';' || name === ':' || name === '!' || name === ' ' || name === 'quad' || name === 'qquad' || name === 'enspace' || name === 'thinspace') {
      return { kind: 'space' }
    }
    if (name === 'displaystyle' || name === 'textstyle' || name === 'limits' || name === 'nolimits') return null
    return { kind: 'operand', text: '\\' + name }
  }

  /**
   * Turn a LaTeX formula into the linear text the user can copy next to the LaTeX source.
   * Fractions always parenthesize numerator and denominator, roots parenthesize their
   * radicand, single-character scripts become Unicode superscripts/subscripts, and every
   * other script is written as ^(...)/_(...) so the structure stays unambiguous.
   */
  function linearizeLatex(latex) {
    const source = String(latex == null ? '' : latex).trim()
    if (!source) return ''
    try {
      const parser = createLatexParser(tokenizeLatex(source))
      const items = parseLatexItems(parser, {})
      return renderLatexItems(items)
    } catch {
      return source
    }
  }

  function validateLatex(latex) {
    const source = String(latex == null ? '' : latex).trim()
    const errors = []
    if (!source) {
      return { ok: false, errors: [{ code: 'empty', message: 'the formula is empty' }] }
    }
    if (source.length > LIMITS.maxLatexLength) {
      return { ok: false, errors: [{ code: 'too-long', message: 'the formula is longer than ' + LIMITS.maxLatexLength + ' characters' }] }
    }
    let tokens = []
    try {
      tokens = tokenizeLatex(source)
    } catch (error) {
      return { ok: false, errors: [{ code: error.code || 'invalid-token', message: String(error.message || error.code) }] }
    }
    let braces = 0
    let leftCount = 0
    let rightCount = 0
    let environment = null
    const requiredArguments = {
      frac: 2,
      sqrt: 1,
      text: 1,
      textrm: 1,
      mbox: 1,
      textbf: 1,
      textsf: 1,
      texttt: 1,
      mathrm: 1,
      mathbf: 1,
      mathit: 1,
      mathsf: 1,
      mathtt: 1,
      mathcal: 1,
      mathbb: 1,
      operatorname: 1,
      hat: 1,
      bar: 1,
      vec: 1,
      dot: 1,
      ddot: 1,
      tilde: 1,
      overline: 1,
      underline: 1
    }
    const argumentCountAt = (startIndex, needed) => {
      let cursor = startIndex
      let found = 0
      while (cursor < tokens.length) {
        const token = tokens[cursor]
        if (token.kind === 'space') { cursor += 1; continue }
        if (token.kind === 'open-bracket') {
          let bracketDepth = 1
          cursor += 1
          while (cursor < tokens.length && bracketDepth > 0) {
            if (tokens[cursor].kind === 'open-bracket') bracketDepth += 1
            if (tokens[cursor].kind === 'close-bracket') bracketDepth -= 1
            cursor += 1
          }
          continue
        }
        if (token.kind === 'open') {
          let depth = 0
          while (cursor < tokens.length) {
            if (tokens[cursor].kind === 'open') depth += 1
            if (tokens[cursor].kind === 'close') {
              depth -= 1
              if (depth === 0) { cursor += 1; break }
            }
            cursor += 1
          }
          found += 1
          if (found >= needed) break
          continue
        }
        if (token.kind === 'number' || token.kind === 'ident' || token.kind === 'operator') {
          found += 1
          cursor += 1
          if (found >= needed) break
          continue
        }
        break
      }
      return found
    }
    for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
      const token = tokens[tokenIndex]
      if (token.kind === 'open') braces += 1
      if (token.kind === 'close') {
        braces -= 1
        if (braces < 0) {
          errors.push({ code: 'unbalanced-braces', message: 'unexpected closing brace' })
          braces = 0
        }
      }
      if (token.kind !== 'command') continue
      if (LATEX_FORBIDDEN.includes(token.name)) {
        errors.push({ code: 'forbidden-command', command: token.name, message: 'command \\' + token.name + ' is not allowed' })
        continue
      }
      if (!LATEX_KNOWN.has(token.name)) {
        errors.push({ code: 'unknown-command', command: token.name, message: 'command \\' + token.name + ' is not recognized' })
      }
      const neededArguments = requiredArguments[token.name]
      if (neededArguments && argumentCountAt(tokenIndex + 1, neededArguments) < neededArguments) {
        errors.push({ code: 'missing-argument', command: token.name, message: 'command \\' + token.name + ' is missing an argument' })
      }
      if (token.name === 'left') leftCount += 1
      if (token.name === 'right') rightCount += 1
    }
    if (braces !== 0) errors.push({ code: 'unbalanced-braces', message: 'the formula has an unmatched brace' })
    if (leftCount !== rightCount) {
      errors.push({ code: 'unbalanced-left-right', message: '\\left and \\right are unbalanced' })
    }
    // Environment names are read structurally here: only the supported ones are accepted.
    const environmentPattern = /\\(begin|end)\{([^{}]*)\}/g
    const starts = []
    let match
    while ((match = environmentPattern.exec(source))) {
      if (match[1] === 'begin') {
        if (environment) {
          errors.push({ code: 'nested-environment', message: 'nested environments are not supported' })
        }
        if (!LATEX_ENVIRONMENTS.includes(match[2].trim())) {
          errors.push({ code: 'unsupported-environment', message: 'unsupported environment "' + match[2].trim() + '"' })
        }
        environment = match[2].trim()
        starts.push(environment)
      } else {
        if (!environment || environment !== match[2].trim()) {
          errors.push({ code: 'mismatched-environment', message: '\\end does not match the open \\begin' })
        }
        environment = null
      }
    }
    if (starts.length && environment) errors.push({ code: 'missing-end', message: 'the environment is missing \\end' })
    return { ok: errors.length === 0, errors }
  }

  return {
    LIMITS,
    BLOCK_TYPES,
    COORD_SPACES,
    toBox,
    mapPageBoxToSelection,
    parseLayoutPayload,
    normalizeLayoutResponse,
    parseMarkdownBlocks,
    composeMarkdown,
    figureFileName,
    normalizeFormulaSource,
    linearizeLatex,
    validateLatex
  }
})
