'use strict'

// Rasterises the toolbar's Bootstrap Icons SVGs into alpha-mask PNGs for the
// native selection toolbar (native/selection-host).
//
// The Electron strip paints the SVGs through a CSS `mask`, so the ink follows
// `currentColor`. Native/selection-host instead decodes a white/alpha PNG and
// tints it per theme at draw time. The generated PNGs are committed, so a plain
// `cargo build` needs neither Node nor sharp; this script only has to run when
// the icon set changes.
//
// Usage: node scripts/build-selection-icons.js [--check]
//   --check  exit non-zero if a committed PNG is missing or stale

const { readFileSync, mkdirSync, writeFileSync, existsSync } = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const SOURCE = path.join(ROOT, 'toolbar', 'icons')
const OUTPUT = path.join(ROOT, 'native', 'selection-host', 'assets')
const SIZE = 48
// toolbar.js maps an unknown action icon to `stars`; keep the same asset names.
const ICONS = ['copy', 'search', 'translate', 'lightbulb', 'stars', 'box-arrow-up-right']

async function rasterise(name) {
  // Lazy require: --check and the "nothing to do" path shouldn't need sharp.
  const sharp = require('sharp')
  const svg = readFileSync(path.join(SOURCE, `${name}.svg`))
  return sharp(svg, { density: 288 })
    .resize(SIZE, SIZE, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png({ compressionLevel: 9, palette: false })
    .toBuffer()
}

async function main() {
  const check = process.argv.includes('--check')
  mkdirSync(OUTPUT, { recursive: true })
  let stale = 0
  for (const name of ICONS) {
    const target = path.join(OUTPUT, `${name}.png`)
    const png = await rasterise(name)
    const previous = existsSync(target) ? readFileSync(target) : null
    if (check) {
      if (!previous || !previous.equals(png)) {
        process.stderr.write(`stale icon asset: ${path.relative(ROOT, target)} (run node scripts/build-selection-icons.js)\n`)
        stale += 1
      }
      continue
    }
    if (!previous || !previous.equals(png)) {
      writeFileSync(target, png)
      process.stdout.write(`wrote ${path.relative(ROOT, target)} (${png.length} B)\n`)
    }
  }
  if (check && stale) process.exit(1)
  if (!check) process.stdout.write(`icons ready in ${path.relative(ROOT, OUTPUT)}\n`)
}

main().catch((error) => {
  process.stderr.write(`icon build failed: ${error && error.stack ? error.stack : String(error)}\n`)
  process.exit(1)
})
