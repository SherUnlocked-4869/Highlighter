'use strict'

// Native AI transport shim for the selection host (native/selection-host, Rust).
//
// The openai SDK still owns everything semantic — provider base URLs, request
// bodies, headers, retries, SSE parsing, error types — but it lets us replace the
// network stack with a custom `fetch`. This module implements that fetch on top
// of the Rust host's WinHTTP session, which is process-wide and therefore keeps
// connections/TLS sessions alive across toolbar rounds instead of relying on the
// SDK's four-second free-socket window.
//
// Wire protocol (native/selection-host/src/protocol.rs):
//   main -> host  { type:'ai-request', requestId, url, method, headers, body }
//                 { type:'ai-cancel', requestId }
//   host -> main  { type:'ai-headers', requestId, status, contentType? }
//                 { type:'ai-chunk', requestId, data }   // hex-encoded bytes
//                 { type:'ai-done', requestId }
//                 { type:'ai-error', requestId, message }
//
// Chunks are hex so a multi-byte UTF-8 character split between two reads is not
// corrupted; a streaming TextDecoder reassembles the body.

const MAX_REQUEST_ID = Number.MAX_SAFE_INTEGER
const DEFAULT_CONTENT_TYPE = 'application/json'

function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0) return null
  const bytes = new Uint8Array(hex.length / 2)
  for (let index = 0; index < bytes.length; index += 1) {
    const value = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16)
    if (!Number.isInteger(value)) return null
    bytes[index] = value
  }
  return bytes
}

function abortError() {
  if (typeof DOMException === 'function') return new DOMException('The operation was aborted', 'AbortError')
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

function headerName(name) {
  return String(name || '').toLowerCase()
}

function normalizeBody(body) {
  if (body === undefined || body === null) return ''
  if (typeof body === 'string') return body
  if (body instanceof Uint8Array) return Buffer.from(body).toString('utf8')
  if (typeof body === 'object' && typeof body.toString === 'function' && body.constructor?.name === 'ArrayBuffer') {
    return Buffer.from(body).toString('utf8')
  }
  // The SDK only ever sends JSON strings; anything else is almost certainly a
  // caller mistake, so send it as a string rather than dropping it silently.
  return String(body)
}

async function requestParts(input, init) {
  if (input && typeof input === 'object' && typeof input.url === 'string' && typeof input.headers === 'object') {
    // A Request instance from the SDK.
    return {
      url: input.url,
      method: input.method || 'GET',
      headers: input.headers,
      body: typeof input.text === 'function' ? await input.text() : '',
      signal: init?.signal || input.signal || null
    }
  }
  return {
    url: typeof input === 'string' ? input : String(input),
    method: init?.method || 'GET',
    headers: init?.headers || {},
    body: normalizeBody(init?.body),
    signal: init?.signal || null
  }
}

function headersToPairs(headers) {
  const pairs = []
  try {
    if (headers instanceof Headers || (headers && typeof headers.forEach === 'function')) {
      headers.forEach((value, name) => pairs.push([String(name), String(value)]))
      return pairs
    }
    if (Array.isArray(headers)) {
      for (const entry of headers) {
        if (!Array.isArray(entry) || entry.length < 2) continue
        pairs.push([String(entry[0]), String(entry[1])])
      }
      return pairs
    }
    if (headers && typeof headers === 'object') {
      for (const [name, value] of Object.entries(headers)) pairs.push([String(name), String(value)])
    }
  } catch {}
  return pairs
}

/**
 * @param {{ send: (message: object) => boolean, log?: Function, now?: Function }} deps
 * @returns {{ fetch: Function, handleFrame: Function, dispose: Function, pendingCount: Function }}
 */
function createNativeAiFetch({ send, log = () => {}, now = () => Date.now() } = {}) {
  if (typeof send !== 'function') throw new TypeError('createNativeAiFetch requires a send function')
  const pending = new Map()
  let nextId = 0
  let disposed = false

  function report(...args) {
    try {
      log(...args)
    } catch {}
  }

  function settleAbort(entry) {
    if (entry.settled) return
    entry.settled = true
    pending.delete(entry.id)
    if (entry.controller) {
      try { entry.controller.error(abortError()) } catch {}
    } else {
      try { entry.reject(abortError()) } catch {}
    }
  }

  function handleFrame(message) {
    if (!message || typeof message !== 'object') return false
    const id = Number(message.requestId)
    const entry = Number.isSafeInteger(id) ? pending.get(id) : undefined
    switch (message.type) {
      case 'ai-headers': {
        if (!entry || entry.resolved) return false
        const status = Number.isInteger(message.status) && message.status > 0 ? message.status : 502
        const headers = new Headers({ 'content-type': typeof message.contentType === 'string' && message.contentType ? message.contentType : DEFAULT_CONTENT_TYPE })
        const body = new ReadableStream({
          start(controller) { entry.controller = controller },
          cancel() { try { send({ type: 'ai-cancel', requestId: id }) } catch {} }
        })
        entry.resolved = true
        entry.response = new Response(body, { status, headers })
        try { entry.resolve(entry.response) } catch (error) { report('AI transport resolve failed:', error?.message || error) }
        return true
      }
      case 'ai-chunk': {
        if (!entry || !entry.controller || entry.settled) return false
        const bytes = hexToBytes(message.data)
        if (!bytes) {
          report('AI transport dropped a malformed chunk')
          return false
        }
        try { entry.controller.enqueue(bytes) } catch (error) {
          report('AI transport chunk enqueue failed:', error?.message || error)
        }
        return true
      }
      case 'ai-done': {
        if (!entry) return false
        entry.settled = true
        pending.delete(id)
        if (entry.controller) {
          try { entry.controller.close() } catch {}
        }
        // A response whose stream closed without any enqueued bytes is still a
        // valid response; nothing else to do.
        if (!entry.resolved) {
          entry.resolved = true
          try {
            entry.resolve(new Response(new Uint8Array(0), { status: 200, headers: { 'content-type': DEFAULT_CONTENT_TYPE } }))
          } catch {}
        }
        return true
      }
      case 'ai-error': {
        if (!entry || entry.settled) return false
        entry.settled = true
        pending.delete(id)
        const error = new Error(typeof message.message === 'string' ? message.message : 'AI transport failed')
        error.code = 'AI_TRANSPORT_ERROR'
        if (entry.controller) {
          try { entry.controller.error(error) } catch {}
        } else {
          try { entry.reject(error) } catch {}
        }
        return true
      }
      default:
        return false
    }
  }

  async function nativeFetch(input, init) {
    if (disposed) throw new Error('AI transport is disposed')
    let parts
    try {
      parts = await requestParts(input, init)
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error))
    }
    // dispose() may have run while the Request was being normalised.
    if (disposed) throw new Error('AI transport is disposed')
    nextId = nextId >= MAX_REQUEST_ID ? 1 : nextId + 1
    const id = nextId
    return new Promise((resolve, reject) => {
      if (disposed) {
        reject(new Error('AI transport is disposed'))
        return
      }
      const entry = {
        id,
        resolve,
        reject,
        controller: null,
        resolved: false,
        settled: false,
        startedAt: now(),
        signal: parts.signal,
        onAbort: null
      }
      pending.set(id, entry)
      if (parts.signal) {
        if (parts.signal.aborted) {
          settleAbort(entry)
          return
        }
        entry.onAbort = () => {
          try { send({ type: 'ai-cancel', requestId: id }) } catch {}
          settleAbort(entry)
        }
        try { parts.signal.addEventListener('abort', entry.onAbort, { once: true }) } catch {}
      }
      let accepted = false
      try {
        accepted = send({
          type: 'ai-request',
          requestId: id,
          url: parts.url,
          method: parts.method,
          headers: headersToPairs(parts.headers),
          body: parts.body
        }) !== false
      } catch (error) {
        report('AI transport send failed:', error?.message || error)
        accepted = false
      }
      if (!accepted) {
        entry.settled = true
        pending.delete(id)
        reject(new Error('AI transport is unavailable'))
      }
    })
  }

  function dispose(reason = 'disposed') {
    if (disposed) return
    disposed = true
    for (const entry of [...pending.values()]) {
      entry.settled = true
      if (entry.controller) {
        try { entry.controller.error(new Error(`AI transport ${reason}`)) } catch {}
      } else {
        try { entry.reject(new Error(`AI transport ${reason}`)) } catch {}
      }
    }
    pending.clear()
  }

  return {
    fetch: nativeFetch,
    handleFrame,
    dispose,
    pendingCount: () => pending.size
  }
}

module.exports = {
  createNativeAiFetch,
  hexToBytes
}

