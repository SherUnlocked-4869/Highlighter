# Highlighter 截图与贴图重新开发计划

2026-11-29 修订。五项功能从 5.1.1 基线重新开发，当前状态均为待实现、待验收。用户操作及量化指标见[需求规格](2026-11-29-screenshot-and-pin-feature-spec.md)。[5.1.3 交付报告](2026-11-29-delivery-report.md)和[独立评审](../reviews/2026-11-29-screenshot-and-pin-delivery-review.md)保留了上轮交付说法、失败样本和证据。

## 1. 新会话从哪里开始

| 项目 | 开工依据 |
|---|---|
| Highlighter 源码 | 本地 `F:\workspace\Highlighter`，回退后的提交 `2f99ad4919722424cce58418bb15b6bc94d900c5`，Highlighter 5.1.1，Electron 43.8.3。先核对 HEAD、工作区及包版本，保留已有用户改动。 |
| 旧实现 | 本地 Git stash `c77d4cb59dc9a4818b37fd4d493938701bf7876f`。可用 `git stash show --include-untracked --stat c77d4cb5` 查文件清单。评审中故障行号对应旧实现，定位基线代码用下表的入口。开发从干净的功能基线接线，保留这份 stash 供复核。 |
| 参考实现 | 本地 `F:\workspace\snow-apps` 的 Snow Shot 快照 `815dd55167e5a309607cbee244ff0ff4b8c93e64`。各功能参考文件已链接在需求规格中。 |
| 安装环境 | 用户日常安装保留 5.1.3，可对照旧故障。新候选包在隔离目录或独立测试环境运行，使用独立数据目录；记录实际启动的程序路径、包版本和哈希。 |
| 上轮验证范围 | 旧实现的 273 项定向测试通过；安装包固定输入回放仍复现了首次标注失败、导出漏层和译文裁切。新实现需从正常入口复测。真实模型质量、混合 DPI、资源预算分别记录。 |

**新会话启动说明**

> 请从 Highlighter 5.1.1 基线重新开发截图与贴图五项功能。先读本计划、配套需求规格和旧版评审，核对工作区，从第 2 节批次 A 开始。保留旧 stash 与日常安装。每批通过正常入口取得表中产物，按第 5 节记录证据及待验项。

## 2. 批次、依赖与生产入口

| 批次 | 从 5.1.1 的哪个入口接入 | 完成本批需要看到什么 |
|---|---|---|
| A · 窗口取帧可行性，尽早验证 | [截图域](../../main/domains/capture/index.js)的 `captureFocusedWindow`、[前台窗口探测](../../main/services/focused-window-capture.js)、[选窗助手](../../native/smart-select/Program.cs)、[原生窗口助手](../../native/focused-window/Program.cs)、[打包资源](../../package.json) | 在开发目录与打包目录各验证一次实际框选 B、首帧及后续编号变化。若只能取得桌面画面，记录采集链失败阶段，先完成独立的静态功能。完整实机验收在 F。 |
| B · 原行与段落翻译（需求 1） | [截图动作](../../capture/capture.js)的 `performAction`、[截图 preload](../../preload-capture.js)的 `pinAndRecognize`、[OCR IPC](../../main/ipc/ocr-ipc.js)、[贴图识别](../../main/domains/pin/index.js)、[贴图渲染](../../pin/pin.js)、[视图导出](../../pin/pin-view-export.js) | 两个翻译入口产生同一段序。取得窄框与面板的排版实测、原行回退和带修订译文的 PNG。段级重试及普通 OCR 回切通过。 |
| C · 贴图马克笔（需求 4），依赖 B 的稳定行 ID | 沿用截图动作和贴图右键，接入 `runPinRecognition`、`setRecognition`、`composeViewExport` 及历史与工作区恢复 | 通过真实选字、首笔高亮、复制及保存得到两份像素一致的成品。更改显示倍率后仍可撤销，历史和工作区各自恢复标注。 |
| D · 拆图（需求 5），成品入口依赖 C | [长截图域](../../main/domains/long-capture/index.js)、截图工具栏、贴图右键及“打开 PNG”；接入实际编辑器页面和 preload | 先交均等／精确和原像素重拼，再交原分辨率候选带 OCR、部分失败续写。静态标注图可先验，F 完成后补验实时冻结入口。 |
| E · 文档识别（需求 3），独立于取帧 | [识别窗口](../../main/domains/recognition/index.js)的 `createRecognitionWindow`、[视觉服务选择](../../main/services/ai-providers.js)、截图工具栏 | 用户确认服务、模型和选区后才有实际请求。双窗口会话隔离、覆盖导出失败后的旧文档完整性、真实公式与流程图样本分别通过。 |
| F · 实时贴图正式入口（需求 2），依赖 A | [贴图域](../../main/domains/pin/index.js)、截图与贴图 preload、窗口采集适配器、候选包的外置原生资源 | 从用户入口验证遮挡、混合 DPI、并发两张、暂停与恢复、关闭回收及预算，再验冻结后标注／拆图得到的帧编号。 |

新增 IPC 按页面、主 frame 和所属会话校验，复用[IPC 注册](../../main/ipc/index.js)和[权限校验](../../main/services/ipc-security.js)。新增按钮文本、错误及状态沿用仓库三语资源。以下命名是拟建接口示例，实际实现优先复用基线已有模块。

## 3. 数据与模块契约

需要在 Node 和渲染页共用的纯逻辑模块遵循 `shared/simple-markdown.js` / `shared/long-capture-limits.js` 的写法：
`(function expose(root, factory) { const api = factory(); if (typeof module === 'object' && module.exports) module.exports = api; else if (root) root.<name> = api })(...)`
纯函数、无 Electron/DOM 依赖、输入输出 JSON 可序列化、所有上限显式导出。

### 3.1 `shared/ocr-paragraphs.js` → `globalThis.ocrParagraphs`

```
LIMITS = { maxSegmentChars: 1200, maxParagraphs: 500, maxBlocks: 2000 }
DEFAULT_OPTIONS = { maxSegmentChars, lineGapRatio: 0.8, leftToleranceRatio: 0.5,
                    headingHeightRatio: 1.25, columnGapRatio: 1.0, minConfidence: 0.3 }
buildParagraphs(ocrResult, options = {}) -> {
  paragraphs: [{
    id: 'p1', index, readingIndex, kind: 'body'|'heading'|'listitem'|'caption',
    orientation: 'horizontal'|'vertical',
    lines: [{ lineId, sourceIndex, text, sourceQuad }], // 按视觉阅读顺序整体排列，保留原输入索引
    quad: { points: [{x,y} x4] },   // 段落几何（源图像素，轴对齐包围盒的四点）
    sourceText                       // 已按阅读顺序拼接
  }],
  blocks: [<原 block 字段浅拷贝 + lineId + paragraphId + readingIndex>],
  segments: [{ index, paragraphId, segmentIndex, text, lineIds }],
  stats: { blockCount, paragraphCount, segmentCount, columnCount, lineHeightMedian }
}
applyParagraphTranslations(paragraphs, results) -> paragraphs（新增 translation/status/error，status: 'pending'|'done'|'failed'|'cancelled'|'edited'）
segmentTextForBudget(paragraph, options) -> [segment]（只在句界拆；同段 ID 重组）
composeLineText(lines) -> 拼接规则：CJK 直接连接、拉丁补一个空格、显式连字符保留
quadUnion(quads) -> quad；rectOfQuad / normalizeQuad / quadIntersects
```

归并规则（需求 §1 技术实现建议，默认参数可测）：
1. 按方向分组（横排 norm，竖排右→左列）；按列聚类（x 区间重叠率）；栏间空带断段。
2. 同栏相邻行：行间净空 ≤ `lineGapRatio × 行高中位数` 且（左边缘差 ≤ `leftToleranceRatio × 行高` 或有稳定首行缩进）才并入；否则断段。
3. 优先断段：项目符号/编号开头、标题（字高 ≥ headingHeightRatio × 中位数）、方向变化、跨列、表格单元格（左右相邻块大面积重叠且行高不一致时保守断段）。
4. 阅读顺序：横排按列左→右、列内上→下；竖排按列右→左、列内上→下。
5. 歧义处保留独立段（宁断不连）。

验收对齐：三行 "The battery stores energy." / "It releases it when the grid" / "needs more power." 必须合成 1 段、1 个翻译条目、1 个段号，源文为三行全文；300–400 汉字 10–14 行且下一段间隔两倍行高 → 2 段。

### 3.2 `main/services/paragraph-translation.js`

```
createParagraphTranslation({ translateTexts, clock = Date.now, maxSegmentChars })
  // translateTexts(assignment-less): (texts: string[], { signal }) => Promise<string[]>
  translate(ocrResult, { signal, requestId, targetLanguage, sourceLanguage }) -> {
    requestId, status: 'ok'|'partial'|'failed'|'empty'|'cancelled',
    paragraphs, blocks, segments, stats, failedParagraphIds
  }  // 不因翻译失败抛错；signal 中止返回 status:'cancelled'
  retry(paragraphs, paragraphIds, { signal, requestId }) -> { paragraphs, status, failedParagraphIds }
```
- 索引 → 段 ID 映射在发送前建立；按段回填，一段失败不导致整图退回原文。
- 段级失败可在 `retry` 中只重发失败段的文本（不重新 OCR）。
- 保留旧调用方需要的 `textBlocks` 与原行四角。段落几何和译文使用独立字段；原文回退及选字直接读取不可变的原行记录。主进程与页面以图像版本、请求代次和目标语言拒绝迟到的结果。

### 3.3 `shared/text-annotation.js` → `globalThis.textAnnotation`

```
LIMITS = { maxRanges: 2000, maxBlocks: 5000, history: 100,
           highlightOpacity: { default: .35, min: .2, max: .55 },
           lineWidth: { default: 2, options: [1,2,3] },
           colors: ['#FFD54F', '#64B5F6', '#81C784'], layers: ['source', 'translation'] }
createState({ imageVersion, blocks: [{ id, layer, text }] }) -> state
createSelection({ blockId, start, end }) -> range        // 字素偏移，含起点，不含终点
normalizeSelection / mergeRanges / splitRanges
applyStyle(state, ranges, patch) -> { state, changed }    // patch: { highlight: color|null, line: 'none'|'underline'|'strikethrough', lineWidth }
toggleStyle(state, ranges, patch) -> { state, changed }   // 同一工具再点取消
clearSelectionStyle(state, ranges) / clearAll(state) / clearBlock(state, blockId)
undo(state) / redo(state) / canUndo / canRedo            // 每步一个命令，历史 100
rangesForBlock(state, layer, blockId) -> [{ start, end, highlight, line, lineWidth }]
serialize(state) -> JSON；deserialize(raw, { imageVersion, blocks }) -> { state, needsRelocation: [...] }
remap(state, { imageVersion, blocks }) -> { state, needsRelocation }   // 内容+位置都可确认才重挂
projectDecorations(state, { blocks, rectsForRange }) -> [{ blockId, layer, kind:'highlight'|'line', rect, color, width }]
```
- 用 `Intl.Segmenter` 建立 DOM 的 UTF-16 偏移与字素边界的映射。持久化区间以字素计数，覆盖组合音标、肤色和 ZWJ emoji。
- 同一文本层最多一种高亮 + 一种线型；重复点同一工具取消；换线型保留高亮。
- 部分重叠按范围拆分，同样式相邻区间合并。

### 3.4 `main/services/text-annotation-store.js`

```
createTextAnnotationStore({ root, fs, clock, limits })   // root = data root 下的 text-annotations/
  keyFor(imageDigest) -> 文件名（sha256 hex 前 32）
  save({ imageDigest, imageVersion, layers, ranges }) -> { ok, bytes }
  load(imageDigest) -> { annotations } | null
  delete(imageDigest) / prune({ maxEntries: 200 })
```
- 按图像摘要存；版本化 schema；损坏文件返回 null 并清理；原子写（临时文件 + rename）；大小上限 512 KiB/条。

### 3.5 `shared/image-split.js` → `globalThis.imageSplit`

```
MODES = ['smart', 'equal', 'precise']
LIMITS = { maxBlocks: 100, maxPixels: 80000000, previewEdge: 2048,
           smartSearchRatio: 0.2, ocrGuardPx: 2 }
createState({ width, height, mode, axis, params, ocrBoxes, profiles }) -> state
setMode(state, mode) / setParams(state, params) -> { state, errors }
computeEqualCuts(length, count) -> [{ position, remainder }]        // 余数依序分给前几块
computePreciseCuts(length, { unit: 'pixels'|'percent', step }) -> cuts // 百分比→逐条换算，正半像素向上取整；保留尾块
computeSmartCuts({ length, expectedBlocks, profiles, ocrBoxes }, options) -> { cuts, warnings }
  // 每条名义边界在 ±20% 预期块长内搜索；先段间空白后行间空白；候选线不得穿过 2px 保护边的 OCR 行框；
  // 同等候选取最接近名义位置；无安全切线 → { position, kind:'unsafe', warning:'ink' }
setCut(state, axis, index, position, { unit, scale }) / removeCut / resetCuts(state)
blocks(state) -> [{ index, x0, y0, x1, y1, width, height, selected }]   // 半开区间
toggleBlock / selectAll / selectedIndices
exportPlan(state) -> [{ index, x0, y0, width, height }]
validate(state) -> { ok, errors: [{ code, path, message }] }
```
验收对齐：1001×601 两行三列 → 列 334/334/333、行 301/300；宽 1000 每 300 → 300/300/300/100；50% 预览下把 X=600 改 601 → 300/301/299/100；宽 1001 的 25% → 内部切线 250/501/751；100 块上限、零面积/越界/重复线就地报错。

### 3.6 `main/services/image-split-service.js`

```
createImageSplitService({ sharp, fs, path, clock, limits })
  openImage({ filePath | buffer }) -> { ok, width, height, format, bytes } | { ok:false, code, width, height, limits }
  previewTile({ filePath|buffer, y0, y1, maxEdge }) -> { png: Buffer, width, height }  // 限额条带解码，不建整图 RGBA
  profiles({ filePath|buffer, axis, strips }) -> { values: number[], length }          // 0..255 墨迹投影，分条处理
  exportBlocks({ filePath|buffer, plan, directory, baseName, signal, onProgress }) ->
    { written: [{ index, fileName, path }], failed: [{ index, code }], cancelled }
```
- 逐块 sharp.extract；先写临时文件再 rename；同名冲突自动取新名（`原名_001.png`）；部分导出保留原编号；取消/失败列出已写与待补，删除临时残片。
- 每任务 ≤100 块，同时编码 1 块；导出从原分辨率读取。条带解码与导出应实测支持 200×70000 PNG，不把预览或画布单边限制套在源文件上。超过解码预算时报告尺寸与限制。

### 3.7 `shared/document-recognition.js` → `globalThis.documentRecognition`

```
LIMITS = { maxSelections: 12, maxConcurrency: 2, maxBlocks: 400 }
normalizeLayoutResponse(raw, { pageWidth, pageHeight, sourceWidth, sourceHeight }) -> {
  blocks: [{ id, order, type: 'heading'|'paragraph'|'formula'|'figure'|'caption',
             text?, latex?, figureId?, bbox?: { x0,y0,x1,y1 }, issues: [] }],
  figures: [{ id, bbox, ref }], warnings
}
mapPageBoxToSelection(box, { page: { width, height }, selection: { width, height }, coordSpace }) -> { x0,y0,x1,y1 }
  // 'page-pixels' | 'normalized'；左上 floor、右下 ceil、半开区间；越界/零面积/单位不明 → { ok:false, code }
composeMarkdown(blocks, { assetBaseName, assetDirectoryName }) -> markdown（相对引用本次导出唯一资源目录内的 figure-001.png）
linearizeLatex(latex) / validateLatex(latex) -> { ok, errors }
```

### 3.8 `shared/latex-mathml.js` → `globalThis.latexMathml`

支持子集：`\\frac`、`\\sqrt`、上下标、`\\int`/`\\sum`/`\\prod`、`\\left/\\right`、`\\times` 等常用符号、矩阵环境 `matrix/pmatrix/bmatrix`。输出安全 MathML 字符串（不带 script）；不支持的命令返回 error，由 UI 保留源码。禁止 `\\href`/`\\class`/`\\style` 等。

### 3.9 `shared/live-pin.js` → `globalThis.livePin`

状态机、帧节流（5 fps 上限/1 fps 省电）、重试 1/2/4 s → 手动、来源窗口身份 + 代次、区域裁剪映射、预算（≤2 张贴图、≤1920×1080 输出）、能力门禁。

## 4. 上轮故障对应的实现与回归

### 4.1 实时贴图的来源、首帧和会话

- 开发态按项目目录定位助手，打包态按 `process.resourcesPath` 和打包清单的真实相对位置定位外置文件。在解包后的候选包中实际执行助手并检查窗口探测结果。区分助手启动失败、没有合格窗口、客户区无交集以及首帧超时，保留可操作的贴图内反馈。
- 以最终选区中心和四角命中窗口，排除应用自身浮层，尊重受保护内容／遮挡处理。按显示器将选区映射到屏幕物理坐标，结合客户区的屏幕原点求交。跨窗时预览来源和实际交集供确认。分别覆盖 A 有焦点时截图 B、从主界面截图、负坐标副屏、100%／150% DPI。
- 会话显式绑定 pin、webContents 及代次；准备启动时占用名额，失败或提前关闭立即释放。让两个窗口逆序就绪并在首帧前关闭一个。只有收到匹配的窗口帧才进入“实时”，超时可重试、重选来源或保留静态图。同名新窗口须重新选择。
- 记录 5／1 fps 下 50 次内容变化的 p50/p95，静止 60 秒、暂停、隐藏、最小化再还原。最多两张，每张限一帧在途和一帧待处理，输出不超过 1920×1080。关闭 2 秒内回收订阅与专用进程。按规格测量 CPU、Private Bytes、GPU 和混合 DPI 边缘误差。能力判断需实际窗口取帧，配置中的验收布尔值无法反映当前机器能力。

### 4.2 贴图马克笔和可带走的成品

- 截图和右键入口共用带图像代次的标注意图。先显示贴图，通过已有或按需 OCR 建好文字行，再消费一次意图。内部识别使用专用完成动作，保留用户正在编辑的贴图。覆盖 OCR 延迟、空结果、失败、用户偏好“复制并关闭”和 OCR 返回前关闭贴图。
- 首次绘制允许旧装饰节点为空。浏览器选区映射到原字的行内范围；原文模式以原图为底，OCR 层透明命中。显示、复制标注图与保存标注图共用同一组图层和几何。当前视图另按视口合成。用规格中的 Hello 白底图从真实页面选择字符并点黄色，将剪贴板和保存文件解码，检查目标颜色、范围外原像素、原字形和无工具浮层。
- 同图缩放、旋转或改窗口尺寸只重新投影几何。内存中的范围和撤销栈保留；持久化可采用短防抖，关闭／快照前提交最后一笔。历史 sidecar 及工作区恢复的数据须等匹配 OCR 到达再应用。旧记录空标注、私密图零落盘、重启恢复和 90° 方向均要覆盖。

### 4.3 “识别并翻译”的排版与导出

- 在真实 Electron 页面测量字形范围与可用内容框，两轴均检查，考虑字体、内边距、方向和缩放。用 120×20 框、七个汉字触发临界情况。能容纳时逐字可读，容纳不下时还原原行并提供可达的全文入口。320 CSS px 窄贴图靠屏幕两侧各试一次，以所属显示器 workArea 布置对照面板，检查末字、复制结果、所有操作控件和贴图原位置。
- 将 Y=148、124、100 的三条原行倒序输入，检查屏幕上方一行仍对应顶部源框。当前视图合成器从实际可见段落、修订文本和行几何取数，排除按钮和面板。验原文／译文切换、隐藏、段级重试、手改、导出 PNG、翻译后普通 OCR、换图，以及旧请求晚到的顺序。两种翻译入口均覆盖。

### 4.4 文档识别的提交、归属与发布

- 确认页显示实际服务、模型和所有待发送的已遮挡选区，可增删、排序。打开后取消时服务调用数为零；确认后逐区核对请求内容。会话归属维持到窗口关闭；取图、编辑、复制、重试、取消和导出统一验证所属窗口与请求代次。用两份不同文档交错操作，包括取消后的迟到响应。
- 每次导出预备新的唯一资源目录，图片全部成功后原子发布引用它们的 Markdown。分别在写图片、发布资源、发布正文时注入失败，核对已有正文和每份旧图的哈希、清理本次临时产物。成功后移动正文和资源目录，离线检查引用。
- 固定服务和模型版本，盲测 30 个公式及 20 张流程图，按需求报告至少 27/30 结构等价、18/20 正确插入且 IoU ≥0.90。记录自动结果与手工补框；缺少真实服务或标注样本时列为待验。

### 4.5 拆图的输入、长图和失败重试

- 从截图工具栏、贴图右键、长图 PNG 启动实际编辑器，检查 preload、首屏与按钮。在静态贴图传入当前原分辨率成品及标注；实时入口先等冻结成功回执，再以该帧的时间戳／编号获取相同像素。用前后编号不同的两帧比较切片。
- 智能模式在候选切线附近读取原分辨率的重叠条带做本地 OCR，去重后映回源坐标。200×70000 图的最长边 2048 px 预览只负责显示。无文字框时显示“按图像空白建议”；已检测的穿字冲突需用户调整或确认。人工标注的 20 张长图达到规格要求的安全带命中率。
- 将待补块绑定源图版本、布局、勾选和目标目录；原条件重试只补缺块。取消或磁盘满后移动切线、更改勾选或换目录，重新生成计划。将导出 PNG 解码并按源坐标重拼，逐像素核对含 alpha 的结果。

## 5. 验收及交接记录

| 验证层次 | 必须留下的结果 |
|---|---|
| 可重复回归 | 针对各批补行为用例，使用固定输入，记录命令和实际结果。对渲染层使用真实页面、preload、入口事件、剪贴板或 PNG 通道；对失败路径记录错误和恢复后的结果。 |
| 候选包与副屏真机 | 记录源码 SHA、工作区状态、包哈希、启动路径、显示器／DPI、输入和观察值。可见测试窗口放副屏；无副屏时按仓库约定先询问。通过三项用户操作分别取得变化帧、粘贴及保存的标注图、窄框全文与导出效果。 |
| 真实服务与样本 | 翻译测 20 张人工分段截图并记录 F1、跨栏错误及语义；文档识别、长图避让按各自样本量分别报告。记录模型、有效样本数、失败项和重试结果。 |
| 仓库与 CI | 按 [AGENTS.md](../../AGENTS.md) 处理 Electron 环境后运行 `npm run check`、`npm run check:version`、`npm test`、`npm run test:coverage`、`npm run test:e2e`。打包验证用隔离环境执行 `npm run verify:package`，避免覆盖日常安装。报告本地命令及退出结果；有 CI 时附与候选提交 SHA 匹配的运行记录。 |

每批标明“已实现”“已验证的入口和成品”“待验及原因”。缺少真机、样本或服务时，保持对应项待验，其他批次可继续。提交验收时按需求编号附产物及实测值，便于逐项决定是否接受。
