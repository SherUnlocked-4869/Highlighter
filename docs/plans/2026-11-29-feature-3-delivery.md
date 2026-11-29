# 功能3 文档识别 · 交付说明

> 需求：`docs/plans/2026-11-29-screenshot-and-pin-feature-spec.md` §3（P1）
> 契约：`docs/plans/2026-11-29-screenshot-and-pin-feature-implementation-plan.md` §3.7 / §3.8 / §4
> 归属：task-3（feature-document）。未改动 Lead 独占文件，未提交 git，未启动 Electron。

## 1. 交付结论

本机确定性部分全部实现并通过测试：

- 版面响应解析（JSON / 代码围栏 / 纯 Markdown 兜底）、有序块（标题/正文/公式/插图/图注）；
- 服务页坐标 → 源选区像素的半开区间映射（左上 floor、右下 ceil），拒绝越界 / 零面积 / 坐标单位不明；
- 插图本地裁切（sharp extract），取自**本次识别使用的选区图**，裁片与源图像素逐像素一致；
- Markdown 组合与相对引用 `报告_images/figure-001.png`，导出"先写齐图片再发布 md"，失败可重试且不产生引用缺失的新文档；
- 公式 LaTeX ↔ 线性文本（分母改 3a 同步）+ 最小 LaTeX→MathML 预览（白名单、拒绝 `\href/\class/\style` 等）；
- 手动补框/重框/替换为原图插图、块类型改判与插入位置、单区域失败隔离与单独重试、取消后忽略迟到结果；
- 识别结果窗文档模式 UI（45%/55% 分栏、窄窗页签、2px 编号框线联动、公式 14px 等宽源码 + 实时预览、复制/导出）。

**未验证**：真实视觉服务返回的版面（需固定服务与 30 公式/20 流程图的真实盲测）、真实 Electron 窗口交互（本环境不启动 Electron）、多选区采集入口（capture 首版只传单选区，见 §7）。

## 2. 文件清单

### 2.1 新增（本次独占）

| 文件 | 作用 |
|---|---|
| `shared/document-recognition.js` | UMD 纯逻辑：坐标映射、版面归一化、Markdown 组合、LaTeX 线性化/校验、LIMITS |
| `shared/latex-mathml.js` | UMD 纯逻辑：最小 LaTeX→MathML（白名单/转义/禁 `\href` 等） |
| `main/services/document-recognition.js` | 主进程编排：结构化版面请求 → 解析 → 坐标映射 → 本地裁图 → 版本化结果 → 原子导出；注入 convertImage/resolveProvider/sharp/fs/path |
| `recognition/recognition-document.js` | 结果窗文档模式视图（源码契约 + 纯 DOM） |
| `recognition/recognition-document.css` | 文档模式布局/框图/公式/窄窗页签样式 |
| `shared/locales/document-recognition.js` | `recognition.document.*` 三语文案（60 键 × 3 语言） |
| `test/latex-mathml.test.js` | 16 个用例 |
| `test/document-recognition.test.js` | 21 个用例 |
| `test/document-recognition-service.test.js` | 15 个用例（真实 sharp + 假 vision） |
| `docs/plans/2026-11-29-feature-3-delivery.md` | 本文件 |

### 2.2 修改（既有文件，均在允许写作用域内）

| 文件 | 改动 |
|---|---|
| `main/domains/recognition/index.js` | 新增 `attachDocumentRecognizer` 注入点、document 窗口（1120×760 / min 720×560 / regions 图标）、12 个 `recognitionDocument*` controller 方法、窗口关闭时 abort + dispose |
| `recognition/recognition.html` | 新增文档视图 DOM、document locale、MathML/共享模块/文档视图脚本、页脚 Markdown 动作、样式表 |
| `recognition/recognition.js` | document init 分支、documentView 构造、showDocument/renderDocumentState、语言广播刷新 |
| `test/recognition-ui-contract.test.js` | 原 3 个断言保留；新增 9 个源码契约 + 2 个 domain runtime 契约 |

未改动：`main.js`、`main/services/ipc-security.js`、`main/ipc/index.js`、`preload-*.js`、`capture/*`、`pin/*`、`shared/locales/{zh-CN,en-US,zh-TW}.js`、`package.json`。这些接线片段见 §6。

## 3. 契约实现对照（spec §3 验收 → 测试）

| 验收条目 | 实现 | 测试证据 |
|---|---|---|
| 公式 x=(−b±√(b²−4ac))/(2a)：分式/根号/正负号/指数；线性文本等价；分母改 3a 同步 | `linearizeLatex` / `latex-mathml.renderMathML` / service `updateFormula` | `test/latex-mathml.test.js`（mfrac/msqrt/msup）、`document-recognition.test.js` "acceptance formula linearizes…"（精确字符串）、service "formula edits validate…"（3a 同步） |
| 800×400 选区、回放页 400×200、框 [50,25,250,125] → 源框 [100,50,500,250)，裁片 400×200 逐像素一致；右边界收 10 → 390 | `mapPageBoxToSelection` + `toSourceBox` + sharp extract | `document-recognition.test.js` 映射用例；`document-recognition-service.test.js` 逐像素比较 + 390px 用例 |
| 标题→公式→图一→图注→图二→正文；图二缺框/只返回文字可补框回原位；导出移动后离线可读 | 有序块 + `issues:['missing-bbox']` 占位 + `setFigureFrame/replaceBlockWithFigure` + 相对引用导出 | document-recognition 排版用例；service "manual frame re-crops"、"markdown export … after a move"、"unframed figure blocks the export" |
| 两个选区一个公式超时：只重试超时区域；已遮挡文字保留；图片写入失败可重试、无坏文档 | 单区域失败隔离 + `retryRegion` + 先写图片后发 md + 临时文件清理 | service "one failed region … retried alone"、"failed retry keeps previous"、"failed image write retries cleanly" |
| 30 公式 / 20 流程图真实盲测（IoU≥0.90、27/30 结构等价） | 不在本环境 | **未验**，见 §7 |

另覆盖：`normalizeLayoutResponse` 的 page_size 变体、normalized/page-pixels 推断、非法框拒绝原因、块上限、Markdown-only 兜底；`cancel` 后迟到结果丢弃；≤12 选区、并发 ≤2。

## 4. 公开接口

### 4.1 `shared/document-recognition.js`（UMD → `globalThis.documentRecognition`）

```
LIMITS = { maxSelections:12, maxConcurrency:2, maxBlocks:400, maxLatexLength:4000, maxMarkdownChars:200000 }
BLOCK_TYPES = ['heading','paragraph','formula','figure','caption']
COORD_SPACES = ['page-pixels','normalized']
toBox(value) -> {x0,y0,x1,y1}|null          // 接受 [x0,y0,x1,y1] / {x0..} / {x,y,width,height}
mapPageBoxToSelection(box,{page,selection,coordSpace})
  -> {ok:true,x0,y0,x1,y1,width,height} | {ok:false,code}
     code: unknown-coord-space | invalid-size | invalid-box | zero-area | out-of-bounds | missing-page-size
normalizeLayoutResponse(raw,{pageWidth?,pageHeight?,sourceWidth,sourceHeight}) -> {
  blocks:[{id,order,type,text?,latex?,level?,display?,figureId?,bbox|null,issues:[]}],
  figures:[{id,bbox|null,ref,issues,regionId:null}],
  warnings:[{code}], page:{width,height}, source:{width,height} }
     // 支持 {md_results,layout_details,page_size}、layout_details 嵌套数组、围栏 JSON、纯 Markdown 兜底
parseMarkdownBlocks(markdown,{startIndex}) -> blocks     // 纯文本兜底
composeMarkdown(blocks,{assetBaseName,assetDirectoryName}) -> string
     // 相对引用 <assetDirectoryName>/figure-001.png；未定位插图输出 <!-- figure pending -->
figureFileName(figureId,index) -> 'figure-001.png'
linearizeLatex(latex) -> string
validateLatex(latex) -> {ok,errors:[{code,message,command?,index?}]}
```

块级 issues 取值：`missing-bbox`、`zero-area`、`out-of-bounds`、`unknown-coordinate-space`、`missing-page-size`、`missing-source-size`、`unknown-type`。响应级 warnings：`page-size-fallback`、`inferred-coord-space`、`text-only-fallback`、`too-many-blocks`、`empty-result`。

### 4.2 `shared/latex-mathml.js`（UMD → `globalThis.latexMathml`）

```
LIMITS = { maxLength:4000, maxDepth:32, maxNodes:4000 }
renderMathML(latex,{display:'inline'|'block'}) ->
  {ok:true, mathml, latex} | {ok:false, code, message, latex, index?}
     code: empty | too-long | forbidden-command | unsupported-command | unsupported-environment |
           syntax-*（missing-close / unmatched-left / missing-script / …）/ too-deep | too-many-nodes
validateMathML(latex) -> {ok,errors}
```
支持：`\frac\sqrt[3]{}`、上下标、`\int/\sum/\prod`、`\left…\right`、常用符号/希腊字母、`matrix/pmatrix/bmatrix`、`\text`。输出无 script/href/class/style，文本全部 XML 转义；`\href/\url/\class/\style/\htmlClass/\includegraphics` 等直接报 `forbidden-command`。

### 4.3 `main/services/document-recognition.js`

```
createDocumentRecognitionService({ convertImage, resolveProvider, sharp, fs, path, clock?, limits?, log? })
  .LIMITS / .LAYOUT_INSTRUCTION
  async run({ requestId, regions, settings, signal?, onProgress? })
  async retryRegion({ requestId, regionId, settings, signal?, onProgress? })
  cancel({ requestId }) / getResult({ requestId }) / dispose({ requestId? })
  async setFigureFrame({ requestId, figureId, blockId?, box })
  async insertFigure({ requestId, regionId, afterBlockId?, box })
  async replaceBlockWithFigure({ requestId, blockId, box })
  updateFormula({ requestId, blockId, latex })
  updateBlock({ requestId, blockId, patch:{type?,text?,level?,display?} })
  moveBlock({ requestId, blockId, targetIndex })
  figurePng({ requestId, figureId }) -> {ok:true,buffer,fileName}
  async exportMarkdown({ requestId, filePath })
```

- `regions: [{ id, dataUrl, width?, height? }]`，上限 `LIMITS.maxSelections=12`；图片像素尺寸以 sharp metadata 为准。
- 每次调用返回 `{ ok:true, result:snapshot }` 或 `{ ok:false, code, ... }`；snapshot 为可 IPC 序列化结构：
```
{ requestId, version, status:'running'|'done'|'partial'|'cancelled', createdAt, updatedAt,
  regions:[{id,label,width,height,status,error,message,lastError,imageDataUrl,page}],
  blocks:[{id,order,regionId,type,text?,latex?,linearText?,level?,display?,figureId?,bbox|null,issues,edited}],
  figures:[{id,blockId,regionId,bbox,ref,fileName,status:'ok'|'pending'|'failed',issue,width,height,imageDataUrl}],
  warnings:[{code,regionId?}] }
```
- 区域失败码：`no-vision`（未配置视觉模型）、`vision-failed`；区域级重试失败保留旧结果并写 `lastError`。
- 其他 code：`invalid-request/duplicate-request/empty-selections/too-many-selections/invalid-image/unknown-request/unknown-region/unknown-block/unknown-figure/not-a-formula/invalid-latex/invalid-type/invalid-level/invalid-display/invalid-target/too-many-blocks/zero-area/out-of-bounds/invalid-box/unframed-figure/write-failed/cancelled/invalid-path`。
- 导出：所有插图必须已裁切（`status:'ok'`）否则 `unframed-figure`；先写临时图片→rename 发布全部图片→写 md 临时文件→rename 发布 md；任一步失败清理临时文件、删除本次新建且为空的资源目录、旧 md 不变。

### 4.4 domain 通道（`main/domains/recognition/index.js`）

| 通道 | 入参 | 返回 |
|---|---|---|
| `recognition:document-run` | `{requestId}` | `{ok,result}`；区域来自窗口 init，不在 renderer 重复传图 |
| `recognition:document-retry` | `{requestId, regionId}` | `{ok,result}` |
| `recognition:document-figure-frame` | `{requestId, figureId?, blockId?, box}` | `{ok,result}` |
| `recognition:document-insert-figure` | `{requestId, regionId, afterBlockId?, box}` | `{ok,result}` |
| `recognition:document-replace-figure` | `{requestId, blockId, box}` | `{ok,result}` |
| `recognition:document-formula` | `{requestId, blockId, latex}` | `{ok,result}` 或 `{ok:false,code:'invalid-latex',errors}` |
| `recognition:document-block` | `{requestId, blockId, patch}` | `{ok,result}` |
| `recognition:document-move-block` | `{requestId, blockId, targetIndex}` | `{ok,result}` |
| `recognition:document-export` | `{requestId}` | 导出 receipt 或 null（取消）或 `{ok:false,code}` |
| `recognition:document-copy-figure` | `{requestId, figureId}` | boolean（写入剪贴板） |
| `recognition:document-save-figure` | `{requestId, figureId}` | 保存 receipt 或 null |
| `recognition:document-cancel` | `{requestId}` | `{ok,result}`（同时 abort 进行中的请求） |

requestId 规则 `/^[A-Za-z0-9_-]{1,64}$/`；非法值在 domain 抛错，不进入 recognizer。domain 不 require AI client / sharp。

### 4.5 locale

`shared/locales/document-recognition.js`：`recognition.document.*` 60 键 × zh-CN/en-US/zh-TW（含窗口标题、状态、块类型、插图、公式、动作、错误、警告、导出对话框）。recognition.html 已加载；主进程 `i18n-bootstrap` 自动枚举 `shared/locales/*.js`，domain 的 `t('recognition.document.*')` 可用。

## 5. 测试命令与结果

```bash
node --test test/latex-mathml.test.js                # 16 pass / 0 fail
node --test test/document-recognition.test.js        # 21 pass / 0 fail
node --test test/document-recognition-service.test.js# 15 pass / 0 fail（真实 sharp，假 vision）
node --test test/recognition-ui-contract.test.js     # 12 pass / 0 fail（含 domain runtime）
node --check <上述全部新增/修改 js>                   # 全部通过
node scripts/check-i18n.js                          # exit 0；locale 2782 键对称；data-i18n 402 used / 0 missing；
                                                    # un-migrated CJK 中 recognition=0、本功能新增 main/ 行为 0
```

合计 **64 个 node:test 用例全绿**。测试不启动 Electron、不联网、不写仓库（临时目录用 `os.tmpdir()` 并在用例内清理）。

## 6. Lead 接线清单（逐条文件 + 位置 + 可直接粘贴片段）

### 6.1 capture 入口（Lead 独占文件）

**(a) `shared/locales/capture.js`**：三语各加 1 键（放在 `capture.toolbar.*` 附近）：
```js
    'capture.toolbar.document-recognition': '文档识别',        // zh-CN
    'capture.toolbar.document-recognition': 'Document recognition', // en-US
    'capture.toolbar.document-recognition': '文件辨識',        // zh-TW
```

**(b) `capture/capture.html`**：在 `#table` 按钮（约 163 行）后加工具栏按钮；图标复用现有 `icons/doc-convert.svg`：
```html
      <!-- Feature 3 (spec §3): document recognition entry. Uses the same configured vision
           model as the existing image→Markdown action. -->
      <button id="documentRecognition" data-i18n-title="capture.toolbar.document-recognition" data-i18n-aria-label="capture.toolbar.document-recognition"><span class="toolbar-icon" style="--icon:url('icons/doc-convert.svg')" aria-hidden="true"></span></button>
```

**(c) `capture/capture.js`**：
1. 工具栏绑定（与 `qr/table` 同一处，约 5250 行前的 `getElementById('qr').onclick` 附近）加一行：
```js
document.getElementById('documentRecognition').onclick=()=>performAction('document')
```
2. 遮挡动作名单（约 5183 行）把 `'document'` 加入，保证识别图已应用遮挡：
```js
const recognitionActions=['ocr','translate','table','qr','convert','document']
```
3. 动作分发（约 5269 行 `table|qr` 分支后）加：
```js
    if(action==='document'){await window.captureAPI.openRecognition('document',imageBuffer,meta);return}
```
说明：`capture:open-recognition` 与 `preload-capture.js` 的 `openRecognition(type, imageBuffer, meta)` 已是通用透传，**无需改 preload**；`main/domains/capture/index.js` 的 `openRecognition` 也无需改，它会把 type='document' 传给 `createRecognitionWindow`（history 走默认分支，action 记为 'document'，见 §7 风险）。多选区首版不开放（见 §7）。

### 6.2 `main/ipc/index.js`：构造 recognizer 并 attach（Lead 独占）

文件顶部 require 区加：
```js
const { createDocumentRecognitionService } = require('../services/document-recognition')
const { resolveVisionAiProvider } = require('../services/ai-providers')
```
`registerAllIpc` 内、`registerCaptureIpc({...})` 之前加：
```js
  // Feature 3 document recognition: assembled here because this is the layer that already
  // owns aiClient/fs/path. The recognition domain itself never requires the AI client or sharp.
  if (recognitionDomain && typeof recognitionDomain.attachDocumentRecognizer === 'function') {
    recognitionDomain.attachDocumentRecognizer(createDocumentRecognitionService({
      convertImage: (provider, image, options) => aiClient.convertImage(provider, image, options),
      resolveProvider: (settings) => resolveVisionAiProvider(settings),
      sharp: (input) => require('sharp')(input),
      fs,
      path,
      clock: Date.now,
      log: (...args) => log?.('document-recognition', ...args)
    }))
  }
```

### 6.3 `main/ipc/capture-ipc.js`：注册 12 个通道（Lead 独占）

在 `ipcMain.handle('recognition:export-pdf', ...)` 之后加：
```js
  // Feature 3 (spec §3): document recognition — the whole recognizer lives in
  // main/services/document-recognition.js; these handlers only bound and forward.
  ipcMain.handle('recognition:document-run', controller.recognitionDocumentRun)
  ipcMain.handle('recognition:document-retry', controller.recognitionDocumentRetry)
  ipcMain.handle('recognition:document-figure-frame', controller.recognitionDocumentFigureFrame)
  ipcMain.handle('recognition:document-insert-figure', controller.recognitionDocumentInsertFigure)
  ipcMain.handle('recognition:document-replace-figure', controller.recognitionDocumentReplaceFigure)
  ipcMain.handle('recognition:document-formula', controller.recognitionDocumentFormula)
  ipcMain.handle('recognition:document-block', controller.recognitionDocumentBlock)
  ipcMain.handle('recognition:document-move-block', controller.recognitionDocumentMoveBlock)
  ipcMain.handle('recognition:document-export', controller.recognitionDocumentExport)
  ipcMain.handle('recognition:document-copy-figure', controller.recognitionDocumentCopyFigure)
  ipcMain.handle('recognition:document-save-figure', controller.recognitionDocumentSaveFigure)
  ipcMain.handle('recognition:document-cancel', controller.recognitionDocumentCancel)
```

### 6.4 `main/services/ipc-security.js`：recognition role handles（Lead 独占）

在 role `recognition` 的 `handles` 数组（约 218–229 行）里追加：
```js
      // Feature 3 document recognition (spec §3). Same page/role as the OCR+QR result window.
      'recognition:document-run',
      'recognition:document-retry',
      'recognition:document-figure-frame',
      'recognition:document-insert-figure',
      'recognition:document-replace-figure',
      'recognition:document-formula',
      'recognition:document-block',
      'recognition:document-move-block',
      'recognition:document-export',
      'recognition:document-copy-figure',
      'recognition:document-save-figure',
      'recognition:document-cancel',
```
listeners 不变（沿用 `recognition:ready` / `recognition:close`）。

### 6.5 `preload-recognition.js`：暴露 renderer API（Lead 独占）

在 `recognizeTable` 之后加（`recognition-document.js` 已按这些名字调用）：
```js
  // Feature 3 document recognition (plan §3.7-§3.8). The renderer sends ids and source-pixel
  // boxes only; the main process owns the model call, the crops and every file path.
  documentRun: (payload) => ipcRenderer.invoke('recognition:document-run', payload || {}),
  documentRetry: (payload) => ipcRenderer.invoke('recognition:document-retry', payload || {}),
  documentFigureFrame: (payload) => ipcRenderer.invoke('recognition:document-figure-frame', payload || {}),
  documentInsertFigure: (payload) => ipcRenderer.invoke('recognition:document-insert-figure', payload || {}),
  documentReplaceFigure: (payload) => ipcRenderer.invoke('recognition:document-replace-figure', payload || {}),
  documentFormula: (payload) => ipcRenderer.invoke('recognition:document-formula', payload || {}),
  documentBlock: (payload) => ipcRenderer.invoke('recognition:document-block', payload || {}),
  documentMoveBlock: (payload) => ipcRenderer.invoke('recognition:document-move-block', payload || {}),
  documentExport: (payload) => ipcRenderer.invoke('recognition:document-export', payload || {}),
  documentCopyFigure: (payload) => ipcRenderer.invoke('recognition:document-copy-figure', payload || {}),
  documentSaveFigure: (payload) => ipcRenderer.invoke('recognition:document-save-figure', payload || {}),
  documentCancel: (payload) => ipcRenderer.invoke('recognition:document-cancel', payload || {})
```

### 6.6 已完成、无需 Lead 接线

- `recognition/recognition.html`：已加 `recognition-document.css`、`shared/locales/document-recognition.js`、`shared/latex-mathml.js`、`shared/document-recognition.js`、`recognition-document.js`（顺序在 `recognition.js` 之前）、文档视图 DOM、页脚 `#documentActions`。
- `recognition/recognition.js`：已按 `data.type==='document'` 分支到 `documentView.mount`；语言广播走 `refreshLanguage`。
- `main/domains/recognition/index.js`：window 的类型白名单已含 `'document'`；`createRecognitionWindow(type, dataUrl, options)` 支持 `options.regions`（≤12）与单 dataUrl 回落。
- 三语 locale 文件无需手动 require（主进程 `i18n-bootstrap` 自动枚举 `shared/locales/*.js`）。

## 7. 假设 / 风险 / 未验项

1. **真实服务未验**：按 plan A2，不依赖 Snow 接口；提示词要求 `md_results + layout_details + page_size`。真实模型若省略 `page_size`，回退为"按选区像素处理"+warning；若显式给出无法识别的 `coord_space` 值，框被拒绝并要求手动框选。真实服务的 30 公式 / 20 流程图盲测（IoU≥0.90）未执行。
2. **多选区入口**：service、domain、UI 均支持 ≤12 选区，但 capture 截图窗首版只有一个选区；多选区需要 capture 增加多框选 UI 后把 `options.regions` 传给 `openRecognition`（`createRecognitionWindow` 已支持），属未交付部分。
3. **UI 未真机验证**：文档模式视图按源码契约测试（DOM 结构、API 调用、CSS 断点/14px/2px/45%），未在 Electron 中跑交互；MathML 预览依赖 Chromium 内置 MathML 渲染。
4. **MathML 子集**：无 KaTeX 依赖；不支持的命令显式报错并保留源码（UI 显示"无法预览"+源码可复制）。`\text` 保留空格；矩阵支持 matrix/pmatrix/bmatrix。
5. **历史记录 action**：capture 入口若按 §6.1 实现，history 记录 action 为 `'document'`。已确认 HistoryService 不校验 action 白名单（`action: meta.action || 'save'`），历史列表的 source 标签映射不包含 action，故预计可正常显示；若历史 UI 对 action 有枚举呈现，需要 Lead 追加 `history.source.document` 文案或复用 `'ocr'`。
6. **内存/大图**：≤12 选区、每张选区图与 ≤12 张裁片常驻内存（dataUrl 随 snapshot 过 IPC 一次）；未做大图压力实测；导出缓冲以选区为上限，未做流式。
7. **i18n 余量**：`npm run check:i18n`（--max 606）当前 TOTAL 605；本功能在扫描目录（recognition/、main/）新增 CJK 行为 0（注释/字面量全英文，throw 文案按 D6 另计），余量仅 1 行，后续改动需注意。
8. **测试环境**：service 测试使用真实 sharp 与 `os.tmpdir()` 临时目录（普通 node 进程，非 Electron 子进程；AGENTS.md 中 Electron 子进程 Temp 限制不适用）；测试在用例内清理临时目录。
9. **文件监听/版本**：结果用 `version` 单调递增；导出后会话仍可用（继续改公式/裁框再导出会覆盖同名文件，旧 md 在失败时保留）。

## 8. 对 Lead 收尾的建议顺序

1. 应用 §6.2 → §6.3 → §6.4 → §6.5（否则文档窗口所有 invoke 都会被 IPC 安全层拒绝）。
2. 应用 §6.1 capture 入口与 capture 文案。
3. `node scripts/check-i18n.js --max 606`（预期待 605；若其它功能新增 CJK 需先合并基线）。
4. `node --test test/*.test.js` 或 `npm test` 全量回归（本功能相关 4 个测试文件已单独全绿）。
5. 真实 Electron 手工验收：capture → 文档识别 → 公式编辑（分母改 3a）→ 图框调整（右边界 -10）→ 导出 md 并移动目录离线打开；真实视觉服务盲测另列。
