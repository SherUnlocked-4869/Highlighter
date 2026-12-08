'use strict'

// Builds the Rust screen-capture helper (native/capture-helper) and copies the release binary to
// native/capture-helper/bin/HighlighterCaptureHelper.exe, the path both main.js (through
// dependencies) and scripts/probe-electron-runtime.js resolve. Mirrors scripts/build-window-frames.js.
//
// Usage: node scripts/build-capture-helper.js

const { copyFileSync, mkdirSync, renameSync, rmSync } = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const source = path.resolve(__dirname, '../native/capture-helper')
const target = path.join(source, 'target')
const output = path.join(source, 'bin')
const executable = path.join(output, 'HighlighterCaptureHelper.exe')
const temporary = path.join(output, `HighlighterCaptureHelper-${process.pid}.tmp.exe`)

execFileSync('cargo', [
  'build', '--locked', '--release', '--manifest-path', path.join(source, 'Cargo.toml'), '--target-dir', target
], { stdio: 'inherit', windowsHide: true })
mkdirSync(output, { recursive: true })
try {
  copyFileSync(path.join(target, 'release', 'highlighter-capture-helper.exe'), temporary)
  renameSync(temporary, executable)
} finally {
  rmSync(temporary, { force: true })
}
