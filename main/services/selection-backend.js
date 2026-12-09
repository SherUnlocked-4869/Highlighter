'use strict'

// Chooses which host serves the selection hook: the native Rust sidecar
// (native/selection-host) or the legacy C++ addon in an Electron utility process.
//
// The native host deliberately covers only the configurations it implements:
//   * the toolbar hook and presentation;
//   * UIA/MSAA text acquisition;
//   * no clipboard history leases and no clipboard copy fallback.
// The clipboard lease protocol (HLC1) and the copy-fallback transaction are the
// two intricate, safety-critical parts of the legacy addon; until they are
// ported, a user who enables clipboard history or the copy fallback keeps the
// proven host. Everything else gets the native hot path.
//
// `HIGHLIGHTER_SELECTION_BACKEND=legacy` forces the old host (useful for
// bisecting a regression); `=rust` still requires the executable to exist.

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
  clipboardNeedsSelectionHook = false,
  rootDirectory,
  resourcesPath = process.resourcesPath,
  isPackaged = false,
  env = process.env
} = {}) {
  if (env?.HIGHLIGHTER_SELECTION_BACKEND === 'legacy') {
    return { backend: BACKEND_LEGACY, reason: 'forced-legacy', executablePath: null }
  }
  const toolbarConfig = settings?.selectionToolbar || {}
  // Clipboard history authenticates its native lease against the C++ host; the
  // Rust host does not implement HLC1 yet, so that configuration stays legacy.
  if (clipboardNeedsSelectionHook === true) {
    return { backend: BACKEND_LEGACY, reason: 'clipboard-leases', executablePath: null }
  }
  // The copy fallback injects Ctrl+C and restores the user's clipboard through a
  // guarded transaction; the Rust host intentionally does not implement it.
  if (toolbarConfig.clipboardFallback === true) {
    return { backend: BACKEND_LEGACY, reason: 'clipboard-fallback', executablePath: null }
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
