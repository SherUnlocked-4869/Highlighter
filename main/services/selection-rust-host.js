'use strict'

// Node-side bridge for the native selection sidecar (native/selection-host, Rust).
//
// The sidecar replaces the utility-process hook host and owns both the global selection
// hook and the native toolbar. Its wire protocol (native/selection-host/src/protocol.rs)
// keeps the legacy vocabulary so SelectionHookService can drive either host unchanged:
// one JSON object per line over the child's stdin/stdout, camelCase fields, diagnostics
// on stderr. The host object below is a drop-in for the one produced by
// SelectionHookService.createUtilityProcessHostFactory(): exited / postMessage /
// onMessage / onExit / kill, plus nativeToolbar and pid for callers that need to know
// the toolbar is painted by this process.
//
// There is no MessagePort here, so this module owns the framing. A malformed or oversized
// line is dropped and logged; it can never throw into the main process.

const fs = require('node:fs')
const path = require('node:path')

const EXECUTABLE_NAME = 'HighlighterSelectionHost.exe'
const HOST_RELATIVE_DIRECTORY = path.join('native', 'selection-host')
const ROOT_DIRECTORY = path.resolve(__dirname, '..', '..')
// One JSON object per line. A larger frame is not a legitimate protocol message, so it is
// dropped before JSON.parse() to keep both the buffer and the parse cost bounded.
const DEFAULT_MAX_LINE_BYTES = 1024 * 1024
// stderr and malformed-frame diagnostics are untrusted text; bound what reaches the log.
const MAX_LOG_TEXT_CHARS = 512
const MAX_LOGGED_FRAME_CHARS = 200

function errorMessage(error) {
  return error?.message || String(error)
}

function capText(value, limit) {
  const text = String(value)
  return text.length > limit ? `${text.slice(0, limit)}...` : text
}

function executableExists(executablePath) {
  try {
    return fs.existsSync(executablePath)
  } catch {
    return false
  }
}

// Dev checkouts build into native/selection-host/bin (gitignored); packaged builds put the
// executable into process.resourcesPath/native/selection-host through extraResources. An
// explicit HIGHLIGHTER_SELECTION_HOST wins, for probes that need a debug build.
function resolveSelectionHostExecutable({ rootDirectory, resourcesPath, isPackaged = false, env = process.env } = {}) {
  const override = typeof env?.HIGHLIGHTER_SELECTION_HOST === 'string' ? env.HIGHLIGHTER_SELECTION_HOST.trim() : ''
  let executablePath
  if (override) {
    executablePath = path.resolve(override)
  } else {
    const resources = resourcesPath ? path.resolve(resourcesPath) : (process.resourcesPath ? path.resolve(process.resourcesPath) : null)
    const root = rootDirectory ? path.resolve(rootDirectory) : ROOT_DIRECTORY
    executablePath = isPackaged && resources
      ? path.join(resources, HOST_RELATIVE_DIRECTORY, EXECUTABLE_NAME)
      : path.join(root, HOST_RELATIVE_DIRECTORY, 'bin', EXECUTABLE_NAME)
  }
  return { path: executablePath, available: executableExists(executablePath) }
}

// Splits a text stream into lines without unbounded buffering. `onLine` receives every
// complete line (the newline is stripped; a CRLF's `\r` is left for the caller). A line
// whose UTF-8 size exceeds `limitBytes` is reported once through `onOversized`, the rest
// of it is discarded, and parsing resumes at the next newline. Partial lines are kept
// between chunks so a JSON frame split across writes still reassembles.
function createLineReader({ limitBytes, onLine, onOversized }) {
  let buffer = ''
  let droppingOversized = false

  return function push(chunk) {
    buffer += typeof chunk === 'string' ? chunk : String(chunk)
    if (droppingOversized) {
      const newline = buffer.indexOf('\n')
      if (newline < 0) {
        buffer = ''
        return
      }
      buffer = buffer.slice(newline + 1)
      droppingOversized = false
    }
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (Buffer.byteLength(line, 'utf8') > limitBytes) onOversized()
      else onLine(line)
      newline = buffer.indexOf('\n')
    }
    if (buffer.length > limitBytes) {
      // A partial line already over budget can never become a valid frame (UTF-8 is at
      // least one byte per code unit), so drop it instead of growing the buffer forever.
      buffer = ''
      droppingOversized = true
      onOversized()
    }
  }
}

function createSelectionRustHost({
  executablePath,
  spawn,
  log = () => {},
  now = Date.now,
  env = process.env,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES
} = {}) {
  const logFn = typeof log === 'function' ? log : () => {}
  const clock = typeof now === 'function' ? now : Date.now
  const injectedSpawn = typeof spawn === 'function' ? spawn : null
  const lineLimit = Number.isFinite(maxLineBytes) && maxLineBytes > 0 ? Math.floor(maxLineBytes) : DEFAULT_MAX_LINE_BYTES
  // Callers normally pass the resolved path; the fallback keeps a bare dev checkout
  // working (or honours HIGHLIGHTER_SELECTION_HOST) when no resolver was wired in.
  const executable = typeof executablePath === 'string' && executablePath
    ? executablePath
    : resolveSelectionHostExecutable({ env }).path

  // Logging is diagnostic only: a throwing logger must never break frame parsing.
  function report(...args) {
    try {
      logFn(...args)
    } catch {}
  }

  return function createHost() {
    if (!executable || !executableExists(executable)) {
      throw new Error(`Selection host executable missing: ${executable || '(empty path)'}`)
    }
    // Required lazily so a test that injects spawn never loads node:child_process.
    const spawnChild = injectedSpawn || require('node:child_process').spawn
    let child
    try {
      child = spawnChild(executable, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      report('Selection host spawn failed:', errorMessage(error))
      throw error
    }
    if (!child || typeof child !== 'object') throw new Error('Selection host spawn did not return a child process')

    const startedAt = clock()
    const messageListeners = new Set()
    const exitListeners = new Set()
    let resolveExited
    const exited = new Promise((resolve) => { resolveExited = resolve })
    const exitInfo = { code: null, signal: null }
    let exitSettled = false
    let killRequested = false
    let transportFailureLogged = false

    // SelectionHookService may post once more after it killed the host (dispose sends
    // stop, kill, then dispose), so a failed transport write is expected noise, not an
    // error. One debug-level line per host is enough.
    function reportTransportClosed(detail, type) {
      if (transportFailureLogged) return
      transportFailureLogged = true
      report('Selection host transport closed (debug):', detail, {
        type: typeof type === 'string' ? type : null,
        elapsedMs: Math.max(0, clock() - startedAt)
      })
    }

    function notifyExit(listener) {
      try {
        listener(exitInfo)
      } catch (error) {
        report('Selection host exit listener failed:', errorMessage(error))
      }
    }

    // Exactly once: a spawn 'error' and a later 'exit' (or a duplicate exit event) must not
    // resolve the promise or run exit listeners twice.
    function settleExit(code, signal) {
      if (exitSettled) return
      exitSettled = true
      exitInfo.code = Number.isInteger(code) ? code : null
      exitInfo.signal = typeof signal === 'string' ? signal : null
      for (const listener of [...exitListeners]) notifyExit(listener)
      exitListeners.clear()
      resolveExited(exitInfo)
    }

    function dispatchFrame(rawLine) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      if (!line.trim()) return
      let message
      try {
        message = JSON.parse(line)
      } catch (error) {
        report('Selection host frame dropped (invalid JSON):', capText(line, MAX_LOGGED_FRAME_CHARS), errorMessage(error))
        return
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        report('Selection host frame dropped (not an object):', capText(line, MAX_LOGGED_FRAME_CHARS))
        return
      }
      for (const listener of [...messageListeners]) {
        try {
          listener(message)
        } catch (error) {
          report('Selection host message listener failed:', errorMessage(error))
        }
      }
    }

    if (child.stdout && typeof child.stdout.on === 'function') {
      if (typeof child.stdout.setEncoding === 'function') child.stdout.setEncoding('utf8')
      const pushStdout = createLineReader({
        limitBytes: lineLimit,
        onLine: dispatchFrame,
        onOversized: () => report('Selection host frame dropped (oversized):', { limitBytes: lineLimit })
      })
      child.stdout.on('data', pushStdout)
      child.stdout.on('error', (error) => report('Selection host stdout error:', errorMessage(error)))
    }

    if (child.stderr && typeof child.stderr.on === 'function') {
      if (typeof child.stderr.setEncoding === 'function') child.stderr.setEncoding('utf8')
      const pushStderr = createLineReader({
        limitBytes: lineLimit,
        onLine: (line) => {
          const text = line.trim()
          if (text) report('Selection host stderr:', capText(text, MAX_LOG_TEXT_CHARS))
        },
        onOversized: () => report('Selection host stderr dropped (oversized):', { limitBytes: lineLimit })
      })
      child.stderr.on('data', pushStderr)
      child.stderr.on('error', (error) => report('Selection host stderr error:', errorMessage(error)))
    }

    if (child.stdin && typeof child.stdin.on === 'function') {
      child.stdin.on('error', (error) => {
        // A dead child turns the next write into an asynchronous EPIPE; the host's exit
        // event is the real signal, so this path is diagnostic only and must not throw.
        if (!exitSettled && (error?.code === 'EPIPE' || error?.code === 'ERR_STREAM_DESTROYED')) {
          reportTransportClosed(error.code, 'stdin')
          return
        }
        report('Selection host stdin error:', errorMessage(error))
      })
    }

    if (typeof child.once === 'function') {
      child.once('error', (error) => {
        // spawn() reports ENOENT/EACCES asynchronously and no exit event follows.
        report('Selection host process error:', errorMessage(error))
        settleExit(null, null)
      })
      child.once('exit', (code, signal) => settleExit(code, signal))
    }

    function postMessage(message) {
      if (exitSettled || killRequested) {
        reportTransportClosed('write after close', message?.type)
        return false
      }
      let line
      try {
        line = JSON.stringify(message)
      } catch (error) {
        report('Selection host frame not serialisable:', errorMessage(error))
        return false
      }
      if (typeof line !== 'string') {
        report('Selection host frame not serialisable:', String(message))
        return false
      }
      try {
        const input = child.stdin
        if (!input || input.destroyed === true || input.writableEnded === true) {
          reportTransportClosed('stdin unavailable', message?.type)
          return false
        }
        input.write(`${line}\n`)
        return true
      } catch (error) {
        reportTransportClosed(errorMessage(error), message?.type)
        return false
      }
    }

    function onMessage(listener) {
      if (typeof listener !== 'function') throw new TypeError('Selection host onMessage requires a listener')
      messageListeners.add(listener)
      return () => { messageListeners.delete(listener) }
    }

    function onExit(listener) {
      if (typeof listener !== 'function') throw new TypeError('Selection host onExit requires a listener')
      if (exitSettled) {
        notifyExit(listener)
        return () => {}
      }
      exitListeners.add(listener)
      return () => { exitListeners.delete(listener) }
    }

    // Idempotent and safe after an exit: SelectionHookService.kill() is called on every
    // teardown path, sometimes more than once, and must never leave the child running.
    function kill() {
      if (killRequested) return
      killRequested = true
      const input = child.stdin
      if (input && typeof input.end === 'function') {
        try { input.end() } catch {}
      }
      if (exitSettled) return
      try {
        if (typeof child.kill === 'function') child.kill()
      } catch (error) {
        report('Selection host kill failed:', errorMessage(error))
      }
    }

    return {
      nativeToolbar: true,
      pid: Number.isInteger(child.pid) && child.pid > 0 ? child.pid : null,
      exited,
      postMessage,
      onMessage,
      onExit,
      kill
    }
  }
}

module.exports = {
  DEFAULT_MAX_LINE_BYTES,
  MAX_LOG_TEXT_CHARS,
  createSelectionRustHost,
  resolveSelectionHostExecutable
}
