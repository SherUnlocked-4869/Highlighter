// Device battery readings are pushed by the main process. Visibility here owns
// DOM/IPC subscriptions only; the main window's verified route owns sampling.
const DEVICE_BATTERY_STATUS = new Set(['loading', 'ready', 'partial', 'unavailable', 'paused'])
const DEVICE_BATTERY_KINDS = new Set(['mouse', 'keyboard', 'headphones', 'earbuds', 'controller', 'pen', 'speaker', 'other', 'phone'])
const DEVICE_BATTERY_SOURCES = new Set(['bluetooth', 'gatt', 'logitech', 'razer', 'steelseries', 'hyperx', 'sony', 'apple', 'gaming', 'hid', 'phone-link'])
const DEVICE_BATTERY_PARTS = ['left', 'right', 'case']
// The connection badge only classifies where the reading comes from; the label
// next to it stays the existing, localized source text (the protocol has no
// transport field, so the source is the closest truthful signal).
const DEVICE_BATTERY_SOURCE_ICONS = {
  bluetooth: 'bluetooth',
  gatt: 'bluetooth',
  apple: 'bluetooth',
  sony: 'bluetooth',
  logitech: 'wireless',
  razer: 'wireless',
  steelseries: 'wireless',
  hyperx: 'wireless',
  gaming: 'wireless',
  hid: 'usb',
  'phone-link': 'phone'
}

let deviceBatteryPage = null

function deviceBatteryDeactivate() {
  deviceBatteryPage?.cleanup()
  deviceBatteryPage = null
}

function deviceBatteryText(key, params) {
  return t(`config.device-battery.${key}`, params)
}

function deviceBatteryElement(tag, className, text = '') {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

function deviceBatteryAcText(acOnline) {
  return typeof acOnline === 'boolean' ? deviceBatteryText(acOnline ? 'ac-online' : 'ac-offline') : ''
}

function deviceBatteryKnown(percent) {
  return Number.isInteger(percent) && percent >= 0 && percent <= 100
}

function deviceBatteryRing(kind, percent, charging) {
  const ring = deviceBatteryElement('div', 'device-battery-ring')
  ring.setAttribute('aria-hidden', 'true')
  const arc = deviceBatteryElement('span', 'device-battery-arc')
  if (percent > 0) {
    arc.dataset.filled = 'true'
    arc.style.setProperty('--battery-angle', `${percent / 100}turn`)
  }
  const icon = deviceBatteryElement('span', 'svg-icon device-battery-icon')
  icon.dataset.kind = kind
  icon.setAttribute('aria-hidden', 'true')
  ring.append(arc, icon)
  if (charging) {
    const badge = deviceBatteryElement('span', 'device-battery-charge-badge')
    badge.append(deviceBatteryElement('span', 'svg-icon'))
    ring.append(badge)
  }
  return ring
}

// Compact percentage for the card's bottom row: the sign keeps its small style,
// unknown readings collapse to a dash instead of a sentence.
function deviceBatteryPercent(number, percent) {
  if (!deviceBatteryKnown(percent)) return deviceBatteryElement('span', 'device-battery-unknown', '—')
  const label = deviceBatteryElement('span', 'device-battery-percent')
  for (const part of number.formatToParts(percent / 100)) {
    label.append(deviceBatteryElement('span', part.type === 'percentSign' ? 'device-battery-percent-sign' : '', part.value))
  }
  return label
}

// The system card keeps the original single-row reading: percentage plus the
// text states, no ring and no source badge.
function deviceBatteryReading(reading, number, stale = false) {
  const { percent, charging, acOnline } = reading
  const known = deviceBatteryKnown(percent)
  const group = deviceBatteryElement('div', 'device-battery-reading')
  if (charging === true && !stale) group.dataset.charging = 'true'
  const label = deviceBatteryElement('span', known ? 'device-battery-percent' : 'device-battery-unknown')
  label.textContent = known ? number.format(percent / 100) : deviceBatteryText('not-reported')
  group.append(label)
  const states = []
  if (known) {
    if (!stale && percent <= 25) {
      group.dataset.level = percent <= 15 ? 'low' : 'warning'
      states.push(deviceBatteryText(group.dataset.level))
    }
  }
  if (charging === true) states.push(deviceBatteryText('charging'))
  else if (charging === false) states.push(deviceBatteryText('not-charging'))
  const power = deviceBatteryAcText(acOnline)
  if (power) states.push(power)
  if (states.length) group.append(deviceBatteryElement('small', 'device-battery-meta device-battery-status', states.join(' · ')))
  return group
}

// One line under the reading: charging / low / warning / estimated, or a single
// stale marker when the value was replayed from the in-memory cache.
function deviceBatteryStatus(device, stale) {
  const { percent, charging } = device
  const known = deviceBatteryKnown(percent)
  const level = known && !stale ? (percent <= 15 ? 'low' : percent <= 25 ? 'warning' : '') : ''
  const states = []
  if (stale) states.push(deviceBatteryText('last-reading'))
  else if (!known) states.push(deviceBatteryText('not-reported'))
  else {
    if (device.estimated) states.push(deviceBatteryText('estimated'))
    if (level) states.push(deviceBatteryText(level))
    if (charging === true) states.push(deviceBatteryText('charging'))
  }
  return { level, text: states.join(' · ') }
}

function deviceBatteryParts(parts, number, stale) {
  const list = deviceBatteryElement('ul', 'device-battery-parts')
  for (const part of parts) {
    const item = deviceBatteryElement('li')
    if (!stale && deviceBatteryKnown(part.percent)) {
      if (part.percent <= 15) item.dataset.level = 'low'
      else if (part.percent <= 25) item.dataset.level = 'warning'
    }
    item.append(
      deviceBatteryElement('span', 'device-battery-part-label', deviceBatteryText(`part.${part.part}`)),
      deviceBatteryPercent(number, part.percent)
    )
    // Charging is a colour in the compact row; keep it in the text layer for AT.
    if (!stale && part.charging === true) {
      item.dataset.charging = 'true'
      item.append(deviceBatteryElement('span', 'device-battery-sr', deviceBatteryText('charging')))
    }
    list.append(item)
  }
  return list
}

function deviceBatterySource(device, kind) {
  const known = DEVICE_BATTERY_SOURCES.has(device.source)
  return {
    label: deviceBatteryText(known ? `source.${device.source}` : `kind.${kind}`),
    icon: known ? DEVICE_BATTERY_SOURCE_ICONS[device.source] : 'usb'
  }
}

function deviceBatteryTile(device, number, stale) {
  const kind = DEVICE_BATTERY_KINDS.has(device.kind) ? device.kind : 'other'
  const source = deviceBatterySource(device, kind)
  const status = deviceBatteryStatus(device, stale)
  const tile = deviceBatteryElement('li', 'device-battery-tile')
  if (status.level) tile.dataset.level = status.level
  if (!stale && device.charging === true) tile.dataset.charging = 'true'
  tile.append(deviceBatteryRing(kind, deviceBatteryKnown(device.percent) ? device.percent : null, !stale && device.charging === true))

  const name = deviceBatteryElement('b', 'device-battery-name')
  // Device names come from the OS. Never interpolate them into HTML or selectors.
  name.append(deviceBatteryElement('bdi', '', device.name || deviceBatteryText('unnamed')))
  name.title = device.name || deviceBatteryText('unnamed')
  tile.append(name)

  const meta = deviceBatteryElement('span', 'device-battery-meta')
  const level = deviceBatteryElement('span', 'device-battery-level')
  const batteryIcon = deviceBatteryElement('span', 'svg-icon device-battery-battery-icon')
  batteryIcon.setAttribute('aria-hidden', 'true')
  level.append(batteryIcon, deviceBatteryPercent(number, device.percent))
  meta.append(level)

  const sourceNode = deviceBatteryElement('span', 'device-battery-source')
  const connectionIcon = deviceBatteryElement('span', 'svg-icon device-battery-connection-icon')
  connectionIcon.dataset.source = source.icon
  connectionIcon.setAttribute('aria-hidden', 'true')
  sourceNode.append(connectionIcon, deviceBatteryElement('span', 'device-battery-source-label', source.label))
  sourceNode.title = source.label
  meta.append(sourceNode)
  tile.append(meta)

  // Reserved status line: every card keeps the same height, so a state appearing
  // on one card cannot make its row jump.
  tile.append(deviceBatteryElement('small', 'device-battery-status', status.text))

  const parts = DEVICE_BATTERY_PARTS.map((part) => device.parts?.find((item) => item.part === part)).filter(Boolean)
  if (parts.length) tile.append(deviceBatteryParts(parts, number, stale))
  return tile
}

function renderDeviceBattery() {
  const locale = currentLanguage()
  if (deviceBatteryPage?.locale === locale) return
  deviceBatteryDeactivate()
  view.innerHTML = `<div class="page device-battery-page">
    ${pageHeader(t('config.route.device-battery'), deviceBatteryText('subtitle'), `<button class="button" type="button" id="deviceBatteryRefresh">${iconMarkup('icons/refresh.svg')}<span id="deviceBatteryRefreshLabel">${deviceBatteryText('refresh')}</span></button>`)}
    <p class="device-battery-meta" id="deviceBatteryUpdated"></p>
    <p class="device-battery-feedback" id="deviceBatteryFeedback" role="status"></p>
    <section class="section">
      <h2 class="section-title">${deviceBatteryText('devices')}</h2>
      <div class="card device-battery-panel">
        <p class="device-battery-note" id="deviceBatteryEmpty"></p>
        <ul class="device-battery-grid" id="deviceBatteryDevices"></ul>
      </div>
    </section>
    <section class="section">
      <h2 class="section-title">${deviceBatteryText('system')}</h2>
      <div class="card device-battery-system" id="deviceBatterySystem"></div>
    </section>
    <section class="section">
      <h2 class="section-title">${deviceBatteryText('support-title')}</h2>
      <p class="device-battery-note">${deviceBatteryText('support')}</p>
    </section>
  </div>`
  const refresh = view.querySelector('#deviceBatteryRefresh')
  const refreshLabel = view.querySelector('#deviceBatteryRefreshLabel')
  const updated = view.querySelector('#deviceBatteryUpdated')
  const feedback = view.querySelector('#deviceBatteryFeedback')
  const system = view.querySelector('#deviceBatterySystem')
  const empty = view.querySelector('#deviceBatteryEmpty')
  const list = view.querySelector('#deviceBatteryDevices')
  const api = window.electronAPI
  const hasBridge = ['getDeviceBatterySnapshot', 'onDeviceBatterySnapshot', 'refreshDeviceBattery'].every((method) => typeof api?.[method] === 'function')
  const number = new Intl.NumberFormat(locale, { style: 'percent' })
  const dateTime = new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'medium' })
  const byName = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' })
  const tiles = new Map()
  let systemKey
  let session = null

  function renderUpdated(snapshot, status) {
    const paused = status === 'paused'
    const timestamp = Number.isFinite(snapshot?.updatedAt) && new Date(snapshot.updatedAt)
    const checked = timestamp && Number.isFinite(timestamp.getTime())
      ? deviceBatteryText('updated-at', { time: dateTime.format(timestamp) })
      : deviceBatteryText('not-checked')
    const nodes = [deviceBatteryElement('span', '', paused ? `${checked} · ${deviceBatteryText('paused')}` : checked)]
    // A replayed cache explains why the readout may be a few seconds old; the
    // fresh snapshot replaces this line without an announcement.
    if (!paused && status === 'loading' && snapshot?.cached === true) {
      nodes.push(deviceBatteryElement('span', '', ' · '))
      nodes.push(deviceBatteryElement('span', 'device-battery-live', deviceBatteryText('updating')))
    }
    updated.replaceChildren(...nodes)
  }

  function renderEmpty(status) {
    empty.hidden = !list.hidden
    empty.classList.toggle('device-battery-loading', status === 'loading')
    if (empty.hidden) {
      empty.replaceChildren()
      return
    }
    const text = deviceBatteryText(status === 'ready' ? 'empty' : status)
    empty.replaceChildren(...(status === 'loading'
      ? [deviceBatteryElement('span', 'device-battery-spinner'), deviceBatteryElement('span', '', text)]
      : [deviceBatteryElement('span', '', text)]))
  }

  function renderSnapshot(snapshot, status = snapshot?.status || 'loading') {
    const paused = status === 'paused'
    const cached = snapshot?.cached === true
    const stale = paused || cached
    renderUpdated(snapshot, status)
    const systemState = snapshot?.system?.state
    const displaySystem = systemState === 'ready' || systemState === 'no-battery'
      ? systemState
      : status === 'loading' || paused ? status : 'system-unavailable'
    const nextSystemKey = JSON.stringify([displaySystem, paused, cached, snapshot?.system])
    if (systemKey !== nextSystemKey) {
      systemKey = nextSystemKey
      system.replaceChildren(displaySystem === 'ready'
        ? deviceBatteryReading(snapshot.system, number, stale)
        : deviceBatteryElement('p', 'device-battery-note', deviceBatteryText(displaySystem)))
      const note = displaySystem === 'ready' && stale ? deviceBatteryText('last-reading')
        : displaySystem === 'no-battery' ? deviceBatteryAcText(snapshot.system.acOnline) : ''
      if (note) system.append(deviceBatteryElement('p', 'device-battery-note', note))
    }

    const devices = snapshot?.devices || []
    const ids = new Set(devices.map((device) => device.id))
    for (const [id, tile] of tiles) {
      if (ids.has(id)) continue
      tile.node.remove()
      tiles.delete(id)
    }
    // Sort by name and opaque ID so battery updates don't move devices.
    const sorted = devices.slice().sort((a, b) => byName.compare(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    let before = list.firstElementChild
    for (const device of sorted) {
      const deviceStale = stale || device.stale === true
      const key = JSON.stringify([device, deviceStale])
      let tile = tiles.get(device.id)
      if (!tile) {
        tile = { node: deviceBatteryElement('li', 'device-battery-tile') }
        tiles.set(device.id, tile)
      }
      if (key !== tile.key) {
        const content = deviceBatteryTile(device, number, deviceStale)
        const node = tile.node
        node.className = content.className
        node.replaceChildren(...content.children)
        if (content.title) node.title = content.title
        for (const name of ['level', 'charging']) {
          if (content.dataset[name] === undefined) delete node.dataset[name]
          else node.dataset[name] = content.dataset[name]
        }
        tile.key = key
      }
      if (tile.node !== before) list.insertBefore(tile.node, before)
      before = tile.node.nextElementSibling
    }
    list.hidden = devices.length === 0
    renderEmpty(status)
  }

  function isActive(active) {
    return session === active && !document.hidden && currentRoute === 'device-battery'
  }

  function announce(key) {
    const text = deviceBatteryText(key)
    if (feedback.textContent !== text) feedback.textContent = text
  }

  function showRefreshing(busy) {
    refresh.setAttribute('aria-disabled', String(!hasBridge || busy))
    refreshLabel.textContent = deviceBatteryText(busy ? 'refreshing' : 'refresh')
  }

  function accept(active, snapshot, announceChange = true) {
    if (!isActive(active)) return false
    if (!Number.isSafeInteger(snapshot?.revision) || !DEVICE_BATTERY_STATUS.has(snapshot.status) || !Array.isArray(snapshot.devices)) return false
    if (snapshot.cached !== undefined && typeof snapshot.cached !== 'boolean') return false
    if (active.snapshot && snapshot.revision <= active.snapshot.revision) return true
    const status = snapshot.status
    const issue = status === 'partial' || status === 'unavailable' ? `feedback-${status}`
      : status === 'ready' && snapshot.system?.state === 'unavailable' ? 'system-unavailable' : ''
    const previousIssue = active.issue
    const previousStatus = active.snapshot?.status
    if (issue || status === 'ready') active.issue = issue
    active.snapshot = snapshot
    renderSnapshot(snapshot)
    if (announceChange) {
      if (issue && (issue !== previousIssue || previousStatus === 'loading')) announce(issue)
      else if (!issue && previousIssue && status === 'ready') announce('feedback-recovered')
    }
    return true
  }

  async function start() {
    if (session) return
    if (!hasBridge) {
      renderSnapshot(null, 'unavailable')
      announce('feedback-no-bridge')
      return
    }
    const active = { snapshot: null, issue: '', refreshing: false }
    session = active
    try {
      // Subscribe first; reject an older get/refresh result if a newer revision
      // has already been delivered by the push channel.
      active.unsubscribe = api.onDeviceBatterySnapshot((snapshot) => accept(active, snapshot, !active.refreshing))
      const first = await api.getDeviceBatterySnapshot()
      if (accept(active, first, !active.refreshing)) return
    } catch { /* A failed read must not overwrite an accepted push. */ }
    if (isActive(active) && !active.snapshot) {
      active.issue = 'feedback-unavailable'
      renderSnapshot(null, 'unavailable')
      announce(active.issue)
    }
  }

  async function refreshNow() {
    const active = session
    if (!active || !isActive(active) || active.refreshing) return
    // Disable repeat activation while retaining keyboard focus. Don't replace
    // the button or change the live region to an interstitial loading message.
    active.refreshing = true
    showRefreshing(true)
    feedback.textContent = ''
    try {
      const result = await api.refreshDeviceBattery()
      if (!isActive(active)) return
      if (!accept(active, result?.snapshot, false)) throw new Error('Invalid snapshot')
      switch (result.status) {
        case 'complete': announce(active.issue || 'feedback-refreshed'); break
        case 'partial': announce('feedback-refresh-partial'); break
        case 'paused': announce('feedback-paused'); break
        case 'unavailable': announce('feedback-unavailable'); break
        case 'timeout': announce('feedback-refresh-timeout'); break
        default: throw new Error('Invalid refresh status')
      }
    } catch {
      if (isActive(active)) announce('feedback-refresh-failed')
    } finally {
      if (isActive(active)) {
        active.refreshing = false
        showRefreshing(false)
      }
    }
  }

  function stop() {
    const active = session
    session = null
    active?.unsubscribe?.()
  }

  function syncVisibility() {
    if (document.hidden) {
      stop()
      showRefreshing(false)
      feedback.textContent = ''
      renderSnapshot(null)
    } else void start()
  }

  refresh.setAttribute('aria-disabled', String(!hasBridge))
  refresh.addEventListener('click', refreshNow)
  document.addEventListener('visibilitychange', syncVisibility)
  deviceBatteryPage = {
    locale,
    cleanup() {
      document.removeEventListener('visibilitychange', syncVisibility)
      refresh.removeEventListener('click', refreshNow)
      stop()
      view.replaceChildren()
    }
  }
  renderSnapshot(null)
  if (!document.hidden) void start()
}

window.configRoutes = window.configRoutes || {}
window.configRoutes['renderDeviceBattery'] = renderDeviceBattery
