const { execFile } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

// screenshot-desktop names its helper after the bundled capture tool version
// (screenCapture_1.3.2.bat in 1.15.4, screenCapture_1.3.3.bat in 1.15.8), so the name
// must be discovered instead of pinned: a patch upgrade otherwise breaks the first
// display query with ENOENT (CI run 47828727918, "Verify strict Electron runtime").
const HELPER_MANIFEST = 'app.manifest'

function compareHelperVersions(left, right) {
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const delta = (a[index] || 0) - (b[index] || 0)
    if (delta !== 0) return delta
  }
  return 0
}

function resolveHelperFiles(sourceDirectory) {
  const batch = fs.readdirSync(sourceDirectory)
    .map((name) => {
      const match = /^screenCapture_(.+)\.bat$/.exec(name)
      return match ? { name, version: match[1] } : null
    })
    .filter(Boolean)
    .sort((left, right) => compareHelperVersions(left.version, right.version))
    .pop()
  if (!batch) throw new Error('screenshot-desktop 未提供 screenCapture 批处理文件')
  return [batch.name, HELPER_MANIFEST]
}

function prepareCaptureHelper() {
  const sourceDirectory = path.dirname(require.resolve('screenshot-desktop/lib/win32/index.js'))
  const tempDirectory = path.join(os.tmpdir(), 'screenCapture')
  const helperFiles = resolveHelperFiles(sourceDirectory)
  fs.mkdirSync(tempDirectory, { recursive: true })

  for (const fileName of helperFiles) {
    const target = path.join(tempDirectory, fileName)
    if (!fs.existsSync(target)) fs.copyFileSync(path.join(sourceDirectory, fileName), target)
  }

  return {
    directory: tempDirectory,
    batchFile: path.join(tempDirectory, helperFiles[0])
  }
}

function listNativeDisplays(parseDisplaysOutput) {
  if (typeof parseDisplaysOutput !== 'function') {
    return Promise.reject(new Error('无法解析 Windows 显示器列表'))
  }

  let helper
  try {
    helper = prepareCaptureHelper()
  } catch (error) {
    return Promise.reject(error)
  }

  return new Promise((resolve, reject) => {
    execFile(
      process.env.ComSpec || 'cmd.exe',
      ['/d', '/s', '/c', helper.batchFile, '/list'],
      { cwd: helper.directory, windowsHide: true, timeout: 5000 },
      (error, stdout) => {
        if (error) {
          reject(error)
          return
        }
        try {
          resolve(parseDisplaysOutput(String(stdout || '')))
        } catch (parseError) {
          reject(parseError)
        }
      }
    )
  })
}

// resolveHelperFiles is exported for the contract test: the helper name is versioned by
// screenshot-desktop and must be discovered, not pinned.
module.exports = { listNativeDisplays, resolveHelperFiles }
