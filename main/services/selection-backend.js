'use strict'

// Chooses which host serves the selection hook: the native Rust sidecar
// (native/selection-host) or the legacy C++ addon in an Electron utility process.
//
// The native host now serves every configuration:
//   * the toolbar hook and presentation;
//   * UIA/MSAA text acquisition;
//   * clipboard-history leases (HLC1) and the Ctrl+C copy fallback, both ported
//     from the legacy addon in the 2026-12-09 round.
// The legacy host remains only as an escape hatch:
//   * `HIGHLIGHTER_SELECTION_BACKEND=legacy` forces it (useful for bisecting a
//     regression);
//   * a checkout/packaged build without the sidecar executable falls back to it.

const { resolveSelectionHostExecutable } = require('./selection-rust-host')

const BACKEND_RUST = 'rust'
const BACKEND_LEGACY = 'legacy'

function resolveExecutable({ rootDirectory, env, resourcesPath, isPackaged }) {
  const candidates = []
  if (isPackaged && resourcesPath) {
    candidates.push(resolveSelectionHostExecutable({ rootDirectory, resourcesPath, isPackaged: true, env }))
  } else {
    candidates.push(resolveSelectionHostExecutable({ rootDirectory, env }))
    // A packaged build runs from app.asar; process.resourcesPath is the only
    // place the executable is shipped to, so probe it as a second candidate.
    if (resourcesPath) candidates.push(resolveSelectionHostExecutable({ rootDirectory, resourcesPath, isPackaged: true, env }))
  }
  return candidates.find((candidate) => candidate.available) || candidates[0]
}

/**
 * @returns {{ backend: 'rust'|'legacy', reason: string, executablePath: string|null }}
 *   `reason` is for diagnostics only; it never reaches a user-facing surface.
 */
function resolveSelectionBackend({
  settings,
  rootDirectory,
  resourcesPath = process.resourcesPath,
  isPackaged = false,
  env = process.env
} = {}) {
  if (env?.HIGHLIGHTER_SELECTION_BACKEND === 'legacy') {
    return { backend: BACKEND_LEGACY, reason: 'forced-legacy', executablePath: null }
  }
  const executable = resolveExecutable({ rootDirectory, env, resourcesPath, isPackaged })
  if (!executable || !executable.available) {
    return { backend: BACKEND_LEGACY, reason: 'host-missing', executablePath: executable ? executable.path : null }
  }
  return { backend: BACKEND_RUST, reason: 'native', executablePath: executable.path }
}

module.exports = {
  BACKEND_LEGACY,
  BACKEND_RUST,
  resolveSelectionBackend
}
