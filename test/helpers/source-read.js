'use strict'

// Source-contract assertions match production source text, so they must read the same bytes on
// every checkout. `.gitattributes` (`* text=auto eol=lf`) makes Git materialise LF everywhere, but
// a clone that materialised the tree before that rule existed still has CRLF files on disk, and a
// hand-edited worktree can too. Normalising here keeps those assertions about the SOURCE instead
// of about the clone's core.autocrlf setting.
//
// Rule of thumb: use this helper (not fs.readFileSync) whenever the assertion pattern spans a
// newline (`\n`, `\s*\n\s*`, `[^\n]`, a multi-line template). A pattern that only matches inside
// one line is unaffected by line endings and can keep the plain read.
//
// Historical failures this prevents: `record-control-bar.test.js` (2026-11-06) and
// `n03-focus-context-contract.test.js` (2026-11-28, red on every CI run until 2026-12-07) both
// matched multi-line source with `\n` and broke on the hosted Windows runner.

const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..', '..')

/** @param {string} target repository-relative path (absolute paths are accepted as-is). */
function readSource(target) {
  const absolute = path.isAbsolute(target) ? target : path.join(ROOT, target)
  return fs.readFileSync(absolute, 'utf8').replace(/\r\n/g, '\n')
}

module.exports = { ROOT, readSource }
