'use strict'

// The display-list helper that comes with `screenshot-desktop` is named after the bundled
// capture tool version (screenCapture_1.3.2.bat in 1.15.4, screenCapture_1.3.3.bat in 1.15.8).
// Pinning the name made a patch upgrade fail the packaged runtime probe with ENOENT
// (CI run 47828727918), so the contract is: discover the batch file in the installed package,
// newest version wins, and fail loudly when the package stops shipping one.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { resolveHelperFiles } = require('../main/services/native-display-list')

function makeHelperDirectory(names) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-display-helper-'))
  for (const name of names) fs.writeFileSync(path.join(directory, name), 'rem')
  return directory
}

test('the capture helper batch file is discovered by version, not pinned', (t) => {
  const directory = makeHelperDirectory(['screenCapture_1.3.2.bat', 'app.manifest'])
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  assert.deepEqual(resolveHelperFiles(directory), ['screenCapture_1.3.2.bat', 'app.manifest'])

  // A future screenshot-desktop version renames the file; the resolver must follow it.
  fs.writeFileSync(path.join(directory, 'screenCapture_1.3.3.bat'), 'rem')
  assert.deepEqual(resolveHelperFiles(directory), ['screenCapture_1.3.3.bat', 'app.manifest'])
})

test('the newest helper version wins when an upgrade left two batch files behind', (t) => {
  const directory = makeHelperDirectory([
    'screenCapture_1.3.9.bat',
    'screenCapture_1.3.10.bat',
    'app.manifest'
  ])
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  assert.equal(resolveHelperFiles(directory)[0], 'screenCapture_1.3.10.bat')
})

test('a package without the batch file fails loudly instead of copying nothing', (t) => {
  const directory = makeHelperDirectory(['app.manifest'])
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  assert.throws(() => resolveHelperFiles(directory), /screenCapture/)
})

test('the installed screenshot-desktop package still ships a helper this resolver finds', () => {
  // Guards the `require.resolve('screenshot-desktop/lib/win32/index.js')` subpath as well:
  // a release that moves its files would otherwise only fail in the packaged runtime probe.
  const directory = path.dirname(require.resolve('screenshot-desktop/lib/win32/index.js'))
  const [batch, manifest] = resolveHelperFiles(directory)
  assert.ok(fs.existsSync(path.join(directory, batch)), `${batch} is shipped by screenshot-desktop`)
  assert.ok(fs.existsSync(path.join(directory, manifest)), `${manifest} is shipped by screenshot-desktop`)
})
