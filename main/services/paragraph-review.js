'use strict'

const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { pathToFileURL } = require('node:url')
const { createLocalWindowFactory } = require('./window-security')

const PAGE = path.join(__dirname, '../../recognition/paragraph-review.html')
const PAGE_URL = pathToFileURL(PAGE).href
const MAX_TRANSLATION_LENGTH = 24000

function comparisonBounds(owner, work) {
  const width = Math.min(380, work.width)
  const height = Math.min(660, work.height)
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value))
  const right = owner.x + owner.width + 8
  const left = owner.x - width - 8
  const x = right + width <= work.x + work.width ? right : left >= work.x ? left : work.x + work.width - width
  return { x, y: clamp(owner.y, work.y, work.y + work.height - height), width, height }
}

function createParagraphReview({
  getSettings,
  makeService,
  nativeSession = null,
  openNativeParagraph = null,
  canOpenNativeParagraph = null,
  closeNativeParagraph = null
}) {
  const sessions = new WeakMap()

  function clear(owner) {
    const session = sessions.get(owner)
    if (!session) return
    sessions.delete(owner)
    owner.removeListener('destroyed', session.release)
    session.release()
  }

  function bind(owner, result, target, isCurrent = () => true) {
    if (!owner || owner.isDestroyed() || !Array.isArray(result?.paragraphs) || !result.paragraphs.length) return result
    clear(owner)
    const session = {
      result: { ...result, reviewId: randomUUID() }, target, isCurrent,
      controller: new AbortController(), edited: new Map(), busy: new Set(), child: null,
      reviewId: null, native: false
    }
    session.reviewId = session.result.reviewId
    session.release = () => {
      session.controller.abort()
      if (session.child && !session.child.isDestroyed()) session.child.close()
      if (session.native && nativeSession) nativeSession.unregister(session.reviewId)
      if (session.native && typeof closeNativeParagraph === 'function') closeNativeParagraph(session.reviewId)
    }
    owner.once('destroyed', session.release)
    sessions.set(owner, session)
    return session.result
  }

  async function open(event, { reviewId, paragraphId } = {}) {
    const owner = event.sender
    const session = sessions.get(owner)
    const valid = () => sessions.get(owner) === session && !session.controller.signal.aborted &&
      session.isCurrent() && getSettings().ai.targetLanguage === session.target && !owner.isDestroyed()
    if (!session || session.result.reviewId !== reviewId || !valid()) return false
    const { BrowserWindow, clipboard, screen } = require('electron')
    const parent = BrowserWindow.fromWebContents(owner)
    if (!parent || parent.isDestroyed()) return false
    session.active = session.result.paragraphs.some(({ id }) => id === paragraphId)
      ? paragraphId : session.active || session.result.paragraphs[0].id
    const notify = () => {
      if (valid()) owner.send('ocr:paragraph-focus', { reviewId, paragraphId: session.active })
    }
    const state = () => ({
      paragraphs: session.result.paragraphs.map(({ id, sourceText, translation, status }) => ({
        id, sourceText, translation, status, restorable: session.edited.has(id), busy: session.busy.has(id)
      })),
      active: session.active,
      language: getSettings().language
    })
    const update = (paragraph) => {
      const paragraphs = session.result.paragraphs.map((item) => item.id === paragraph.id ? paragraph : item)
      session.result = {
        ...session.result,
        paragraphs,
        failedParagraphIds: paragraphs.filter(({ status }) => status === 'failed').map(({ id }) => id),
        text: paragraphs.map((item) => item.translation || item.sourceText).join('\n\n')
      }
      owner.send('ocr:paragraph-revised', session.result)
      if (session.native && nativeSession) nativeSession.setState(reviewId, state())
    }
    const nativeAction = async (action, id, value) => {
      if (!valid()) return null
      const paragraph = session.result.paragraphs.find((item) => item.id === id)
      if (action === 'close') {
        session.native = false
        if (nativeSession) nativeSession.unregister(reviewId)
        if (typeof closeNativeParagraph === 'function') closeNativeParagraph(reviewId)
        return null
      }
      if (action === 'copy-all') {
        if (!['source', 'translation', 'both'].includes(value)) return null
        const { t } = require('./i18n-bootstrap')
        clipboard.writeText(session.result.paragraphs.map((item) => {
          if (value === 'source') return item.sourceText
          if (value === 'translation') return item.translation || ''
          return item.sourceText + '\n' + (item.translation || t('recognition.paragraph.pending'))
        }).filter(Boolean).join('\n\n'))
        return { copied: true }
      }
      if (!paragraph) return null
      if (action === 'focus') {
        session.active = id
        notify()
        if (nativeSession) nativeSession.setState(reviewId, state())
        return state()
      }
      if (action === 'copy-source' || action === 'copy-translation') {
        const text = action === 'copy-source' ? paragraph.sourceText : paragraph.translation
        if (!text) return null
        clipboard.writeText(text)
        return { copied: true }
      }
      if (session.busy.has(id)) return null
      if (action === 'edit' && typeof value === 'string' && value.trim() && value.length <= MAX_TRANSLATION_LENGTH) {
        session.edited.set(id, value.trim())
        update({ ...paragraph, translation: value.trim(), status: 'edited', error: null })
      } else if (action === 'restore' && session.edited.has(id)) {
        update({ ...paragraph, translation: session.edited.get(id), status: 'edited', error: null })
      } else if (action === 'retry' && ['failed', 'edited'].includes(paragraph.status)) {
        session.busy.add(id)
        if (nativeSession) nativeSession.setState(reviewId, state())
        try {
          const { paragraphs } = await makeService(getSettings()).retry(
            [{ ...paragraph, status: 'failed' }], [id], { signal: session.controller.signal })
          if (!valid()) return null
          const next = paragraphs[0]
          if (next.status === 'done' || paragraph.status !== 'edited') update(next)
        } finally {
          session.busy.delete(id)
          if (nativeSession) nativeSession.setState(reviewId, state())
        }
      }
      return state()
    }
    if (nativeSession && typeof canOpenNativeParagraph === 'function' &&
        canOpenNativeParagraph() && typeof openNativeParagraph === 'function') {
      if (session.native) {
        nativeSession.setState(reviewId, state())
        notify()
        return true
      }
      session.native = true
      nativeSession.register(reviewId, {
        action: nativeAction,
        close: () => {
          if (typeof closeNativeParagraph === 'function') closeNativeParagraph(reviewId)
        }
      })
      nativeSession.setState(reviewId, state())
      let opened = false
      try {
        opened = openNativeParagraph({ reviewId, ...state(), error: null }) === true
      } catch {
        opened = false
      }
      if (opened) {
        notify()
        return true
      }
      session.native = false
      nativeSession.unregister(reviewId)
    }
    if (session.child && !session.child.isDestroyed()) {
      if (!session.child.webContents.isLoading()) session.child.webContents.send('paragraph-review:state', state())
      if (session.child.isVisible()) session.child.focus()
      notify()
      return true
    }
    const bounds = parent.getBounds()
    const work = screen.getDisplayMatching(bounds).workArea
    const createWindow = createLocalWindowFactory({ BrowserWindow })
    const child = createWindow(PAGE, {
      ...comparisonBounds(bounds, work),
      role: 'paragraph-review', parent, show: false, autoHideMenuBar: true, maximizable: false,
      skipTaskbar: true, webPreferences: { preload: path.join(__dirname, '../../preload-paragraph-review.js') }
    })
    session.child = child
    child.on('closed', () => {
      if (session.child === child) session.child = null
      if (!owner.isDestroyed() && sessions.get(owner) === session) {
        owner.send('ocr:paragraph-focus', { reviewId, paragraphId: null })
      }
    })
    child.webContents.ipc.handle('paragraph-review:action', async (request, action, id, value) => {
      if (!valid() || request.sender !== child.webContents ||
          request.senderFrame !== child.webContents.mainFrame || request.senderFrame.url !== PAGE_URL) return null
      const paragraph = session.result.paragraphs.find((item) => item.id === id)
      if (action === 'close') { setImmediate(() => { if (!child.isDestroyed()) child.close() }); return null }
      if (action === 'copy-all') {
        if (!['source', 'translation', 'both'].includes(value)) return null
        const { t } = require('./i18n-bootstrap')
        clipboard.writeText(session.result.paragraphs.map((item) => {
          if (value === 'source') return item.sourceText
          if (value === 'translation') return item.translation || ''
          return item.sourceText + '\n' + (item.translation || t('recognition.paragraph.pending'))
        }).filter(Boolean).join('\n\n'))
        return { copied: true }
      }
      if (!paragraph) return null
      if (action === 'focus') { session.active = id; notify(); return state() }
      if (action === 'copy-source' || action === 'copy-translation') {
        const text = action === 'copy-source' ? paragraph.sourceText : paragraph.translation
        if (!text) return null
        clipboard.writeText(text)
        return { copied: true }
      }
      if (session.busy.has(id)) return null
      if (action === 'edit' && typeof value === 'string' && value.trim() && value.length <= MAX_TRANSLATION_LENGTH) {
        session.edited.set(id, value.trim())
        update({ ...paragraph, translation: value.trim(), status: 'edited', error: null })
      } else if (action === 'restore' && session.edited.has(id)) {
        update({ ...paragraph, translation: session.edited.get(id), status: 'edited', error: null })
      } else if (action === 'retry' && ['failed', 'edited'].includes(paragraph.status)) {
        session.busy.add(id)
        try {
          const { paragraphs } = await makeService(getSettings()).retry(
            [{ ...paragraph, status: 'failed' }], [id], { signal: session.controller.signal })
          if (!valid()) return null
          const next = paragraphs[0]
          if (next.status === 'done' || paragraph.status !== 'edited') update(next)
        } finally {
          session.busy.delete(id)
        }
      }
      return state()
    })
    try {
      await child.loadFile(PAGE)
      if (!valid() || child.isDestroyed()) { if (!child.isDestroyed()) child.close(); return false }
      child.webContents.send('paragraph-review:state', state())
      child.show()
      notify()
      return true
    } catch {
      if (!child.isDestroyed()) child.close()
      return false
    }
  }

  return { bind, clear, open }
}

module.exports = { comparisonBounds, createParagraphReview }
