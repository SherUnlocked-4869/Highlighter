'use strict'

// Shared state for one native paragraph-review window. The rendering window
// polls `paragraph.state`; actions come back through `paragraph.action`. The
// service that owns the OCR session registers a handler per review id.
function createParagraphNativeSession() {
  const states = new Map()
  const handlers = new Map()
  let singleton = null

  function setState(reviewId, state) {
    const id = String(reviewId || '')
    if (!id) return false
    states.set(id, state)
    return true
  }

  function getState(reviewId) {
    return states.get(String(reviewId || '')) || null
  }

  function register(reviewId, handler) {
    const id = String(reviewId || '')
    if (!id || !handler) return false
    handlers.set(id, handler)
    return true
  }

  function unregister(reviewId) {
    const id = String(reviewId || '')
    handlers.delete(id)
    states.delete(id)
    return true
  }

  async function act(reviewId, action, id, value) {
    const handler = handlers.get(String(reviewId || ''))
    if (!handler || typeof handler.action !== 'function') return null
    return handler.action(action, id, value)
  }

  function close(reviewId) {
    const handler = handlers.get(String(reviewId || ''))
    if (handler && typeof handler.close === 'function') handler.close()
    return unregister(reviewId)
  }

  function getShared() {
    if (!singleton) singleton = createParagraphNativeSession()
    return singleton
  }

  return { setState, getState, register, unregister, act, close, getShared }
}

const shared = createParagraphNativeSession()

function getParagraphNativeSession() {
  return shared
}

module.exports = { createParagraphNativeSession, getParagraphNativeSession }
