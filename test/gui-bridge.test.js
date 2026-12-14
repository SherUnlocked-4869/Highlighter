'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')

const { createGuiBridge } = require('../main/services/gui-bridge')
const { createGuiHost, parseEnabledFlag, resolveGuiExecutable } = require('../main/services/gui-host')

const scratchRoot = path.join(__dirname, '..', '.tmp-gui-bridge-tests')

function scratch(name) {
  const directory = path.join(scratchRoot, `${name}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  fs.mkdirSync(directory, { recursive: true })
  return directory
}

function requestJson(url, { method = 'GET', token, body } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const headers = { connection: 'close' }
    if (token) headers.authorization = `Bearer ${token}`
    if (payload) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = String(payload.length)
    }
    const request = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method,
      headers
    }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: response.statusCode, json: text ? JSON.parse(text) : null, text })
      })
    })
    request.on('error', reject)
    if (payload) request.write(payload)
    request.end()
  })
}

test('bridge authenticates, routes commands and records events', async (t) => {
  const directory = scratch('bridge')
  const calls = []
  const router = {
    invoke: async (method, params) => {
      calls.push({ method, params })
      if (method === 'echo') return params
      throw Object.assign(new Error('nope'), { code: 'ECHO_FAILED' })
    }
  }
  const bridge = createGuiBridge({ commandRouter: router, locatorDirectory: directory, log: () => {} })
  t.after(() => bridge.stop())
  const { url } = await bridge.start()
  const locator = JSON.parse(fs.readFileSync(bridge.locatorPath, 'utf8'))
  assert.equal(locator.url, url)
  assert.equal(typeof locator.token, 'string')

  const unauthorized = await requestJson(`${url}/rpc`, { method: 'POST', body: { method: 'echo' } })
  assert.equal(unauthorized.status, 401)

  const ok = await requestJson(`${url}/rpc`, {
    method: 'POST',
    token: locator.token,
    body: { id: '1', method: 'echo', params: { value: 7 } }
  })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json.result, { value: 7 })
  assert.deepEqual(calls[0], { method: 'echo', params: { value: 7 } })

  const failed = await requestJson(`${url}/rpc`, {
    method: 'POST',
    token: locator.token,
    body: { method: 'explode', params: {} }
  })
  assert.equal(failed.json.ok, false)
  assert.equal(failed.json.error.code, 'ECHO_FAILED')

  const unknown = await requestJson(`${url}/rpc`, {
    method: 'POST',
    token: locator.token,
    body: { method: 'later', params: {} }
  })
  assert.equal(unknown.json.ok, false)

  bridge.broadcast('window.open', { route: 'usage' })
  bridge.broadcast('window.focus', {})
  const events = await requestJson(`${url}/events?after=0`, { token: locator.token })
  assert.equal(events.json.events.length, 2)
  assert.equal(events.json.events[0].type, 'window.open')
  assert.deepEqual(events.json.events[0].payload, { route: 'usage' })
  assert.equal(events.json.latest, 2)

  const afterOne = await requestJson(`${url}/events?after=1`, { token: locator.token })
  assert.equal(afterOne.json.events.length, 1)

  const health = await requestJson(`${url}/health`, { token: locator.token })
  assert.equal(health.json.ok, true)
})

test('stopping the bridge removes its locator and stops the server', async () => {
  const directory = scratch('stop')
  const bridge = createGuiBridge({
    commandRouter: { invoke: async () => null },
    locatorDirectory: directory,
    log: () => {}
  })
  const { url } = await bridge.start()
  assert.equal(fs.existsSync(bridge.locatorPath), true)
  bridge.stop()
  assert.equal(fs.existsSync(bridge.locatorPath), false)
  await assert.rejects(requestJson(`${url}/health`))
})

test('gui host flags and executable resolution are explicit', () => {
  assert.equal(parseEnabledFlag('1'), true)
  assert.equal(parseEnabledFlag('off'), false)
  assert.equal(parseEnabledFlag(''), null)
  const root = scratch('host')
  const fake = path.join(root, 'HighlighterGui.exe')
  fs.writeFileSync(fake, '')
  assert.equal(resolveGuiExecutable({ app: { isPackaged: false }, rootDirectory: root, env: { HIGHLIGHTER_GUI_EXE: fake } }), fake)
  assert.equal(resolveGuiExecutable({ app: { isPackaged: false }, rootDirectory: root, env: {} }), null)
})

test('gui host starts once, wakes through the bridge and shuts down', async (t) => {
  const directory = scratch('host-run')
  const fakeExe = path.join(directory, 'HighlighterGui.exe')
  fs.writeFileSync(fakeExe, '')
  const bridge = createGuiBridge({
    commandRouter: { invoke: async () => null },
    locatorDirectory: directory,
    log: () => {}
  })
  await bridge.start()
  t.after(() => bridge.stop())

  const spawned = []
  const children = []
  const spawnProcess = (command, args) => {
    const child = new (require('node:events').EventEmitter)()
    child.pid = 4321
    child.exitCode = null
    child.killed = false
    child.unref = () => {}
    child.kill = () => { child.exitCode = 0; child.emit('exit', 0, null) }
    spawned.push({ command, args })
    children.push(child)
    return child
  }
  const host = createGuiHost({
    app: { isPackaged: false, getPath: () => directory, getVersion: () => '5.2.1' },
    rootDirectory: directory,
    bridge,
    exePath: fakeExe,
    getSettings: () => ({ system: { nativeGuiMain: true } }),
    getDataRoot: () => 'D:/data',
    spawnProcess,
    env: { HIGHLIGHTER_GUI_MAIN: '1' },
    log: () => {}
  })
  assert.equal(host.enabled(), true)
  const first = await host.open('usage')
  assert.equal(first.ok, true)
  assert.equal(spawned.length, 1)
  assert.deepEqual(spawned[0].args.slice(0, 2), ['--route', 'usage'])
  assert.ok(spawned[0].args.includes('--bridge'))
  assert.ok(spawned[0].args.includes('--data-root'))
  const second = await host.open('models')
  assert.equal(second.ok, true)
  assert.equal(spawned.length, 1, 'a running host is reused, never duplicated')
  const panel = host.openWindow('clipboard')
  assert.equal(panel.ok, true)
  assert.equal(spawned.length, 2)
  assert.deepEqual(spawned[1].args.slice(0, 2), ['--window', 'clipboard'])
  assert.equal(host.isWindowRunning('clipboard'), true)
  host.closeWindow('clipboard')
  assert.equal(host.isWindowRunning('clipboard'), false)
  assert.equal(host.toggle(), true)
  const events = await requestJson(`${bridge.url}/events?after=0`, { token: JSON.parse(fs.readFileSync(bridge.locatorPath, 'utf8')).token })
  assert.equal(events.json.events.filter((event) => event.type === 'window.open').length, 2)
  assert.equal(events.json.events.filter((event) => event.type === 'window.toggle').length, 1)
  const stopped = await host.shutdown(100)
  assert.equal(stopped.ok, true)
  assert.equal(host.running(), false)
})

test('disabled native entry reports disabled instead of spawning', async () => {
  const directory = scratch('disabled')
  const bridge = createGuiBridge({ commandRouter: { invoke: async () => null }, locatorDirectory: directory, log: () => {} })
  await bridge.start()
  const host = createGuiHost({
    app: { isPackaged: false },
    rootDirectory: directory,
    bridge,
    exePath: path.join(directory, 'missing.exe'),
    getSettings: () => ({ system: { nativeGuiMain: false } }),
    env: {},
    spawnProcess: () => { throw new Error('must not spawn') },
    log: () => {}
  })
  assert.equal(host.enabled(), false)
  assert.deepEqual(await host.open('home'), { ok: false, code: 'disabled' })
  bridge.stop()
})


test('keyed auxiliaries keep several pin windows alive and report their exits', () => {
  const directory = scratch('host-keys')
  const fakeExe = path.join(directory, 'HighlighterGui.exe')
  fs.writeFileSync(fakeExe, '')
  const spawned = []
  const exits = []
  const host = createGuiHost({
    app: { isPackaged: false, getPath: () => directory },
    rootDirectory: directory,
    bridge: { locatorPath: path.join(directory, 'locator.json'), broadcast: () => {} },
    exePath: fakeExe,
    getSettings: () => ({}),
    env: { HIGHLIGHTER_GUI_MAIN: '1' },
    spawnProcess: (_command, args) => {
      const child = new (require('node:events').EventEmitter)()
      child.pid = 5000 + spawned.length
      child.exitCode = null
      child.killed = false
      child.unref = () => {}
      child.kill = () => { child.exitCode = 0; child.emit('exit', 0, null) }
      spawned.push({ args, child })
      return child
    },
    log: () => {}
  })
  const first = host.openWindow('pin', { pinId: 'pin-1' }, { key: 'pin-1', onExit: () => exits.push('pin-1') })
  assert.equal(first.ok, true)
  const second = host.openWindow('pin', { pinId: 'pin-2' }, { key: 'pin-2', onExit: () => exits.push('pin-2') })
  assert.equal(second.ok, true)
  assert.equal(spawned.length, 2)
  assert.equal(host.openWindow('pin', { pinId: 'pin-1' }, { key: 'pin-1' }).ok, true)
  assert.equal(spawned.length, 2, 'a live keyed window is reused')
  assert.equal(host.isWindowRunning('pin', 'pin-1'), true)
  assert.equal(host.isWindowRunning('pin', 'pin-2'), true)
  assert.equal(host.isWindowRunning('pin'), false, 'an unkeyed lookup does not guess between pins')
  host.closeWindow('pin', 'pin-1')
  assert.equal(host.isWindowRunning('pin', 'pin-1'), false)
  assert.equal(host.isWindowRunning('pin', 'pin-2'), true)
  assert.deepEqual(exits, ['pin-1'])
  spawned[1].child.emit('exit', 0, null)
  assert.deepEqual(exits, ['pin-1', 'pin-2'])
  assert.equal(host.isWindowRunning('pin', 'pin-2'), false)
  host.destroy()
})

