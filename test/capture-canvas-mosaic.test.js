'use strict'

// Round 33: the mosaic rect in the native capture-canvas export composer.
//
// aux_capture_canvas::paint_mosaic pixelates a mosaic rectangle in 12 source-pixel
// blocks, each filled with the average of that block in the original screenshot.
// These tests pin the JS mirror (capture-canvas-compose.js): the same block grid,
// the same average, the same annotation-order layering, and the mosaic kind in the
// capture canvas annotation vocabulary.

const test = require('node:test')
const assert = require('node:assert/strict')
const sharp = require('sharp')

const {
  planCaptureCanvasExport,
  composeCaptureCanvasExport,
  applyMosaicPixels,
  MOSAIC_CELL
} = require('../main/services/capture-canvas-compose')
const { normalizeCaptureCanvasAnnotation } = require('../main/domains/capture')

const WIDTH = 100
const HEIGHT = 80

async function patternPng(width, height) {
  const data = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 3
      data[index] = (x * 7 + y * 3) % 256
      data[index + 1] = (x * 5 + y * 11) % 256
      data[index + 2] = (x * 13 + y * 2) % 256
    }
  }
  return sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer()
}

async function whitePng(width, height) {
  return sharp({ create: { width, height, channels: 3, background: { r: 255, g: 255, b: 255 } } })
    .png().toBuffer()
}

async function decode(buffer) {
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return { data, width: info.width, height: info.height }
}

function pixelAt(image, x, y) {
  const index = (y * image.width + x) * 4
  return [image.data[index], image.data[index + 1], image.data[index + 2]]
}

function sourcePixelAt(data, width, x, y) {
  const index = (y * width + x) * 3
  return [data[index], data[index + 1], data[index + 2]]
}

function averageBlock(data, width, left, top, right, bottom) {
  let r = 0
  let g = 0
  let b = 0
  let count = 0
  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const index = (y * width + x) * 3
      r += data[index]
      g += data[index + 1]
      b += data[index + 2]
      count += 1
    }
  }
  return [Math.round(r / count), Math.round(g / count), Math.round(b / count)]
}

const FULL_SELECTION = { x: 0, y: 0, width: WIDTH, height: HEIGHT }
const FULL_BOUNDS = { x: 0, y: 0, width: WIDTH, height: HEIGHT }

test('mosaic: a 12px block grid averaged from the source, clipped to the rectangle', async () => {
  assert.equal(MOSAIC_CELL, 12)
  const source = await patternPng(WIDTH, HEIGHT)
  const { data: sourceData } = await sharp(source).raw().toBuffer({ resolveWithObject: true })
  const annotation = { kind: 'mosaic', points: [[10, 10], [50, 40]], color: '#ff3b30', width: 4 }
  const out = await composeCaptureCanvasExport(source, {
    captureBounds: FULL_BOUNDS,
    selection: FULL_SELECTION,
    annotations: [annotation]
  })
  assert.equal(out.annotationCount, 1)
  assert.equal(out.width, WIDTH)
  assert.equal(out.height, HEIGHT)
  const image = await decode(out.bytes)

  // Block (0,0): x 10..22, y 10..22 (blocks anchor at the rectangle top-left).
  const first = averageBlock(sourceData, WIDTH, 10, 10, 22, 22)
  assert.deepEqual(pixelAt(image, 16, 16), first)
  assert.deepEqual(pixelAt(image, 10, 10), first, 'first pixel of the block')
  assert.deepEqual(pixelAt(image, 21, 21), first, 'last pixel of the block')

  // Block (2,1): x 34..46, y 22..34.
  const second = averageBlock(sourceData, WIDTH, 34, 22, 46, 34)
  assert.deepEqual(pixelAt(image, 40, 28), second)

  // The right column is clipped at the rectangle (x 46..50 is only 4 wide).
  const edge = averageBlock(sourceData, WIDTH, 46, 10, 50, 22)
  assert.deepEqual(pixelAt(image, 47, 16), edge)
  assert.deepEqual(pixelAt(image, 49, 21), edge)
  assert.deepEqual(pixelAt(image, 46, 16), averageBlock(sourceData, WIDTH, 46, 10, 50, 22))

  // The block is flat and differs from the original gradient.
  assert.deepEqual(pixelAt(image, 11, 17), first)
  const original = sourcePixelAt(sourceData, WIDTH, 16, 16)
  assert.notDeepEqual(first, original)

  // Everything outside the mosaic rectangle is the untouched screenshot.
  assert.deepEqual(pixelAt(image, 9, 16), sourcePixelAt(sourceData, WIDTH, 9, 16))
  assert.deepEqual(pixelAt(image, 50, 16), sourcePixelAt(sourceData, WIDTH, 50, 16))
  assert.deepEqual(pixelAt(image, 20, 40), sourcePixelAt(sourceData, WIDTH, 20, 40))
})

test('mosaic: annotation order decides what the blocks cover', async () => {
  const source = await whitePng(60, 60)
  const options = { captureBounds: { x: 0, y: 0, width: 60, height: 60 }, selection: { x: 0, y: 0, width: 60, height: 60 } }
  const line = { kind: 'line', points: [[20, 20], [40, 20]], color: '#ff3b30', width: 4 }
  const mosaic = { kind: 'mosaic', points: [[15, 15], [45, 45]], color: '#ff3b30', width: 4 }

  // Line painted first: the mosaic samples the ORIGINAL white source and covers it.
  const covered = await decode((await composeCaptureCanvasExport(source, {
    ...options,
    annotations: [line, mosaic]
  })).bytes)
  assert.deepEqual(pixelAt(covered, 30, 20), [255, 255, 255])

  // Mosaic first: the line is composited on top of the pixelated raster.
  const onTop = await decode((await composeCaptureCanvasExport(source, {
    ...options,
    annotations: [mosaic, line]
  })).bytes)
  const over = pixelAt(onTop, 30, 20)
  assert.ok(over[0] > 190 && over[1] < 120 && over[2] < 120, 'the later line stays visible: ' + over)
})

test('mosaic: blocks sample the original screenshot even when earlier shapes are darker', async () => {
  const source = await whitePng(40, 40)
  const options = { captureBounds: { x: 0, y: 0, width: 40, height: 40 }, selection: { x: 0, y: 0, width: 40, height: 40 } }
  const rect = { kind: 'rect', points: [[0, 0], [40, 40]], color: '#000000', width: 20 }
  const mosaic = { kind: 'mosaic', points: [[10, 10], [30, 30]], color: '#ff3b30', width: 4 }
  const image = await decode((await composeCaptureCanvasExport(source, {
    ...options,
    annotations: [rect, mosaic]
  })).bytes)
  // The rect stroke covers the whole crop before the mosaic; the blocks average white.
  assert.deepEqual(pixelAt(image, 20, 20), [255, 255, 255])
})

test('mosaic: planCaptureCanvasExport shifts mosaic points into crop coordinates', () => {
  const plan = planCaptureCanvasExport({
    imageWidth: 200,
    imageHeight: 100,
    captureBounds: { x: 0, y: 0, width: 200, height: 100 },
    selection: { x: 20, y: 10, width: 120, height: 70 },
    annotations: [{ kind: 'mosaic', points: [[30, 20], [90, 60]], color: '#ff3b30', width: 4 }]
  })
  assert.equal(plan.annotations[0].kind, 'mosaic')
  assert.deepEqual(plan.annotations[0].points, [[10, 10], [70, 50]])
})

test('mosaic: the capture canvas annotation vocabulary accepts a two-point mosaic rect', () => {
  const normalized = normalizeCaptureCanvasAnnotation({
    kind: 'mosaic',
    points: [[10, 20], [30, 40]],
    color: '#FF3B30',
    width: 4
  })
  assert.deepEqual(normalized, { kind: 'mosaic', points: [[10, 20], [30, 40]], color: '#ff3b30', width: 4 })
  assert.equal(normalizeCaptureCanvasAnnotation({ kind: 'mosaic', points: [[10, 20]], color: '#ff3b30', width: 4 }), null)
  // The WebView's own blur type is not a wire kind; the native canvas emits 'mosaic'.
  assert.equal(normalizeCaptureCanvasAnnotation({ kind: 'blur', points: [[10, 20], [30, 40]], color: '#ff3b30', width: 4 }), null)
})

test('applyMosaicPixels clips an out-of-bounds mosaic instead of throwing', () => {
  const raster = Buffer.alloc(16 * 16 * 4, 255)
  const source = Buffer.alloc(16 * 16 * 4, 10)
  applyMosaicPixels(raster, source, 16, 16, { points: [[-5, -5], [5, 5]] })
  assert.deepEqual([...raster.subarray(0, 3)], [10, 10, 10])
  const outside = (10 * 16 + 10) * 4
  assert.deepEqual([...raster.subarray(outside, outside + 3)], [255, 255, 255])
})
