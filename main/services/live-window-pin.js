'use strict'

const { captureWindowFrame, startWindowFrames } = require('./window-frames-probe')

const TERMINAL = new Set(['helper-missing', 'helper-start-failed', 'source-not-found', 'source-closed',
  'source-protected', 'client-no-intersection', 'crop-over-budget', 'source-over-budget', 'wgc-unsupported'])
const RETRY_DELAYS = [1000, 2000, 4000]

function createLiveWindowPins({ sourcePaths, send, confirmCrop, startFrames = startWindowFrames,
  startPresentation, captureFrame = captureWindowFrame, allowNative = () => true, getOpacity = () => 1 }) {
  const sessions = new WeakMap()
  const active = new Set()
  let locked = false
  let nextGeneration = 0

  const canUseNative = (win) => !!startPresentation && allowNative(win)

  function present(session, state, reason = '') {
    if (session.win.isDestroyed()) return
    session.state = state
    session.reason = reason
    send(session.win, 'pin:live-status', {
      state, reason, title: session.source?.title, lastTime: session.lastTime,
      generation: session.generation, rate: session.interval === 1000 ? 1 : 5,
      canResume: !!(session.source || session.selection),
      mode: session.mode, nativeVisible: session.nativeVisible, nativeRounded: session.nativeRounded,
      canUseNative: canUseNative(session.win)
    })
  }

  function stopProcess(session) {
    session.generation = ++nextGeneration
    clearTimeout(session.retryTimer)
    session.retryTimer = null
    session.process?.stop()
    session.process = null
    session.nativeVisible = false
    session.request?.controller.abort()
    session.request = null
    session.staged?.settle(false)
    session.pending = null
    session.inFlight = null
  }

  function publish(session, frame) {
    if (session.inFlight) {
      session.pending = frame
      return
    }
    session.inFlight = frame
    if (!send(session.win, 'pin:live-frame', {
      generation: session.generation, sequence: frame.sequence, png: frame.png
    })) stopProcess(session)
  }

  function current(session, generation) {
    return generation === session.generation && !locked && !session.win.isDestroyed()
  }

  function binding(source) {
    return { ...source, relative: source.crop.map((edge, index) => edge - source.client[index % 2]) }
  }

  function exactCrop(session, source) {
    return session.selection.every((edge, index) => edge === source.crop[index])
  }

  function failed(session, reason) {
    stopProcess(session)
    if (TERMINAL.has(reason) || session.retryIndex >= RETRY_DELAYS.length || !session.source || !session.confirmed) {
      abandon(session, reason)
      return
    }
    present(session, reason === 'source-hidden' ? 'hidden' : 'retrying', reason)
    session.retryTimer = setTimeout(() => open(session), RETRY_DELAYS[session.retryIndex++])
    session.retryTimer.unref?.()
  }

  function readFrame(session) {
    if (session.request) return session.request.promise
    const controller = new AbortController()
    const request = { controller }
    request.promise = Promise.resolve().then(() => captureFrame(sourcePaths(), session.selection, {
      source: session.source, signal: controller.signal
    })).catch(() => ({ reason: 'snapshot-failed' })).finally(() => {
      if (session.request === request) session.request = null
    })
    session.request = request
    return request.promise
  }

  async function openNative(session, generation) {
    const result = await readFrame(session)
    if (!current(session, generation)) return
    if (!result.frame) return failed(session, result.reason)
    if (!session.confirmed) {
      const source = result.source
      if (!exactCrop(session, source) && !await confirmCrop(session.win, source, session.selection)) {
        if (current(session, generation)) abandon(session, 'source-reselect')
        return
      }
      if (!current(session, generation)) return
      session.source = binding(source)
      session.confirmed = true
    }
    session.last = result.frame.png
    session.lastTime = Date.now()
    session.process = startPresentation(sourcePaths(), session.win, {
      source: session.source, opacity: getOpacity(session.win),
      onState(state, rounded) {
        if (!current(session, generation)) return
        session.nativeVisible = state === 'visible'
        session.nativeRounded = rounded
        if (session.nativeVisible) {
          session.retryIndex = 0
          present(session, 'live')
        } else if (state !== 'shell-hidden') {
          present(session, 'hidden', state)
          if (session.last) send(session.win, 'pin:live-frame', { generation, png: session.last, preview: true })
        }
      },
      onEnd(reason) {
        if (!current(session, generation)) return
        if (TERMINAL.has(reason)) return failed(session, reason)
        session.mode = 'frames'
        session.interval = 200
        open(session, 'native-unavailable')
      }
    })
  }

  function open(session, reason = '') {
    if (locked || session.paused || session.suspended || session.win.isDestroyed() || active.size >= 2 && !active.has(session)) return false
    active.add(session)
    stopProcess(session)
    const generation = session.generation
    present(session, 'waiting', reason)
    if (session.mode === 'native') {
      openNative(session, generation).catch(() => {
        if (!current(session, generation)) return
        session.mode = 'frames'
        session.interval = 200
        open(session, 'native-unavailable')
      })
      return true
    }
    session.process = startFrames(sourcePaths(), session.selection, {
      source: session.source, interval: session.interval,
      onSource(source) {
        if (!current(session, generation) || session.confirmed && session.source) return
        const found = binding(source)
        if (exactCrop(session, source)) {
          session.source = found
          session.confirmed = true
          return
        }
        Promise.resolve(confirmCrop(session.win, source, session.selection)).then((accepted) => {
          if (!current(session, generation)) return
          if (!accepted) { abandon(session, 'source-reselect'); return }
          session.source = found
          session.confirmed = true
          const pending = session.pending
          session.pending = null
          if (pending) publish(session, pending)
        }, () => { if (current(session, generation)) abandon(session, 'source-reselect') })
      },
      onFrame(frame) {
        if (!current(session, generation)) return
        session.retryIndex = 0
        if (session.confirmed) publish(session, frame)
        else session.pending = frame
      },
      onEnd(reason) {
        if (current(session, generation)) failed(session, reason)
      }
    })
    return true
  }

  function abandon(session, reason) {
    stopProcess(session)
    active.delete(session)
    if (reason === 'source-reselect' || reason === 'source-closed' || reason === 'source-protected') {
      session.source = null
      session.selection = null
      if (reason === 'source-protected') { session.last = null; session.lastTime = null }
    }
    present(session, 'unavailable', reason)
  }

  function dispose(win) {
    const session = sessions.get(win)
    if (!session) return null
    stopProcess(session)
    active.delete(session)
    sessions.delete(win)
    return session.last
  }

  function start(win, selection, source = null, mode = 'native') {
    dispose(win)
    const session = {
      win, selection, source, interval: 200, retryIndex: 0, generation: 0,
      paused: false, confirmed: !!source, process: null, inFlight: null, pending: null, last: null,
      mode: mode === 'native' && canUseNative(win) ? 'native' : 'frames', nativeVisible: false,
      suspended: false, stageSequence: 0
    }
    sessions.set(win, session)
    if (!open(session)) present(session, 'unavailable', 'session-limit')
  }

  async function snapshot(win) {
    const session = sessions.get(win)
    if (!session || locked || win.isDestroyed()) return null
    if (session.mode !== 'native' || session.paused || session.state === 'hidden' || session.state === 'unavailable') return session.last
    if (!session.nativeVisible || !session.source) return null
    const { generation } = session
    const result = await readFrame(session)
    if (!current(session, generation)) return null
    if (!result.frame) {
      // The presentation host can restore a temporarily empty crop after a resize.
      if (TERMINAL.has(result.reason) && result.reason !== 'client-no-intersection') failed(session, result.reason)
      else present(session, session.state, 'snapshot-failed')
      return null
    }
    session.last = result.frame.png
    session.lastTime = Date.now()
    return session.last
  }

  function stageSnapshot(session, png) {
    if (session.staged) return session.staged.promise
    const { generation, win } = session
    const sequence = ++session.stageSequence
    let resolve
    const promise = new Promise((finish) => { resolve = finish })
    const timer = setTimeout(() => settle(false), 1200)
    timer.unref?.()
    function settle(result) {
      clearTimeout(timer)
      if (session.staged?.sequence === sequence) session.staged = null
      resolve(result)
    }
    session.staged = { sequence, promise, settle }
    if (!send(win, 'pin:live-frame', { generation, sequence, png, handoff: true })) settle(false)
    return promise
  }

  function pause(win) {
    const session = sessions.get(win)
    if (!session || locked) return false
    const finish = () => {
      stopProcess(session)
      session.paused = true
      present(session, 'paused')
      return true
    }
    if (session.mode !== 'native' || !session.nativeVisible) return finish()
    const { generation } = session
    return (async () => {
      const png = await snapshot(win)
      if (!png || !current(session, generation)) return false
      const staged = await stageSnapshot(session, png)
      if (!staged || !current(session, generation)) {
        if (current(session, generation)) present(session, session.state, 'snapshot-failed')
        return false
      }
      return finish()
    })()
  }

  function command(win, command) {
    const session = sessions.get(win)
    if (!session || locked) return false
    if (command.action === 'staged') {
      if (command.generation !== session.generation || session.staged?.sequence !== command.sequence) return false
      session.staged.settle(true)
      return true
    }
    if (command.action === 'shown') {
      if (command.generation !== session.generation || session.inFlight?.sequence !== command.sequence) return false
      session.last = session.inFlight.png
      session.lastTime = Date.now()
      session.inFlight = null
      if (session.state !== 'live') present(session, 'live')
      const pending = session.pending
      session.pending = null
      if (pending) publish(session, pending)
      return true
    }
    if (command.action === 'pause') return pause(win)
    if (['resume', 'rate', 'fluid'].includes(command.action) && (session.source || session.selection)) {
      if (command.action === 'fluid' && !canUseNative(win)) return false
      session.paused = false
      session.retryIndex = 0
      if (command.action === 'fluid') session.mode = 'native'
      if (command.action === 'rate') {
        session.mode = 'frames'
        session.interval = command.rate === 1 ? 1000 : 200
      }
      if (!open(session)) present(session, 'unavailable', 'session-limit')
      return true
    }
    return false
  }

  function suspend(win, suspended) {
    const session = sessions.get(win)
    if (!session || session.suspended === suspended) return
    session.suspended = suspended
    if (session.paused || !active.has(session)) return
    if (suspended) { stopProcess(session); present(session, 'paused') }
    else if (!session.process) open(session)
  }

  function lock(value) {
    if (locked === value) return
    locked = value
    for (const session of active) {
      if (value) { stopProcess(session); present(session, 'locked') }
      else if (!session.paused && session.win.isVisible() && !session.win.isMinimized()) open(session)
    }
  }

  function updateOutput(win) {
    const session = sessions.get(win)
    if (!session) return
    if (session.mode === 'native' && !allowNative(win)) {
      session.mode = 'frames'
      session.interval = 200
      if (!locked && session.state !== 'unavailable' && open(session)) return
    }
    present(session, session.state, session.reason)
  }

  function updateOpacity(win) {
    sessions.get(win)?.process?.setOpacity?.(getOpacity(win))
  }

  return { start, command, pause, snapshot, suspend, lock, dispose, canUseNative, updateOutput, updateOpacity, get: (win) => sessions.get(win) }
}

module.exports = { createLiveWindowPins }
