'use strict'

// Builds the Rust selection host (native/selection-host) and copies the release
// binary to native/selection-host/bin/HighlighterSelectionHost.exe, the path both
// main/services/selection-rust-host.js and scripts/probe-*.js resolve. Mirrors
// scripts/build-capture-helper.js.
//
// Usage: node scripts/build-selection-host.js [--debug]
//   --debug  cargo build without --release (faster loop; bin/ gets the debug exe)

const { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const source = path.resolve(__dirname, '../native/selection-host')
const target = path.join(source, 'target')
const output = path.join(source, 'bin')
const executable = path.join(output, 'HighlighterSelectionHost.exe')
const temporary = path.join(output, `HighlighterSelectionHost-${process.pid}.tmp.exe`)
const debug = process.argv.includes('--debug')

// Icons are generated from toolbar/icons/*.svg and committed; warn instead of
// failing so a checkout without sharp can still build the host.
if (existsSync(path.join(__dirname, 'build-selection-icons.js'))) {
  try {
    execFileSync(process.execPath, [path.join(__dirname, 'build-selection-icons.js'), '--check'], { stdio: 'inherit' })
  } catch {
    process.stderr.write('warning: toolbar icon assets are stale; run node scripts/build-selection-icons.js\n')
  }
}

const args = ['build', '--locked', '--manifest-path', path.join(source, 'Cargo.toml'), '--target-dir', target]
if (!debug) args.splice(1, 0, '--release')
execFileSync('cargo', args, { stdio: 'inherit', windowsHide: true })

mkdirSync(output, { recursive: true })
try {
  copyFileSync(path.join(target, debug ? 'debug' : 'release', 'highlighter-selection-host.exe'), temporary)
  renameSync(temporary, executable)
  process.stdout.write(`built ${path.relative(path.resolve(__dirname, '..'), executable)}\n`)
} finally {
  rmSync(temporary, { force: true })
}
