const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { FuseV1Options } = require('@electron/fuses')
const { assertFuseStates } = require('../scripts/verify-electron-fuses')

const root = path.join(__dirname, '..')
const powershell = 'powershell.exe'

function runPowerShell(script, args = [], env = process.env) {
  return spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], {
    cwd: root,
    env,
    encoding: 'utf8'
  })
}

function createFakeRelease(version = '2.1.0-beta.0') {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'highlighter-release-gate-'))
  fs.mkdirSync(path.join(dist, 'win-unpacked'))
  // The verifier also demands the packaged clipboard sidecar and its build identity
  // (scripts/verify-release.ps1:61-62), so the fake release carries them too.
  const clipboardDir = path.join(dist, 'win-unpacked', 'resources', 'native', 'clipboard')
  fs.mkdirSync(clipboardDir, { recursive: true })
  fs.writeFileSync(path.join(clipboardDir, 'HighlighterClipboard.exe'), 'sidecar')
  // The Rust selection host is part of the packaged native payload (verify-release.ps1).
  const selectionHostDir = path.join(dist, 'win-unpacked', 'resources', 'native', 'selection-host')
  fs.mkdirSync(selectionHostDir, { recursive: true })
  fs.writeFileSync(path.join(selectionHostDir, 'HighlighterSelectionHost.exe'), 'sidecar')
  fs.writeFileSync(path.join(clipboardDir, 'build-info.json'), JSON.stringify({ version }))
  const batteryDir = path.join(dist, 'win-unpacked', 'resources', 'native', 'device-battery')
  fs.mkdirSync(batteryDir, { recursive: true })
  const pe = Buffer.alloc(0x46)
  pe.writeUInt16LE(0x5a4d, 0)
  pe.writeInt32LE(0x40, 0x3c)
  pe.writeUInt32LE(0x4550, 0x40)
  pe.writeUInt16LE(0x8664, 0x44)
  fs.writeFileSync(path.join(batteryDir, 'HighlighterDeviceBattery.exe'), pe)
  fs.writeFileSync(path.join(dist, `Highlighter-Setup-${version}.exe`), 'setup')
  fs.writeFileSync(path.join(dist, `Highlighter-${version}-portable.exe`), 'portable')
  fs.writeFileSync(path.join(dist, `Highlighter-Setup-${version}.exe.blockmap`), 'blockmap')
  fs.writeFileSync(path.join(dist, 'win-unpacked', 'Highlighter.exe'), 'main')
  fs.writeFileSync(path.join(dist, 'beta.yml'), `version: ${version}\npath: Highlighter-Setup-${version}.exe\n`)
  fs.writeFileSync(path.join(dist, 'sbom.cdx.json'), JSON.stringify({
    bomFormat: 'CycloneDX',
    metadata: { component: { version } }
  }))
  return dist
}

test('release fuse policy rejects drift from the packaged runtime policy', () => {
  const wire = {
    version: '1',
    [FuseV1Options.RunAsNode]: 48,
    [FuseV1Options.EnableCookieEncryption]: 49,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: 48,
    [FuseV1Options.EnableNodeCliInspectArguments]: 48,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: 49,
    [FuseV1Options.OnlyLoadAppFromAsar]: 49,
    [FuseV1Options.LoadBrowserProcessSpecificV8Snapshot]: 48,
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: 49
  }
  assert.equal(assertFuseStates(wire).length, 8)
  assert.throws(() => assertFuseStates({ ...wire, [FuseV1Options.RunAsNode]: 49 }), /RunAsNode expected off/)
})

test('release verifier requires both artifacts and writes auditable hashes', { skip: process.platform !== 'win32' }, (t) => {
  const dist = createFakeRelease()
  t.after(() => fs.rmSync(dist, { recursive: true, force: true }))
  const result = runPowerShell(path.join(root, 'scripts', 'verify-release.ps1'), [
    '-DistDir', dist,
    '-ExpectedVersion', '2.1.0-beta.0',
    '-SkipFuseVerification'
  ])
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  const hashes = fs.readFileSync(path.join(dist, 'SHA256SUMS.txt'), 'utf8')
  assert.match(hashes, /Highlighter-Setup-2\.1\.0-beta\.0\.exe/)
  assert.match(hashes, /Highlighter-2\.1\.0-beta\.0-portable\.exe/)
  assert.match(hashes, /sbom\.cdx\.json/)
})

test('release verifier rejects a mismatched manifest version', { skip: process.platform !== 'win32' }, (t) => {
  const dist = createFakeRelease()
  t.after(() => fs.rmSync(dist, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dist, 'beta.yml'), 'version: 9.9.9\npath: wrong.exe\n')
  const result = runPowerShell(path.join(root, 'scripts', 'verify-release.ps1'), [
    '-DistDir', dist,
    '-ExpectedVersion', '2.1.0-beta.0',
    '-SkipFuseVerification'
  ])
  assert.notEqual(result.status, 0)
  assert.match(`${result.stdout}\n${result.stderr}`, /No update manifest matches version/)
})

test('signing preparation validates PFX secrets without writing them', { skip: process.platform !== 'win32' }, () => {
  const env = {
    ...process.env,
    WIN_SIGNING_PROVIDER: 'pfx',
    WIN_SIGNING_PUBLISHER: 'Highlighter Test',
    WIN_CSC_LINK: 'sensitive-pfx-link',
    WIN_CSC_KEY_PASSWORD: 'sensitive-password'
  }
  const result = runPowerShell(path.join(root, 'scripts', 'prepare-release-signing.ps1'), [], env)
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  assert.equal(result.stdout.trim(), 'electron-builder.release.cjs')
  assert.doesNotMatch(result.stdout, /sensitive/)
})

test('signing preparation emits Azure metadata without credentials', { skip: process.platform !== 'win32' }, (t) => {
  const output = path.join(os.tmpdir(), `highlighter-azure-signing-${process.pid}.json`)
  t.after(() => fs.rmSync(output, { force: true }))
  const env = {
    ...process.env,
    WIN_SIGNING_PROVIDER: 'azure',
    WIN_SIGNING_PUBLISHER: 'Highlighter Test',
    WIN_AZURE_ENDPOINT: 'https://example.codesigning.azure.net',
    WIN_AZURE_CERTIFICATE_PROFILE: 'highlighter-profile',
    WIN_AZURE_CODE_SIGNING_ACCOUNT: 'highlighter-account',
    AZURE_TENANT_ID: 'tenant-id',
    AZURE_CLIENT_ID: 'client-id',
    AZURE_CLIENT_SECRET: 'sensitive-client-secret'
  }
  const result = runPowerShell(path.join(root, 'scripts', 'prepare-release-signing.ps1'), ['-OutputPath', output], env)
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  const config = fs.readFileSync(output, 'utf8')
  assert.match(config, /highlighter-profile/)
  assert.match(config, /electron-builder\.release\.cjs/)
  assert.doesNotMatch(config, /sensitive-client-secret|tenant-id|client-id/)
})

test('release workflows enforce version, native, signing, integrity, and draft gates', () => {
  const ci = fs.readFileSync(path.join(root, '.github', 'workflows', 'windows-ci.yml'), 'utf8')
  const release = fs.readFileSync(path.join(root, '.github', 'workflows', 'release.yml'), 'utf8')
  const unsigned = fs.readFileSync(path.join(root, '.github', 'workflows', 'unsigned-release.yml'), 'utf8')
  const promote = fs.readFileSync(path.join(root, '.github', 'workflows', 'promote-release.yml'), 'utf8')
  const config = require('../electron-builder.release.cjs')
  const expectedChannel = require('../package.json').version.match(/-(alpha|beta)(?:\.|$)/)?.[1] || 'latest'
  assert.match(ci, /npm run audit:dependencies/)
  assert.match(ci, /npm run check:version/)
  assert.match(ci, /npm run test:e2e/)
  assert.match(ci, /npm run test:coverage/)
  assert.match(ci, /npm run test:long-capture/)
  assert.match(ci, /HIGHLIGHTER_REQUIRE_NATIVE_RUNTIME/)
  assert.match(ci, /HIGHLIGHTER_REQUIRE_CAPTURE_RUNTIME/)
  assert.match(ci, /npm run verify:package/)
  assert.match(release, /environment: release/)
  assert.match(release, /HIGHLIGHTER_REQUIRE_CAPTURE_RUNTIME/)
  assert.match(release, /npm run audit:dependencies/)
  assert.match(release, /npm run test:e2e/)
  assert.match(release, /npm run test:coverage/)
  assert.match(release, /npm run verify:release/)
  assert.match(release, /gh release create .*--draft/)
  assert.match(release, /--prerelease/)
  assert.match(release, /Refusing to replace assets on published release/)
  assert.doesNotMatch(release, /dist\/\*\.yml/)
  assert.match(unsigned, /gh release upload \$tag @assets --clobber/)
  assert.match(unsigned, /--draft=false/)
  assert.doesNotMatch(unsigned, /refusing to overwrite/)
  assert.match(promote, /workflow_dispatch/)
  assert.match(promote, /verify-hardware-matrix\.js --version .* --source-commit/)
  assert.match(promote, /verify-promotion-assets\.ps1/)
  assert.match(promote, /gh release edit .*--draft=false/)
  assert.equal(config.forceCodeSigning, true)
  assert.equal(config.publish.channel, expectedChannel)
  assert.equal(config.extraMetadata.main, 'main/packaged-entry.js')
  assert.equal(config.electronFuses.enableEmbeddedAsarIntegrityValidation, true)
  assert.equal(config.electronFuses.onlyLoadAppFromAsar, true)
  assert.equal(config.electronFuses.loadBrowserProcessSpecificV8Snapshot, false)
})

test('release verifier launches the packaged executable before accepting artifacts', () => {
  const verifier = fs.readFileSync(path.join(root, 'scripts', 'verify-release.ps1'), 'utf8')
  const startupProbe = fs.readFileSync(path.join(root, 'scripts', 'verify-packaged-startup.ps1'), 'utf8')
  const packagedEntry = fs.readFileSync(path.join(root, 'main', 'packaged-entry.js'), 'utf8')
  assert.match(verifier, /verify-packaged-startup\.ps1/)
  assert.match(verifier, /verify-packaged-startup\.ps1'\) -ExecutablePath \$portable\.FullName/)
  assert.match(startupProbe, /--highlighter-packaged-startup-probe/)
  assert.match(startupProbe, /WaitForExit/)
  assert.match(startupProbe, /ExitCode -ne 0/)
  assert.match(packagedEntry, /process\.argv\.includes\(STARTUP_PROBE_SWITCH\)/)
  assert.match(packagedEntry, /app\.whenReady\(\)[\s\S]*app\.quit\(\)/)
  assert.match(packagedEntry, /else \{[\s\S]*require\('\.\.\/main\.js'\)/)
})
