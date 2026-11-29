'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')
const test = require('node:test')
const { physicalSelection, probeWindowFrames } = require('../main/services/window-frames-probe')

test('capture-relative DIP selection maps through the display physical origin at 150%', () => {
  const display = {
    captureBounds: { x: -1280, y: -400, width: 1280, height: 720 },
    physicalBounds: { x: -1920, y: -600, width: 1920, height: 1080 }
  }
  assert.deepEqual(physicalSelection({ x: 11, y: 9, width: 401, height: 301 }, display), [-1904, -587, -1302, -135])
  assert.equal(physicalSelection({ x: 900, y: 0, width: 401, height: 20 }, display), null)
  assert.equal(physicalSelection({ x: 0, y: 0, width: Infinity, height: 20 }, display), null)
})

test('packaged helper absence is distinct from a window hit-test failure', async () => {
  const resourcesPath = path.join(__dirname, 'fixtures', 'missing-packaged-resources')
  const result = await probeWindowFrames({ appRoot: '/unrelated/app.asar', resourcesPath, packaged: true }, [0, 0, 100, 100])
  assert.equal(result.stage, 'helper-missing')
  assert.equal(result.executable, path.join(resourcesPath, 'native', 'window-frames', 'HighlighterWindowFrames.exe'))
})
