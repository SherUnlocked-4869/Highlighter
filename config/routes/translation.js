// S14 / D2-2（Wave 8.5）：`config/config.js` 按路由拆分。
// 路由 translation（翻译）。

function renderTranslation() {
  view.innerHTML = `<div class="page">${pageHeader(t('config.route.translation'), t('config.translation.description'))}<div class="translation-layout">
    <section class="card text-panel"><div class="panel-tools"><h2><label for="sourceText">${t('config.workspace.source')}</label></h2><select id="sourceLanguage" aria-label="${t('config.translation.source-language')}"><option value="auto">${t('config.translation.source-auto')}</option><option value="中文">${t('config.language.zh')}</option><option value="英文">${t('config.language.en')}</option><option value="日文">${t('config.language.ja')}</option><option value="韩文">${t('config.language.ko')}</option></select><button class="button icon-button subtle" id="swapLanguage" aria-label="${t('config.translation.swap-text')}" title="${t('config.translation.swap-text')}">⇄</button></div>
    <textarea class="textarea" id="sourceText" placeholder="${t('config.translation.source-placeholder')}"></textarea>
    <div class="panel-actions action-group action-group-end"><button class="button subtle" id="clearSource">${t('config.translation.clear')}</button><button class="button primary" id="translateNow">${t('config.translation.translate')}</button></div></section>
    <section class="card text-panel text-panel-result"><div class="panel-tools"><h2><label for="translatedText">${t('config.workspace.result')}</label></h2><select id="targetLanguage" aria-label="${t('config.translation.target-language')}"><option value="中文">${t('config.language.zh')}</option><option value="英文">${t('config.language.en')}</option><option value="日文">${t('config.language.ja')}</option><option value="韩文">${t('config.language.ko')}</option><option value="繁体中文">${t('config.language.zh-hant')}</option></select></div>
    <textarea class="textarea" id="translatedText" readonly placeholder="${t('config.translation.result-placeholder')}"></textarea>
    <div class="panel-actions action-group action-group-end"><button class="button" id="copyTranslation">${t('config.translation.copy-result')}</button></div></section>
  </div></div>`
  const source = document.getElementById('sourceText')
  const target = document.getElementById('translatedText')
  const sourceSelect = document.getElementById('sourceLanguage')
  const targetSelect = document.getElementById('targetLanguage')
  const translate = document.getElementById('translateNow')
  const clear = document.getElementById('clearSource')
  const swap = document.getElementById('swapLanguage')
  const copy = document.getElementById('copyTranslation')
  targetSelect.value = settings.ai.targetLanguage || '中文'
  const refreshActions = () => {
    translate.disabled = source.readOnly || !source.value.trim()
    copy.disabled = source.readOnly || !target.value
  }
  source.oninput = refreshActions
  refreshActions()
  translate.onclick = async () => {
    const value = source.value.trim()
    if (!value || source.readOnly) return
    source.readOnly = clear.disabled = swap.disabled = sourceSelect.disabled = targetSelect.disabled = true
    refreshActions()
    translate.textContent = t('config.translation.translating')
    try {
      target.value = await window.electronAPI.translateText(value, sourceSelect.value, targetSelect.value)
    } catch (error) {
      if (translate.isConnected) toast(errorMessage(error))
    } finally {
      source.readOnly = clear.disabled = swap.disabled = sourceSelect.disabled = targetSelect.disabled = false
      translate.textContent = t('config.translation.translate')
      refreshActions()
    }
  }
  clear.onclick = () => { source.value = target.value = ''; refreshActions(); source.focus() }
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(target.value); toast(t('config.translation.copied')) }
    catch (error) { toast(errorMessage(error)) }
  }
  swap.onclick = () => {
    if (target.value) {
      const old = source.value
      source.value = target.value
      target.value = old
    }
    // U05: the arrow also flips the language pair. 'auto' on the source side cannot be a
    // target, so a detected-source swap falls back to the previous target option.
    const previousSource = sourceSelect.value
    const previousTarget = targetSelect.value
    sourceSelect.value = previousTarget
    targetSelect.value = previousSource === 'auto' ? (previousTarget || targetSelect.options[0]?.value || '') : previousSource
    refreshActions()
  }
}

// D2-2（S14）：登记到主壳 renderRoute() 的分派表（config.html 里本文件先于 config.js 加载）。
// 包一层箭头函数：登记语句本身不解析被指的标识符，调用时才解析（与拆分前调用形态一致）。
window.configRoutes = window.configRoutes || {}
window.configRoutes['renderTranslation'] = () => renderTranslation()
