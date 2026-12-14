'use strict'

// Event log for one native selection-action window. The native process polls
// `/action.poll`; the main process only appends here. Keeping the log in the
// main process means the Rust window never needs a streaming IPC connection and
// can resume after a dropped poll.
function createActionNativeSession() {
  const sessions = new Map()
  const closedIds = new Set()
  let nextStream = 1

  function ensure(streamId) {
    const id = String(streamId || '')
    if (!id) return null
    let session = sessions.get(id)
    if (!session) {
      session = { events: [], closed: false }
      sessions.set(id, session)
    }
    return session
  }

  function newStreamId() {
    return 'native-action-' + nextStream++
  }

  function push(streamId, channel, payload) {
    if (closedIds.has(String(streamId || ''))) return false
    const session = ensure(streamId)
    if (!session || session.closed) return false
    session.events.push({
      seq: session.events.length + 1,
      channel: String(channel || ''),
      payload: payload === undefined ? null : payload
    })
    // A single window cannot consume an unbounded transcript; keep the tail.
    if (session.events.length > 4000) session.events.splice(0, session.events.length - 4000)
    return true
  }

  function poll(streamId, since) {
    if (closedIds.has(String(streamId || ''))) {
      return { events: [], cursor: 0, closed: true }
    }
    const session = ensure(streamId)
    if (!session) return { events: [], cursor: 0, closed: true }
    const cursor = Math.max(0, Math.trunc(Number(since) || 0))
    const events = session.events.filter((event) => event.seq > cursor)
    return {
      events,
      cursor: session.events.length,
      closed: session.closed
    }
  }

  function close(streamId) {
    const id = String(streamId || '')
    if (!id) return false
    const session = sessions.get(id)
    if (!session) return false
    session.closed = true
    sessions.delete(id)
    closedIds.add(id)
    return true
  }

  function dispose() {
    sessions.clear()
    closedIds.clear()
  }

  return { newStreamId, push, poll, close, dispose }
}

module.exports = { createActionNativeSession }
