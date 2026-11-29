'use strict'

;(function startParagraphReview() {
  const api = window.paragraphReview
  const label = (key) => window.t('recognition.paragraph.' + key)
  const root = document.getElementById('paragraphs')
  const status = document.getElementById('status')
  const cards = new Map()
  let editor = null

  function button(text, handler, disabled = false) {
    const control = document.createElement('button')
    control.type = 'button'
    control.textContent = text
    control.disabled = disabled
    control.addEventListener('click', handler)
    return control
  }

  async function action(kind, id, value) {
    try {
      const state = await api.action(kind, id, value)
      if (state?.paragraphs) {
        apply(state)
        return true
      }
      if (state?.copied) {
        status.textContent = label('copied')
        return true
      }
    } catch {}
    status.textContent = label('failed')
    return false
  }

  function actionsFor(card, item) {
    card.actions.replaceChildren(
      button(label('source'), () => void action('copy-source', item.id)),
      button(label('translation'), () => void action('copy-translation', item.id), !item.translation),
      button(label('edit'), () => edit(card, item), item.busy)
    )
    if (item.status === 'failed' || item.status === 'edited') {
      card.actions.append(button(label('retry'), async (event) => {
        const control = event.currentTarget
        control.disabled = true
        if (!await action('retry', item.id)) control.disabled = false
      }, item.busy))
    }
    if (item.restorable && item.status !== 'edited') card.actions.append(button(label('restore'), () => void action('restore', item.id)))
  }

  function edit(card, item) {
    if (editor) editor.cancel()
    const field = document.createElement('textarea')
    field.value = item.translation || ''
    field.maxLength = 24000
    field.setAttribute('aria-label', label('edit'))
    const cancel = () => {
      field.remove()
      card.translation.hidden = false
      editor = null
      actionsFor(card, card.item)
      card.focus.focus()
    }
    const save = async () => {
      field.disabled = true
      if (await action('edit', item.id, field.value)) cancel()
      else { field.disabled = false; field.focus() }
    }
    editor = { cancel, id: item.id }
    card.translation.hidden = true
    card.translation.after(field)
    card.actions.replaceChildren(button(label('save'), () => void save()), button(label('cancel'), cancel))
    field.addEventListener('keydown', (event) => {
      if (event.isComposing || !event.ctrlKey || event.key !== 'Enter') return
      event.preventDefault()
      void save()
    })
    field.focus()
  }

  function apply(state, scroll = false) {
    for (const [index, item] of state.paragraphs.entries()) {
      let card = cards.get(item.id)
      if (!card) {
        const node = document.createElement('article')
        const focus = button(String(index + 1), () => void action('focus', item.id))
        const source = document.createElement('p')
        const translation = document.createElement('p')
        const actions = document.createElement('div')
        actions.className = 'actions'
        node.append(focus, source, translation, actions)
        root.append(node)
        card = { node, focus, source, translation, actions }
        cards.set(item.id, card)
      }
      card.node.toggleAttribute('data-active', item.id === state.active)
      card.source.textContent = item.sourceText
      card.translation.textContent = item.translation || label('pending')
      if (item.status === 'edited') card.translation.title = label('edited')
      else card.translation.removeAttribute('title')
      const changed = JSON.stringify(item) !== JSON.stringify(card.item)
      card.item = item
      if (changed && editor?.id !== item.id) actionsFor(card, item)
    }
    if (scroll) cards.get(state.active)?.node.scrollIntoView({ block: 'nearest' })
  }

  function renderToolbar() {
    document.getElementById('copyActions').replaceChildren(
      button(label('all-source'), () => void action('copy-all', null, 'source')),
      button(label('all-translation'), () => void action('copy-all', null, 'translation')),
      button(label('both'), () => void action('copy-all', null, 'both')),
      button(label('close'), () => void api.action('close'))
    )
  }
  addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.isComposing) return
    if (editor) editor.cancel()
    else void api.action('close')
  })
  api.onState((state) => {
    if (state.language) window.setLanguage(state.language)
    window.applyTranslations()
    renderToolbar()
    apply(state, true)
  })
})()
