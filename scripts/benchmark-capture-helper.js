#!/usr/bin/env node
'use strict'

// Before/after benchmark for the 2026-12-08 Rust capture helper.
//
// "Legacy" is the production path that shipped before this change: screenshot-desktop's
// cmd.exe + csc.exe + System.Drawing helper for both display discovery and capture. "Rust" is
// native/capture-helper via main/services/native-capture.js. Every sample alternates which
// backend runs first so a drifting desktop (clock, animations) cannot bias one side.
//
// Usage:
//   node scripts/build-capture-helper.js
//   node scripts/benchmark-capture-helper.js --samples 20 --output docs/performance/capture-helper.json
//
// The script needs a real Windows desktop (BitBlt). It never opens a window and never moves the
// cursor. `--samples` counts pairs per backend.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFile, execFileSync } = require('node:child_process')
const { performance } = require('node:perf_hooks')

const { createNativeCapture } = require('../main/services/native-capture')
const { listNativeDisplays } = require('../main/services/native-display-list')

const ROOT = path.resolve(__dirname, '..')
const HELPER = path.join(ROOT, 'native', 'capture-helper', 'bin', 'HighlighterCaptureHelper.exe')
const RESULT_PREFIX = 'HIGHLIGHTER_CAPTURE_HELPER_BASELINE='

function argValue(args, name, fallback) {
  const index = args.indexOf(name)
  if (index < 0) return fallback
  const value = Number(args[index + 1])
  return Number.isFinite(value) ? value : fallback
}

function percentile(values, ratio) {
  const sorted = values.filter(Number.isFinite).sort((left, right) => left - right)
  if (!sorted.length) return 0
  const index = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1))
  return sorted[index]
}

function summarize(values) {
  const samples = values.map((value) => Math.round(value * 100) / 100)
  if (!samples.length) return { samples: 0 }
  return {
    samples: samples.length,
    minMs: Math.min(...samples),
    p50Ms: Math.round(percentile(samples, 0.5) * 100) / 100,
    p95Ms: Math.round(percentile(samples, 0.95) * 100) / 100,
    maxMs: Math.max(...samples)
  }
}

function timeIt(task) {
  const started = performance.now()
  return Promise.resolve(task()).then((result) => ({ result, ms: performance.now() - started }))
}

function pngSize(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

async function decodeRgb(buffer, sharp) {
  return sharp(buffer).removeAlpha().raw().toBuffer({ resolveWithObject: true })
}

// Pixel comparison between backends cannot be a bare byte diff on a live desktop: the clock,
// cursor/tray and any animation change between the two captures. So this compares the cross
// pair AND a same-backend control pair (`rustA` and `rustB` bracket the legacy capture), and
// reports the channels that differ across backends but did not change between the two Rust
// captures - those are the only ones attributable to the backend.
async function comparePixels(rustBuffer, legacyBuffer, sharp, controlBuffer = null) {
  const left = await decodeRgb(rustBuffer, sharp)
  const right = await decodeRgb(legacyBuffer, sharp)
  const result = {
    width: left.info.width,
    height: left.info.height,
    dimensionsMatch: left.info.width === right.info.width && left.info.height === right.info.height
  }
  if (!result.dimensionsMatch) return result
  const control = controlBuffer ? await decodeRgb(controlBuffer, sharp) : null
  const controlUsable = control && control.info.width === left.info.width && control.info.height === left.info.height
  let differingChannels = 0
  let channelsOverTwo = 0
  let maxDelta = 0
  let sumDelta = 0
  let controlDiffering = 0
  let unexplainedChannels = 0
  for (let index = 0; index < left.data.length; index++) {
    const delta = Math.abs(left.data[index] - right.data[index])
    const controlDelta = controlUsable ? Math.abs(left.data[index] - control.data[index]) : 0
    if (delta) differingChannels++
    if (delta > 2) channelsOverTwo++
    if (controlDelta) controlDiffering++
    if (delta && !controlDelta) unexplainedChannels++
    if (delta > maxDelta) maxDelta = delta
    sumDelta += delta
  }
  result.differingChannels = differingChannels
  result.differingRatio = Math.round((differingChannels / left.data.length) * 1e6) / 1e6
  result.channelsOverTwoRatio = Math.round((channelsOverTwo / left.data.length) * 1e6) / 1e6
  result.maxDelta = maxDelta
  result.meanDelta = Math.round((sumDelta / left.data.length) * 1e4) / 1e4
  if (controlUsable) {
    result.controlDifferingRatio = Math.round((controlDiffering / left.data.length) * 1e6) / 1e6
    result.unexplainedChannels = unexplainedChannels
    result.unexplainedRatio = Math.round((unexplainedChannels / left.data.length) * 1e6) / 1e6
  }
  return result
}

async function run() {
  if (process.platform !== 'win32') throw new Error('capture helper benchmark needs Windows')
  if (!fs.existsSync(HELPER)) throw new Error(`capture helper is not built: ${HELPER}`)

  const args = process.argv.slice(2)
  const samples = Math.max(1, argValue(args, '--samples', 20))
  const outputIndex = args.indexOf('--output')
  const outputPath = outputIndex >= 0 && args[outputIndex + 1] ? path.resolve(args[outputIndex + 1]) : ''
  const sharp = require('sharp')
  const screenshotDesktop = require('screenshot-desktop')

  const nativeCapture = createNativeCapture({ execFile, helperPath: HELPER })
  const listed = await nativeCapture.listDisplays()
  if (listed.error) throw new Error(`Rust capture helper list failed: ${listed.error.code}: ${listed.error.message}`)
  const display = listed.displays[0]

  // One pass over each backend so the first-time cost (csc.exe compilation, DIB setup) is not a
  // benchmark sample; csc.exe is recompiled per call, so this only removes cold file caches.
  const warmList = await timeIt(() => listNativeDisplays(screenshotDesktop.parseDisplaysOutput))
  if (!warmList.result?.length) throw new Error('legacy display discovery returned nothing')
  const warmLegacy = await timeIt(() => screenshotDesktop({ format: 'png', screen: display.id }))
  const warmRust = await timeIt(() => nativeCapture.capture(display.id))
  if (warmRust.result.error) throw new Error(`Rust capture helper failed: ${warmRust.result.error.message}`)

  const legacyCaptureMs = []
  const rustCaptureMs = []
  const legacyListMs = []
  const rustListMs = []
  const listSamples = Math.min(samples, 5)

  for (let index = 0; index < listSamples; index++) {
    if (index % 2 === 0) {
      const legacy = await timeIt(() => listNativeDisplays(screenshotDesktop.parseDisplaysOutput))
      const rust = await timeIt(() => nativeCapture.listDisplays())
      legacyListMs.push(legacy.ms)
      rustListMs.push(rust.ms)
    } else {
      const rust = await timeIt(() => nativeCapture.listDisplays())
      const legacy = await timeIt(() => listNativeDisplays(screenshotDesktop.parseDisplaysOutput))
      legacyListMs.push(legacy.ms)
      rustListMs.push(rust.ms)
    }
  }

  for (let index = 0; index < samples; index++) {
    let legacy
    let rust
    if (index % 2 === 0) {
      legacy = await timeIt(() => screenshotDesktop({ format: 'png', screen: display.id }))
      rust = await timeIt(() => nativeCapture.capture(display.id))
    } else {
      rust = await timeIt(() => nativeCapture.capture(display.id))
      legacy = await timeIt(() => screenshotDesktop({ format: 'png', screen: display.id }))
    }
    if (rust.result.error) throw new Error(`Rust capture helper failed: ${rust.result.error.message}`)
    legacyCaptureMs.push(legacy.ms)
    rustCaptureMs.push(rust.ms)
    if (index % 10 === 0) process.stderr.write(`  capture pair ${index + 1}/${samples}\n`)
  }

  // Pixel-equality control: rustA and rustB bracket the legacy capture, so a change visible in
  // both the cross pair and the control pair is screen drift, not a backend difference.
  const rustA = (await nativeCapture.capture(display.id)).imageBuffer
  const legacyA = await screenshotDesktop({ format: 'png', screen: display.id })
  const rustB = (await nativeCapture.capture(display.id)).imageBuffer
  const legacySize = pngSize(legacyA)
  const rustSize = pngSize(rustA)
  const result = {
    schemaVersion: 1,
    collectedAt: new Date().toISOString(),
    project: {
      commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', windowsHide: true }).trim()
    },
    system: {
      platform: process.platform,
      release: os.release(),
      cpuModel: os.cpus()[0]?.model || '',
      logicalCpuCount: os.cpus().length,
      totalMemoryMiB: Math.round(os.totalmem() / 1024 / 1024),
      node: process.version
    },
    display: { id: display.id, width: display.width, height: display.height, dpiScale: display.dpiScale },
    helperBytes: fs.statSync(HELPER).size,
    list: { legacy: summarize(legacyListMs), rust: summarize(rustListMs) },
    capture: { legacy: summarize(legacyCaptureMs), rust: summarize(rustCaptureMs) },
    png: {
      legacy: { width: legacySize?.width || 0, height: legacySize?.height || 0, bytes: legacyA.length },
      rust: { width: rustSize?.width || 0, height: rustSize?.height || 0, bytes: rustA.length }
    },
    pixelEquality: await comparePixels(rustA, legacyA, sharp, rustB)
  }
  result.speedup = {
    listP50: Math.round((result.list.legacy.p50Ms / result.list.rust.p50Ms) * 100) / 100,
    listP95: Math.round((result.list.legacy.p95Ms / result.list.rust.p95Ms) * 100) / 100,
    captureP50: Math.round((result.capture.legacy.p50Ms / result.capture.rust.p50Ms) * 100) / 100,
    captureP95: Math.round((result.capture.legacy.p95Ms / result.capture.rust.p95Ms) * 100) / 100,
    // Production costs of a capture attempt: display discovery runs once per app session (and
    // screenshot-desktop repeats it inside every capture), so the realistic comparison is
    // "list + capture" for the first capture and "capture" afterwards.
    firstCaptureP95: Math.round(
      ((result.list.legacy.p95Ms + result.capture.legacy.p95Ms) /
        (result.list.rust.p95Ms + result.capture.rust.p95Ms)) * 100
    ) / 100
  }

  const serialized = `${JSON.stringify(result, null, 2)}\n`
  if (outputPath) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true })
    fs.writeFileSync(outputPath, serialized, 'utf8')
  }
  process.stdout.write(`${RESULT_PREFIX}${JSON.stringify(result)}\n`)
  return result
}

run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

module.exports = { comparePixels, summarize }
