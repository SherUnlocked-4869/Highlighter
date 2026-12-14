'use strict'

// electron-builder signs the app executable and most extraResources, but a
// single-file extraResource (`native/gui/HighlighterGui.exe`) is not in its
// signing scan. This afterPack hook closes that gap:
//
//   * no certificate configured -> leave the file unsigned and log why;
//   * WINDOWS_CERTIFICATE_FILE (pfx path) or CSC_LINK (path) configured ->
//     sign the native host with the same signtool pipeline electron-builder
//     uses for the rest of the native sidecars.
//
// The hook deliberately does not swallow a signing failure: a release build
// with a configured certificate must fail rather than ship an unsigned GUI.

const fs = require('node:fs')
const path = require('node:path')

function resolveCertificate() {
  const explicit = process.env.WINDOWS_CERTIFICATE_FILE
  if (explicit && fs.existsSync(explicit)) return explicit
  const link = process.env.CSC_LINK
  // CSC_LINK may be a base64 blob; @electron/windows-sign needs a file path.
  if (link && fs.existsSync(link)) return link
  return null
}

module.exports = async function signNativeGui(context) {
  if (!context || context.electronPlatformName !== 'win32') return
  const target = path.join(
    context.appOutDir,
    'resources',
    'native',
    'gui',
    'HighlighterGui.exe'
  )
  if (!fs.existsSync(target)) {
    throw new Error(`sign-gui: missing native GUI executable at ${target}`)
  }
  const certificateFile = resolveCertificate()
  if (!certificateFile) {
    console.log('[sign-gui] no certificate configured; HighlighterGui.exe stays unsigned')
    return
  }
  const { sign } = require('@electron/windows-sign')
  const certificatePassword =
    process.env.WINDOWS_CERTIFICATE_PASSWORD || process.env.CSC_KEY_PASSWORD || undefined
  await sign({
    files: [target],
    certificateFile,
    certificatePassword,
    timestampServer: process.env.WINDOWS_TIMESTAMP_SERVER || 'http://timestamp.digicert.com'
  })
  console.log('[sign-gui] signed HighlighterGui.exe')
}
