'use strict'

// Domain locale table: in-pin text annotations (feature 4, spec section 4).
//
// One file per domain, each file registering all three languages at once
// (layout decision 2026-10-11, Lead; plan section 10.3), so this file owns
// `pin.text-annotation.*` alone and never shares a write target with another
// stream. pin/pin.html must load it before shared/i18n.js and before
// pin/pin-text-annotation.js (Lead wiring, delivery doc section "Lead handoff").
;(function () {
  const tables = (globalThis.__LOCALES = globalThis.__LOCALES || {})
  const add = (language, entries) => Object.assign((tables[language] = tables[language] || {}), entries)

  add('zh-CN', {
    'pin.text-annotation.bar': '文字标注',
    'pin.text-annotation.highlight': '高亮',
    'pin.text-annotation.underline': '下划线',
    'pin.text-annotation.strikethrough': '删除线',
    'pin.text-annotation.line-width': '线宽',
    'pin.text-annotation.clear-selection': '清除选区标注',
    'pin.text-annotation.clear-all': '清除本图全部标注',
    'pin.text-annotation.clear-all-title': '清除全部 {count} 处标注（可撤销）',
    'pin.text-annotation.no-change': '所选范围没有可清除的标注',
    'pin.text-annotation.scan': '局部补识别',
    'pin.text-annotation.scan-guide': '拖动框选要补识别的文字',
    'pin.text-annotation.scan-invalid-region': '请框选大小合适的文字区域',
    'pin.text-annotation.scan-empty': '所选区域未识别到文字',
    'pin.text-annotation.scan-failed': '局部识别失败，请重试',
    'pin.text-annotation.enable': '文字标注',
    'pin.text-annotation.disable': '退出文字标注',
    'pin.text-annotation.no-text': '未识别到文字，请先做文字识别',
    'pin.text-annotation.need-ocr': '启用文字识别后可在此标注',
    'pin.text-annotation.relocated': '{count} 处标注需要重新定位',
    'pin.text-annotation.frozen-frame': '已冻结当前帧，可开始标注',
    'pin.text-annotation.copy-hint': '已复制选区文字'
  })
  add('zh-CN', { 'pin.text-annotation.copy-image': '复制标注图', 'pin.text-annotation.save-image': '保存标注图' })
  add('en-US', { 'pin.text-annotation.copy-image': 'Copy marked image', 'pin.text-annotation.save-image': 'Save marked image' })
  add('zh-TW', { 'pin.text-annotation.copy-image': '複製標註圖', 'pin.text-annotation.save-image': '儲存標註圖' })

  add('en-US', {
    'pin.text-annotation.bar': 'Text annotations',
    'pin.text-annotation.highlight': 'Highlight',
    'pin.text-annotation.underline': 'Underline',
    'pin.text-annotation.strikethrough': 'Strikethrough',
    'pin.text-annotation.line-width': 'Line width',
    'pin.text-annotation.clear-selection': 'Clear selection annotations',
    'pin.text-annotation.clear-all': 'Clear all annotations on this image',
    'pin.text-annotation.clear-all-title': 'Clear all {count} annotations (undoable)',
    'pin.text-annotation.no-change': 'The selection has no annotations to clear',
    'pin.text-annotation.scan': 'Recognize a region',
    'pin.text-annotation.scan-guide': 'Draw around the text to recognize',
    'pin.text-annotation.scan-invalid-region': 'Select a suitable region of text',
    'pin.text-annotation.scan-empty': 'No text was found in the selected region',
    'pin.text-annotation.scan-failed': 'Region recognition failed. Try again.',
    'pin.text-annotation.enable': 'Text annotations',
    'pin.text-annotation.disable': 'Exit text annotations',
    'pin.text-annotation.no-text': 'No text was recognised; run text recognition first',
    'pin.text-annotation.need-ocr': 'Enable text recognition to annotate here',
    'pin.text-annotation.relocated': '{count} annotations need to be re-located',
    'pin.text-annotation.frozen-frame': 'Current frame frozen; annotations are ready',
    'pin.text-annotation.copy-hint': 'Selection copied'
  })

  add('zh-TW', {
    'pin.text-annotation.bar': '文字標註',
    'pin.text-annotation.highlight': '螢光標記',
    'pin.text-annotation.underline': '底線',
    'pin.text-annotation.strikethrough': '刪除線',
    'pin.text-annotation.line-width': '線寬',
    'pin.text-annotation.clear-selection': '清除選取範圍標註',
    'pin.text-annotation.clear-all': '清除本圖全部標註',
    'pin.text-annotation.clear-all-title': '清除全部 {count} 處標註（可復原）',
    'pin.text-annotation.no-change': '選取範圍沒有可清除的標註',
    'pin.text-annotation.scan': '局部補辨識',
    'pin.text-annotation.scan-guide': '拖曳框選要補辨識的文字',
    'pin.text-annotation.scan-invalid-region': '請框選大小合適的文字區域',
    'pin.text-annotation.scan-empty': '所選區域未辨識到文字',
    'pin.text-annotation.scan-failed': '局部辨識失敗，請重試',
    'pin.text-annotation.enable': '文字標註',
    'pin.text-annotation.disable': '結束文字標註',
    'pin.text-annotation.no-text': '未辨識到文字，請先進行文字辨識',
    'pin.text-annotation.need-ocr': '啟用文字辨識後即可在此標註',
    'pin.text-annotation.relocated': '{count} 處標註需要重新定位',
    'pin.text-annotation.frozen-frame': '已凍結目前影格，可開始標註',
    'pin.text-annotation.copy-hint': '已複製選取文字'
  })
})()
