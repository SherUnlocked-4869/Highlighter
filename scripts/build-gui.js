'use strict'

// Builds the native Rust GUI (native/gui) and copies the release binary to
// native/gui/bin/HighlighterGui.exe, mirroring scripts/build-capture-helper.js.
// The copy is staged under a pid-suffixed name and renamed into place so a
// running GUI is never left pointing at a half-written executable.
//
// Usage: node scripts/build-gui.js

const { copyFileSync, mkdirSync, renameSync, rmSync } = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const source = path.resolve(__dirname, '../native/gui')
const target = path.join(source, 'target')
const output = path.join(source, 'bin')
const executable = path.join(output, 'HighlighterGui.exe')
const temporary = path.join(output, `HighlighterGui-${process.pid}.tmp.exe`)
const manifest = path.join(source, 'Cargo.toml')

function main() {
  console.log(`[build:gui] cargo build --locked --release --manifest-path ${path.relative(process.cwd(), manifest)}`)
  execFileSync('cargo', [
    'build', '--locked', '--release', '--manifest-path', manifest, '--target-dir', target
  ], { stdio: 'inherit', windowsHide: true })

  mkdirSync(output, { recursive: true })
  try {
    copyFileSync(path.join(target, 'release', 'highlighter-gui.exe'), temporary)
    renameSync(temporary, executable)
  } finally {
    rmSync(temporary, { force: true })
  }
  console.log(`[build:gui] wrote ${path.relative(process.cwd(), executable)}`)
}

try {
  main()
} catch (error) {
  const status = error && typeof error.status === 'number' ? ` (exit ${error.status})` : ''
  const message = error instanceof Error ? error.message : String(error)
  console.error(`[build:gui] build failed${status}: ${message}`)
  process.exitCode = 1
}
