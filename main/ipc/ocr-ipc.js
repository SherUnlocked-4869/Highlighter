'use strict'

// The three OCR channels are registered here rather than through the capture
// controller so the OCR surface can be read, and tested, on its own. The
// dependencies stay injected for the same reason: this module never reaches for
// a global, so node:test can drive it with fakes.
const { convertImageToDocument } = require('../services/ai-document')
const { createParagraphTranslation } = require('../services/paragraph-translation')
const { createParagraphReview } = require('../services/paragraph-review')

function createOcrIpcController({
  getSettings,
  getOcrService,
  imageDataToBuffer,
  recognizeWithPerformance,
  aiClient,
  resolveAiAssignment,
  nativeSession = null,
  openNativeParagraph = null,
  canOpenNativeParagraph = null,
  closeNativeParagraph = null
}) {
  function readImage(payload) {
    const imageData = typeof payload === 'string' ? payload : payload?.imageBuffer ?? payload?.dataUrl
    const buffer = imageDataToBuffer(imageData)
    if (!buffer.length) throw new Error('OCR 图片数据为空')
    return buffer
  }

  function assertOcrEnabled() {
    const settings = getSettings()
    if (!settings.plugins.ocr) throw new Error('请先在插件页面启用文本识别')
    return settings
  }

  function makeService(settings) {
    const provider = resolveAiAssignment(settings, 'ocr-translate')
    return createParagraphTranslation({
      translateTexts: (texts, options) => aiClient.translateOcrTextBlocks(
        provider, texts, 'auto', settings.ai.targetLanguage, { ...options, allowPartial: true }
      )
    })
  }
  const review = createParagraphReview({
    getSettings,
    makeService,
    nativeSession,
    openNativeParagraph,
    canOpenNativeParagraph,
    closeNativeParagraph
  })

  async function translateResult(ocrResult, settings, signal, onProgress) {
    const text = ocrResult.text.trim()
    if (!text) throw new Error('未识别到可翻译的文本')
    const textBlocks = (Array.isArray(ocrResult.textBlocks) ? ocrResult.textBlocks : [])
      .filter((block) => String(block?.text || '').trim())
    if (!textBlocks.length) throw new Error('未识别到可定位的翻译文本')
    function receipt(data) {
      const translation = data.paragraphs.map((paragraph) => paragraph.translation || paragraph.sourceText).join('\n\n')
      const originals = data.paragraphs.flatMap((paragraph) => paragraph.lines.map(({ sourceIndex }) => data.blocks[sourceIndex]))
      const sourceText = data.paragraphs.map((paragraph) => paragraph.lines.map((line) => line.text).join('\n')).join('\n\n')
      return {
        text, translation, ocrResult,
        sourceResult: { ...ocrResult, text: sourceText, textBlocks: originals },
        translationStatus: data.status,
        translationResult: { ...ocrResult, text: translation, textBlocks: originals, sourceText,
          paragraphs: data.paragraphs, failedParagraphIds: data.failedParagraphIds }
      }
    }
    const data = await makeService(settings).translate(ocrResult, {
      signal,
      onProgress: onProgress && ((step, progress) => onProgress(receipt(step), progress))
    })
    signal?.throwIfAborted()
    if (data.status === 'empty') throw new Error('未识别到可定位的翻译文本')
    return receipt(data)
  }

  return {
    ocrStatus: () => getOcrService().getStatus(),
    openParagraphReview: review.open,

    recognizePin: async (action, payload, { signal, onTranslating, onParagraphProgress, owner, isCurrent }) => {
      review.clear(owner)
      const settings = assertOcrEnabled()
      const ocrResult = await recognizeWithPerformance(readImage(payload), {
        scaleFactor: payload.scaleFactor,
        detectAngle: settings.ocr.detectAngle,
        minConfidence: settings.ocr.minConfidence
      }, action === 'translate' ? 'capture-translate' : 'capture')
      signal.throwIfAborted()
      if (!ocrResult.text.trim()) return { phase: 'empty' }
      if (action === 'ocr') return { phase: 'result', result: ocrResult }
      onTranslating()
      try {
        const result = await translateResult(ocrResult, settings, signal, onParagraphProgress &&
          ((step, progress) => onParagraphProgress(step.translationResult, progress)))
        return { phase: result.translationStatus === 'failed' ? 'translation-failed' : 'result',
          result: review.bind(owner, result.translationResult, settings.ai.targetLanguage, isCurrent) }
      } catch {
        signal.throwIfAborted()
        return { phase: 'translation-failed', result: ocrResult }
      }
    },

    ocr: async (_event, payload) => {
      const settings = assertOcrEnabled()
      const buffer = readImage(payload)
      return recognizeWithPerformance(buffer, {
        scaleFactor: payload?.scaleFactor,
        detectAngle: settings.ocr.detectAngle,
        minConfidence: settings.ocr.minConfidence
      }, 'capture')
    },

    indexHistory: async (imageBuffer, { scaleFactor, maxSide, signal }) => {
      const settings = assertOcrEnabled()
      return recognizeWithPerformance(imageBuffer, {
        scaleFactor,
        maxSide,
        signal,
        background: true,
        detectAngle: settings.ocr.detectAngle,
        minConfidence: settings.ocr.minConfidence
      }, 'history')
    },

    translate: async (event, payload) => {
      const settings = assertOcrEnabled()
      const buffer = readImage(payload)
      const targetLanguage = settings.ai.targetLanguage
      const controller = new AbortController()
      review.clear(event?.sender)
      const cancel = () => controller.abort()
      event?.sender?.once('destroyed', cancel)
      try {
        const ocrResult = await recognizeWithPerformance(buffer, {
          scaleFactor: payload?.scaleFactor,
          detectAngle: settings.ocr.detectAngle,
          minConfidence: settings.ocr.minConfidence
        }, 'capture-translate')
        controller.signal.throwIfAborted()
        if (getSettings().ai.targetLanguage !== targetLanguage) return null
        const requestId = typeof payload?.requestId === 'string' && /^\d{1,12}$/.test(payload.requestId) ? payload.requestId : ''
        const result = await translateResult(ocrResult, settings, controller.signal, requestId && ((step, progress) => {
          if (!event?.sender?.isDestroyed?.() && getSettings().ai.targetLanguage === targetLanguage) {
            event?.sender?.send?.('ocr:paragraph-progress', { requestId, step, progress })
          }
        }))
        if (getSettings().ai.targetLanguage !== targetLanguage) return null
        return { ...result, translationResult: review.bind(event?.sender, result.translationResult, targetLanguage) }
      } finally {
        event?.sender?.removeListener('destroyed', cancel)
      }
    },

    // Image → Markdown/HTML (2026-10-18 snow migration §6.2②).
    //
    // Lives on the OCR controller because it is the same kind of thing: take the
    // PNG the capture window already encoded, hand it to a model, return text. It
    // deliberately does NOT reuse the OCR sidecar even when a vision model is
    // configured - the OCR path is local and deterministic, this one is an AI
    // request that must be an explicit user action.
    convertImage: async (_event, payload = {}) => {
      const settings = getSettings()
      const buffer = readImage(payload)
      return convertImageToDocument(buffer, {
        output: payload?.output,
        settings,
        convertImage: aiClient.convertImage,
        directory: settings?.screenshot?.lastSaveDirectory || settings?.screenshot?.saveDirectory || '',
        makeName: (extension) => `${payload?.baseName || 'Highlighter_convert'}.${extension}`
      })
    }
  }
}

function registerOcrIpc({ ipcMain, controller }) {
  if (!ipcMain || !controller) throw new Error('OCR IPC requires ipcMain and controller')

  ipcMain.handle('ocr:status', controller.ocrStatus)
  ipcMain.handle('capture:ocr', controller.ocr)
  ipcMain.handle('capture:translate', controller.translate)
  if (controller.openParagraphReview) ipcMain.handle('ocr:paragraph-open', controller.openParagraphReview)
  ipcMain.handle('capture:convert-image', controller.convertImage)
}

module.exports = {
  createOcrIpcController,
  registerOcrIpc
}
