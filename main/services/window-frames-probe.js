'use strict'

const path = require('node:path')
const { execFile, spawn } = require('node:child_process')

const MAX_FRAMES = 4
const MAX_FRAME_BYTES = 1920 * 1080 * 3 + 128 * 1024
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

function executableFor({ appRoot, resourcesPath, packaged }) {
  const root = packaged ? resourcesPath : appRoot
  return path.join(root, 'native', 'window-frames', ...(packaged ? [] : ['bin']), 'HighlighterWindowFrames.exe')
}

function validPng(event, png) {
  return png.length >= 24 && png.subarray(0, 8).equals(PNG_SIGNATURE) &&
    png.readUInt32BE(16) === event.width && png.readUInt32BE(20) === event.height &&
    event.width >= 1 && event.width <= 1920 && event.height >= 1 && event.height <= 1080
}

function physicalSelection(selection = {}, { captureBounds, physicalBounds }) {
  if (!selection || !(captureBounds?.width > 0 && captureBounds.height > 0 &&
      physicalBounds?.width > 0 && physicalBounds.height > 0 &&
      Number.isInteger(physicalBounds.x) && Number.isInteger(physicalBounds.y))) return null
  const { x, y, width, height } = selection
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0 || x < 0 || y < 0 ||
      x + width > captureBounds.width || y + height > captureBounds.height) return null

  const sx = physicalBounds.width / captureBounds.width
  const sy = physicalBounds.height / captureBounds.height
  return [
    physicalBounds.x + Math.floor(x * sx), physicalBounds.y + Math.floor(y * sy),
    physicalBounds.x + Math.ceil((x + width) * sx), physicalBounds.y + Math.ceil((y + height) * sy)
  ]
}

function parseProbe(buffer) {
  let source = null
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const end = buffer.indexOf(10, offset)
    if (end === -1 || end - offset > 4096) throw new Error('invalid-header')
    const event = JSON.parse(buffer.toString('utf8', offset, end))
    offset = end + 1
    if (event.type === 'error') return { ok: false, stage: event.stage, source, frames }
    if (event.type === 'source' && !source) {
      source = event
      continue
    }
    if (event.type !== 'frame' || !source || event.sequence !== frames.length + 1 || frames.length === MAX_FRAMES ||
        !Number.isInteger(event.bytes) || event.bytes < 24 || event.bytes > MAX_FRAME_BYTES ||
        offset + event.bytes > buffer.length) throw new Error('invalid-frame')
    const png = buffer.subarray(offset, offset + event.bytes)
    if (!validPng(event, png)) throw new Error('invalid-png')
    frames.push({ ...event, png })
    offset += event.bytes
  }
  return { ok: true, source, frames }
}

function probeWindowFrames(paths, selection, { excludePid = process.pid, frameCount = 4, signal } = {}) {
  if (!Array.isArray(selection) || selection.length !== 4 ||
      !selection.every((value) => Number.isInteger(value) && Math.abs(value) <= 131072) ||
      selection[0] >= selection[2] || selection[1] >= selection[3] ||
      !Number.isInteger(excludePid) || excludePid < 1 || excludePid > 4294967295 ||
      !Number.isInteger(frameCount) || frameCount < 1 || frameCount > MAX_FRAMES) {
    return Promise.resolve({ ok: false, stage: 'invalid-selection' })
  }
  const executable = executableFor(paths)
  const args = [...selection, excludePid, frameCount].map(String)
  return new Promise((resolve) => {
    execFile(executable, args, {
      windowsHide: true, timeout: 7500, maxBuffer: frameCount * MAX_FRAME_BYTES + 16384, encoding: 'buffer', signal
    }, (error, stdout) => {
      if (error?.code === 'ENOENT') return resolve({ ok: false, stage: 'helper-missing', executable })
      if (error?.code === 'ABORT_ERR') return resolve({ ok: false, stage: 'cancelled', executable })
      if (error?.killed) return resolve({ ok: false, stage: 'helper-timeout', executable })
      if (error && typeof error.code === 'string') return resolve({ ok: false, stage: 'helper-start-failed', executable })
      try {
        const result = parseProbe(stdout)
        if (result.ok && (error || result.frames.length !== frameCount)) {
          return resolve({ ...result, ok: false, stage: 'helper-incomplete', executable })
        }
        resolve({ ...result, executable })
      } catch {
        resolve({ ok: false, stage: 'helper-protocol', executable })
      }
    })
  })
}

function sourceArguments(source) {
  return [source.hwnd, source.pid, ...source.relative, source.dpi, source.identity]
}

function startWindowFrames(paths, selection, { source, interval = 200, once = false, onSource, onFrame, onEnd }) {
  const args = source
    ? [once ? 'snapshot' : 'bound', interval, ...sourceArguments(source)]
    : [...selection, process.pid, once ? 1 : 0]
  const child = spawn(executableFor(paths), args.map(String), { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  let line = Buffer.alloc(0)
  let packet = null
  let written = 0
  let header = null
  let sequence = 0
  let ended = false
  let receivedSource = false
  const timeout = setTimeout(() => finish('first-frame-timeout'), 7000)
  timeout.unref?.()

  function finish(reason) {
    if (ended) return
    ended = true
    line = Buffer.alloc(0)
    packet = null
    clearTimeout(timeout)
    child.kill()
    if (reason) onEnd(reason)
  }

  child.once('error', (error) => finish(error.code === 'ENOENT' ? 'helper-missing' : 'helper-start-failed'))
  child.once('close', () => finish('helper-stopped'))
  child.stdout.on('data', (chunk) => {
    if (ended) return
    try {
      let offset = 0
      while (offset < chunk.length && !ended) {
        if (!header) {
          const end = chunk.indexOf(10, offset)
          const part = chunk.subarray(offset, end < 0 ? chunk.length : end)
          if (line.length + part.length > 4096) throw Error()
          line = Buffer.concat([line, part])
          if (end < 0) break
          offset = end + 1
          header = JSON.parse(line.toString('utf8'))
          line = Buffer.alloc(0)
          if (header.type === 'error') { finish(header.stage); break }
          if (header.type === 'source' && !receivedSource) {
            receivedSource = true
            onSource(header)
            header = null
            continue
          }
          if (!receivedSource || header.type !== 'frame' || header.sequence !== sequence + 1 ||
              !Number.isInteger(header.bytes) || header.bytes < 24 || header.bytes > MAX_FRAME_BYTES) throw Error()
          packet = Buffer.allocUnsafe(header.bytes)
          written = 0
        }
        const length = Math.min(packet.length - written, chunk.length - offset)
        chunk.copy(packet, written, offset, offset + length)
        written += length
        offset += length
        if (written < packet.length) break
        if (!validPng(header, packet)) throw Error()
        sequence += 1
        clearTimeout(timeout)
        onFrame({ ...header, png: packet })
        header = null
        packet = null
      }
    } catch {
      finish('helper-protocol')
    }
  })
  return { stop: () => finish(null) }
}

function captureWindowFrame(paths, selection, { source, signal } = {}) {
  if (signal?.aborted) return Promise.resolve({ reason: 'cancelled' })
  return new Promise((resolve) => {
    let resolvedSource
    const abort = () => finish({ reason: 'cancelled' })
    const finish = (result) => {
      signal?.removeEventListener('abort', abort)
      capture.stop()
      resolve(result)
    }
    const capture = startWindowFrames(paths, selection, {
      source, once: true,
      onSource: (value) => { resolvedSource = value },
      onFrame: (frame) => finish({ source: resolvedSource, frame }),
      onEnd: (reason) => finish({ reason })
    })
    signal?.addEventListener('abort', abort, { once: true })
  })
}

function startWindowPresentation(paths, win, { source, opacity, onState, onEnd }) {
  const nativeHandle = win.getNativeWindowHandle()
  const handle = nativeHandle.length === 8 ? nativeHandle.readBigUInt64LE() : nativeHandle.readUInt32LE()
  const alpha = (value) => Math.round(Math.max(0, Math.min(1, value)) * 255)
  const args = ['present', handle, process.pid, alpha(opacity), ...sourceArguments(source)]
  const child = spawn(executableFor(paths), args.map(String), { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const states = new Set(['visible', 'source-hidden', 'source-crop-unavailable', 'shell-hidden'])
  let pending = ''
  let ended = false
  let stopTimer = null
  const startup = setTimeout(() => finish('present-timeout'), 2500)
  startup.unref?.()

  function finish(reason) {
    if (ended) return
    ended = true
    clearTimeout(startup)
    child.stdin.end()
    // EOF normally releases the thumbnail and hooks in the helper's UI thread.
    if (child.exitCode === null && child.signalCode === null) {
      stopTimer = setTimeout(() => child.kill(), 250)
      stopTimer.unref?.()
    }
    if (reason) onEnd(reason)
  }

  child.stdin.on('error', () => finish('helper-stopped'))
  child.once('error', (error) => finish(error.code === 'ENOENT' ? 'helper-missing' : 'helper-start-failed'))
  child.once('close', () => { finish('helper-stopped'); clearTimeout(stopTimer) })
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    if (ended) return
    pending += chunk
    try {
      let newline
      while (!ended && (newline = pending.indexOf('\n')) !== -1) {
        if (newline > 4096) throw Error()
        const event = JSON.parse(pending.slice(0, newline))
        pending = pending.slice(newline + 1)
        if (event.type === 'error') return finish(event.stage || 'present-failed')
        if (event.type !== 'presentation' || !states.has(event.state)) throw Error()
        clearTimeout(startup)
        onState(event.state, event.rounded === true)
      }
      if (pending.length > 4096) throw Error()
    } catch {
      finish('helper-protocol')
    }
  })
  return {
    stop: () => finish(null),
    setOpacity: (value) => { if (!ended && child.stdin.writable) child.stdin.write(`${alpha(value)}\n`) }
  }
}

module.exports = { captureWindowFrame, physicalSelection, probeWindowFrames, startWindowFrames, startWindowPresentation }
