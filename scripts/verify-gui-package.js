'use strict'

// Release check for the native GUI host inside the packaged Electron app.
//
// The installer can be built without the GUI executable if a prebuild step is
// skipped or an older artifact is reused; `electron-builder` does not fail on a
// missing single-file extraResource. This script makes that a hard release gate.
//
// Usage:
//   node scripts/verify-gui-package.js
//   node scripts/verify-gui-package.js --require-signature
//
// The default check is hash parity between native/gui/bin and the packaged
// copy, plus the bridge modules inside app.asar. --require-signature additionally
// fails when Authenticode reports NotSigned (release hosts with a certificate).

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const root = path.join(__dirname, '..')
const source = path.join(root, 'native', 'gui', 'bin', 'HighlighterGui.exe')
const packagedRoot = path.join(root, 'dist', 'win-unpacked')
const packaged = path.join(packagedRoot, 'resources', 'native', 'gui', 'HighlighterGui.exe')
const asar = path.join(packagedRoot, 'resources', 'app.asar')
const requireSignature = process.argv.includes('--require-signature')

function fail(message) {
  console.error(`verify-gui-package: ${message}`)
  process.exitCode = 1
}

function hash(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function checkFile(file, label) {
  if (!fs.existsSync(file)) {
    fail(`${label} is missing: ${file}`)
    return false
  }
  const stat = fs.statSync(file)
  if (stat.size < 4 * 1024 * 1024) {
    fail(`${label} is unexpectedly small (${stat.size} bytes): ${file}`)
    return false
  }
  return true
}

function checkSigning() {
  const literal = packaged.replace(/'/g, "''")
  const script = `$s = Get-AuthenticodeSignature -LiteralPath '${literal}'; Write-Output $s.Status`
  const result = spawnSync('pwsh', ['-NoProfile', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true
  })
  if (result.status !== 0) {
    fail(`could not read Authenticode status: ${result.stderr || result.status}`)
    return
  }
  const status = String(result.stdout || '').trim()
  if (requireSignature && status !== 'Valid') {
    fail(`HighlighterGui.exe signature is ${status || 'unknown'}; --require-signature needs Valid`)
  } else {
    console.log(`verify-gui-package: signature ${status || 'unknown'}`)
  }
}

function main() {
  if (!checkFile(source, 'native GUI binary')) return
  if (!checkFile(packaged, 'packaged GUI binary')) return
  const sourceHash = hash(source)
  const packagedHash = hash(packaged)
  if (sourceHash !== packagedHash) {
    fail(`packaged GUI hash differs from native/gui/bin (${packagedHash} != ${sourceHash})`)
  }
  if (!fs.existsSync(asar)) {
    fail(`app.asar is missing: ${asar}`)
  } else {
    const buffer = fs.readFileSync(asar)
    for (const name of ['gui-bridge.js', 'gui-commands.js', 'gui-host.js']) {
      if (!buffer.includes(Buffer.from(name, 'utf8'))) fail(`app.asar does not carry ${name}`)
    }
  }
  if (process.platform === 'win32') checkSigning()
  if (process.exitCode) return
  console.log('verify-gui-package: ok')
}

main()
