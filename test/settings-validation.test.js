const test = require('node:test')
const assert = require('node:assert/strict')
const { assertSettingsPatch } = require('../main/services/settings-validation')
const { DEFAULT_SETTINGS } = require('../main/services/settings-defaults')

const template = {
  apiKey: '',
  theme: 'system',
  compact: false,
  screenshot: {
    historyLimit: 200,
    saveDirectory: '',
    watermark: { content: '', opacity: 80, color: '#ffffff', spacing: 30, fontSize: 24, rotation: 30, dateSuffix: false }
  },
  system: { gameMode: false },
  selectionToolbar: {
    order: [],
    prompts: { translate: '', explain: '' },
    conversation: { enabled: true, maxFollowUpTurns: 10, persist: false }
  }
}

test('accepts partial settings patches with matching types', () => {
  const patch = { compact: true, screenshot: { historyLimit: 500 }, system: { gameMode: true } }
  assert.equal(assertSettingsPatch(patch, template), patch)
})

test('rejects unknown and prototype-related settings', () => {
  assert.throws(() => assertSettingsPatch({ unknown: true }, template), /不支持的设置项/)
  const patch = Object.create(null)
  Object.defineProperty(patch, '__proto__', { value: {}, enumerable: true })
  assert.throws(() => assertSettingsPatch(patch, template), /不支持的设置项/)
})

test('rejects mismatched types and non-finite numbers', () => {
  assert.throws(() => assertSettingsPatch({ compact: 'yes' }, template), /类型无效/)
  assert.throws(() => assertSettingsPatch({ system: { gameMode: 'yes' } }, template), /类型无效/)
  assert.throws(() => assertSettingsPatch({ screenshot: { historyLimit: Infinity } }, template), /有限数字/)
})

test('bounds sensitive strings and array sizes', () => {
  assert.throws(() => assertSettingsPatch({ apiKey: `sk-${'a'.repeat(600)}` }, template), /内容过长/)
  assert.throws(() => assertSettingsPatch({ selectionToolbar: { order: Array(101).fill('copy') } }, template), /项目过多/)
})

test('accepts watermark settings patches and rejects invalid watermark values', () => {
  const watermark = { content: '仅供内部使用', opacity: 60, color: '#ffffff', spacing: 25, fontSize: 28, rotation: -30, dateSuffix: true }
  const patch = { screenshot: { watermark } }
  assert.equal(assertSettingsPatch(patch, template), patch)
  assert.equal(assertSettingsPatch({ screenshot: { watermark: { opacity: 50 } } }, template).screenshot.watermark.opacity, 50)
  assert.equal(assertSettingsPatch({ screenshot: { watermark: { dateSuffix: true } } }, template).screenshot.watermark.dateSuffix, true)
  assert.throws(() => assertSettingsPatch({ screenshot: { watermark: { unknown: 1 } } }, template), /不支持的设置项/)
  assert.throws(() => assertSettingsPatch({ screenshot: { watermark: { rotation: Infinity } } }, template), /有限数字/)
  assert.throws(() => assertSettingsPatch({ screenshot: { watermark: { content: 123 } } }, template), /类型无效/)
  assert.throws(() => assertSettingsPatch({ screenshot: { watermark: { dateSuffix: 'yes' } } }, template), /类型无效/)
})

test('accepts the annotation width patch and only enforces its type', () => {
  // The real patch template is DEFAULT_SETTINGS, so the default value added for
  // the screenshot thickness picker is what authorises this patch. The validator
  // checks the type only — the 2/4/8 whitelist lives in capture/annotation-style.js.
  assert.equal(
    assertSettingsPatch({ screenshot: { annotationWidth: 8 } }, DEFAULT_SETTINGS).screenshot.annotationWidth,
    8
  )
  assert.equal(DEFAULT_SETTINGS.screenshot.annotationWidth, 4)
  assert.throws(() => assertSettingsPatch({ screenshot: { annotationWidth: '8' } }, DEFAULT_SETTINGS), /类型无效/)
  assert.throws(() => assertSettingsPatch({ screenshot: { annotationWidth: Infinity } }, DEFAULT_SETTINGS), /有限数字/)
})

test('accepts the annotation colour patch and only enforces its type', () => {
  // A3（2026-10-14 方案 §1 C2/C4）：键先落 DEFAULT_SETTINGS，模板递归自动放行；主进程只校验
  // "是字符串"，#rrggbb 的形状与预设表都在渲染端（capture/annotation-style.js）归一。
  assert.equal(
    assertSettingsPatch({ screenshot: { annotationColor: '#123456' } }, DEFAULT_SETTINGS).screenshot.annotationColor,
    '#123456'
  )
  // 自定义色不设白名单：不在 7 个预设里的值同样是合法补丁。
  assert.equal(
    assertSettingsPatch({ screenshot: { annotationColor: '#0a0b0c' } }, DEFAULT_SETTINGS).screenshot.annotationColor,
    '#0a0b0c'
  )
  assert.equal(DEFAULT_SETTINGS.screenshot.annotationColor, '#ff3b30')
  assert.throws(() => assertSettingsPatch({ screenshot: { annotationColor: 0xff3b30 } }, DEFAULT_SETTINGS), /类型无效/)
  assert.throws(() => assertSettingsPatch({ screenshot: { annotationColor: null } }, DEFAULT_SETTINGS), /类型无效/)
})

test('accepts the per-tool style block and rejects unlisted tools or fields (B4/D7)', () => {
  // 模板递归就是白名单：annotationStyles 的每个工具块与字段都必须在 DEFAULT_SETTINGS 里登记，
  // 否则 settings:update 会直接拒绝 —— 这是"主进程只校验类型、白名单在渲染端"的例外：
  // 结构（有哪些键）在主进程，取值（2/4/8、预设 id）在 capture/annotation-style.js。
  const defaults = DEFAULT_SETTINGS.screenshot.annotationStyles
  // Brush plan (D2-B'): blur is now a registered style tool (its width is remembered).
  assert.deepEqual(Object.keys(defaults).sort(), ['arrow', 'blur', 'ellipse', 'highlight', 'line', 'pen', 'rect', 'serial', 'text'])
  assert.deepEqual(defaults.highlight, { color: '#ffcc00', width: 4, alpha: 'medium' })
  assert.deepEqual(defaults.blur, { color: '#ff3b30', width: 4 })
  assert.equal(defaults.rect.fill, 'none')

  const patch = { screenshot: { annotationStyles: { rect: { fill: 'solid', dash: 'dashed', radius: 8 } } } }
  assert.equal(assertSettingsPatch(patch, DEFAULT_SETTINGS).screenshot.annotationStyles.rect.fill, 'solid')
  // 部分补丁同样合法（settings:update 是深合并）。
  assert.equal(
    assertSettingsPatch({ screenshot: { annotationStyles: { pen: { width: 8 } } } }, DEFAULT_SETTINGS).screenshot.annotationStyles.pen.width,
    8
  )
  // 未登记的工具 / 字段 / 错误类型一律拒绝（select / watermark 仍不在样式白名单里）。
  assert.equal(assertSettingsPatch({ screenshot: { annotationStyles: { blur: { width: 8 } } } }, DEFAULT_SETTINGS).screenshot.annotationStyles.blur.width, 8)
  assert.throws(() => assertSettingsPatch({ screenshot: { annotationStyles: { select: { width: 4 } } } }, DEFAULT_SETTINGS), /不支持的设置项/)
  assert.throws(() => assertSettingsPatch({ screenshot: { annotationStyles: { pen: { fill: 'solid' } } } }, DEFAULT_SETTINGS), /不支持的设置项/)
  assert.throws(() => assertSettingsPatch({ screenshot: { annotationStyles: { pen: { width: '8' } } } }, DEFAULT_SETTINGS), /类型无效/)
  assert.throws(() => assertSettingsPatch({ screenshot: { annotationStyles: { rect: { fill: 3 } } } }, DEFAULT_SETTINGS), /类型无效/)
  assert.throws(() => assertSettingsPatch({ screenshot: { annotationStyles: { rect: { radius: Infinity } } } }, DEFAULT_SETTINGS), /有限数字/)
  assert.throws(() => assertSettingsPatch({ screenshot: { annotationStyles: { rect: false } } }, DEFAULT_SETTINGS), /必须是对象/)
})

test('accepts follow-up conversation patches and rejects broken shapes', () => {
  const patch = { selectionToolbar: { conversation: { enabled: false } } }
  assert.equal(assertSettingsPatch(patch, template), patch)
  assert.equal(assertSettingsPatch({ selectionToolbar: { conversation: { maxFollowUpTurns: 5 } } }, template)
    .selectionToolbar.conversation.maxFollowUpTurns, 5)
  assert.equal(assertSettingsPatch({ selectionToolbar: { conversation: { persist: true } } }, template)
    .selectionToolbar.conversation.persist, true)
  assert.throws(() => assertSettingsPatch({ selectionToolbar: { conversation: { persist: 'yes' } } }, template), /类型无效/)
  assert.throws(() => assertSettingsPatch({ selectionToolbar: { conversation: { unknown: 1 } } }, template), /不支持的设置项/)
  assert.throws(() => assertSettingsPatch({ selectionToolbar: { conversation: { enabled: 'yes' } } }, template), /类型无效/)
  assert.throws(() => assertSettingsPatch({ selectionToolbar: { conversation: { maxFollowUpTurns: '5' } } }, template), /类型无效/)
  // This is the shape a dotted data-switch would produce: a boolean where the
  // template holds an object. The settings page must not write it.
  assert.throws(() => assertSettingsPatch({ selectionToolbar: { conversation: false } }, template), /必须是对象/)
})

test('rejects an accelerator that could never register while keeping clearing legal', () => {
  const shortcutsTemplate = { ...template, shortcuts: { screenshot: '', chatSelectText: '', localSearch: '' } }
  assert.equal(assertSettingsPatch({ shortcuts: { screenshot: 'Ctrl+1' } }, shortcutsTemplate).shortcuts.screenshot, 'Ctrl+1')
  // Clearing a shortcut is a right-click action, so an empty value stays legal.
  assert.equal(assertSettingsPatch({ shortcuts: { chatSelectText: '' } }, shortcutsTemplate).shortcuts.chatSelectText, '')
  // "Process" is what an input method reports for the key that starts a
  // composition; it reached the store once and made every start log
  // `Shortcut registration failed: Process ...`.
  assert.throws(() => assertSettingsPatch({ shortcuts: { chatSelectText: 'Process' } }, shortcutsTemplate), /快捷键格式无效/)
  assert.throws(() => assertSettingsPatch({ shortcuts: { localSearch: 'Ctrl+' } }, shortcutsTemplate), /快捷键格式无效/)
  // Validation checks syntax only; canonicalising case/order is the migration's job.
  assert.equal(assertSettingsPatch({ shortcuts: { localSearch: 'alt+f' } }, shortcutsTemplate).shortcuts.localSearch, 'alt+f')
})

// Wave 0 froze these keys on 2026-10-10 so every later workstream can write them.
// Validation is type-only (the ranges live in the normalizer), so each key needs
// one accepted value and one rejected type here.
function patchFor(dottedPath, value) {
  const parts = dottedPath.split('.')
  const patch = {}
  let cursor = patch
  for (const part of parts.slice(0, -1)) cursor = cursor[part] = {}
  cursor[parts[parts.length - 1]] = value
  return patch
}

function readPath(settings, dottedPath) {
  return dottedPath.split('.').reduce((value, part) => value[part], settings)
}

test('accepts every Wave 0 frozen settings key with its declared type', () => {
  const accepted = [
    ['language', 'en-US'],
    ['screenshot.captureCursor', true],
    ['screenshot.hideMainWindowOnCapture', false],
    ['screenshot.shutterSound', false],
    ['screenshot.nameTemplate', '{date}-{time}'],
    ['screenshot.lastSaveDirectory', 'D:/shots'],
    ['screenshot.keepSerialAcrossCaptures', true],
    ['record.audioSystem', false],
    ['record.audioMicrophone', true],
    ['record.audioSystemGain', 0.5],
    ['record.audioMicrophoneGain', 2],
    ['pinned.clickThrough', true],
    ['shortcuts.screenshotQuickSave', 'Ctrl+Shift+S'],
    ['shortcuts.screenshotSaveAs', 'Ctrl+Alt+S'],
    ['shortcuts.togglePinClickThrough', 'Ctrl+Alt+P']
  ]

  for (const [dottedPath, value] of accepted) {
    const patch = patchFor(dottedPath, value)
    assert.equal(readPath(assertSettingsPatch(patch, DEFAULT_SETTINGS), dottedPath), value, `${dottedPath} should accept its declared type`)
  }
})

test('the capture auto-hide switch ships on and stays a strict boolean', () => {
  assert.equal(DEFAULT_SETTINGS.screenshot.hideMainWindowOnCapture, true)
  assert.equal(
    assertSettingsPatch({ screenshot: { hideMainWindowOnCapture: false } }, DEFAULT_SETTINGS).screenshot.hideMainWindowOnCapture,
    false
  )
  assert.throws(
    () => assertSettingsPatch({ screenshot: { hideMainWindowOnCapture: 'yes' } }, DEFAULT_SETTINGS),
    /类型无效/
  )
})

test('rejects a wrong type for every Wave 0 frozen settings key', () => {
  const rejected = [
    ['language', 1],
    ['screenshot.captureCursor', 'yes'],
    ['screenshot.hideMainWindowOnCapture', 'yes'],
    ['screenshot.shutterSound', 1],
    ['screenshot.nameTemplate', false],
    ['screenshot.lastSaveDirectory', 5],
    ['screenshot.keepSerialAcrossCaptures', 'true'],
    ['record.audioSystem', 'on'],
    ['record.audioMicrophone', 0],
    ['record.audioSystemGain', '1'],
    ['record.audioMicrophoneGain', true],
    ['pinned.clickThrough', 'yes'],
    ['shortcuts.screenshotQuickSave', true],
    ['shortcuts.screenshotSaveAs', 3],
    ['shortcuts.togglePinClickThrough', false]
  ]

  for (const [dottedPath, value] of rejected) {
    assert.throws(
      () => assertSettingsPatch(patchFor(dottedPath, value), DEFAULT_SETTINGS),
      /类型无效/,
      `${dottedPath} should reject ${JSON.stringify(value)}`
    )
  }
})

test('validation stays type-only: an out-of-range language is a normalizer concern', () => {
  const patch = { language: 'fr' }
  assert.equal(assertSettingsPatch(patch, DEFAULT_SETTINGS).language, 'fr')
})


// R2 (docs/plans/2026-11-03-recording-r1-r3-contracts.md §3): quality / countdown / lastMode are
// enums whose template leaf only proves the TYPE. The write path must reject an illegal value
// instead of persisting it and repairing it on read.
test('the R2 recording enums are rejected on the write path', () => {
  assert.equal(assertSettingsPatch({ record: { quality: 'ultra' } }, DEFAULT_SETTINGS).record.quality, 'ultra')
  assert.equal(assertSettingsPatch({ record: { countdown: 0 } }, DEFAULT_SETTINGS).record.countdown, 0)
  assert.equal(assertSettingsPatch({ record: { countdown: 5 } }, DEFAULT_SETTINGS).record.countdown, 5)
  assert.equal(assertSettingsPatch({ record: { lastMode: 'region' } }, DEFAULT_SETTINGS).record.lastMode, 'region')

  const rejected = [
    [{ record: { quality: 'insane' } }, /record\.quality/],
    [{ record: { quality: 4 } }, /record\.quality/],
    [{ record: { countdown: 2 } }, /record\.countdown/],
    [{ record: { countdown: '3' } }, /record\.countdown/],
    [{ record: { lastMode: 'window' } }, /record\.lastMode/],
    [{ record: { lastMode: true } }, /record\.lastMode/]
  ]
  for (const [patch, message] of rejected) {
    assert.throws(() => assertSettingsPatch(patch, DEFAULT_SETTINGS), message, JSON.stringify(patch))
  }
})

test('a caller-supplied domain validator still wins for the R2 enum paths', () => {
  // The built-ins are merged UNDER the caller's map (the region-presets hook must keep working
  // unchanged); a caller may therefore replace the whole contract for a path.
  const seen = []
  const domainValidators = new Map([['record.quality', (value) => { seen.push(value) }]])
  assertSettingsPatch({ record: { quality: 'anything' } }, DEFAULT_SETTINGS, { domainValidators })
  assert.deepEqual(seen, ['anything'])
})

test('the R2 recording text fields are length-bounded', () => {
  assert.equal(
    assertSettingsPatch({ record: { audioMicrophoneDeviceId: 'device-1' } }, DEFAULT_SETTINGS).record.audioMicrophoneDeviceId,
    'device-1'
  )
  assert.throws(
    () => assertSettingsPatch({ record: { audioMicrophoneDeviceId: 'x'.repeat(257) } }, DEFAULT_SETTINGS),
    /内容过长/
  )
  assert.throws(
    () => assertSettingsPatch({ record: { lastDisplayId: 'x'.repeat(129) } }, DEFAULT_SETTINGS),
    /内容过长/
  )
})
