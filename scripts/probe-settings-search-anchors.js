#!/usr/bin/env node
// N06 settings-search anchor audit (review 2026-11-29 P2-03).
//
// Drives the real Electron settings window and checks every SETTINGS_SEARCH_INDEX
// entry against the page it claims to point at:
//   * navigate(route), click the entry's sub-tab, then resolve target/sectionId
//     with the same rules as the production resolver (findTarget()): selectors
//     starting with "[" or "#" go through querySelector, plain strings through
//     getElementById, and a sectionId falls back to [data-section="..."]. Each
//     probe polls for up to 2.5 s.
//   * then call window.settingsSearch.openSearchResult(entry), and snapshot
//     document.activeElement plus the .search-hit element after 60 ms and again
//     after 1200 ms. The second snapshot catches pages that replace the node
//     after the first paint (recording's async re-render, review P2-04).
//   * for anchors that are not found, collect candidate evidence (an element
//     carrying the same data-testid, other attributes with that value, similar
//     ids) so a "renamed selector" is distinguishable from a conditional UI.
//
// The audit does not modify the application. It writes one JSON evidence file
// into .tmp-anchor-audit/raw/ and prints a short summary.
//
// Environment (see AGENTS.md "Running the Electron test gates"):
//   env -u ELECTRON_RUN_AS_NODE \
//     TMP="<repo>/.tmp-anchor-audit/tmp" TEMP="<repo>/.tmp-anchor-audit/tmp" \
//     HIGHLIGHTER_E2E_NO_SANDBOX=1 \
//     HIGHLIGHTER_E2E_DATA_ROOT_BASE="<repo>/.tmp-anchor-audit" \
//     node scripts/probe-settings-search-anchors.js
//
// Optional:
//   HIGHLIGHTER_AUDIT_PROJECT_ROOT  application checkout to launch (default: this repo)
//   HIGHLIGHTER_AUDIT_SCRATCH        scratch/output root (default: <this repo>/.tmp-anchor-audit)
//   HIGHLIGHTER_AUDIT_LABEL          free-form label stored in the JSON evidence
//   HIGHLIGHTER_AUDIT_LIMIT          smoke-test only: audit the first N entries
//
// The probe moves its window to the secondary display when one exists and only
// falls back to an off-screen position on a single-display host; the primary
// display is left alone.
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { _electron: electron } = require('playwright')
const electronPath = require('electron')

const SCRIPT_ROOT = path.resolve(__dirname, '..')
const PROJECT_ROOT = path.resolve(process.env.HIGHLIGHTER_AUDIT_PROJECT_ROOT || SCRIPT_ROOT)
const SCRATCH_ROOT = path.resolve(process.env.HIGHLIGHTER_AUDIT_SCRATCH || path.join(SCRIPT_ROOT, '.tmp-anchor-audit'))
const RUN_STAMP = new Date().toISOString().replace(/[:.]/g, '-')
const RAW_DIR = path.join(SCRATCH_ROOT, 'raw')
const ARTIFACTS_DIR = path.join(SCRATCH_ROOT, 'artifacts', RUN_STAMP)
const TMP_DIR = path.join(SCRATCH_ROOT, 'tmp')
const DATA_ROOT = path.join(SCRATCH_ROOT, 'data', 'run-' + RUN_STAMP)
const OUTPUT_PATH = path.join(RAW_DIR, 'settings-search-anchors-' + RUN_STAMP + '.json')
// Optional smoke-test limit: keeps only the first N entries (0 = every entry).
const ENTRY_LIMIT = Number(process.env.HIGHLIGHTER_AUDIT_LIMIT) || 0
const FILES_UNDER_AUDIT = [
  'config/routes/settings-search.js',
  'config/config.html',
  'config/config.css',
  'config/config.js',
  'config/routes/recording.js',
  'config/routes/usage.js'
]

function hashFile (relativePath) {
  try {
    const absolute = path.join(PROJECT_ROOT, relativePath)
    return crypto.createHash('sha256').update(fs.readFileSync(absolute)).digest('hex')
  } catch {
    return ''
  }
}

function ensureDirectory (directory) {
  fs.mkdirSync(directory, { recursive: true })
}

// In-page auditor. Runs inside the settings renderer, so it can only touch
// window globals; everything it needs is passed in payload.
async function auditEntry (payload) {
  const api = window.settingsSearch
  const raw = api.SETTINGS_SEARCH_INDEX[payload.index]
  const translate = typeof window.t === 'function' ? window.t : (key) => key
  const resolved = api.resolveSettingsSearchIndex(api.SETTINGS_SEARCH_INDEX, translate)[payload.index]
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const waitFor = async (probe, timeoutMs, intervalMs) => {
    const step = typeof intervalMs === 'number' && intervalMs > 0 ? intervalMs : 40
    const started = performance.now()
    for (;;) {
      let value = null
      try { value = probe() } catch { value = null }
      if (value) return value
      if (performance.now() - started > timeoutMs) return null
      await sleep(step)
    }
  }
  const text = (node) => {
    try { return String(node.textContent || '').replace(/\s+/g, ' ').trim() } catch { return '' }
  }
  const attr = (node, name) => {
    try { return node && node.getAttribute ? (node.getAttribute(name) || '') : '' } catch { return '' }
  }
  const isVisible = (node) => {
    if (!node || !node.isConnected) return false
    try {
      const rect = node.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return false
      const style = window.getComputedStyle(node)
      return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) !== 0
    } catch {
      return false
    }
  }
  const describe = (node) => {
    if (!node) return null
    const labelText = node.labels && node.labels.length
      ? [...node.labels].map((label) => text(label)).join(' / ').slice(0, 240)
      : ''
    const context = node.closest('.form-row, .rec-field, label, .card, .section, .usage-card')
    const section = node.closest('section')
    let rect = { x: 0, y: 0, width: 0, height: 0 }
    try {
      const box = node.getBoundingClientRect()
      rect = { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) }
    } catch {
      /* detached or exotic node */
    }
    return {
      tag: String(node.tagName || '').toLowerCase(),
      id: node.id || '',
      dataTestId: attr(node, 'data-testid'),
      role: attr(node, 'role'),
      type: attr(node, 'type'),
      className: typeof node.className === 'string' ? node.className.slice(0, 160) : '',
      text: text(node).slice(0, 200),
      value: Object.prototype.hasOwnProperty.call(node, 'value') ? String(node.value == null ? '' : node.value).slice(0, 120) : '',
      ariaLabel: attr(node, 'aria-label'),
      title: attr(node, 'title'),
      labels: labelText,
      contextText: context ? text(context).slice(0, 260) : '',
      sectionTitle: section ? text(section.querySelector('.section-title, .section-subtitle, h2, h3')).slice(0, 160) : '',
      disabled: node.disabled === true || attr(node, 'aria-disabled') === 'true',
      visible: isVisible(node),
      connected: Boolean(node.isConnected),
      rect
    }
  }
  const pageState = () => ({
    pageTitle: text(document.getElementById('pageTitle')),
    locale: document.documentElement ? document.documentElement.lang : '',
    viewChildCount: document.getElementById('view') ? document.getElementById('view').children.length : 0,
    activeNavRoute: (() => {
      const active = document.querySelector('.nav-item.active')
      return active && active.dataset ? (active.dataset.route || '') : ''
    })(),
    usageConsentVisible: Boolean(document.querySelector('[data-usage-enable]')),
    usageDashboardVisible: Boolean(document.querySelector('[data-usage-tab]') || document.getElementById('usageEvery')),
    preflightOpen: Boolean(document.getElementById('recordingPreflightSection')),
    recordingWorkbenchReady: Boolean(document.querySelector('[data-recording-frame-rate]') || document.querySelector('[data-testid="recording-start-block"]')),
    searchInputExists: Boolean(document.getElementById('settingsSearchInput')),
    modalOpen: Boolean(document.getElementById('modalOverlay'))
  })

  // 1. navigate to the entry's route and wait for its first paint.
  if (typeof window.navigate === 'function') window.navigate(raw.route)
  await waitFor(() => {
    const view = document.getElementById('view')
    return view && view.children.length > 0
  }, 4000)
  await sleep(60)

  // 2. activate the sub-tab the entry belongs to (tab attributes live in the module).
  const tab = { required: Boolean(raw.tab), attribute: '', clicked: false, active: false, buttonText: '', found: true }
  const tabAttribute = api.TAB_ATTRIBUTE_BY_ROUTE[raw.route]
  if (raw.tab && tabAttribute) {
    tab.attribute = tabAttribute
    const selector = '[' + tabAttribute + '="' + raw.tab + '"]'
    const button = await waitFor(() => document.querySelector(selector), 2500)
    if (button) {
      tab.buttonText = text(button).slice(0, 120)
      const isActive = () => {
        const current = document.querySelector(selector)
        return Boolean(current && (current.getAttribute('aria-pressed') === 'true' || current.classList.contains('active')))
      }
      if (!isActive()) {
        button.click()
        tab.clicked = true
        await sleep(60)
      }
      tab.active = Boolean(await waitFor(isActive, 2500))
    } else {
      tab.found = false
    }
  }

  // 3. let pages with an asynchronous first paint settle before resolving anchors.
  if (raw.route === 'recording') {
    await waitFor(() => document.querySelector('[data-recording-frame-rate]') ||
      document.querySelector('[data-testid="recording-start-block"]') ||
      document.querySelector('[data-recording-start]'), 8000)
    // recording.js re-renders once more after enumerateDevices() resolves; the
    // review's P2-04 replaced nodes about 350 ms after the first paint.
    await sleep(900)
  }
  if (raw.route === 'usage') {
    await waitFor(() => document.querySelector('[data-usage-enable]') || document.querySelector('[data-usage-tab]'), 8000)
    await sleep(200)
  }

  // 4. resolve the anchor exactly as the production findTarget() does, polling 2.5 s.
  const findTarget = () => {
    if (raw.target) {
      if (raw.target.startsWith('[') || raw.target.startsWith('#')) return document.querySelector(raw.target)
      return document.getElementById(raw.target)
    }
    if (raw.sectionId) return document.querySelector('[data-section="' + raw.sectionId + '"]')
    return null
  }
  const hasAnchor = Boolean(raw.target || raw.sectionId)
  const targetWaitStarted = performance.now()
  const landingNode = hasAnchor ? await waitFor(findTarget, 2500) : null
  const targetWaitMs = Math.round(performance.now() - targetWaitStarted)

  // 5. diagnose a miss: same data-testid, other attributes with that value, lookalike ids.
  const diagnose = () => {
    const evidence = {
      isSelector: Boolean(raw.target) && (raw.target.startsWith('[') || raw.target.startsWith('#')),
      bareTarget: Boolean(raw.target) && !raw.target.startsWith('[') && !raw.target.startsWith('#'),
      dataTestIdMatch: null,
      attributeValueMatches: [],
      similarIds: [],
      sectionMatch: null
    }
    if (!raw.target) {
      if (raw.sectionId) evidence.sectionMatch = describe(document.querySelector('[data-section="' + raw.sectionId + '"]'))
      return evidence
    }
    const escape = (value) => (window.CSS && typeof window.CSS.escape === 'function'
      ? window.CSS.escape(value)
      : String(value).replace(/["\\]/g, '\\$&'))
    if (evidence.bareTarget) {
      evidence.dataTestIdMatch = describe(document.querySelector('[data-testid="' + escape(raw.target) + '"]'))
      const nodes = document.querySelectorAll('*')
      for (const node of nodes) {
        for (const attribute of node.attributes) {
          if (attribute.name === 'class' || attribute.name === 'style') continue
          if (attribute.value !== raw.target) continue
          evidence.attributeValueMatches.push({ attribute: attribute.name, element: describe(node) })
          break
        }
        if (evidence.attributeValueMatches.length >= 6) break
      }
      evidence.similarIds = [...document.querySelectorAll('[id]')]
        .map((node) => node.id)
        .filter((id) => id && id !== raw.target && (id.includes(raw.target) || raw.target.includes(id)))
        .slice(0, 10)
    }
    return evidence
  }
  const candidateEvidence = landingNode ? null : diagnose()

  // 6. drive the real openSearchResult() so focus and highlight behaviour is observed too.
  document.querySelectorAll('.' + api.HIGHLIGHT_CLASS).forEach((node) => node.classList.remove(api.HIGHLIGHT_CLASS))
  let openSearchResultReturned = null
  let openSearchResultError = ''
  const openStarted = performance.now()
  try {
    openSearchResultReturned = await api.openSearchResult(resolved)
  } catch (error) {
    openSearchResultError = String((error && error.message) || error)
  }
  const openSearchResultMs = Math.round(performance.now() - openStarted)

  const snapshot = () => {
    const highlight = document.querySelector('.' + api.HIGHLIGHT_CLASS)
    const active = document.activeElement
    return {
      highlight: describe(highlight),
      highlightConnected: highlight ? Boolean(document.body.contains(highlight)) : null,
      activeElement: active ? describe(active) : null,
      activeIsBody: active === document.body
    }
  }
  await sleep(60)
  const after60ms = snapshot()
  await sleep(1140)
  const after1200ms = snapshot()

  return {
    index: payload.index,
    iteration: payload.iteration,
    raw: {
      route: raw.route,
      tab: raw.tab || '',
      tabKey: raw.tabKey || '',
      sectionId: raw.sectionId || '',
      target: raw.target || '',
      key: raw.key,
      keywords: Array.isArray(raw.keywords) ? raw.keywords.slice() : [],
      extraFields: Object.keys(raw).filter((name) => ['route', 'tab', 'tabKey', 'sectionId', 'target', 'key', 'keywords'].indexOf(name) === -1)
    },
    resolved: {
      label: resolved.label || '',
      routeLabel: resolved.routeLabel || '',
      tabLabel: resolved.tabLabel || ''
    },
    tab,
    targetWaitMs,
    landed: describe(landingNode),
    candidateEvidence,
    pageState: pageState(),
    openSearchResult: {
      returned: openSearchResultReturned,
      error: openSearchResultError,
      durationMs: openSearchResultMs
    },
    after60ms,
    after1200ms,
    manualStillConnected: landingNode ? Boolean(document.body.contains(landingNode)) : null
  }
}

// One-off evidence for the anchors the review asks us to recommend: describe the
// controls the fixed selectors would point at, including conditional ones.
async function collectRecommendedEvidence (payload) {
  const translate = typeof window.t === 'function' ? window.t : (key) => key
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const waitFor = async (probe, timeoutMs) => {
    const started = performance.now()
    for (;;) {
      let value = null
      try { value = probe() } catch { value = null }
      if (value) return value
      if (performance.now() - started > timeoutMs) return null
      await sleep(40)
    }
  }
  const text = (node) => {
    try { return String(node.textContent || '').replace(/\s+/g, ' ').trim() } catch { return '' }
  }
  const describe = (node) => {
    if (!node) return null
    return {
      tag: String(node.tagName || '').toLowerCase(),
      id: node.id || '',
      dataTestId: node.getAttribute ? (node.getAttribute('data-testid') || '') : '',
      text: text(node).slice(0, 160),
      ariaLabel: node.getAttribute ? (node.getAttribute('aria-label') || '') : '',
      disabled: node.disabled === true,
      visible: (() => { try { const rect = node.getBoundingClientRect(); return rect.width > 0 && rect.height > 0 } catch { return false } })()
    }
  }
  const result = { route: payload.route, evidence: {}, pageState: null, resolvedLabels: null }

  if (typeof window.navigate === 'function') window.navigate(payload.route)
  await waitFor(() => { const view = document.getElementById('view'); return view && view.children.length > 0 }, 4000)
  if (payload.route === 'recording') {
    await waitFor(() => document.querySelector('[data-recording-frame-rate]'), 8000)
    await sleep(900)
    for (const selector of ['[data-recording-frame-rate]', '[data-recording-quality]', '[data-recording-countdown]', '[data-recording-device]', '[data-recording-preflight]', '[data-recording-start]', '#recordingStartButton']) {
      result.evidence[selector] = describe(document.querySelector(selector))
    }
    const targetHeading = [...document.querySelectorAll('.section-title, h2')]
      .find((heading) => text(heading) === translate('recording.workbench.target-section'))
    const targetSection = targetHeading ? targetHeading.closest('section') : null
    result.evidence['recording.workbench.target-section'] = targetSection
      ? {
          sectionTitle: text(targetHeading),
          sectionId: targetSection.id || '',
          hasDataSelector: (() => {
            for (const attribute of targetSection.attributes) {
              if (attribute.name.startsWith('data-')) return attribute.name + '=' + attribute.value
            }
            return ''
          })(),
          className: typeof targetSection.className === 'string' ? targetSection.className : '',
          firstHeading: text(targetSection.querySelector('.section-title, h2'))
        }
      : null
  }
  if (payload.route === 'usage') {
    result.evidence['[data-usage-enable]'] = describe(document.querySelector('[data-usage-enable]'))
    const customTab = document.querySelector('[data-usage-tab="custom"]')
    if (customTab) {
      customTab.click()
      await waitFor(() => document.querySelector('[data-usage-range-apply]'), 4000)
      await sleep(120)
    }
    result.evidence['[data-usage-range-apply]'] = describe(document.querySelector('[data-usage-range-apply]'))
    result.evidence['#usageEvery'] = describe(document.getElementById('usageEvery'))
    result.evidence['#usageHeatmap'] = describe(document.getElementById('usageHeatmap'))
    result.evidence['#usageSnapshots'] = describe(document.getElementById('usageSnapshots'))
    result.evidence['#usageCoverage'] = describe(document.getElementById('usageCoverage'))
  }
  result.pageState = {
    pageTitle: text(document.getElementById('pageTitle')),
    usageConsentVisible: Boolean(document.querySelector('[data-usage-enable]')),
    usageDashboardVisible: Boolean(document.querySelector('[data-usage-tab]'))
  }
  result.resolvedLabels = {
    usageApply: translate('config.usage.range.apply'),
    usageHeatmap: translate('config.usage.heatmap.level'),
    usageSnapshots: translate('config.usage.dashboard.snapshot-row'),
    recordingTarget: translate('recording.workbench.target-section')
  }
  return result
}

const auditEntrySource = auditEntry.toString()
const collectEvidenceSource = collectRecommendedEvidence.toString()

async function main () {
  ensureDirectory(RAW_DIR)
  ensureDirectory(ARTIFACTS_DIR)
  ensureDirectory(TMP_DIR)
  ensureDirectory(DATA_ROOT)

  const childEnv = Object.assign({}, process.env)
  delete childEnv.ELECTRON_RUN_AS_NODE
  delete childEnv.HIGHLIGHTER_AUDIT_PROJECT_ROOT
  childEnv.HIGHLIGHTER_E2E = '1'
  childEnv.HIGHLIGHTER_E2E_DATA_ROOT = DATA_ROOT
  childEnv.HIGHLIGHTER_E2E_FAKE_EVERYTHING = '1'
  childEnv.HIGHLIGHTER_E2E_FAKE_DEVICE_BATTERY = '1'
  childEnv.TMP = TMP_DIR
  childEnv.TEMP = TMP_DIR
  const usageHome = path.join(PROJECT_ROOT, 'test', 'fixtures', 'usage', 'home')
  if (fs.existsSync(usageHome)) childEnv.HIGHLIGHTER_USAGE_HOME = usageHome

  const noSandbox = process.env.HIGHLIGHTER_E2E_NO_SANDBOX === '1'
  const launchArgs = noSandbox ? ['--no-sandbox', PROJECT_ROOT] : [PROJECT_ROOT]
  const issues = []
  const metadata = {
    label: process.env.HIGHLIGHTER_AUDIT_LABEL || '',
    startedAt: new Date().toISOString(),
    projectRoot: PROJECT_ROOT,
    scratchRoot: SCRATCH_ROOT,
    dataRoot: DATA_ROOT,
    node: process.version,
    electron: (() => { try { return require('electron/package.json').version } catch { return '' } })(),
    playwright: (() => { try { return require('playwright/package.json').version } catch { return '' } })(),
    noSandbox,
    hashes: FILES_UNDER_AUDIT.reduce((acc, name) => { acc[name] = hashFile(name); return acc }, {})
  }

  const electronApp = await electron.launch({
    executablePath: electronPath,
    args: launchArgs,
    cwd: PROJECT_ROOT,
    artifactsDir: ARTIFACTS_DIR,
    chromiumSandbox: !noSandbox,
    timeout: 40000,
    env: childEnv
  })

  const attachIssueCapture = (page) => {
    page.on('pageerror', (error) => issues.push({ type: 'pageerror', message: String((error && error.message) || error) }))
    page.on('console', (message) => {
      if (message.type() === 'error') issues.push({ type: 'console-error', message: String(message.text()).slice(0, 400) })
    })
  }

  try {
    electronApp.on('window', attachIssueCapture)
    electronApp.windows().forEach(attachIssueCapture)
    let mainWindow = electronApp.windows().find((page) => page.url().includes('/config/config.html'))
    if (!mainWindow) {
      mainWindow = await electronApp.waitForEvent('window', {
        predicate: (page) => page.url().includes('/config/config.html'),
        timeout: 30000
      })
    }
    attachIssueCapture(mainWindow)
    await mainWindow.locator('.window-shell').waitFor({ state: 'visible' })
    await mainWindow.locator('#view .function-row').first().waitFor({ state: 'visible', timeout: 30000 })
    await mainWindow.waitForFunction(() => Boolean(window.settingsSearch && window.settingsSearch.SETTINGS_SEARCH_INDEX))

    // Keep the audit window away from the primary display.
    const placement = await electronApp.evaluate(({ BrowserWindow, screen }) => {
      const windows = BrowserWindow.getAllWindows().filter((win) => win.webContents.getURL().includes('/config/config.html'))
      const displays = screen.getAllDisplays()
      const primary = screen.getPrimaryDisplay()
      const secondary = displays.find((display) => display.id !== primary.id)
      const area = secondary ? secondary.workArea : primary.workArea
      const width = Math.max(720, Math.min(1000, area.width - 80))
      const height = Math.max(600, Math.min(940, area.height - 80))
      const bounds = {
        x: area.x + Math.max(0, Math.floor((area.width - width) / 2)),
        y: area.y + Math.max(0, Math.floor((area.height - height) / 2)),
        width,
        height
      }
      for (const win of windows) {
        try { win.setBounds(bounds) } catch { /* keep default if the window rejects the move */ }
        try { win.show() } catch { /* ignore */ }
        try { win.focus() } catch { /* ignore */ }
      }
      return {
        secondaryDisplayUsed: Boolean(secondary),
        primaryDisplayId: primary.id,
        displayCount: displays.length,
        bounds,
        windowCount: windows.length
      }
    })
    metadata.windowPlacement = placement

    const indexMetadata = await mainWindow.evaluate(() => {
      const api = window.settingsSearch
      const translate = typeof window.t === 'function' ? window.t : (key) => key
      const resolved = api.resolveSettingsSearchIndex(api.SETTINGS_SEARCH_INDEX, translate)
      return {
        indexLength: api.SETTINGS_SEARCH_INDEX.length,
        tabAttributeByRoute: Object.assign({}, api.TAB_ATTRIBUTE_BY_ROUTE),
        routeSearchKeys: Object.assign({}, api.ROUTE_SEARCH_KEYS),
        locale: document.documentElement ? document.documentElement.lang : '',
        entries: resolved.map((entry, index) => ({
          index,
          route: entry.route,
          tab: entry.tab,
          tabKey: entry.tabKey,
          sectionId: entry.sectionId,
          target: entry.target,
          key: entry.key,
          label: entry.label,
          routeLabel: entry.routeLabel,
          tabLabel: entry.tabLabel
        }))
      }
    })
    metadata.index = indexMetadata

    const runAudit = (index, iteration) => mainWindow.evaluate(
      new Function('payload', 'return (' + auditEntrySource + ')(payload)'),
      { index, iteration }
    )

    // --- round 1: clean default data root -----------------------------------
    const audit = []
    const indexes = indexMetadata.entries.map((entry) => entry.index)
    const selectedIndexes = ENTRY_LIMIT > 0 ? indexes.slice(0, ENTRY_LIMIT) : indexes
    for (const index of selectedIndexes) {
      const result = await runAudit(index, 'default')
      audit.push(result)
      process.stdout.write(result.landed ? '.' : 'x')
    }
    process.stdout.write('\n')

    // --- usage: enable it, then re-audit the usage anchors -------------------
    const usageIndexes = indexMetadata.entries.filter((entry) => entry.route === 'usage').map((entry) => entry.index)
    await mainWindow.evaluate(() => { if (typeof window.navigate === 'function') window.navigate('usage') })
    await mainWindow.waitForFunction(() => Boolean(document.querySelector('[data-usage-enable]') || document.querySelector('[data-usage-tab]')), null, { timeout: 8000 }).catch(() => {})
    const usageBefore = await mainWindow.evaluate(() => ({
      hasConsent: Boolean(document.querySelector('[data-usage-enable]')),
      hasDashboard: Boolean(document.querySelector('[data-usage-tab]'))
    }))
    const usageState = { beforeEnable: usageBefore, enabledByProbe: false, afterEnable: null, error: '' }
    if (usageBefore.hasConsent || !usageBefore.hasDashboard) {
      try {
        const clicked = await mainWindow.evaluate(() => {
          const enable = document.querySelector('[data-usage-enable]')
          if (!enable) return false
          enable.click()
          return true
        })
        usageState.enabledByProbe = clicked
        if (clicked) {
          await mainWindow.waitForFunction(() => Boolean(document.querySelector('[data-usage-tab]') || document.getElementById('usageEvery')), null, { timeout: 40000 })
          await mainWindow.waitForTimeout(500)
        }
      } catch (error) {
        usageState.error = String((error && error.message) || error)
      }
    }
    usageState.afterEnable = await mainWindow.evaluate(() => ({
      hasConsent: Boolean(document.querySelector('[data-usage-enable]')),
      hasDashboard: Boolean(document.querySelector('[data-usage-tab]')),
      hasUsageEvery: Boolean(document.getElementById('usageEvery')),
      hasHeatmap: Boolean(document.getElementById('usageHeatmap')),
      hasSnapshots: Boolean(document.getElementById('usageSnapshots')),
      hasCoverage: Boolean(document.getElementById('usageCoverage'))
    }))
    const usageAudit = []
    for (const index of usageIndexes) {
      usageAudit.push(await runAudit(index, 'usage-enabled'))
    }

    // --- recommended-selector evidence --------------------------------------
    let recommendedEvidence = null
    try {
      const recordingEvidence = await mainWindow.evaluate(
        new Function('payload', 'return (' + collectEvidenceSource + ')(payload)'),
        { route: 'recording' }
      )
      const usageEvidence = await mainWindow.evaluate(
        new Function('payload', 'return (' + collectEvidenceSource + ')(payload)'),
        { route: 'usage' }
      )
      recommendedEvidence = { recording: recordingEvidence, usage: usageEvidence }
    } catch (error) {
      recommendedEvidence = { error: String((error && error.message) || error) }
    }

    const found = audit.filter((entry) => entry.landed).length
    const anchorEntries = audit.filter((entry) => Boolean(entry.raw.target || entry.raw.sectionId))
    const missing = anchorEntries.filter((entry) => !entry.landed)
    const output = {
      metadata: Object.assign(metadata, {
        finishedAt: new Date().toISOString(),
        issues,
        counts: {
          entries: audit.length,
          found,
          missing: missing.length,
          explicitTargets: audit.filter((entry) => Boolean(entry.raw.target)).length,
          sectionEntries: audit.filter((entry) => !entry.raw.target && Boolean(entry.raw.sectionId)).length,
          routeEntries: audit.filter((entry) => !entry.raw.target && !entry.raw.sectionId).length
        }
      }),
      audit,
      missingIndexes: missing.map((entry) => entry.index),
      usage: { state: usageState, audit: usageAudit },
      recommendedEvidence
    }
    ensureDirectory(path.dirname(OUTPUT_PATH))
    fs.writeFileSync(OUTPUT_PATH, JSON.stringify(output, null, 2))

    // Compact projection for report tooling: same verdicts, no keyword/term noise.
    const compactEntry = (entry) => ({
      index: entry.index,
      route: entry.raw.route,
      tab: entry.raw.tab,
      target: entry.raw.target,
      sectionId: entry.raw.sectionId,
      key: entry.raw.key,
      label: entry.resolved.label,
      routeLabel: entry.resolved.routeLabel,
      tabLabel: entry.resolved.tabLabel,
      anchor: Boolean(entry.raw.target || entry.raw.sectionId),
      tabState: entry.tab,
      targetWaitMs: entry.targetWaitMs,
      landed: entry.landed,
      candidates: entry.candidateEvidence,
      pageState: entry.pageState,
      openSearchResult: entry.openSearchResult,
      hit60: entry.after60ms.highlight,
      active60: entry.after60ms.activeElement,
      hit1200: entry.after1200ms.highlight,
      active1200: entry.after1200ms.activeElement,
      manualStillConnected: entry.manualStillConnected
    })
    const summary = {
      metadata: output.metadata,
      audit: audit.map(compactEntry),
      missingIndexes: output.missingIndexes,
      usage: { state: usageState, audit: usageAudit.map(compactEntry) },
      recommendedEvidence
    }
    fs.writeFileSync(OUTPUT_PATH.replace(/\.json$/, '-summary.json'), JSON.stringify(summary, null, 2))

    console.log('')
    console.log('settings-search anchor audit')
    console.log('  index entries  : ' + audit.length)
    console.log('  anchors found  : ' + found)
    const missingList = missing.map((entry) => entry.index).join(', ')
    console.log('  anchors missing: ' + missing.length + (missingList ? ' (indexes ' + missingList + ')' : ''))
    console.log('  usage round    : ' + usageAudit.filter((entry) => entry.landed).length + '/' + usageAudit.length +
      ' found after enable (consent=' + usageBefore.hasConsent + ', enabledByProbe=' + usageState.enabledByProbe + ')')
    console.log('  evidence file  : ' + OUTPUT_PATH)
    return output
  } finally {
    await electronApp.close().catch(() => {})
  }
}

main().then(() => {
  process.exitCode = 0
}).catch((error) => {
  console.error('ANCHOR_AUDIT_FAILED', (error && error.stack) || error)
  process.exitCode = 1
})





