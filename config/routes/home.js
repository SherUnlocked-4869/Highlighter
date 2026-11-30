// S14 / D2-2（Wave 8.5）：`config/config.js` 按路由拆分。
// 路由 home（快捷功能）。

const functionGroups = {
  screenshot: [
    ['screenshot', 'config.function.screenshot', 'icons/screenshot.svg', 'config.function.screenshot-description'],
    ['screenshotDelay', 'config.function.screenshot-delay', 'icons/timer.svg', 'config.function.screenshot-delay-description'],
    ['screenshotFixed', 'config.function.screenshot-fixed', '../capture/icons/pin.svg', 'config.function.screenshot-fixed-description'],
    ['screenshotOcr', 'config.function.screenshot-ocr', '../capture/icons/ocr.svg', 'config.function.screenshot-ocr-description'],
    ['screenshotTable', 'config.function.screenshot-table', '../capture/icons/table.svg', 'config.function.screenshot-table-description'],
    ['screenshotQr', 'config.function.screenshot-qr', '../capture/icons/qr.svg', 'config.function.screenshot-qr-description'],
    ['screenshotOcrTranslate', 'config.function.screenshot-ocr-translate', '../capture/icons/translate.svg', 'config.function.screenshot-ocr-translate-description'],
    ['screenshotCopy', 'config.function.screenshot-copy', '../capture/icons/copy.svg', 'config.function.screenshot-copy-description'],
    ['screenshotLong', 'config.function.screenshot-long', '../capture/icons/long-capture.svg', 'config.function.screenshot-long-description'],
    ['screenshotFullScreen', 'config.function.screenshot-full-screen', 'icons/fullscreen.svg', 'config.function.screenshot-full-screen-description'],
    ['screenshotFocusedWindow', 'config.function.screenshot-focused-window', 'icons/focus.svg', 'config.function.screenshot-focused-window-description']
  ],
  ai: [
    ['chat', 'config.function.chat', 'icons/robot.svg', 'config.function.chat-description'],
    ['chatSelectText', 'config.function.chat-select-text', 'icons/text-style-one.svg', 'config.function.chat-select-text-description'],
    ['explainClipboard', 'config.function.explain-clipboard', 'icons/robot.svg', 'config.function.explain-clipboard-description']
  ],
  translation: [
    ['translation', 'config.function.translation', '../capture/icons/translate.svg', 'config.function.translation-description'],
    ['translationSelectText', 'config.function.translation-select-text', 'icons/translation.svg', 'config.function.translation-select-text-description']
  ],
  video: [
    ['videoRecord', 'config.function.video-record', '../capture/icons/record.svg', 'config.function.video-record-description'],
    // Recording workbench (W4): the studio itself plus the three quick-entry
    // commands the recording domain exposes. Listing them here feeds both the
    // video tab and the shortcuts tab, so the five new record commands have a
    // recorder row without a second table.
    ['openRecording', 'config.function.open-recording', '../capture/icons/record.svg', 'config.function.open-recording-description'],
    ['recordRegion', 'config.function.record-region', '../capture/icons/select.svg', 'config.function.record-region-description'],
    ['recordFullscreen', 'config.function.record-fullscreen', '../capture/icons/record.svg', 'config.function.record-fullscreen-description'],
    ['recordPauseResume', 'config.function.record-pause-resume', 'icons/timer.svg', 'config.function.record-pause-resume-description'],
    ['recordFinish', 'config.function.record-finish', '../capture/icons/save.svg', 'config.function.record-finish-description']
  ],
  search: [
    ['localSearch', 'config.function.local-search', 'icons/search.svg', 'config.function.local-search-description']
  ],
  other: [
    ['openClipboardHistory', 'clipboard.title', 'icons/history.svg', 'clipboard.description'],
    ['fixedContent', 'config.function.fixed-content', '../capture/icons/pin.svg', 'config.function.fixed-content-description'],
    ['fullScreenDraw', 'config.function.full-screen-draw', 'icons/draw.svg', 'config.function.full-screen-draw-description'],
    ['toggleFixedContentVisibility', 'config.function.toggle-fixed-content-visibility', 'icons/preview.svg', 'config.function.toggle-fixed-content-visibility-description'],
    ['openImageSaveFolder', 'config.function.open-image-save-folder', 'icons/folder-open.svg', 'config.function.open-image-save-folder-description'],
    ['openCaptureHistory', 'config.function.open-capture-history', 'icons/history.svg', 'config.function.open-capture-history-description'],
    ['screenshotQuickSave', 'config.function.screenshot-quick-save', '../capture/icons/save.svg', 'config.function.screenshot-quick-save-description'],
    ['screenshotSaveAs', 'config.function.screenshot-save-as', '../capture/icons/save.svg', 'config.function.screenshot-save-as-description'],
    ['togglePinClickThrough', 'config.function.toggle-pin-click-through', '../capture/icons/pin.svg', 'config.function.toggle-pin-click-through-description'],
    ['toggleTranslationProxy', 'config.function.toggle-translation-proxy', 'icons/lightning.svg', 'config.function.toggle-translation-proxy-description']
  ]
}

let homeTab = 'screenshot'
let cancelShortcutRecording = null

const homeTabs = [
  ['screenshot', 'config.group.screenshot'], ['video', 'config.group.video'],
  ['translation', 'config.group.translation'], ['ai', 'config.group.ai'],
  ['search', 'config.route.local-search'], ['other', 'config.group.other'],
  ['shortcuts', 'config.home.tab-shortcuts']
]

// A06 (docs/reviews/2026-11-24-windows-product-architecture-review.md): a manual first
// launch lands on this page, so the "first minute" path lives here - one skippable card
// with the three things a new install cannot guess (capture once, bind the shortcuts,
// decide about usage statistics). The card is rendered only while
// system.firstRunGuidanceDone is not true; a login launch starts to the tray and never
// creates this window, so it cannot show the card by accident.
function firstRunGuidancePending() {
  return settings?.system?.firstRunGuidanceDone !== true
}

function firstRunGuidanceMarkup() {
  const actions = [
    ['try-screenshot', 'config.first-run.try-screenshot', 'button'],
    ['shortcuts', 'config.first-run.shortcuts', 'button'],
    ['usage-on', 'config.first-run.usage-on', 'button'],
    ['usage-off', 'config.first-run.usage-off', 'button subtle']
  ]
  return `<section class="card first-run-card" data-testid="first-run-guidance"><div class="first-run-head"><h3 class="section-title">${t('config.first-run.title')}</h3><button type="button" class="button subtle" data-first-run="dismiss">${t('config.first-run.dismiss')}</button></div><p class="section-note">${t('config.first-run.description')}</p><div class="action-group">${actions.map(([action, key, className]) => `<button type="button" class="${className}" data-first-run="${action}">${t(key)}</button>`).join('')}</div></section>`
}

function bindFirstRunGuidance() {
  // Answering either usage question completes the guidance (the card disappears); the
  // capture and the shortcut tab only point somewhere, so the card stays and the other
  // steps keep their one click. The dismiss entry leaves usage untouched.
  const complete = (patch, message) => updateSettings(patch, message)
    .then(() => {
      if (currentRoute !== 'home') return
      renderHome()
      document.querySelector(`[data-home-tab="${homeTab}"]`)?.focus()
    })
    .catch((error) => toast(errorMessage(error)))
  document.querySelectorAll('[data-first-run]').forEach((button) => {
    button.onclick = () => {
      const action = button.dataset.firstRun
      if (action === 'try-screenshot') {
        // The command the tray, the hotkey and the quick-function row all use.
        window.electronAPI.executeFunction('screenshot').catch((error) => toast(errorMessage(error)))
        return
      }
      if (action === 'shortcuts') {
        homeTab = 'shortcuts'
        renderHome()
        document.querySelector('[data-home-tab="shortcuts"]')?.focus({ preventScroll: true })
        return
      }
      if (action === 'dismiss') {
        complete({ system: { firstRunGuidanceDone: true } }, '')
        return
      }
      complete({ usage: { enabled: action === 'usage-on' }, system: { firstRunGuidanceDone: true } }, t('config.first-run.usage-saved'))
    }
  })
}

function captureWorkbenchMarkup() {
  const [name, label, icon, description] = functionGroups.screenshot[0]
  const quickLinks = [
    ['history', 'config.route.history', 'icons/history.svg'],
    ['recording', 'config.route.recording', '../capture/icons/record.svg'],
    ['clipboard-history', 'clipboard.title', '../capture/icons/copy.svg']
  ]
  return `<div class="workbench-top">
    <section class="capture-feature" aria-labelledby="captureFeatureTitle">
      <div class="capture-feature-copy">
        <h2 id="captureFeatureTitle">${t(label)}</h2><p>${t(description)}</p>
        <div class="action-group"><button type="button" class="function-launch capture-launch" data-function="${name}">${iconMarkup(icon)}${t('config.workspace.start-capture')}</button>${shortcutButton(name, settings.shortcuts[name] || '', t(label))}</div>
      </div>
      <div class="capture-illustration" aria-hidden="true"><div class="capture-preview"><i></i><i></i><i></i></div><div class="capture-selection"><i></i><i></i><i></i><i></i></div></div>
    </section>
    <section class="quick-access" aria-labelledby="quickAccessTitle">
      <h2 id="quickAccessTitle">${t('config.workspace.quick-access')}</h2>
      ${quickLinks.map(([route, key, iconPath]) => `<button type="button" data-workbench-route="${route}">${iconMarkup(iconPath)}<span>${t(key)}</span><span aria-hidden="true">→</span></button>`).join('')}
    </section>
  </div>`
}

function homeFunctionMarkup([name, label, icon, description], shortcutsOnly = false) {
  const title = t(label)
  const shortcut = shortcutButton(name, settings.shortcuts[name] || '', title)
  if (shortcutsOnly) {
    return `<div class="function-row shortcut-row">${iconMarkup(icon)}<span>${title}</span>${shortcut}</div>`
  }
  return `<div class="function-row tool-tile"><button type="button" class="function-launch" data-function="${name}">
    <span class="tool-icon">${iconMarkup(icon)}</span><span class="tool-name">${title}</span><span class="tool-description">${t(description)}</span>
  </button>${shortcut}</div>`
}

function openCaptureDelayDialog() {
  const dialog = openModal(`<form class="capture-delay-form">
    <div class="modal-head"><div><h3 id="captureDelayTitle">${t('config.function.screenshot-delay')}</h3><p id="captureDelayHint">${t('config.workspace.delay-description')}</p></div></div>
    <label for="captureDelaySeconds">${t('config.home.delay-prompt')}</label>
    <input class="input" id="captureDelaySeconds" type="number" min="0" max="3600" step="any" value="3" required autofocus aria-describedby="captureDelayHint">
    <div class="action-group action-group-end"><button type="button" class="button" data-cancel>${t('config.workspace.cancel')}</button><button type="submit" class="button primary">${t('config.workspace.start-capture')}</button></div>
  </form>`, 'captureDelayTitle')
  dialog.querySelector('[data-cancel]').onclick = () => dialog.close()
  dialog.querySelector('form').onsubmit = async (event) => {
    event.preventDefault()
    const seconds = dialog.querySelector('#captureDelaySeconds').valueAsNumber
    dialog.close()
    try {
      await window.electronAPI.executeFunction('screenshotDelay', { seconds })
      toast(t('config.home.delay-toast', { seconds }))
    } catch (error) { toast(errorMessage(error)) }
  }
}

function renderHome() {
  cancelShortcutRecording?.()
  const isCapture = homeTab === 'screenshot'
  const shortcutsOnly = homeTab === 'shortcuts'
  const columns = shortcutsOnly
    ? homeTabs.filter(([id]) => id !== 'shortcuts').map(([id, label]) => `<section class="card shortcut-group"><h3>${t(label)}</h3>${functionGroups[id].map((entry) => homeFunctionMarkup(entry, true)).join('')}</section>`).join('')
    : functionGroups[homeTab].slice(isCapture ? 1 : 0).map((entry) => homeFunctionMarkup(entry)).join('')
  view.innerHTML = `<div class="page workbench">
    ${pageHeader(t('config.workspace.title'), t('config.home.description'))}
    <section class="section workbench-tools" aria-labelledby="workbenchToolsTitle">
      <h2 class="section-title" id="workbenchToolsTitle">${t('config.workspace.tools')}</h2>
      <div class="tabs workbench-tabs">${homeTabs.map(([key, label]) => `<button type="button" data-home-tab="${key}" aria-pressed="${homeTab === key}">${t(label)}</button>`).join('')}</div>
      ${isCapture ? captureWorkbenchMarkup() : ''}
      ${isCapture && firstRunGuidancePending() ? firstRunGuidanceMarkup() : ''}
      ${shortcutsOnly ? `<p class="section-note">${t('config.settings-hotkeys.description')}</p>` : ''}
      <div class="${shortcutsOnly ? 'shortcut-groups' : 'tool-tiles'}">${columns}</div>
    </section>
  </div>`
  document.querySelectorAll('[data-home-tab]').forEach((button) => {
    button.onclick = () => {
      homeTab = button.dataset.homeTab
      renderHome()
      document.querySelector(`[data-home-tab="${homeTab}"]`)?.focus({ preventScroll: true })
    }
  })
  document.querySelectorAll('[data-workbench-route]').forEach((button) => {
    button.onclick = () => {
      navigate(button.dataset.workbenchRoute)
      view.focus({ preventScroll: true })
    }
  })
  document.querySelectorAll('[data-function]').forEach((button) => button.onclick = async () => {
    let name = button.dataset.function
    if (name === 'screenshotDelay') return openCaptureDelayDialog()
    if (name === 'chatSelectText') name = 'chat'
    if (name === 'translationSelectText') name = 'translation'
    try { await window.electronAPI.executeFunction(name) }
    catch (error) { toast(errorMessage(error)) }
  })
  bindFirstRunGuidance()
  bindShortcutRecorders()
}

function bindShortcutRecorders() {
  const keys = window.shortcutKeys
  document.querySelectorAll('[data-shortcut]').forEach((button) => {
    button.onclick = (event) => {
      event.stopPropagation()
      const shortcutName = button.dataset.shortcut
      const restoreLabel = () => { button.textContent = settings.shortcuts[shortcutName] || t('config.shortcut.unset') }
      if (button.dataset.recording === 'true') return
      button.dataset.recording = 'true'
      button.textContent = t('config.shortcut.recording')
      const handler = async (keyEvent) => {
        keyEvent.preventDefault(); keyEvent.stopPropagation()
        // While an input method composes, the browser reports Process /
        // Unidentified for the physical key. Recording that value is how the
        // invalid "Process" accelerator was written before, so keep waiting for
        // a usable key instead of closing the recorder.
        if (keys.isIgnoredRecordingEvent(keyEvent)) return
        if (keyEvent.key === 'Escape') { restoreLabel(); cleanup(); return }
        if (keys.isModifierOnlyKey(keyEvent.key)) return
        const accelerator = keys.acceleratorFromKeyboardEvent(keyEvent)
        if (!accelerator || !keys.isRecordableShortcut(accelerator)) {
          cleanup()
          restoreLabel()
          toast(keys.describeShortcutRejection(accelerator || keyEvent.key))
          return
        }
        cleanup()
        const shortcuts = { ...settings.shortcuts, [shortcutName]: accelerator }
        try {
          await updateSettings({ shortcuts }, '')
        } catch (error) {
          restoreLabel()
          toast(errorMessage(error))
          return
        }
        const presentation = shortcutPresentation(shortcutName, accelerator)
        if (currentRoute === 'home' && button.isConnected) {
          const restoreFocus = document.activeElement === button
          renderRoute()
          if (restoreFocus) document.querySelector(`[data-shortcut="${shortcutName}"]`)?.focus({ preventScroll: true })
        }
        toast(presentation.message || t('config.shortcut.updated'))
      }
      const cancel = () => { restoreLabel(); cleanup() }
      const cleanup = () => {
        delete button.dataset.recording
        window.removeEventListener('keydown', handler, true)
        button.removeEventListener('blur', cancel)
        cancelShortcutRecording = null
      }
      cancelShortcutRecording = cancel
      button.addEventListener('blur', cancel, { once: true })
      window.addEventListener('keydown', handler, true)
    }
    button.oncontextmenu = async (event) => {
      event.preventDefault(); event.stopPropagation()
      cancelShortcutRecording?.()
      const shortcuts = { ...settings.shortcuts, [button.dataset.shortcut]: '' }
      try {
        await updateSettings({ shortcuts }, t('config.shortcut.cleared'))
        if (currentRoute === 'home' && button.isConnected) {
          renderRoute()
          document.querySelector(`[data-shortcut="${button.dataset.shortcut}"]`)?.focus({ preventScroll: true })
        }
      } catch (error) { toast(errorMessage(error)) }
    }
  })
}

// D2-2（S14）：登记到主壳 renderRoute() 的分派表（config.html 里本文件先于 config.js 加载）。
// 包一层箭头函数：登记语句本身不解析被指的标识符，调用时才解析（与拆分前调用形态一致）。
window.configRoutes = window.configRoutes || {}
window.configRoutes['renderHome'] = () => renderHome()
