'use strict'

;(function () {
  const tables = (globalThis.__LOCALES = globalThis.__LOCALES || {})
  const entries = {
    title: ['双语对照', 'Compare translation', '雙語對照'],
    open: ['查看第 {number} 段', 'Compare paragraph {number}', '查看第 {number} 段'],
    source: ['复制原文', 'Copy source', '複製原文'],
    translation: ['复制译文', 'Copy translation', '複製譯文'],
    allSource: ['全部原文', 'All source text', '全部原文'],
    allTranslation: ['全部译文', 'All translations', '全部譯文'],
    both: ['复制双语', 'Copy bilingual text', '複製雙語'],
    edit: ['编辑译文', 'Edit translation', '編輯譯文'],
    save: ['保存修改', 'Apply edit', '儲存修改'],
    cancel: ['取消修改', 'Discard edit', '取消修改'],
    edited: ['已编辑', 'Edited', '已編輯'],
    pending: ['待翻译', 'Awaiting translation', '待翻譯'],
    retry: ['翻译此段', 'Translate paragraph', '翻譯此段'],
    restore: ['恢复手改译文', 'Restore edited translation', '還原手改譯文'],
    copied: ['已复制', 'Copied', '已複製'],
    failed: ['操作未完成', 'Action failed', '操作未完成'],
    close: ['关闭', 'Close', '關閉']
  }
  for (const [index, language] of ['zh-CN', 'en-US', 'zh-TW'].entries()) {
    const table = (tables[language] = tables[language] || {})
    for (const [key, values] of Object.entries(entries)) {
      const slug = key.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase())
      table['recognition.paragraph.' + slug] = values[index]
    }
  }
})()
