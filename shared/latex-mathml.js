'use strict'

// Minimal LaTeX -> MathML renderer for the document-recognition formula preview.
//
// Plan contract: docs/plans/2026-11-29-screenshot-and-pin-feature-implementation-plan.md
// §3.8 - a whitelist-driven subset (\frac, \sqrt with optional index, sub/superscripts,
// \int/\sum/\prod, \left...\right, common symbol commands, matrix/pmatrix/bmatrix).
//
// Two properties matter more than coverage:
//   * the output is safe. No user-provided attribute ever reaches the markup, every text
//     run is XML-escaped, and commands that can carry markup (\href, \class, \style,
//     \htmlClass, \htmlStyle, \includegraphics, ...) are rejected instead of sanitized;
//   * an unsupported command is an error, not a silent drop. The caller keeps the LaTeX
//     source on screen next to the message, so a formula is never silently misrendered.
//
// UMD because recognition.html loads it as a classic script while node:test requires it.
;(function exposeLatexMathml(root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  else if (root) root.latexMathml = api
})(typeof globalThis === 'object' ? globalThis : (typeof window !== 'undefined' ? window : null), () => {
  const LIMITS = Object.freeze({ maxLength: 4000, maxDepth: 32, maxNodes: 4000 })
  const MATHML_NAMESPACE = 'http://www.w3.org/1998/Math/MathML'

  // Operators and Greek letters rendered as <mo>/<mi>. A symbol command is data, never
  // markup: the table maps a command name to one fixed text run.
  const SYMBOL_COMMANDS = Object.freeze({
    pm: { text: '±', kind: 'mo' },
    mp: { text: '∓', kind: 'mo' },
    times: { text: '×', kind: 'mo' },
    div: { text: '÷', kind: 'mo' },
    cdot: { text: '·', kind: 'mo' },
    ast: { text: '∗', kind: 'mo' },
    star: { text: '⋆', kind: 'mo' },
    circ: { text: '∘', kind: 'mo' },
    bullet: { text: '∙', kind: 'mo' },
    oplus: { text: '⊕', kind: 'mo' },
    ominus: { text: '⊖', kind: 'mo' },
    otimes: { text: '⊗', kind: 'mo' },
    leq: { text: '≤', kind: 'mo' },
    le: { text: '≤', kind: 'mo' },
    geq: { text: '≥', kind: 'mo' },
    ge: { text: '≥', kind: 'mo' },
    neq: { text: '≠', kind: 'mo' },
    ne: { text: '≠', kind: 'mo' },
    approx: { text: '≈', kind: 'mo' },
    equiv: { text: '≡', kind: 'mo' },
    cong: { text: '≅', kind: 'mo' },
    sim: { text: '∼', kind: 'mo' },
    simeq: { text: '≃', kind: 'mo' },
    propto: { text: '∝', kind: 'mo' },
    ll: { text: '≪', kind: 'mo' },
    gg: { text: '≫', kind: 'mo' },
    infty: { text: '∞', kind: 'mo' },
    partial: { text: '∂', kind: 'mo' },
    nabla: { text: '∇', kind: 'mo' },
    forall: { text: '∀', kind: 'mo' },
    exists: { text: '∃', kind: 'mo' },
    neg: { text: '¬', kind: 'mo' },
    emptyset: { text: '∅', kind: 'mo' },
    varnothing: { text: '∅', kind: 'mo' },
    in: { text: '∈', kind: 'mo' },
    notin: { text: '∉', kind: 'mo' },
    ni: { text: '∋', kind: 'mo' },
    subset: { text: '⊂', kind: 'mo' },
    subseteq: { text: '⊆', kind: 'mo' },
    supset: { text: '⊃', kind: 'mo' },
    supseteq: { text: '⊇', kind: 'mo' },
    cup: { text: '∪', kind: 'mo' },
    cap: { text: '∩', kind: 'mo' },
    setminus: { text: '∖', kind: 'mo' },
    to: { text: '→', kind: 'mo' },
    rightarrow: { text: '→', kind: 'mo' },
    leftarrow: { text: '←', kind: 'mo' },
    leftrightarrow: { text: '↔', kind: 'mo' },
    Rightarrow: { text: '⇒', kind: 'mo' },
    Leftarrow: { text: '⇐' , kind: 'mo' },
    Leftrightarrow: { text: '⇔', kind: 'mo' },
    mapsto: { text: '↦', kind: 'mo' },
    uparrow: { text: '↑', kind: 'mo' },
    downarrow: { text: '↓', kind: 'mo' },
    ldots: { text: '…', kind: 'mo' },
    cdots: { text: '⋯', kind: 'mo' },
    vdots: { text: '⋮', kind: 'mo' },
    ddots: { text: '⋱', kind: 'mo' },
    dots: { text: '…', kind: 'mo' },
    degree: { text: '°', kind: 'mo' },
    angle: { text: '∠', kind: 'mo' },
    triangle: { text: '△', kind: 'mo' },
    perp: { text: '⊥', kind: 'mo' },
    parallel: { text: '∥', kind: 'mo' },
    sum: { text: '∑', kind: 'mo' },
    prod: { text: '∏', kind: 'mo' },
    coprod: { text: '∐', kind: 'mo' },
    int: { text: '∫', kind: 'mo' },
    iint: { text: '∬', kind: 'mo' },
    iiint: { text: '∭', kind: 'mo' },
    oint: { text: '∮', kind: 'mo' },
    therefore: { text: '∴', kind: 'mo' },
    because: { text: '∵', kind: 'mo' },
    prime: { text: '′', kind: 'mo' },
    lvert: { text: '|', kind: 'mo' },
    rvert: { text: '|', kind: 'mo' },
    vert: { text: '|', kind: 'mo' },
    lVert: { text: '‖', kind: 'mo' },
    rVert: { text: '‖', kind: 'mo' },
    Vert: { text: '‖', kind: 'mo' },
    langle: { text: '⟨', kind: 'mo' },
    rangle: { text: '⟩', kind: 'mo' },
    lfloor: { text: '⌊', kind: 'mo' },
    rfloor: { text: '⌋', kind: 'mo' },
    lceil: { text: '⌈', kind: 'mo' },
    rceil: { text: '⌉', kind: 'mo' },
    mid: { text: '|', kind: 'mo' },
    alpha: { text: 'α', kind: 'mi' },
    beta: { text: 'β', kind: 'mi' },
    gamma: { text: 'γ', kind: 'mi' },
    delta: { text: 'δ', kind: 'mi' },
    epsilon: { text: 'ε', kind: 'mi' },
    varepsilon: { text: 'ε', kind: 'mi' },
    zeta: { text: 'ζ', kind: 'mi' },
    eta: { text: 'η', kind: 'mi' },
    theta: { text: 'θ', kind: 'mi' },
    vartheta: { text: 'ϑ', kind: 'mi' },
    iota: { text: 'ι', kind: 'mi' },
    kappa: { text: 'κ', kind: 'mi' },
    lambda: { text: 'λ', kind: 'mi' },
    mu: { text: 'μ', kind: 'mi' },
    nu: { text: 'ν', kind: 'mi' },
    xi: { text: 'ξ', kind: 'mi' },
    pi: { text: 'π', kind: 'mi' },
    rho: { text: 'ρ', kind: 'mi' },
    sigma: { text: 'σ', kind: 'mi' },
    tau: { text: 'τ', kind: 'mi' },
    upsilon: { text: 'υ', kind: 'mi' },
    phi: { text: 'φ', kind: 'mi' },
    varphi: { text: 'φ', kind: 'mi' },
    chi: { text: 'χ', kind: 'mi' },
    psi: { text: 'ψ', kind: 'mi' },
    omega: { text: 'ω', kind: 'mi' },
    Gamma: { text: 'Γ', kind: 'mi' },
    Delta: { text: 'Δ', kind: 'mi' },
    Theta: { text: 'Θ', kind: 'mi' },
    Lambda: { text: 'Λ', kind: 'mi' },
    Xi: { text: 'Ξ', kind: 'mi' },
    Pi: { text: 'Π', kind: 'mi' },
    Sigma: { text: 'Σ', kind: 'mi' },
    Upsilon: { text: 'Υ', kind: 'mi' },
    Phi: { text: 'Φ', kind: 'mi' },
    Psi: { text: 'Ψ', kind: 'mi' },
    Omega: { text: 'Ω', kind: 'mi' },
    '{': { text: '{', kind: 'mo' },
    '}': { text: '}', kind: 'mo' },
    '|': { text: '‖', kind: 'mo' },
    '%': { text: '%', kind: 'mo' },
    '&': { text: '&', kind: 'mo' },
    '#': { text: '#', kind: 'mo' },
    '$': { text: '$', kind: 'mo' },
    '_': { text: '_', kind: 'mo' }
  })

  const FUNCTION_COMMANDS = Object.freeze([
    'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan',
    'sinh', 'cosh', 'tanh', 'log', 'ln', 'lg', 'exp', 'lim', 'max', 'min',
    'sup', 'inf', 'det', 'gcd', 'mod', 'bmod'
  ])

  // Delimiters accepted after \left / \right. The escaped-brace commands are listed
  // because LaTeX spells a literal brace in a delimiter as \{ / \}.
  const DELIMITERS = Object.freeze({
    '(': '(', ')': ')', '[': '[', ']': ']', '|': '|', '.': '', '<': '⟨', '>': '⟩',
    '{': '{', '}': '}', 'lvert': '|', 'rvert': '|', 'vert': '|',
    'lVert': '‖', 'rVert': '‖', 'Vert': '‖',
    'langle': '⟨', 'rangle': '⟩', 'lfloor': '⌊', 'rfloor': '⌋',
    'lceil': '⌈', 'rceil': '⌉'
  })

  const VARIANTS = Object.freeze({
    mathrm: 'normal',
    mathbf: 'bold',
    mathit: 'italic',
    mathsf: 'sans-serif',
    mathtt: 'monospace',
    mathcal: 'script',
    mathbb: 'double-struck',
    operatorname: 'normal'
  })

  const ACCENTS = Object.freeze({
    hat: { tag: 'mover', text: '^' },
    bar: { tag: 'mover', text: '¯' },
    vec: { tag: 'mover', text: '→' },
    dot: { tag: 'mover', text: '˙' },
    ddot: { tag: 'mover', text: '¨' },
    tilde: { tag: 'mover', text: '~' },
    overline: { tag: 'mover', text: '‾' },
    underline: { tag: 'munder', text: '_' }
  })

  const SPACES = Object.freeze({
    ',': '0.167em',
    ':': '0.222em',
    ';': '0.278em',
    '!': '0',
    ' ': '0.25em',
    quad: '1em',
    qquad: '2em',
    enspace: '0.5em',
    thinspace: '0.167em'
  })

  const ENVIRONMENTS = Object.freeze(['matrix', 'pmatrix', 'bmatrix'])

  // Commands that could carry a URL, an attribute, a style or external content. They are
  // rejected outright: sanitizing them would still leave a parser the preview must trust.
  const FORBIDDEN_COMMANDS = Object.freeze([
    'href', 'url', 'class', 'style', 'id', 'cssId', 'htmlClass', 'htmlStyle', 'htmlId',
    'includegraphics', 'script', 'tag', 'label', 'ref', 'color', 'textcolor', 'colorbox',
    'fcolorbox', 'def', 'newcommand', 'renewcommand', 'input', 'include', 'verb',
    'phantom', 'hspace', 'vspace', 'rule', 'raisebox', 'smash', 'begin{verbatim}'
  ])

  const SUPPORTED_COMMANDS = Object.freeze([
    ...Object.keys(SYMBOL_COMMANDS),
    ...FUNCTION_COMMANDS,
    'frac', 'dfrac', 'tfrac', 'sqrt', 'left', 'right', 'begin', 'end',
    'text', 'textrm', 'mbox', 'textbf', 'textsf', 'texttt',
    ...Object.keys(VARIANTS),
    ...Object.keys(ACCENTS),
    ...Object.keys(SPACES),
    'displaystyle', 'textstyle', 'limits', 'nolimits'
  ])

  const DISPLAY_MAX = 1

  function syntaxError(code, index, message) {
    const error = new Error(message || code)
    error.code = code
    error.index = Number.isInteger(index) ? index : undefined
    return error
  }

  function escapeXml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;')
  }

  function isAsciiLetter(char) {
    return !!char && /[A-Za-z]/.test(char)
  }

  const OPERATOR_CHARS = '+-=*/()[]|,.:;!<>?~'

  function isAllowedOperator(char) {
    return OPERATOR_CHARS.includes(char)
  }

  function isUnicodePassthrough(char) {
    return !!char && /[\u00a0-\uffff]/.test(char) && !/[\u2028\u2029]/.test(char)
  }

  // Token kinds: open, close, open-bracket, close-bracket, sup, sub, amp, space,
  // number, ident, operator, command. Whitespace is kept as a token because \text{...}
  // must preserve it; math-space commands are handled separately.
  function tokenize(source) {
    const tokens = []
    let index = 0
    while (index < source.length) {
      const char = source[index]
      if (char === '\r' || char === '\n' || char === '\t' || char === ' ') {
        let space = ''
        while (index < source.length && /\s/.test(source[index])) {
          space += ' '
          index += 1
        }
        tokens.push({ kind: 'space', value: space })
        continue
      }
      if (char === '\\') {
        index += 1
        if (index >= source.length) throw syntaxError('trailing-backslash', index, 'the formula ends with a backslash')
        if (isAsciiLetter(source[index])) {
          let name = ''
          while (index < source.length && isAsciiLetter(source[index])) {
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
      if (char === '[') { tokens.push({ kind: 'open-bracket' }); index += 1; continue }
      if (char === ']') { tokens.push({ kind: 'close-bracket' }); index += 1; continue }
      if (char === '^') { tokens.push({ kind: 'sup' }); index += 1; continue }
      if (char === '_') { tokens.push({ kind: 'sub' }); index += 1; continue }
      if (char === '&') { tokens.push({ kind: 'amp' }); index += 1; continue }
      if (/[0-9]/.test(char)) {
        let value = ''
        while (index < source.length && /[0-9.]/.test(source[index])) {
          value += source[index]
          index += 1
        }
        tokens.push({ kind: 'number', value })
        continue
      }
      if (isAsciiLetter(char)) { tokens.push({ kind: 'ident', value: char }); index += 1; continue }
      if (isAllowedOperator(char)) { tokens.push({ kind: 'operator', value: char }); index += 1; continue }
      if (isUnicodePassthrough(char)) { tokens.push({ kind: 'operator', value: char }); index += 1; continue }
      throw syntaxError('unsupported-character', index, 'the formula contains an unsupported character')
    }
    return tokens
  }

  function peek(state) {
    return state.tokens[state.index]
  }

  function leafNode(token, index) {
    if (token.kind === 'number') return { tag: 'mn', text: token.value }
    if (token.kind === 'ident') return { tag: 'mi', text: token.value }
    if (token.kind === 'operator') return { tag: 'mo', text: token.value }
    throw syntaxError('unexpected-token', index, 'unexpected token')
  }

  function groupNode(nodes) {
    if (nodes.length === 0) return { tag: 'mrow', children: [] }
    if (nodes.length === 1) return nodes[0]
    return { tag: 'mrow', children: nodes }
  }

  function createParser(tokens) {
    return { tokens, index: 0, nodeCount: 0 }
  }

  function countNode(parser) {
    parser.nodeCount += 1
    if (parser.nodeCount > LIMITS.maxNodes) {
      throw syntaxError('too-many-nodes', parser.index, 'the formula is too complex')
    }
  }

  function skipSpaces(parser) {
    while (peek(parser) && peek(parser).kind === 'space') parser.index += 1
  }

  function parseNodes(parser, options = {}) {
    const depth = Number(options.depth) || 0
    if (depth > LIMITS.maxDepth) throw syntaxError('too-deep', parser.index, 'the formula nests too deeply')
    const stopKinds = options.stopKinds || null
    const stopCommands = options.stopCommands || null
    const nodes = []
    while (parser.index < parser.tokens.length) {
      const token = peek(parser)
      if (token.kind === 'space') { parser.index += 1; continue }
      if (stopKinds && stopKinds.has(token.kind)) break
      if (token.kind === 'command' && stopCommands && stopCommands.has(token.name)) break
      if (token.kind === 'close') throw syntaxError('unexpected-close', parser.index, 'unexpected "}"')
      if (token.kind === 'close-bracket') throw syntaxError('unexpected-close', parser.index, 'unexpected "]"')
      if (token.kind === 'amp') throw syntaxError('unexpected-alignment', parser.index, 'unexpected alignment separator')
      parser.index += 1
      let base = null
      if (token.kind === 'open') {
        base = parseGroup(parser, depth + 1)
      } else if (token.kind === 'command') {
        base = parseCommand(parser, token, depth)
        if (!base) {
          // Mode-only commands (\displaystyle, \limits, ...) emit no node. A script that
          // follows belongs to the previous base: \sum\limits_{i=1}^n.
          const trailing = readScripts(parser, depth)
          if (trailing && nodes.length) nodes[nodes.length - 1] = combineScripts(nodes[nodes.length - 1], trailing)
          continue
        }
      } else if (token.kind === 'sup' || token.kind === 'sub') {
        throw syntaxError('missing-base', parser.index, 'a script has no base')
      } else {
        base = leafNode(token, parser.index)
      }
      const scripts = collectScripts(parser, base, depth)
      nodes.push(scripts)
      countNode(parser)
    }
    return nodes
  }

  function readScripts(parser, depth) {
    let superscript = null
    let subscript = null
    while (peek(parser)) {
      const token = peek(parser)
      if (token.kind !== 'sup' && token.kind !== 'sub') break
      parser.index += 1
      // A script argument must not swallow the other script: \int_0^1 is msubsup, not
      // "0 raised to 1".
      const script = parseArgument(parser, depth + 1, 'missing-script', false)
      if (token.kind === 'sup') {
        if (superscript) throw syntaxError('duplicate-script', parser.index, 'the formula has two superscripts on one base')
        superscript = script
      } else {
        if (subscript) throw syntaxError('duplicate-script', parser.index, 'the formula has two subscripts on one base')
        subscript = script
      }
    }
    if (!superscript && !subscript) return null
    return { superscript, subscript }
  }

  function combineScripts(base, scripts) {
    if (!scripts) return base
    if (scripts.superscript && scripts.subscript) return { tag: 'msubsup', children: [base, scripts.subscript, scripts.superscript] }
    if (scripts.superscript) return { tag: 'msup', children: [base, scripts.superscript] }
    return { tag: 'msub', children: [base, scripts.subscript] }
  }

  function collectScripts(parser, base, depth) {
    if (!base) return base
    return combineScripts(base, readScripts(parser, depth))
  }

  function parseGroup(parser, depth) {
    const nodes = parseNodes(parser, { depth, stopKinds: new Set(['close']) })
    const closing = peek(parser)
    if (!closing || closing.kind !== 'close') throw syntaxError('missing-close', parser.index, 'a group is missing "}"')
    parser.index += 1
    return groupNode(nodes)
  }

  // Reads one command argument: {group} or a single token. Commands such as \frac accept
  // both spellings, which keeps hand-written LaTeX like \frac12 working.
  function parseArgument(parser, depth, errorCode = 'missing-argument', allowScripts = true) {
    skipSpaces(parser)
    const token = peek(parser)
    if (!token) throw syntaxError(errorCode, parser.index, 'a command argument is missing')
    if (token.kind === 'open') {
      parser.index += 1
      return parseGroup(parser, depth)
    }
    if (token.kind === 'command') {
      parser.index += 1
      const node = parseCommand(parser, token, depth)
      if (!node) throw syntaxError(errorCode, parser.index, 'a command argument is missing')
      const result = allowScripts ? collectScripts(parser, node, depth) : node
      countNode(parser)
      return result
    }
    if (token.kind === 'sup' || token.kind === 'sub' || token.kind === 'close' || token.kind === 'close-bracket' || token.kind === 'amp') {
      throw syntaxError(errorCode, parser.index, 'a command argument is missing')
    }
    parser.index += 1
    const node = leafNode(token, parser.index)
    const result = allowScripts ? collectScripts(parser, node, depth) : node
    countNode(parser)
    return result
  }

  function readRawTextArgument(parser, commandName) {
    skipSpaces(parser)
    const token = peek(parser)
    if (!token || token.kind !== 'open') {
      throw syntaxError('missing-argument', parser.index, '\\' + commandName + ' needs a {group} argument')
    }
    parser.index += 1
    let text = ''
    let depth = 1
    while (parser.index < parser.tokens.length) {
      const current = parser.tokens[parser.index]
      parser.index += 1
      if (current.kind === 'open') { depth += 1; text += '{'; continue }
      if (current.kind === 'close') {
        depth -= 1
        if (depth === 0) return text
        text += '}'
        continue
      }
      if (current.kind === 'space') { text += ' '; continue }
      if (current.kind === 'command') { text += '\\' + current.name; continue }
      if (current.kind === 'sup') { text += '^'; continue }
      if (current.kind === 'sub') { text += '_'; continue }
      if (current.kind === 'amp') { text += '&'; continue }
      if (current.kind === 'open-bracket') { text += '['; continue }
      if (current.kind === 'close-bracket') { text += ']'; continue }
      text += String(current.value == null ? '' : current.value)
    }
    throw syntaxError('missing-close', parser.index, 'the argument is missing "}"')
  }

  function parseDelimiter(parser, side) {
    skipSpaces(parser)
    const token = peek(parser)
    if (!token) throw syntaxError('missing-delimiter', parser.index, '\\' + side + ' has no delimiter')
    parser.index += 1
    if (token.kind === 'command') {
      if (Object.hasOwn(DELIMITERS, token.name)) return delimiterNode(DELIMITERS[token.name])
      throw syntaxError('unsupported-delimiter', parser.index, 'unsupported delimiter after \\' + side)
    }
    if (token.kind === 'operator') {
      if (Object.hasOwn(DELIMITERS, token.value)) return delimiterNode(DELIMITERS[token.value])
      throw syntaxError('unsupported-delimiter', parser.index, 'unsupported delimiter after \\' + side)
    }
    throw syntaxError('unsupported-delimiter', parser.index, 'unsupported delimiter after \\' + side)
  }

  function delimiterNode(text) {
    return { tag: 'mo', text }
  }

  function parseEnvironment(parser, environment, depth) {
    const rows = []
    let cells = []
    while (true) {
      const cellNodes = parseNodes(parser, {
        depth: depth + 1,
        stopKinds: new Set(['amp']),
        stopCommands: new Set(['\\', 'end'])
      })
      cells.push(cellNodes)
      const token = peek(parser)
      if (!token) throw syntaxError('missing-end', parser.index, 'the environment is missing \\end')
      if (token.kind === 'amp') { parser.index += 1; continue }
      if (token.kind === 'command' && token.name === 'end') {
        parser.index += 1
        const closing = readRawTextArgument(parser, 'end')
        if (closing.trim() !== environment) {
          throw syntaxError('mismatched-environment', parser.index, 'the environment name does not match \\begin')
        }
        rows.push(cells)
        break
      }
      // '\\' row separator.
      parser.index += 1
      rows.push(cells)
      cells = []
    }
    // A trailing row separator before \end produces one empty row; drop it.
    if (rows.length > 1) {
      const last = rows[rows.length - 1]
      if (last.length === 1 && last[0].length === 0) rows.pop()
    }
    const table = {
      tag: 'mtable',
      children: rows.map((row) => ({
        tag: 'mtr',
        children: row.map((cell) => ({ tag: 'mtd', children: cell }))
      }))
    }
    if (environment === 'pmatrix') return { tag: 'mrow', children: [delimiterNode('('), table, delimiterNode(')')] }
    if (environment === 'bmatrix') return { tag: 'mrow', children: [delimiterNode('['), table, delimiterNode(']')] }
    return table
  }

  function parseCommand(parser, token, depth) {
    const name = token.name
    if (FORBIDDEN_COMMANDS.includes(name)) {
      throw syntaxError('forbidden-command', parser.index - 1, 'command \\' + name + ' is not allowed in a formula preview')
    }
    if (Object.hasOwn(SYMBOL_COMMANDS, name)) {
      const symbol = SYMBOL_COMMANDS[name]
      return { tag: symbol.kind, text: symbol.text }
    }
    if (FUNCTION_COMMANDS.includes(name)) return { tag: 'mi', text: name }
    if (Object.hasOwn(SPACES, name)) {
      const width = SPACES[name]
      return width ? { tag: 'mspace', attrs: { width } } : null
    }
    if (Object.hasOwn(VARIANTS, name)) {
      const argument = parseArgument(parser, depth, 'missing-argument')
      return { tag: 'mstyle', attrs: { mathvariant: VARIANTS[name] }, children: [argument] }
    }
    if (Object.hasOwn(ACCENTS, name)) {
      const accent = ACCENTS[name]
      const argument = parseArgument(parser, depth, 'missing-argument')
      return { tag: accent.tag, children: [argument, { tag: 'mo', text: accent.text }] }
    }
    if (name === 'frac' || name === 'dfrac' || name === 'tfrac') {
      const numerator = parseArgument(parser, depth)
      const denominator = parseArgument(parser, depth)
      return { tag: 'mfrac', children: [numerator, denominator] }
    }
    if (name === 'sqrt') {
      skipSpaces(parser)
      let radicandIndex = null
      const next = peek(parser)
      if (next && next.kind === 'open-bracket') {
        parser.index += 1
        radicandIndex = groupNode(parseNodes(parser, { depth: depth + 1, stopKinds: new Set(['close-bracket']) }))
        const closing = peek(parser)
        if (!closing || closing.kind !== 'close-bracket') {
          throw syntaxError('missing-close-bracket', parser.index, 'the root index is missing "]"')
        }
        parser.index += 1
      }
      const radicand = parseArgument(parser, depth, 'missing-argument')
      if (radicandIndex) return { tag: 'mroot', children: [radicand, radicandIndex] }
      return { tag: 'msqrt', children: [radicand] }
    }
    if (name === 'left') {
      const opening = parseDelimiter(parser, 'left')
      const body = parseNodes(parser, { depth: depth + 1, stopCommands: new Set(['right']) })
      const closingToken = peek(parser)
      if (!closingToken || closingToken.kind !== 'command' || closingToken.name !== 'right') {
        throw syntaxError('unmatched-left', parser.index, '\\left has no matching \\right')
      }
      parser.index += 1
      const closing = parseDelimiter(parser, 'right')
      return { tag: 'mrow', children: [opening, ...body, closing] }
    }
    if (name === 'right') throw syntaxError('unmatched-right', parser.index, '\\right has no matching \\left')
    if (name === 'text' || name === 'textrm' || name === 'mbox' || name === 'textbf' || name === 'textsf' || name === 'texttt') {
      return { tag: 'mtext', text: readRawTextArgument(parser, name) }
    }
    if (name === 'begin') {
      const environment = readRawTextArgument(parser, 'begin').trim()
      if (!ENVIRONMENTS.includes(environment)) {
        throw syntaxError('unsupported-environment', parser.index, 'unsupported environment "' + environment + '"')
      }
      return parseEnvironment(parser, environment, depth)
    }
    if (name === 'end') throw syntaxError('unmatched-end', parser.index, '\\end has no matching \\begin')
    if (name === 'displaystyle' || name === 'textstyle' || name === 'limits' || name === 'nolimits') return null
    throw syntaxError('unsupported-command', parser.index - 1, 'command \\' + name + ' is not supported')
  }

  function renderNode(node) {
    if (!node || typeof node !== 'object') return ''
    const attributes = node.attrs
      ? Object.keys(node.attrs).map((name) => ' ' + name + '="' + escapeXml(node.attrs[name]) + '"').join('')
      : ''
    if (node.children && node.children.length) {
      return '<' + node.tag + attributes + '>' + node.children.map(renderNode).join('') + '</' + node.tag + '>'
    }
    if (typeof node.text === 'string') {
      return '<' + node.tag + attributes + '>' + escapeXml(node.text) + '</' + node.tag + '>'
    }
    return '<' + node.tag + attributes + '></' + node.tag + '>'
  }

  function normalizeDisplay(value) {
    if (value === true) return true
    return String(value || '').toLowerCase() === 'block'
  }

  /**
   * Render a small LaTeX subset to a MathML string.
   *
   * @param {string} latex
   * @param {{ display?: 'inline'|'block'|boolean }} [options]
   * @returns {{ ok: true, mathml: string, latex: string } |
   *           { ok: false, code: string, message: string, latex: string, index?: number }}
   */
  function renderMathML(latex, options = {}) {
    const source = String(latex == null ? '' : latex).trim()
    if (!source) {
      return { ok: false, code: 'empty', message: 'the formula is empty', latex: source }
    }
    if (source.length > LIMITS.maxLength) {
      return { ok: false, code: 'too-long', message: 'the formula is longer than ' + LIMITS.maxLength + ' characters', latex: source }
    }
    try {
      const parser = createParser(tokenize(source))
      const nodes = parseNodes(parser, { depth: 0 })
      if (parser.index < parser.tokens.length) {
        const token = parser.tokens[parser.index]
        if (token.kind === 'close') throw syntaxError('unexpected-close', parser.index, 'unexpected "}"')
        if (token.kind === 'close-bracket') throw syntaxError('unexpected-close', parser.index, 'unexpected "]"')
        if (token.kind === 'amp') throw syntaxError('unexpected-alignment', parser.index, 'unexpected alignment separator')
        throw syntaxError('unexpected-token', parser.index, 'unexpected token')
      }
      const body = groupNode(nodes)
      const display = normalizeDisplay(options.display)
      const attribute = display ? ' display="block"' : ''
      return {
        ok: true,
        mathml: '<math xmlns="' + MATHML_NAMESPACE + '"' + attribute + '>' + renderNode(body) + '</math>',
        latex: source
      }
    } catch (error) {
      if (!error || typeof error.code !== 'string') throw error
      return {
        ok: false,
        code: error.code,
        message: String(error.message || error.code),
        latex: source,
        ...(Number.isInteger(error.index) ? { index: error.index } : {})
      }
    }
  }

  function validateMathML(latex) {
    const result = renderMathML(latex)
    if (result.ok) return { ok: true, errors: [] }
    return { ok: false, errors: [{ code: result.code, message: result.message, ...(result.index == null ? {} : { index: result.index }) }] }
  }

  return {
    LIMITS,
    MATHML_NAMESPACE,
    SUPPORTED_COMMANDS,
    FORBIDDEN_COMMANDS,
    ENVIRONMENTS,
    escapeXml,
    renderMathML,
    validateMathML
  }
})
