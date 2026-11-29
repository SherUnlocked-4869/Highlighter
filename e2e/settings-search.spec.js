// N06 (docs/reviews/2026-11-26-code-review-and-optimization-report.md section 5.6):
// real-Electron regression for the six reproduced findings in
// docs/reviews/2026-11-29-settings-search-fix-delivery-review.md.
//
// The review suggests folding the checks into one window launch instead of one
// Electron start per finding (see its "对交接待决事项的意见" section, item 3), so
// this spec is ONE test with ordered phases sharing the fixture's single Electron
// launch:
//
//   phase P2-01   IME composition Enter must be left to the IME (no navigation, no
//                 cleared draft, panel stays); the plain Enter after the
//                 composition ends opens the first result (备份 -> 系统与数据,
//                 focus/highlight on #backupArchivePassword).
//   phase P2-02   the right edge of a result row stays clickable at 932 and 880 CSS
//                 px (window minimum width); the window width is restored after.
//   phase P2-03a  recording anchors (帧率 / 画质 / 倒计时) land on the real control
//                 and the 录制目标 jump lands in the recording-target section, not
//                 on the "最近录制" tab.
//   phase P2-03c  section-level anchors land on the section marker itself:
//                 功能模块 -> [data-section="modules"], 翻译服务 ->
//                 [data-section="proxy"], 本地诊断 -> [data-section="diagnostics"],
//                 功能模型 -> [data-section="model-features"], 排除应用 ->
//                 #clipboard-excluded; and 设备电量 collapses to exactly one result.
//   phase P2-04   the frame-rate control keeps focus and the 1.8 s highlight across
//                 the recording page's async re-render, and the highlight decays.
//   phase P3-01   combobox keyboard model: first ArrowUp selects the last result,
//                 Tab leaves the search component and closes the panel, Escape
//                 closes an open panel, and 1/2/5-result lists move according to
//                 the APG combobox pattern.
//   phase P3-02   usage search labels are readable (活跃热力图 / 聚合快照) and no
//                 visible result label carries an uninterpolated {placeholder}.
//   phase P2-03b  usage "应用" lands on the custom date-range Apply button. It runs
//                 LAST because enabling usage is a persistent opt-in; the earlier
//                 read-only/timing phases must not race a background usage scan.
//
// Run only this spec:
//   env -u ELECTRON_RUN_AS_NODE TMP=<repo>/.tmp-test TEMP=<repo>/.tmp-test \\
//     HIGHLIGHTER_E2E_DATA_ROOT_BASE=<repo>/.tmp-test HIGHLIGHTER_E2E_NO_SANDBOX=1 \\
//     npx playwright test e2e/settings-search.spec.js --reporter=line
const { test, expect } = require('./fixtures')

const SEARCH_INPUT = '#settingsSearchInput'
const SEARCH_PANEL = '#settingsSearchResults'
const SEARCH_RESULTS = '#settingsSearchResults .search-result'

async function navigate (page, route, title) {
  await page.locator('[data-route="' + route + '"]').click()
  await expect(page.locator('#pageTitle')).toHaveText(title)
}

async function focusSearch (page) {
  await page.keyboard.press('Control+k')
  const input = page.locator(SEARCH_INPUT)
  await expect(input).toBeFocused()
  return input
}

async function searchFor (page, query) {
  const input = await focusSearch(page)
  await input.fill(query)
  await expect(page.locator(SEARCH_RESULTS).first()).toBeVisible()
  return input
}

async function freshSearch (page, query) {
  const input = await focusSearch(page)
  await input.fill('')
  await input.fill(query)
  await expect(page.locator(SEARCH_RESULTS).first()).toBeVisible()
  return input
}

// Close whatever search state the previous phase left behind and park on 关于.
async function resetSearch (page) {
  await navigate(page, 'about', '关于')
  const input = page.locator(SEARCH_INPUT)
  await input.fill('')
  await expect(page.locator(SEARCH_PANEL)).toBeHidden()
}

function readSelection (page) {
  return page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('#settingsSearchResults .search-result'))
    const input = document.getElementById('settingsSearchInput')
    const selectedIndex = rows.findIndex((row) => row.getAttribute('aria-selected') === 'true')
    return {
      count: rows.length,
      selectedIndex,
      activeDescendant: input ? input.getAttribute('aria-activedescendant') : null,
      selectedId: selectedIndex >= 0 ? rows[selectedIndex].id : null,
      expanded: input ? input.getAttribute('aria-expanded') : null
    }
  })
}

function visibleLabels (page) {
  return page.evaluate(() => Array.from(document.querySelectorAll('#settingsSearchResults .search-result-label'))
    .map((node) => node.textContent || ''))
}

async function clickResult (page, matcher) {
  const index = await page.evaluate(({ label, meta, metaExact }) => {
    const rows = Array.from(document.querySelectorAll('#settingsSearchResults .search-result'))
    return rows.findIndex((row) => {
      const rowLabel = row.querySelector('.search-result-label')
      const rowMeta = row.querySelector('.search-result-meta')
      const labelText = rowLabel ? rowLabel.textContent || '' : ''
      const metaText = rowMeta ? rowMeta.textContent || '' : ''
      const metaMatches = !meta || (metaExact ? metaText.trim() === meta : metaText.includes(meta))
      return (!label || labelText.includes(label)) && metaMatches
    })
  }, { label: matcher.label || '', meta: matcher.meta || '', metaExact: matcher.metaExact === true })
  expect(index, 'expected a search result matching ' + JSON.stringify(matcher)).toBeGreaterThanOrEqual(0)
  await page.locator(SEARCH_RESULTS).nth(index).click()
  return index
}

function probeLanding (page, selector) {
  return page.evaluate((targetSelector) => {
    const target = document.querySelector(targetSelector)
    return {
      exists: Boolean(target),
      connected: Boolean(target && target.isConnected),
      focused: Boolean(target && document.activeElement === target),
      highlighted: Boolean(target && target.classList.contains('search-hit'))
    }
  }, selector)
}

async function expectLanding (page, selector, timeout) {
  await expect.poll(() => probeLanding(page, selector), { timeout: timeout || 6000, intervals: [50] })
    .toEqual({ exists: true, connected: true, focused: true, highlighted: true })
}

function recordSoftFailure (name, error) {
  const text = error && error.message ? String(error.message) : String(error)
  const lines = text.split(String.fromCharCode(10)).map((line) => line.trim()).filter(Boolean).slice(0, 8)
  expect.soft(false, name + ' — ' + lines.join(' | ')).toBe(true)
}

async function phase (name, check) {
  await test.step(name, async () => {
    try {
      await check()
    } catch (error) {
      recordSoftFailure(name, error)
    }
  })
}

async function softCheck (name, check) {
  try {
    await check()
  } catch (error) {
    recordSoftFailure(name, error)
  }
}

async function setContentWidth (highlighter, requestedWidth) {
  await highlighter.electronApp.evaluate(({ BrowserWindow }, nextWidth) => {
    const win = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().includes('/config/config.html'))
    if (!win) throw new Error('main window not found')
    const size = win.getContentSize()
    win.setContentSize(nextWidth, size[1])
  }, requestedWidth)
  // The frameless window clamps to its 880 DIP minimum (Windows reports 882 for a
  // request of 880), so take the width the renderer actually got.
  let actual = requestedWidth
  await expect.poll(async () => {
    actual = await highlighter.mainWindow.evaluate(() => window.innerWidth)
    return Math.abs(actual - requestedWidth) <= 4
  }, { timeout: 5000, intervals: [50] }).toBe(true)
  return actual
}

// --- IME plumbing (P2-01) ---------------------------------------------------

function attachImeProbe (page) {
  return page.evaluate(() => {
    const probe = { keys: [], compositions: [] }
    window.__e2eImeProbe = probe
    window.addEventListener('keydown', (event) => {
      probe.keys.push({ key: event.key, isComposing: event.isComposing === true, keyCode: event.keyCode })
    }, true)
    const record = (event) => {
      probe.compositions.push({ type: event.type, data: typeof event.data === 'string' ? event.data : '' })
    }
    for (const type of ['compositionstart', 'compositionupdate', 'compositionend']) {
      document.addEventListener(type, record, true)
    }
  })
}

function readImeProbe (page) {
  return page.evaluate(() => {
    const probe = window.__e2eImeProbe || { keys: [], compositions: [] }
    return {
      keys: probe.keys,
      compositionTypes: probe.compositions.map((item) => item.type)
    }
  })
}

async function beginImeComposition (page, text) {
  try {
    const session = await page.context().newCDPSession(page)
    await session.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
    return session
  } catch {
    return null
  }
}

async function emulateImeComposition (page, text) {
  await page.evaluate((value) => {
    const input = document.getElementById('settingsSearchInput')
    if (!input) return
    input.focus()
    input.value = value
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, data: value }))
    input.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: value }))
  }, text)
}

function pressComposedEnter (page, session) {
  if (session) return page.keyboard.press('Enter')
  return page.evaluate(() => {
    const input = document.getElementById('settingsSearchInput')
    if (!input) return
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    Object.defineProperty(event, 'keyCode', { get: () => 13 })
    Object.defineProperty(event, 'isComposing', { get: () => true })
    input.dispatchEvent(event)
  })
}

async function finishImeComposition (page, session) {
  const ended = async () => (await readImeProbe(page)).compositionTypes.includes('compositionend')
  if (await ended()) return true
  if (session) {
    try {
      await session.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 })
    } catch {
      // Older Chromium builds reject the empty commit; Input.insertText is the fallback.
    }
    await page.waitForTimeout(150)
    if (await ended()) return true
    try {
      await session.send('Input.insertText', { text: '备份' })
    } catch {
      // Fall through to the renderer-side compositionend below.
    }
    await page.waitForTimeout(150)
    if (await ended()) return true
  }
  await page.evaluate(() => {
    const input = document.getElementById('settingsSearchInput')
    if (input) input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '备份' }))
  })
  return ended()
}

// --- P2-02 click geometry ---------------------------------------------------

async function attemptRightEdgeClick (highlighter, page, requestedWidth) {
  const width = await setContentWidth(highlighter, requestedWidth)
  await resetSearch(page)
  await searchFor(page, '备份')
  const box = await page.locator(SEARCH_RESULTS).first().boundingBox()
  expect(box, 'result row must have a layout box at ' + width + ' CSS px').not.toBeNull()
  const point = { x: box.x + box.width - 6, y: box.y + box.height / 2 }
  const hit = await page.evaluate(({ x, y }) => {
    const node = document.elementFromPoint(x, y)
    const rowNode = node && node.closest ? node.closest('.search-result') : null
    return { tagName: node ? node.tagName : null, rowIndex: rowNode ? Number(rowNode.dataset.searchResult) : -1 }
  }, point)
  expect(hit.rowIndex, width + 'px: elementFromPoint(' + point.x.toFixed(1) + ', ' + point.y.toFixed(1) + ') must land on the first result row, got <' + hit.tagName + '>').toBe(0)
  await page.mouse.click(point.x, point.y)
  await expect(page.locator('#pageTitle')).toHaveText('系统与数据')
  await expect(page.locator(SEARCH_PANEL)).toBeHidden()
  await expect(page.locator(SEARCH_INPUT)).toHaveValue('')
}

// --- the single consolidated test ------------------------------------------

test('settings search: the six reproduced findings (P2-01/P2-02/P2-03/P2-04/P3-01/P3-02) hold in one real Electron launch', async ({ highlighter }) => {
  test.setTimeout(300_000)
  const page = highlighter.mainWindow
  const initialWidth = await page.evaluate(() => window.innerWidth)

  // ------------------------------------------------------------------ P2-01
  await phase('P2-01: IME composition Enter is left to the IME', async () => {
    await resetSearch(page)
    await attachImeProbe(page)
    const input = await focusSearch(page)

    const session = await beginImeComposition(page, '备份')
    if (session) {
      await expect.poll(async () => (await readImeProbe(page)).compositionTypes.includes('compositionstart'), { timeout: 5000, intervals: [50] }).toBe(true)
    } else {
      await emulateImeComposition(page, '备份')
    }
    await expect(input).toHaveValue('备份')
    await expect(page.locator(SEARCH_RESULTS).first()).toBeVisible()

    await pressComposedEnter(page, session)
    const composed = (await readImeProbe(page)).keys.filter((item) => item.key === 'Enter').slice(-1)[0]
    expect(composed, 'the renderer must receive the composed Enter keydown').toBeTruthy()
    expect(composed.isComposing, 'the composed Enter must arrive with isComposing=true').toBe(true)
    await expect(page.locator('#pageTitle')).toHaveText('关于')
    await expect(page.locator(SEARCH_PANEL)).toBeVisible()
    expect((await input.inputValue()).trim().length, 'the IME draft must not be cleared by the composed Enter').toBeGreaterThan(0)

    await finishImeComposition(page, session)
    if (!(await input.inputValue()).trim()) await input.fill('备份')
    await expect(page.locator(SEARCH_RESULTS).first()).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(page.locator('#pageTitle')).toHaveText('系统与数据')
    await expect(page.locator(SEARCH_PANEL)).toBeHidden()
    await expect(input).toHaveValue('')
    await expectLanding(page, '#backupArchivePassword')
    const plain = (await readImeProbe(page)).keys.filter((item) => item.key === 'Enter').slice(-1)[0]
    expect(plain.isComposing, 'the second Enter must be a plain keydown').toBe(false)
  })

  // ------------------------------------------------------------------ P2-02
  await phase('P2-02: result row right edge is clickable at 932 and 880 CSS px', async () => {
    try {
      await softCheck('P2-02 932 CSS px: right edge of the first result row is clickable', () => attemptRightEdgeClick(highlighter, page, 932))
      await softCheck('P2-02 880 CSS px (window minimum width): right edge is clickable', () => attemptRightEdgeClick(highlighter, page, 880))
    } finally {
      await setContentWidth(highlighter, initialWidth).catch(() => {})
    }
  })

  // ------------------------------------------------------------------ P2-03a
  await phase('P2-03: recording anchors land on their own controls', async () => {
    const anchors = [
      { name: '帧率', selector: '[data-recording-frame-rate]' },
      { name: '画质', selector: '[data-recording-quality]' },
      { name: '倒计时', selector: '[data-recording-countdown]' }
    ]
    for (const anchor of anchors) {
      await softCheck('P2-03 ' + anchor.name + ' -> ' + anchor.selector, async () => {
        await resetSearch(page)
        await searchFor(page, anchor.name)
        await clickResult(page, { label: anchor.name, meta: '录屏' })
        await expect(page.locator('#pageTitle')).toHaveText('录屏')
        await expectLanding(page, anchor.selector)
      })
    }
    await softCheck('P2-03 录制目标 -> recording target section', async () => {
      await resetSearch(page)
      await searchFor(page, '录制目标')
      await clickResult(page, { label: '录制目标', meta: '录屏' })
      await expect(page.locator('#pageTitle')).toHaveText('录屏')
      await expect.poll(() => page.evaluate(() => {
        const node = document.querySelector('.search-hit')
        const section = node && node.closest ? node.closest('section') : null
        const heading = section && section.querySelector('.section-title') ? section.querySelector('.section-title').textContent || '' : ''
        const stable = document.getElementById('recordingTargetSection')
        return {
          highlighted: Boolean(node),
          focused: Boolean(node && document.activeElement === node),
          inTargetSection: heading.includes('录制目标') || Boolean(stable && node && (node === stable || stable.contains(node)))
        }
      }), { timeout: 6000, intervals: [50] }).toEqual({ highlighted: true, focused: true, inTargetSection: true })
    })
  })

  // ------------------------------------------------------------------ P2-03c
  await phase('P2-03: section anchors and the de-duplicated device-battery entry', async () => {
    const sectionAnchors = [
      { query: '功能模块', label: '功能模块', meta: '通用', routeTitle: '通用', selector: '[data-section="modules"]' },
      { query: '翻译服务', label: '翻译服务', meta: '系统与数据', routeTitle: '系统与数据', selector: '[data-section="proxy"]' },
      { query: '本地诊断', label: '本地诊断', meta: '系统与数据', routeTitle: '系统与数据', selector: '[data-section="diagnostics"]' },
      { query: '功能模型', label: '功能模型', meta: 'AI 与模型', metaExact: true, routeTitle: 'AI 与模型', selector: '[data-section="model-features"]' },
      { query: '排除应用', label: '排除应用', meta: '剪贴板历史', routeTitle: '剪贴板历史', selector: '#clipboard-excluded' }
    ]
    for (const anchor of sectionAnchors) {
      await softCheck('P2-03c ' + anchor.query + ' -> ' + anchor.selector, async () => {
        await resetSearch(page)
        await searchFor(page, anchor.query)
        await clickResult(page, { label: anchor.label, meta: anchor.meta, metaExact: anchor.metaExact })
        await expect(page.locator('#pageTitle')).toHaveText(anchor.routeTitle)
        await expectLanding(page, anchor.selector)
      })
    }
    await softCheck('P2-03c 设备电量 has one de-duplicated result and lands on the page', async () => {
      await resetSearch(page)
      await searchFor(page, '设备电量')
      await expect(page.locator(SEARCH_RESULTS)).toHaveCount(1)
      await clickResult(page, { label: '设备电量', meta: '设备电量' })
      await expect(page.locator('#pageTitle')).toHaveText('设备电量')
    })
  })

  // ------------------------------------------------------------------ P2-04
  await phase('P2-04: recording re-render keeps focus and highlight, then the highlight decays', async () => {
    await resetSearch(page)
    await searchFor(page, '帧率')
    await clickResult(page, { label: '帧率', meta: '录屏' })
    const clickedAt = Date.now()
    const probe = () => page.evaluate(() => {
      const node = document.querySelector('[data-recording-frame-rate]')
      const active = document.querySelector('.nav-item.active')
      return {
        exists: Boolean(node),
        connected: Boolean(node && node.isConnected),
        focused: Boolean(node && document.activeElement === node),
        highlighted: Boolean(node && node.classList.contains('search-hit')),
        route: active ? active.getAttribute('data-route') : ''
      }
    })
    const expected = { exists: true, connected: true, focused: true, highlighted: true, route: 'recording' }
    await expect.poll(probe, { timeout: 6000, intervals: [50] }).toEqual(expected)
    const markedAt = Date.now()
    await expect(page.locator('#pageTitle')).toHaveText('录屏')

    await page.waitForTimeout(Math.max(100, clickedAt + 1000 - Date.now()))
    expect(await probe(), 'the live frame-rate control must still be focused and highlighted past the first workbench-state/device re-render').toEqual(expected)

    await page.waitForTimeout(Math.max(100, markedAt + 1950 - Date.now()))
    const faded = await page.evaluate(() => ({
      highlights: document.querySelectorAll('.search-hit').length,
      frameRateExists: Boolean(document.querySelector('[data-recording-frame-rate]'))
    }))
    expect(faded.highlights, 'the documented 1.8 s highlight must be gone about 1.9 s after it was applied').toBe(0)
    expect(faded.frameRateExists, 'the recording page must still be mounted after the highlight decays').toBe(true)
    await expect(page.locator('#pageTitle')).toHaveText('录屏')
  })

  // ------------------------------------------------------------------ P3-01
  await phase('P3-01: combobox keyboard model', async () => {
    await resetSearch(page)
    await softCheck('P3-01 first ArrowUp selects the last of 5 backup results', async () => {
      await freshSearch(page, '备份')
      const before = await readSelection(page)
      expect(before.count).toBe(5)
      expect(before.selectedIndex).toBe(-1)
      await page.locator(SEARCH_INPUT).press('ArrowUp')
      const after = await readSelection(page)
      expect(after.selectedIndex).toBe(after.count - 1)
      expect(after.activeDescendant).toBe(after.selectedId)
    })
    await softCheck('P3-01 Tab leaves the search component and closes the panel', async () => {
      await freshSearch(page, '备份')
      await page.locator(SEARCH_INPUT).press('ArrowUp')
      const input = page.locator(SEARCH_INPUT)
      await input.fill('')
      await input.fill('备份')
      await input.press('Tab')
      const state = await page.evaluate(() => {
        const active = document.activeElement
        const panel = document.getElementById('settingsSearchResults')
        return {
          insideSidebarSearch: Boolean(active && active.closest && active.closest('.sidebar-search')),
          panelHidden: Boolean(panel && panel.hidden),
          activeTag: active ? active.tagName : null
        }
      })
      expect(state.insideSidebarSearch, 'focus must leave .sidebar-search after Tab (active <' + state.activeTag + '>)').toBe(false)
      expect(state.panelHidden, 'the panel must close when Tab leaves the search component').toBe(true)
    })
    await softCheck('P3-01 Escape closes an open panel', async () => {
      await freshSearch(page, '备份')
      await expect(page.locator(SEARCH_PANEL)).toBeVisible()
      await page.locator(SEARCH_INPUT).press('Escape')
      await expect(page.locator(SEARCH_PANEL)).toBeHidden()
    })
    const cases = [
      { query: 'scrypt', expected: 1 },
      { query: '界面语言', expected: 2 },
      { query: '备份', expected: 5 }
    ]
    for (const item of cases) {
      await softCheck('P3-01 ' + item.query + ': ArrowDown from no selection selects the first result', async () => {
        await freshSearch(page, item.query)
        const before = await readSelection(page)
        expect(before.expanded).toBe('true')
        expect(before.count).toBe(item.expected)
        expect(before.selectedIndex).toBe(-1)
        await page.locator(SEARCH_INPUT).press('ArrowDown')
        const after = await readSelection(page)
        expect(after.selectedIndex).toBe(0)
        expect(after.activeDescendant).toBe(after.selectedId)
      })
      await softCheck('P3-01 ' + item.query + ': ArrowUp from no selection selects the last result', async () => {
        await freshSearch(page, item.query)
        const before = await readSelection(page)
        expect(before.selectedIndex).toBe(-1)
        await page.locator(SEARCH_INPUT).press('ArrowUp')
        const after = await readSelection(page)
        expect(after.selectedIndex).toBe(after.count - 1)
        expect(after.activeDescendant).toBe(after.selectedId)
      })
    }
  })

  // ------------------------------------------------------------------ P3-02
  await phase('P3-02: usage search labels are readable and placeholder-free', async () => {
    const noPlaceholders = (list) => list.every((label) => label.indexOf('{') === -1 && label.indexOf('}') === -1)
    await softCheck('P3-02 热力图 result names the entry 活跃热力图', async () => {
      await resetSearch(page)
      const input = await focusSearch(page)
      await input.fill('热力图')
      await expect.poll(async () => (await visibleLabels(page)).length, { timeout: 5000, intervals: [50] }).toBeGreaterThan(0)
      const labels = await visibleLabels(page)
      expect(labels.some((label) => label.indexOf('活跃热力图') !== -1), 'labels: ' + JSON.stringify(labels)).toBe(true)
      expect(noPlaceholders(labels), 'labels: ' + JSON.stringify(labels)).toBe(true)
    })
    await softCheck('P3-02 聚合快照 result names the entry 聚合快照', async () => {
      await resetSearch(page)
      const input = await focusSearch(page)
      await input.fill('聚合快照')
      await expect.poll(async () => (await visibleLabels(page)).length, { timeout: 5000, intervals: [50] }).toBeGreaterThan(0)
      const labels = await visibleLabels(page)
      expect(labels.some((label) => label.indexOf('聚合快照') !== -1), 'labels: ' + JSON.stringify(labels)).toBe(true)
      expect(noPlaceholders(labels), 'labels: ' + JSON.stringify(labels)).toBe(true)
    })
    await softCheck('P3-02 every visible "token" result label is placeholder-free', async () => {
      await resetSearch(page)
      const input = await focusSearch(page)
      await input.fill('token')
      await expect.poll(async () => (await visibleLabels(page)).length, { timeout: 5000, intervals: [50] }).toBeGreaterThan(0)
      const labels = await visibleLabels(page)
      expect(noPlaceholders(labels), 'labels: ' + JSON.stringify(labels)).toBe(true)
    })
  })

  // ------------------------------------------------------------------ P2-03b
  await phase('P2-03: usage "应用" lands on the custom date-range Apply button', async () => {
    await resetSearch(page)
    await navigate(page, 'usage', '用量')
    await page.locator('[data-usage-enable]').click()
    await expect(page.locator('.usage-dashboard')).toBeVisible({ timeout: 45_000 })
    await resetSearch(page)
    await searchFor(page, '应用')
    await clickResult(page, { label: '应用', meta: '用量' })
    await expect(page.locator('#pageTitle')).toHaveText('用量')
    await expectLanding(page, '[data-usage-range-apply]', 10_000)
    const customTabActive = await page.evaluate(() => {
      const tab = document.querySelector('[data-usage-tab="custom"]')
      if (!tab) return false
      return tab.getAttribute('aria-pressed') === 'true' || tab.classList.contains('active')
    })
    expect(customTabActive, 'the custom-range tab must be the active tab the Apply button belongs to').toBe(true)
  })
})
