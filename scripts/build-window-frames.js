'use strict'

const { copyFileSync, mkdirSync, renameSync, rmSync } = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const source = path.resolve(__dirname, '../native/window-frames')
const target = path.join(source, 'target')
const output = path.join(source, 'bin')
const executable = path.join(output, 'HighlighterWindowFrames.exe')
const temporary = path.join(output, `HighlighterWindowFrames-${process.pid}.tmp.exe`)

execFileSync('cargo', [
  'build', '--locked', '--release', '--manifest-path', path.join(source, 'Cargo.toml'), '--target-dir', target
], { stdio: 'inherit', windowsHide: true })
mkdirSync(output, { recursive: true })
try {
  copyFileSync(path.join(target, 'release', 'highlighter-window-frames.exe'), temporary)
  renameSync(temporary, executable)
} finally {
  rmSync(temporary, { force: true })
}
