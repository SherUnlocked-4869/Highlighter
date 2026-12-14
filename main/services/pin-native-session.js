'use strict'

// Shared state for native pin windows (`HighlighterGui.exe --window pin`).
//
// The pin domain owns each pin: bounds, opacity, click-through, rotation and the
// tray/workspace bookkeeping stay in the main process. The native window only
// draws the picture and reports what the user did through `pin.action`. Main ->
// window commands are queued here and drained by the window's `pin.poll` call,
// the same pull model `action.poll` uses for the native result window: each pin
// window is its own process, so no shared event stream subscription is needed.
function createPinNativeSession() {
  const entries = new Map()

  function register(pinId, handlers = {}) {
    const id = String(pinId || '')
    if (!id || entries.has(id)) return false
    entries.set(id, { handlers, commands: [], sequence: 0 })
    return true
  }

  function unregister(pinId) {
    return entries.delete(String(pinId || ''))
  }

  function has(pinId) {
    return entries.has(String(pinId || ''))
  }

  // Append one main -> window command. Returns false when the pin has gone
  // (the window may race its own close, exactly like every other aux window).
  function enqueue(pinId, command) {
    const entry = entries.get(String(pinId || ''))
    if (!entry || !command || typeof command !== 'object') return false
    // A live-window frame is a whole PNG (base64) in the command: a newer frame
    // supersedes any older queued one, so keep only the newest queued `image`
    // command instead of retaining up to 512 of them. The live session publishes
    // one frame at a time (it waits for the `frame-shown` ack), so the frame
    // dropped here has already been delivered and applied.
    if (command.type === 'image') {
      entry.commands = entry.commands.filter((item) => item.type !== 'image')
    }
    entry.sequence += 1
    entry.commands.push({ ...command, seq: entry.sequence })
    if (entry.commands.length > 512) entry.commands.splice(0, entry.commands.length - 512)
    return true
  }

  function poll(pinId, since = 0) {
    const entry = entries.get(String(pinId || ''))
    if (!entry) return { cursor: 0, commands: [], closed: true }
    const requested = Number(since)
    const cursor = Number.isFinite(requested) ? Math.max(0, Math.trunc(requested)) : 0
    return {
      cursor: entry.sequence,
      commands: entry.commands.filter((command) => command.seq > cursor),
      closed: false
    }
  }

  async function act(pinId, action, params = {}) {
    const entry = entries.get(String(pinId || ''))
    if (!entry || typeof entry.handlers.act !== 'function') return null
    return entry.handlers.act(String(action || ''), params && typeof params === 'object' ? params : {})
  }

  // The window process exited without asking first (Alt+F4, crash, host kill).
  // The domain treats that as a close so the tray list and pin count stay right.
  function handleExit(pinId) {
    const entry = entries.get(String(pinId || ''))
    if (!entry || typeof entry.handlers.exited !== 'function') return false
    try {
      entry.handlers.exited()
    } catch (_error) {
      return false
    }
    return true
  }

  function list() {
    return [...entries.keys()]
  }

  return { register, unregister, has, enqueue, poll, act, handleExit, list }
}

let shared = null

function getPinNativeSession() {
  if (!shared) shared = createPinNativeSession()
  return shared
}

module.exports = { createPinNativeSession, getPinNativeSession }
