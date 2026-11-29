'use strict'

const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const readline = require('node:readline')
const sharp = require('sharp')

const root = path.resolve(__dirname, '..')
const fixturePath = path.join(root, 'test', 'fixtures', 'window-frames-counter.ps1')

async function readFixture(fixture) {
  const lines = readline.createInterface({ input: fixture.stdout })
  let timer
  try {
    return await new Promise((resolve, reject) => {
      fixture.once('error', reject)
      fixture.once('exit', (code) => reject(new Error(`counter fixture exited (${code})`)))
      lines.once('line', resolve)
      timer = setTimeout(() => reject(new Error('counter fixture startup timeout')), 12000)
    })
  } finally {
    clearTimeout(timer)
    lines.close()
  }
}

async function main() {
  const args = process.argv.slice(2)
  const requireFixtureFocus = !args.includes('--allow-other-foreground')
  const [outputDirectory, packagedResources] = args.filter((value) => value !== '--allow-other-foreground')
  const output = path.resolve(outputDirectory || path.join(root, '.tmp-window-frames'))
  const resourcesPath = packagedResources && path.resolve(packagedResources)
  const packaged = Boolean(resourcesPath)
  let adapter = path.join(root, 'main', 'services', 'window-frames-probe.js')
  if (packaged) {
    const { extractFile } = require('@electron/asar')
    adapter = path.join(output, 'packaged-adapter.cjs')
    await fs.mkdir(output, { recursive: true })
    await fs.writeFile(adapter, extractFile(path.join(resourcesPath, 'app.asar'), path.join('main', 'services', 'window-frames-probe.js')))
  }
  const { probeWindowFrames } = require(adapter)
  const fixture = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fixturePath], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'inherit']
  })
  try {
    const line = await readFixture(fixture)
    const [a, b, left, top, right, bottom, foreground] = line.trim().split(' ').map(Number)
    assert.ok(a > 0 && b > 0 && right > left && bottom > top, line)
    if (requireFixtureFocus) assert.equal(foreground, a, 'fixture A must hold focus')
    else assert.notEqual(foreground, b, 'the selected source B must be in the background')
    await new Promise((resolve) => setTimeout(resolve, 350))
    const selection = [left, top, right, bottom]
    const result = await probeWindowFrames({ appRoot: root, packaged, resourcesPath }, selection)
    const frames = []
    await fs.mkdir(output, { recursive: true })
    for (const frame of result.frames || []) {
      const { png, ...header } = frame
      const image = await sharp(png).raw().toBuffer({ resolveWithObject: true })
      assert.deepEqual([image.info.width, image.info.height, image.info.channels], [240, 130, 3])
      assert.deepEqual([...image.data.subarray(1, 3)], [61, 133], 'first pixel must come from window B')
      await fs.writeFile(path.join(output, `frame-${frame.sequence}.png`), png)
      frames.push({ ...header, counter: image.data[0], sha256: createHash('sha256').update(png).digest('hex') })
    }
    const evidence = { ...result, frames, mode: packaged ? 'packaged' : 'development', selection, a, b, requireFixtureFocus }
    await fs.writeFile(path.join(output, 'result.json'), JSON.stringify(evidence, null, 2))
    console.log(JSON.stringify(evidence, null, 2))
    assert.equal(result.ok, true, result.stage)
    assert.equal(result.source.hwnd, String(b))
    if (requireFixtureFocus) assert.equal(result.source.foreground, String(a))
    else assert.notEqual(result.source.foreground, String(b))
    assert.deepEqual(result.source.crop, selection)
    assert.equal(frames.length, 4)
    assert.ok(frames.slice(1).every((frame, index) => frame.counter > frames[index].counter))
  } finally {
    fixture.kill()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
