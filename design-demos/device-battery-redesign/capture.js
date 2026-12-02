'use strict'
// Dev-only capture harness for design-demos/device-battery-redesign/index.html.
// Serves the repo over a throwaway HTTP server (so CSS mask icons resolve as
// same-origin instead of file://'s "null" origin), renders the draft in
// Playwright chromium and writes the review shots into ./shots.
//
//   node design-demos/device-battery-redesign/capture.js
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { chromium } = require('playwright')

const ROOT = path.resolve(__dirname, '../..')
const OUT = path.join(__dirname, 'shots')
const BASE_DIR = '/design-demos/device-battery-redesign/'
fs.rmSync(OUT, { recursive: true, force: true })
fs.mkdirSync(OUT, { recursive: true })

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp'
}

// The draft CSS is written the way it will ship inside config/config.css, so
// its mask URLs are relative to config/ (Chromium resolves url() in a custom
// property against the stylesheet that consumes it). The proposed connection
// icons do not exist in config/icons yet — serve them from this folder instead
// so the draft mirrors the shipped path without touching product files.
const DRAFT_ICONS = path.join(__dirname, 'icons')
function resolveDraftIcon (requestPath) {
  const match = /^\/config\/icons\/(bluetooth|wireless|usb|phone)\.svg$/.exec(requestPath)
  return match ? path.join(DRAFT_ICONS, match[1] + '.svg') : null
}
const readIconOr404 = (requestPath) => {
  const file = resolveDraftIcon(requestPath)
  return file && fs.existsSync(file) ? file : null
}

function startServer (root) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const requestPath = decodeURIComponent((req.url || '/').split('?')[0])
      const file = path.join(root, path.normalize(requestPath).replace(/^[/\\]+/, ''))
      if (!file.startsWith(root)) { res.writeHead(403).end(); return }
      fs.readFile(file, (error, data) => {
        if (error) {
          const fallback = readIconOr404(requestPath)
          if (fallback) {
            res.writeHead(200, { 'content-type': 'image/svg+xml' })
            res.end(fs.readFileSync(fallback))
            return
          }
          res.writeHead(404).end('not found')
          return
        }
        res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' })
        res.end(data)
      })
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

async function settle (page) {
  await page.waitForLoadState('load')
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(150)
}

async function capture (page, base, name, query, { fullPage = false, clip } = {}) {
  await page.goto(base + BASE_DIR + 'index.html' + query)
  await settle(page)
  const file = path.join(OUT, name)
  if (clip) await page.screenshot({ path: file, clip })
  else await page.screenshot({ path: file, fullPage })
  console.log('shot', name)
}

async function captureElement (page, base, name, query, selector) {
  await page.goto(base + BASE_DIR + 'index.html' + query)
  await settle(page)
  const box = await page.locator(selector).boundingBox()
  if (!box) throw new Error('missing ' + selector)
  await page.screenshot({
    path: path.join(OUT, name),
    clip: { x: Math.max(0, box.x - 12), y: Math.max(0, box.y - 12), width: Math.min(box.width + 24, 1120), height: box.height + 24 }
  })
  console.log('shot', name)
}

// Before / after board: the same two devices, same theme, side by side.
async function captureCompare (page, base, name, beforeFile, afterFile, { title, beforeLabel, afterLabel, theme = 'dark' }) {
  const background = theme === 'dark' ? '#191713' : '#ebe5d8'
  const ink = theme === 'dark' ? '#f4efe4' : '#1d1a16'
  const muted = theme === 'dark' ? '#c6bda6' : '#544c3d'
  const card = theme === 'dark' ? '#24211c' : '#f7f3ea'
  await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
    *{box-sizing:border-box;margin:0}
    body{width:1440px;padding:28px 30px 30px;background:${background};color:${ink};font-family:"Segoe UI Variable Text","Segoe UI","Microsoft YaHei UI",sans-serif}
    h1{font-size:16px;font-weight:600;letter-spacing:-.01em}
    p{margin-top:5px;color:${muted};font-size:12px}
    .row{display:flex;gap:18px;margin-top:18px;align-items:flex-start}
    .col{flex:1;min-width:0;border:1px solid rgba(255,240,214,.14);border-radius:12px;background:${card};padding:10px 12px 12px}
    .col h2{font-size:12px;font-weight:600;color:${muted};margin-bottom:8px;display:flex;align-items:center;gap:8px}
    .tag{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:10.5px;font-weight:600;letter-spacing:.04em}
    .tag.before{color:#e0736a;background:rgba(224,115,106,.14)}
    .tag.after{color:#63b98a;background:rgba(99,185,138,.14)}
    img{display:block;width:100%;height:auto;border-radius:8px}
  </style></head><body>
    <h1>${title}</h1>
    <p>同一台设备、同一窗口宽度（1120 × 760）：改版只是重排「外设」区域，页面配色、字体、卡片材质与其它区块保持不变。</p>
    <div class="row">
      <div class="col"><h2><span class="tag before">改版前</span>${beforeLabel}</h2><img src="${base}${BASE_DIR}shots/${beforeFile}"></div>
      <div class="col"><h2><span class="tag after">改版后</span>${afterLabel}</h2><img src="${base}${BASE_DIR}shots/${afterFile}"></div>
    </div>
  </body></html>`, { waitUntil: 'load' })
  await page.waitForTimeout(250)
  const boardHeight = await page.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height))
  await page.screenshot({
    path: path.join(OUT, name),
    clip: { x: 0, y: 0, width: 1440, height: boardHeight + 4 }
  })
  console.log('shot', name)
}

async function main () {
  const server = await startServer(ROOT)
  const base = `http://127.0.0.1:${server.address().port}`
  const browser = await chromium.launch({ headless: true })
  const windowPage = await browser.newPage({ viewport: { width: 1120, height: 760 }, deviceScaleFactor: 2 })
  const comparePage = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })

  // The before/after pair first: the compare board references these files.
  await capture(windowPage, base, 'before-dark-user.png', '?theme=dark&layout=old&set=user')
  await capture(windowPage, base, 'after-dark-user.png', '?theme=dark&layout=new&set=user')
  await capture(windowPage, base, 'after-dark-user-floating.png', '?theme=dark&layout=new&set=user&floating=1')
  await captureElement(windowPage, base, 'detail-dark-user.png', '?theme=dark&layout=new&set=user', '#deviceBatteryDevicesSection')
  await captureElement(windowPage, base, 'detail-dark-user-floating.png', '?theme=dark&layout=new&set=user&floating=1', '#deviceBatteryDevicesSection')
  await captureCompare(comparePage, base, 'compare-dark-user.png', 'before-dark-user.png', 'after-dark-user.png', {
    title: '设备电量页 · 外设列表改版（暗色主题，用户的 MCHOSE 两只设备）',
    beforeLabel: '2 台设备各占 402 px，读数上下堆叠，外设区域高约 180 px',
    afterLabel: '紧凑卡片 180 px，默认窗口一排 4 台，两台只占原来一台的宽度'
  })

  await capture(windowPage, base, 'after-dark-cached.png', '?theme=dark&layout=new&set=user&cached=1')
  await capture(windowPage, base, 'after-light-dense.png', '?theme=light&layout=new&set=dense')
  await capture(windowPage, base, 'before-light-dense.png', '?theme=light&layout=old&set=dense')
  await capture(windowPage, base, 'after-light-states.png', '?theme=light&layout=new&set=states')
  await capture(windowPage, base, 'after-light-loading.png', '?theme=light&layout=new&set=loading')
  await captureCompare(comparePage, base, 'compare-light-dense.png', 'before-light-dense.png', 'after-light-dense.png', {
    title: '设备电量页 · 外设列表改版（浅色主题，7 台设备演示数据）',
    beforeLabel: '7 台设备硬塞一行，环 84 px、字号被压到最小',
    afterLabel: '4 台一行自动换行，名称、电量、连接来源与状态各自有位',
    theme: 'light'
  })

  // 1:1 detail of the new device row, without the window chrome.
  await captureElement(windowPage, base, 'detail-light-dense.png', '?theme=light&layout=new&set=dense', '#deviceBatteryDevicesSection')
  await captureElement(windowPage, base, 'detail-light-states.png', '?theme=light&layout=new&set=states', '#deviceBatteryDevicesSection')
  await captureElement(windowPage, base, 'detail-dark-cached.png', '?theme=dark&layout=new&set=user&cached=1', '#deviceBatteryDevicesSection')

  // Window-size checks: the app's minimum 880 px window and a wide window.
  const narrowPage = await browser.newPage({ viewport: { width: 880, height: 620 }, deviceScaleFactor: 2 })
  await capture(narrowPage, base, 'after-narrow-880.png', '?theme=light&layout=new&set=dense')
  await narrowPage.close()
  const widePage = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })
  await capture(widePage, base, 'after-wide-1440.png', '?theme=dark&layout=new&set=user')
  await widePage.close()

  await browser.close()
  await new Promise((resolve) => server.close(resolve))
  console.log('done ->', OUT)
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
