const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const path = require('node:path')
const fs = require('node:fs')

const { createNativeAiFetch, hexToBytes } = require('../main/services/selection-ai-transport')
const { createSelectionRustHost, resolveSelectionHostExecutable } = require('../main/services/selection-rust-host')

const ROOT = path.join(__dirname, '..')
const HOST = resolveSelectionHostExecutable({ rootDirectory: ROOT })

function hex(text) {
  return Buffer.from(text, 'utf8').toString('hex')
}

function createRecordingSend() {
  const sent = []
  return {
    sent,
    send(message) {
      sent.push(message)
      return true
    }
  }
}

// nativeFetch normalises the Request asynchronously before it posts, so tests
// have to give that microtask a turn before inspecting what was sent.
function settle() {
  return new Promise((resolve) => setImmediate(resolve))
}

function frameFor(requestId) {
  return (type, payload = {}) => ({ type, requestId, ...payload })
}

test('the fetch shim forwards the request and streams decoded bytes as a Response', async () => {
  const recorder = createRecordingSend()
  const transport = createNativeAiFetch({ send: recorder.send })
  const pending = transport.fetch('https://api.example.com/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer x', 'content-type': 'application/json' },
    body: '{"stream":true}'
  })
  await settle()
  assert.equal(recorder.sent.length, 1)
  const request = recorder.sent[0]
  assert.equal(request.type, 'ai-request')
  assert.equal(request.url, 'https://api.example.com/v1/chat/completions')
  assert.equal(request.method, 'POST')
  assert.equal(request.body, '{"stream":true}')
  assert.deepEqual(request.headers, [['authorization', 'Bearer x'], ['content-type', 'application/json']])
  const requestId = request.requestId

  const response = await (async () => {
    transport.handleFrame(frameFor(requestId)('ai-headers', { status: 200, contentType: 'text/event-stream' }))
    return pending
  })()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/event-stream')

  transport.handleFrame(frameFor(requestId)('ai-chunk', { data: hex('data: {"delta":"你') }))
  transport.handleFrame(frameFor(requestId)('ai-chunk', { data: hex('好"}\n\n') }))
  transport.handleFrame(frameFor(requestId)('ai-done', {}))
  assert.equal(await response.text(), 'data: {"delta":"你好"}\n\n')
  assert.equal(transport.pendingCount(), 0)
})

test('a non-streaming error response keeps its status for the SDK error mapping', async () => {
  const recorder = createRecordingSend()
  const transport = createNativeAiFetch({ send: recorder.send })
  const pending = transport.fetch('https://api.example.com/v1/chat/completions', { method: 'POST', body: '{}' })
  await settle()
  const requestId = recorder.sent[0].requestId
  transport.handleFrame(frameFor(requestId)('ai-headers', { status: 401 }))
  transport.handleFrame(frameFor(requestId)('ai-chunk', { data: hex('{"error":{"message":"bad key"}}') }))
  transport.handleFrame(frameFor(requestId)('ai-done', {}))
  const response = await pending
  assert.equal(response.status, 401)
  assert.deepEqual(JSON.parse(await response.text()), { error: { message: 'bad key' } })
})

test('aborting before headers rejects with AbortError and cancels on the host', async () => {
  const recorder = createRecordingSend()
  const transport = createNativeAiFetch({ send: recorder.send })
  const controller = new AbortController()
  const pending = transport.fetch('https://api.example.com/v1/x', { method: 'POST', body: '{}', signal: controller.signal })
  await settle()
  const requestId = recorder.sent[0].requestId
  controller.abort()
  await assert.rejects(pending, (error) => error.name === 'AbortError')
  assert.ok(recorder.sent.some((message) => message.type === 'ai-cancel' && message.requestId === requestId))
  assert.equal(transport.pendingCount(), 0)
})

test('aborting an in-flight stream errors the body reader', async () => {
  const recorder = createRecordingSend()
  const transport = createNativeAiFetch({ send: recorder.send })
  const controller = new AbortController()
  const pending = transport.fetch('https://api.example.com/v1/x', { method: 'POST', body: '{}', signal: controller.signal })
  await settle()
  const requestId = recorder.sent[0].requestId
  transport.handleFrame(frameFor(requestId)('ai-headers', { status: 200 }))
  const response = await pending
  const reader = response.body.getReader()
  transport.handleFrame(frameFor(requestId)('ai-chunk', { data: hex('abc') }))
  const first = await reader.read()
  assert.equal(Buffer.from(first.value).toString('utf8'), 'abc')
  controller.abort()
  await assert.rejects(reader.read(), (error) => error.name === 'AbortError')
})

test('host-reported errors reject before headers and close the stream after them', async () => {
  const recorder = createRecordingSend()
  const transport = createNativeAiFetch({ send: recorder.send })
  const rejected = transport.fetch('https://api.example.com/v1/x', { method: 'POST', body: '{}' })
  await settle()
  transport.handleFrame(frameFor(recorder.sent[0].requestId)('ai-error', { message: 'connect failed' }))
  await assert.rejects(rejected, /connect failed/)

  const pending = transport.fetch('https://api.example.com/v1/y', { method: 'POST', body: '{}' })
  await settle()
  const requestId = recorder.sent[1].requestId
  transport.handleFrame(frameFor(requestId)('ai-headers', { status: 200 }))
  const response = await pending
  const reader = response.body.getReader()
  transport.handleFrame(frameFor(requestId)('ai-error', { message: 'stream broke' }))
  await assert.rejects(reader.read(), /stream broke/)
})

test('malformed chunks are dropped without breaking the stream', async () => {
  const recorder = createRecordingSend()
  const transport = createNativeAiFetch({ send: recorder.send })
  const pending = transport.fetch('https://api.example.com/v1/x', { method: 'POST', body: '{}' })
  await settle()
  const requestId = recorder.sent[0].requestId
  transport.handleFrame(frameFor(requestId)('ai-headers', { status: 200 }))
  const response = await pending
  transport.handleFrame(frameFor(requestId)('ai-chunk', { data: 'zz' }))
  transport.handleFrame(frameFor(requestId)('ai-chunk', { data: hex('ok') }))
  transport.handleFrame(frameFor(requestId)('ai-done', {}))
  assert.equal(await response.text(), 'ok')
})

test('dispose rejects everything still pending', async () => {
  const recorder = createRecordingSend()
  const transport = createNativeAiFetch({ send: recorder.send })
  const pending = transport.fetch('https://api.example.com/v1/x', { method: 'POST', body: '{}' })
  transport.dispose('test')
  await assert.rejects(pending, /AI transport/)
  assert.equal(transport.pendingCount(), 0)
})

test('a failing send rejects the fetch call instead of hanging', async () => {
  const transport = createNativeAiFetch({ send: () => false })
  await assert.rejects(transport.fetch('https://api.example.com/v1/x', { method: 'POST', body: '{}' }), /unavailable/)
})

test('hexToBytes round-trips multi-byte UTF-8', () => {
  const bytes = hexToBytes(hex('翻译'))
  assert.equal(Buffer.from(bytes).toString('utf8'), '翻译')
  assert.equal(hexToBytes('abc'), null)
  assert.equal(hexToBytes('zz'), null)
})

// ---------------------------------------------------------------------------
// Real-binary integration: a real openai SDK against a local SSE server, with
// the transport proxied through HighlighterSelectionHost.exe and WinHTTP.
// ---------------------------------------------------------------------------

function startSseServer() {
  const server = http.createServer((request, response) => {
    if (process.env.HIGHLIGHTER_AI_TEST_LOG) console.error('[server] request', request.method, request.url)
    request.on('connection', () => {})
    let body = ''
    request.on('data', (chunk) => { body += chunk })
    request.on('end', () => {
      const payload = body ? JSON.parse(body) : {}
      if (request.url.includes('/error')) {
        response.writeHead(401, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { message: 'invalid api key', type: 'authentication_error' } }))
        return
      }
      if (request.url.includes('/slow')) {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '部分' } }] })}\n\n`)
        const keepAlive = setInterval(() => response.write(': keep-alive\n\n'), 200)
        response.on('close', () => clearInterval(keepAlive))
        return
      }
      if (payload.stream === true) {
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        const deltas = ['你', '好', '，', '世', '界']
        let index = 0
        const timer = setInterval(() => {
          if (index < deltas.length) {
            response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: deltas[index] } }] })}\n\n`)
            index += 1
            return
          }
          response.write('data: [DONE]\n\n')
          clearInterval(timer)
          response.end()
        }, 10)
        response.on('close', () => clearInterval(timer))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: '非流式回复' }, finish_reason: 'stop' }] }))
    })
  })
  server.on('connection', () => { if (process.env.HIGHLIGHTER_AI_TEST_LOG) console.error('[server] connection') })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => { if (process.env.HIGHLIGHTER_AI_TEST_LOG) console.error('[server] listening'); resolve({ server, port: server.address().port }) }))
}

test('openai SDK streams through the native host (real binary + WinHTTP)', { skip: process.platform !== 'win32' || !HOST.available || process.env.HIGHLIGHTER_SKIP_AI_INTEGRATION === '1' }, async (t) => {
  const { server, port } = await startSseServer()
  const createHost = createSelectionRustHost({ executablePath: HOST.path, log: (...args) => { if (process.env.HIGHLIGHTER_AI_TEST_LOG) console.error('[host]', ...args) } })
  const host = createHost()
  const frames = []
  const waiters = new Set()
  host.onMessage((message) => {
    frames.push(message)
    if (process.env.HIGHLIGHTER_AI_TEST_LOG) console.error('[frame]', message.type, message.requestId, message.status ?? '', message.message ?? '', (message.data || '').slice(0, 24))
    for (const waiter of [...waiters]) waiter(message)
  })
  let exited = false
  host.onExit(() => { exited = true })
  t.after(() => {
    try { host.kill() } catch {}
    server.close()
  })

  function waitForFrame(predicate, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const existing = frames.find(predicate)
      if (existing) return resolve(existing)
      const timer = setTimeout(() => { waiters.delete(listener); reject(new Error('timeout waiting for host frame')) }, timeoutMs)
      const listener = (message) => {
        if (!predicate(message)) return
        clearTimeout(timer)
        waiters.delete(listener)
        resolve(message)
      }
      waiters.add(listener)
    })
  }

  const ready = await waitForFrame((message) => message.type === 'ready')
  assert.equal(ready.aiTransport, true, 'the host advertises the WinHTTP transport')

  const transport = createNativeAiFetch({
    send: (message) => {
      if (process.env.HIGHLIGHTER_AI_TEST_LOG) console.error('[send]', message.type, message.requestId, message.url)
      return host.postMessage(message)
    },
    log: (...args) => { if (process.env.HIGHLIGHTER_AI_TEST_LOG) console.error('[shim]', ...args) }
  })
  t.after(() => transport.dispose('test-cleanup'))
  host.onMessage((message) => transport.handleFrame(message))

  const { setNativeAiFetch } = require('../main/services/ai')
  setNativeAiFetch(transport.fetch)
  t.after(() => setNativeAiFetch(null))
  await new Promise((resolve) => setTimeout(resolve, 300))
  const OpenAI = require('openai')
  const client = new OpenAI({
    baseURL: `http://127.0.0.1:${port}/v1`,
    apiKey: 'test-key',
    maxRetries: 0,
    timeout: 15000,
    // Every byte of this client's traffic goes through the Rust host's WinHTTP
    // session; the SDK only builds the request and parses the SSE.
    fetch: transport.fetch
  })

  // Streaming round: the SDK builds the request and parses the SSE; every byte
  // crosses the Rust host's WinHTTP session.
  const stream = await client.chat.completions.create({
    model: 'test-model',
    messages: [{ role: 'user', content: 'hi' }],
    stream: true
  })
  let text = ''
  for await (const chunk of stream) {
    const delta = chunk?.choices?.[0]?.delta
    if (delta?.content) text += delta.content
  }
  assert.equal(text, '你好，世界')

  // Non-streaming round reuses the same WinHTTP session.
  const completion = await client.chat.completions.create({
    model: 'test-model',
    messages: [{ role: 'user', content: 'hi' }]
  })
  assert.equal(completion.choices[0].message.content, '非流式回复')
  assert.equal(exited, false)
})












test('SDK error mapping survives the native transport (401 -> AuthenticationError)', { skip: process.platform !== 'win32' || !HOST.available || process.env.HIGHLIGHTER_SKIP_AI_INTEGRATION === '1' }, async (t) => {
  const { server, port } = await startSseServer()
  const host = createSelectionRustHost({ executablePath: HOST.path, log: () => {} })()
  t.after(() => { try { host.kill() } catch {}; server.close() })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('host ready timeout')), 8000)
    const off = host.onMessage((message) => {
      if (message.type !== 'ready') return
      clearTimeout(timer); off(); resolve()
    })
  })
  const transport = createNativeAiFetch({ send: (message) => host.postMessage(message), log: () => {} })
  t.after(() => transport.dispose('test-cleanup'))
  host.onMessage((message) => transport.handleFrame(message))
  const OpenAI = require('openai')
  const client = new OpenAI({ baseURL: `http://127.0.0.1:${port}/error`, apiKey: 'bad', maxRetries: 0, timeout: 10000, fetch: transport.fetch })
  const error = await client.chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }).then(() => null, (caught) => caught)
  assert.ok(error, 'the call must fail')
  assert.equal(error.status, 401, 'status comes from the Response built out of the WinHTTP headers frame')
  assert.equal(error.constructor.name, 'AuthenticationError')
})
