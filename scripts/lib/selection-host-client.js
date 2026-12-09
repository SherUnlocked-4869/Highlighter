'use strict'

// Minimal JSONL client for the native selection host (native/selection-host).
// Shared by the real-process probes and benchmarks so they all speak the exact
// protocol `main/services/selection-rust-host.js` speaks.

const path = require('node:path')
const { spawn } = require('node:child_process')
const { once } = require('node:events')

const DEFAULT_EXECUTABLE = path.resolve(
  __dirname,
  '../../native/selection-host/bin/HighlighterSelectionHost.exe'
)

function createHostClient({
  executable = DEFAULT_EXECUTABLE,
  args = [],
  env = process.env,
  defaultTimeoutMs = 4000
} = {}) {
  const child = spawn(executable, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env })
  const frames = []
  const waiters = new Set()
  let buffer = ''
  let stderr = ''
  const exited = once(child, 'close')

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      let matched = false
      for (const waiter of [...waiters]) {
        if (!waiter.predicate(message)) continue
        waiters.delete(waiter)
        clearTimeout(waiter.timer)
        waiter.resolve(message)
        matched = true
        break
      }
      if (!matched) frames.push(message)
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })

  function waitFor(predicate, timeoutMs = defaultTimeoutMs, label = 'frame') {
    const index = frames.findIndex(predicate)
    if (index >= 0) return Promise.resolve(frames.splice(index, 1)[0])
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, timer: null }
      waiter.timer = setTimeout(() => {
        waiters.delete(waiter)
        reject(
          new Error(
            `${label} timeout (frames: ${JSON.stringify(frames).slice(0, 600)}; stderr: ${stderr.trim().slice(-4000)})`
          )
        )
      }, timeoutMs)
      waiters.add(waiter)
    })
  }

  return {
    child,
    pid: child.pid,
    exited,
    stderr: () => stderr,
    pendingFrames: () => [...frames],
    send(message) {
      child.stdin.write(`${JSON.stringify(message)}\n`)
    },
    waitFor,
    async dispose({ timeoutMs = 3000 } = {}) {
      try {
        child.stdin.end()
      } catch {}
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {}
      }, timeoutMs)
      timer.unref?.()
      try {
        child.kill()
      } catch {}
      await exited.catch(() => {})
      clearTimeout(timer)
    }
  }
}

module.exports = { DEFAULT_EXECUTABLE, createHostClient }
