'use strict'

// Local RPC bridge between the Electron main process and the Rust/egui GUI.
//
// The Electron process stays the only writer of the Highlighter data root. The
// native window never opens config.json, history.json, usage.db or
// clipboard.sqlite3 for writing: every mutating action is a JSON-RPC call here,
// where the existing services (settings, history, usage, clipboard, update, ...)
// perform it exactly as they do for the WebView renderer.
//
// Security model:
//   * HTTP server bound to 127.0.0.1 only, ephemeral port;
//   * 32 random bytes as a bearer token, generated once per process;
//   * a locator file in the Electron userData directory advertises url + token,
//     and the host also passes `--bridge <path>` to the GUI it spawns;
//   * request bodies are bounded and the method table is explicit (no eval,
//     no path arguments from the page).
//
// The protocol is deliberately small so the Rust side can implement it with
// std::net and serde_json, keeping the single-exe build free of an HTTP client
// dependency.

const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')

const PROTOCOL_VERSION = 1
const MAX_BODY_BYTES = 2 * 1024 * 1024
const MAX_EVENTS = 256
const LOCATOR_FILE = 'gui-bridge.json'

function tokenMatches(expected, provided) {
  if (typeof provided !== 'string' || provided.length !== expected.length) return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(provided, 'utf8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function writeLocator(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${process.pid}.tmp`
  fs.writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  fs.renameSync(temporary, filePath)
}

function removeLocator(filePath, expectedToken) {
  try {
    const text = fs.readFileSync(filePath, 'utf8')
    const current = JSON.parse(text)
    // Do not delete a locator a newer Electron process has already replaced.
    if (current && current.token && current.token !== expectedToken) return
    fs.rmSync(filePath, { force: true })
  } catch (_error) {
    // Missing or unreadable locator: nothing to clean up.
  }
}

function defaultLocatorDirectory(app) {
  try {
    if (app && typeof app.getPath === 'function') return app.getPath('userData')
  } catch (_error) {
    // app.getPath('userData') can throw before the ready event on some builds.
  }
  const appData = process.env.APPDATA
  return appData ? path.join(appData, 'Highlighter') : process.cwd()
}

function sendJson(response, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    connection: 'close',
    ...extraHeaders
  })
  response.end(body)
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { code: 'BRIDGE_BODY_TOO_LARGE' }))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

function parseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch (_error) {
    return { ok: false, value: null }
  }
}

function createGuiBridge({
  app = null,
  commandRouter,
  log = () => {},
  locatorDirectory = null,
  host = '127.0.0.1',
  port = 0,
  token: injectedToken = null
} = {}) {
  if (!commandRouter || typeof commandRouter.invoke !== 'function') {
    throw new TypeError('GUI bridge requires a command router')
  }

  const token = injectedToken || crypto.randomBytes(32).toString('hex')
  const directory = locatorDirectory || defaultLocatorDirectory(app)
  const locatorPath = path.join(directory, LOCATOR_FILE)
  const events = []
  let nextEventSeq = 1
  let server = null
  let boundPort = 0
  let stopped = false
  let startedAt = null

  function pushEvent(type, payload) {
    const event = {
      seq: nextEventSeq,
      type: String(type || 'event').slice(0, 80),
      payload: payload === undefined ? null : payload,
      at: new Date().toISOString()
    }
    nextEventSeq += 1
    events.push(event)
    if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS)
    return event
  }

  function authorized(request) {
    const header = request.headers.authorization || ''
    const match = /^Bearer\s+(.+)$/i.exec(header)
    return Boolean(match && tokenMatches(token, match[1].trim()))
  }

  async function handleRpc(request, response) {
    if (!authorized(request)) {
      sendJson(response, 401, { ok: false, error: { code: 'BRIDGE_UNAUTHORIZED', message: 'invalid bridge token' } })
      return
    }
    if (request.method !== 'POST') {
      sendJson(response, 405, { ok: false, error: { code: 'BRIDGE_METHOD_NOT_ALLOWED', message: 'POST only' } })
      return
    }
    let text
    try {
      text = await readBody(request)
    } catch (error) {
      sendJson(response, 413, { ok: false, error: { code: error.code || 'BRIDGE_BODY_ERROR', message: error.message || 'body error' } })
      return
    }
    const parsed = parseJson(text)
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
      sendJson(response, 400, { ok: false, error: { code: 'BRIDGE_INVALID_JSON', message: 'body must be a JSON object' } })
      return
    }
    const message = parsed.value
    if (typeof message.method !== 'string' || !message.method || message.method.length > 120) {
      sendJson(response, 400, { ok: false, error: { code: 'BRIDGE_INVALID_METHOD', message: 'method is required' } })
      return
    }
    const params = message.params && typeof message.params === 'object' && !Array.isArray(message.params)
      ? message.params
      : {}
    const id = typeof message.id === 'string' && message.id.length <= 80 ? message.id : null
    try {
      const result = await commandRouter.invoke(message.method, params)
      sendJson(response, 200, { ok: true, id, result: result === undefined ? null : result })
    } catch (error) {
      const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code)
        ? error.code
        : 'BRIDGE_COMMAND_FAILED'
      log(`gui bridge: ${message.method} failed: ${error?.message || String(error)}`)
      sendJson(response, 200, {
        ok: false,
        id,
        error: { code, message: String(error?.message || error || 'command failed').slice(0, 2000) }
      })
    }
  }

  function handleRequest(request, response) {
    const url = new URL(request.url || '/', `http://${request.headers.host || host}`)
    if (url.pathname === '/health') {
      if (!authorized(request)) {
        sendJson(response, 401, { ok: false, error: { code: 'BRIDGE_UNAUTHORIZED' } })
        return
      }
      sendJson(response, 200, { ok: true, protocol: PROTOCOL_VERSION, pid: process.pid, startedAt })
      return
    }
    if (url.pathname === '/events') {
      if (!authorized(request)) {
        sendJson(response, 401, { ok: false, error: { code: 'BRIDGE_UNAUTHORIZED' } })
        return
      }
      const after = Math.max(0, Math.trunc(Number(url.searchParams.get('after')) || 0))
      const pending = events.filter((event) => event.seq > after)
      sendJson(response, 200, {
        ok: true,
        events: pending.slice(0, 80),
        latest: nextEventSeq - 1
      })
      return
    }
    if (url.pathname === '/rpc') {
      void handleRpc(request, response)
      return
    }
    sendJson(response, 404, { ok: false, error: { code: 'BRIDGE_NOT_FOUND' } })
  }

  let readyPromise = null
  function start() {
    if (readyPromise) return readyPromise
    readyPromise = new Promise((resolve, reject) => {
      server = http.createServer((request, response) => {
        try {
          handleRequest(request, response)
        } catch (error) {
          log('gui bridge: request handler failed:', error?.message || String(error))
          sendJson(response, 500, { ok: false, error: { code: 'BRIDGE_INTERNAL' } })
        }
      })
      server.on('error', (error) => {
        log('gui bridge: server error:', error?.message || String(error))
        reject(error)
      })
      server.listen(port, host, () => {
      const address = server.address()
      boundPort = typeof address === 'object' && address ? address.port : port
      startedAt = new Date().toISOString()
      const url = `http://${host}:${boundPort}`
      try {
        writeLocator(locatorPath, {
          protocol: PROTOCOL_VERSION,
          url,
          token,
          pid: process.pid,
          appVersion: (() => {
            try { return app?.getVersion?.() || '' } catch { return '' }
          })(),
          startedAt
        })
      } catch (error) {
        log('gui bridge: locator write failed:', error?.message || String(error))
      }
      log(`gui bridge: listening on ${url} (locator ${locatorPath})`)
      resolve({ url, port: boundPort })
      })
    })
    return readyPromise
  }

  return {
    locatorPath,
    eventsPath: '/events',
    get url() { return server ? `http://${host}:${boundPort}` : '' },
    get port() { return boundPort },
    get running() { return Boolean(server) && !stopped },
    start,
    broadcast: pushEvent,
    stop() {
      if (stopped) return
      stopped = true
      removeLocator(locatorPath, token)
      if (server) {
        try { server.close() } catch (_error) {}
        server = null
      }
    }
  }
}

module.exports = {
  LOCATOR_FILE,
  MAX_BODY_BYTES,
  MAX_EVENTS,
  PROTOCOL_VERSION,
  createGuiBridge,
  // Exported for tests and the GUI host's locator parsing.
  defaultLocatorDirectory,
  tokenMatches
}
