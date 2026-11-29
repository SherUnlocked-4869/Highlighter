# 功能 4 文字标注 · 交付说明（feature-4）

- 需求：`docs/plans/2026-11-29-screenshot-and-pin-feature-spec.md` §4（P1）
- 契约：`docs/plans/2026-11-29-screenshot-and-pin-feature-implementation-plan.md` §3.3 / §3.4 / §4
- 任务：共享任务 `task-2`（owner: feature-annotation）
- 基线与边界：只新增任务允许的独占文件；`test/u02-pin-view-export.test.js` 仅追加标注层断言；未提交 git、未跑 `npm test`、未启动 Electron、未联网。

## 1. 范围与状态

| 契约项 | 状态 |
|---|---|
| `shared/text-annotation.js`：字素区间模型、命令管线、100 步撤销、序列化/重挂、装饰投影 | 完成 |
| `main/services/text-annotation-store.js`：按摘要 sidecar、版本化 schema、原子写、512 KiB、200 条 LRU | 完成 |
| `pin/pin-text-annotation.js`：选字/快捷栏/装饰渲染/键盘/300 ms 防抖持久化/导出装饰 | 完成（DOM 行为需真实 Electron 手验，见 §7） |
| `pin/pin-text-annotation.css`、`shared/locales/pin-text-annotation.js`（三语） | 完成 |
| `test/text-annotation.test.js`、`test/text-annotation-store.test.js` | 32 + 12 用例全绿 |
| `test/u02-pin-view-export.test.js` 追加标注层断言 | 3 用例全绿（文件 36/36） |
| Lead 接线：pin.html / preload-pin / pin 域 / pin.js / pin-view-export / 右键菜单与快照持久化 | **未接线**，片段见 §6 |

## 2. 文件清单

新增（本功能独占）：

- `shared/text-annotation.js`（UMD，`globalThis.textAnnotation`）
- `main/services/text-annotation-store.js`
- `pin/pin-text-annotation.js`（classic script，UMD 导出 `globalThis.pinTextAnnotation`）
- `pin/pin-text-annotation.css`
- `shared/locales/pin-text-annotation.js`（`pin.text-annotation.*`，zh-CN/en-US/zh-TW 各 16 键）
- `test/text-annotation.test.js`
- `test/text-annotation-store.test.js`
- `docs/plans/2026-11-29-feature-4-delivery.md`（本文件）

修改（任务允许的唯一现有文件）：

- `test/u02-pin-view-export.test.js`：文件末尾新增 3 个标注层断言，未改动任何既有断言。

## 3. 公开接口

### 3.1 `shared/text-annotation.js` → `textAnnotation`

```
SCHEMA_VERSION = 1
LIMITS = {
  maxRanges: 2000, maxBlocks: 5000, history: 100,
  highlightOpacity: { default: .35, min: .2, max: .55 },
  lineWidth: { default: 2, options: [1,2,3] },
  colors: ['#FFD54F', '#64B5F6', '#81C784'],
  layers: ['source', 'translation'],
  lineTypes: ['none','underline','strikethrough'],
  lineColor: '#E53935'
}
segmentGraphemes(text) -> [{ text, start, end }]      // UTF-16 偏移，Intl.Segmenter + 确定性回退
graphemeCount(text) / snapOffset(text, offset, 'start'|'end')
createState({ imageVersion, blocks: [{ id, layer, text, index? }] }) -> state
createSelection({ blockId, start, end, layer? }) -> range | null   // 起含止不含
normalizeSelection(state, sel) / normalizeSelections(state, list) / mergeRanges / splitRanges
selectionLength(state, selections)
applyStyle(state, selections, patch) -> { state, changed, code? }   // patch: { highlight: color|null, line, lineWidth }
toggleStyle(state, selections, patch) -> { state, changed }         // 重复点同工具取消；换线型保留高亮
clearSelectionStyle(state, selections) / clearAll(state) / clearBlock(state, blockId)
undo(state) / redo(state) / canUndo(state) / canRedo(state)
rangesForBlock(state, layer, blockId) -> [{ start, end, highlight, line, lineWidth }]
rangesForLayer(state, layer)
summarizeSelectionStyle(state, selections)          // 快捷栏按下态 / toggle 判据
textForSelections(state, selections)                // 阅读顺序，块间 '\n'（Ctrl+A/C 与复制全部一致）
textForLayer(state, layer)
serialize(state) -> { schema, imageVersion, highlightOpacity, layers, ranges }
deserialize(raw, { imageVersion, blocks }) -> { state, needsRelocation, relocated, dropped, ok }
remap(state, { imageVersion, blocks }) -> { state, needsRelocation, ... }
projectDecorations(state, { blocks, rectOfBlock, layers? }) -> [{ blockId, layer, kind, rect, color, ... }]
mapDecorationRects(decorations, { pictureRect, viewport, rotation, scale, clipHeight }) -> 输出像素 rect
mapDecorationsToPlan(decorations, plan)             // 直接消费 pinViewExport.planViewExport 的 plan
paintDecorations(context, decorations)              // 画布绘制（导出回退路径）
setHighlightOpacity(state, value) -> { state, value, changed }
```

行为要点：

- 字素偏移使用 `Intl.Segmenter`（缺失时确定性回退），ZWJ emoji/旗帜/组合字符整簇，起含止不含。
- 同一层最多一种高亮 + 一种线型；重复点同工具取消，换线型保留高亮；部分重叠按边界拆分、同样式相邻合并；无样式的空段不落库（“清除选区”即删除覆盖段）。
- 一次样式应用 = 一个撤销命令，历史上限 100；新命令丢弃 redo 分支；`clearAll` 是单条可撤销命令。
- `deserialize` 重挂规则：同 id + 同文本直接挂回；否则同层“唯一同文本”目标按内容重挂；有歧义/缺失进 `needsRelocation`，绝不静默挂到别的词。
- `mapDecorationsToPlan` 对 0/90/180/270 精确（四分旋转交换宽高，不做包围盒近似），长图按可见条带裁剪；装饰角度忽略（OCR 芯片斜切属于罕见路径，见 §7）。

### 3.2 `main/services/text-annotation-store.js`

```
SCHEMA_VERSION = 1
DEFAULT_MAX_ENTRIES = 200
DEFAULT_MAX_ENTRY_BYTES = 512 * 1024
annotationKeyFor(imageDigest) -> sha256(imageDigest) 前 32 hex（非法摘要返回 ''）
createTextAnnotationStore({ root, fs?, clock?, limits?, log?, touchOnLoad? })
  keyFor(imageDigest)
  save({ imageDigest, imageVersion, highlightOpacity?, layers, ranges })
       -> { ok: true, bytes, key } | { ok: false, code: 'INVALID_DIGEST'|'TOO_LARGE'|'WRITE_FAILED'|'NO_SPACE'|'STORE_UNAVAILABLE'|'NOT_SERIALIZABLE' }
  load(imageDigest) -> { annotations } | null      // 损坏文件删除并返回 null；更新的 schema 保留文件但返回 null
  delete(imageDigest) -> boolean
  prune({ maxEntries } = {}) -> { removed: [key], kept, scanned }   // LRU 按 mtime，load 刷新
  list() -> [{ key, path, bytes, modified }]
  stats() -> { count, bytes, maxEntries, maxBytes }
```

fs/clock 可注入（plain node 可测）；写入为同目录临时文件 + rename，失败清理临时文件；保存与 load 都会用注入 clock 盖 mtime，LRU 顺序确定。

### 3.3 `pin/pin-text-annotation.js` → `pinTextAnnotation`

```
MODEL_LIMITS          // 透传 textAnnotation.LIMITS
UI_LIMITS = { quickbarGap: 8, quickbarMargin: 4, minHitSize: 28, focusRing: 2,
              quickbarHeight: 36, onChangeDebounceMs: 300, lineOffsetPx: 2,
              strikeOffsetRatio: .3, maxMeasuredBlocks: 500, maxMeasuredGraphemes: 4096 }
computeQuickbarLayout({ selectionRect, quickbarSize, bounds, gap?, margin? })
  -> { x, y, width, height, placement: 'above'|'below'|'clamped', compact } | null
projectExportDecorations(decorations, plan) -> 输出像素装饰（纯几何）
quickbarButtonLabels(t) -> 各按钮文案（测试/调试用）
create({ ocrOverlay, rotor?, t?, onChange?, onModeChange?, onToast?, getViewScale? }) -> controller
```

controller（`pin.js` 唯一需要的对象）：

```
enable() -> { ok, code? }        // 无 OCR 文本时 { ok:false, code:'no-text' }；成功加 body class、聚焦文本层
disable()                        // 退出交互，保留已保存的标注可见
isEnabled() / destroy()
setImage(imageDigest, rawAnnotations?)   // 新图/新 pin：清空并暂存待恢复 payload
setRecognition(result, { translated, showSource })  // 每次 OCR/译文结果就绪后调用
setOcrResult = setRecognition
restore(rawAnnotations)          // 仅暂存，等 setRecognition 后重挂
getPayload() -> { imageDigest, ...serialize } | null   // null = 无标注（主进程应删除 sidecar）
flush() / render(force?) / refresh(force?) / refreshLanguage()
setLayer('source'|'translation') / getLayer()
getState() / getSelection() / getNeedsRelocation() / getQuickbarLayout()
undo() / redo() / canUndo() / canRedo() / clearAll() / applyStyle(patch) / toggleStyle(patch) /
clearSelectionStyle() / setHighlightOpacity(value)
exportDecorations() -> 当前显示层的 surface-local 装饰（给视图导出）
paintExportDecorations(context, plan) -> 已绘制数量（不依赖 pin-view-export 的备用路径）
```

DOM/交互契约（源码断言见 `test/u02-pin-view-export.test.js` 尾部 3 个用例）：

- 自建 DOM：`#pinTextAnnotationWash` 插在 `#pinOcrOverlay` **之前**（高亮在文字下层），`#pinTextAnnotationLines` 插在之后（线穿过文字）；`#pinTextAnnotationBar` 挂 body。
- 选字：原生拖选（跨块 = DOM 顺序 = OCR 阅读顺序）、双击选词（`Intl.Segmenter` word）、三击选行、Shift+方向键 `selection.modify`、Ctrl+A 选当前层全部；Ctrl+C 经 `copy` 事件写入模型纯文本（块间 `\n`）并收快捷栏、保留选区。
- 快捷键优先级：Esc 先收快捷栏 → 再清选区 → 再退出标注模式（之后才轮到 pin.js 关窗）；Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y；编辑输入框（input/textarea/contenteditable）内一律不拦截；用 `stopImmediatePropagation` 抢在 pin.js 的窗口级 keydown 前消费。
- 快捷栏：离选区 8 px、优先上方、越界翻下方并夹在窗口内、比窗口宽时 `compact` 收起线宽/清除全部；按钮 ≥28×28、焦点环 2 px、三色/三线型/清除选区/清除全部（title 带数量，整次可撤销）。
- 装饰：按 DOM Range 逐字素测量真实行片段；高亮 = 行片段矩形（半透明色），下划线 = 基线 + 2 px，删除线 = 字身中部（基线 - 0.3em）；线宽 `lineWidth × getViewScale()`；随缩放/旋转/窗口变化 `refresh()` 重新投影；旋转 90/270 时按容器矩阵反向还原。
- 持久化：每次命令后 300 ms 防抖 `onChange(payload|null)`；pagehide 时 `flush()`。
- 标注模式下 OCR 芯片背景变为半透明（`body.pin-text-annotation-active` / `pin-text-annotation-has-marks`），否则高亮会被不透明卡片挡住；退出交互后标注仍可见。

## 4. 需求验收对齐

| 需求验收 | 本交付的验证方式 | 结果 |
|---|---|---|
| 双栏 12 块 Ctrl+A/C 与给定顺序逐字一致 | 原生选区按 DOM 顺序（=OCR 顺序）；`textForSelections` 阅读顺序 + 块间 `\n`（与现有“复制全部”一致）；模型用例覆盖乱序选择 | 纯模型验证通过；真实 12 块 DOM 顺序需手验（§7） |
| 跨三行含 emoji 字素完整 | `segmentGraphemes`/snapOffset/copy 用例（ZWJ、旗帜、组合字符） | 通过 |
| 第二行高亮+下划线，局部切删除线，高亮保留且线型唯一 | 模型用例：partial line switch 拆 3 段、每段唯一线型、全程保留高亮 | 通过 |
| 清除全部 → 撤销 → 重做逐步一致 | 专门用例 deepEqual 每步 ranges | 通过 |
| 保存重启后从工作区/历史恢复一致 | `serialize/deserialize/remap` 用例；store 落盘/读回/损坏/原子性用例。真实重启恢复依赖 §6 接线 | 模块级通过，端到端待接线 |
| 100%/150%/旋转 90° 装饰边缘误差 ≤2 源像素 | `u02` 新增用例：100%/150%/DPR2/旋转 90° 的装饰 rect 与独立矩阵计算逐边 ≤1e-6，另加 ≤2 px 断言 | 纯几何通过，PNG 像素比对需真机 |
| 500 块选区结束到快捷栏首绘 p95 ≤100 ms | 纯模型 500 块（500 命令 + 序列化 + 500 装饰投影）实测约 16.5 ms，含预算断言；渲染层单 rAF 调度 + 逐块签名缓存（只重绘变化块） | 预算自证通过；真实 DOM 首绘需真机 |
| 旧记录可打开、私密截图不落盘 | `deserialize` 对缺字段/旧 schema 返回空状态不抛错；`_skipHistory` 接线片段仅写内存（§6.3-i） | 模型级通过，域级待接线 |

## 5. 测试命令与结果

在 `F:\workspace\Highlighter`、Windows + Node v24.22.1：

```bash
node --test test/text-annotation.test.js test/text-annotation-store.test.js test/u02-pin-view-export.test.js
# tests 80 / pass 80 / fail 0（model 32、store 12、u02 36）

node --check shared/text-annotation.js
node --check main/services/text-annotation-store.js
node --check pin/pin-text-annotation.js
node --check shared/locales/pin-text-annotation.js
node --check test/text-annotation.test.js
node --check test/text-annotation-store.test.js
node --check test/u02-pin-view-export.test.js
# 全部通过

node scripts/check-i18n.js
# exit 0：symmetric diff ok / key shape ok / data-i18n 0 missing
# un-migrated CJK TOTAL 605（--max 606）；pin 区域 0 行，本功能新增文件无中文
```

未跑（按任务约束）：`npm test`、`npm run check`、`npm run test:coverage`、Electron/真实窗口、git 提交、联网。

## 6. Lead 接线清单（可直接粘贴）

> 目标：让“右键 → 文字标注”在贴图上选字/标注，随工作区/历史恢复，并参与“导出当前视图”PNG。
> 设计原则：**不新增 IPC sender 通道**（沿用 N05/DEV-02 的 `pin:context-menu` 第二参数 envelope，主→渲染的新通道不需要 sender policy），因此 `main/services/ipc-security.js`、`main/ipc/index.js`、`main.js` 均**不需要改动**。

### 6.1 `pin/pin.html`

在现有 `<script src="../shared/locales/pin.js"></script>` 之后加一行：

```html
<script src="../shared/locales/pin-text-annotation.js"></script>
```

在 `shared/i18n.js` 之后、`pin-view-export.js` 之前加：

```html
<!-- Feature 4: pure annotation model; the renderer below needs it loaded first. -->
<script src="../shared/text-annotation.js"></script>
```

在 `pin-view-export.js` 之后、`pin.js` 之前加：

```html
<!-- Feature 4: in-pin text annotations (selection, quick bar, decorations). -->
<script src="pin-text-annotation.js"></script>
```

在 `<link rel="stylesheet" href="pin.css">` 之后加：

```html
<link rel="stylesheet" href="pin-text-annotation.css">
```

（可选）把识别工具条 `#pinRecognitionTools` 里加一个入口按钮，pin.js 里加点击处理：

```html
<button type="button" id="pinTextAnnotate" data-i18n="pin.text-annotation.enable"></button>
```

```js
document.getElementById('pinTextAnnotate')?.addEventListener('click', () => {
  if (!annotation) return
  if (annotation.isEnabled()) annotation.disable()
  else if (!annotation.enable().ok) showToast('pin.text-annotation.no-text')
})
```

### 6.2 `preload-pin.js`

在 `contextBridge.exposeInMainWorld('pinAPI', {` 之前加两个常量与限界函数：

```js
// Feature 4: one bounded text-annotation envelope. It rides the SAME authorized
// pin:context-menu listener the workspace commands and the view-export PNG use
// (see the N05 note below), so the frozen sender-policy table is untouched.
const TEXT_ANNOTATION_SCHEMA = 1
const MAX_TEXT_ANNOTATION_RANGES = 2000
const MAX_TEXT_ANNOTATION_BYTES = 512 * 1024
const TEXT_ANNOTATION_LINES = ['none', 'underline', 'strikethrough']

function normalizeTextAnnotationPayload(value) {
  if (value === null) return null
  if (!value || typeof value !== 'object') return undefined
  if (value.schema !== TEXT_ANNOTATION_SCHEMA) return undefined
  if (!Array.isArray(value.layers) || value.layers.length > 2) return undefined
  if (!Array.isArray(value.ranges) || value.ranges.length > MAX_TEXT_ANNOTATION_RANGES) return undefined
  const boundedText = (text, limit) => (typeof text === 'string' ? text.slice(0, limit) : '')
  const payload = {
    schema: TEXT_ANNOTATION_SCHEMA,
    imageVersion: boundedText(value.imageVersion, 256),
    highlightOpacity: Number.isFinite(Number(value.highlightOpacity)) ? Number(value.highlightOpacity) : undefined,
    layers: value.layers.map((layer) => ({
      id: layer && layer.id === 'translation' ? 'translation' : 'source',
      blocks: (Array.isArray(layer && layer.blocks) ? layer.blocks : []).slice(0, 5000).map((block) => ({
        id: boundedText(block && block.id, 128),
        index: Math.max(0, Math.round(Number(block && block.index) || 0)),
        text: (block && typeof block.text === 'string' ? block.text : '').slice(0, 20000)
      }))
    })),
    ranges: value.ranges.map((range) => ({
      blockId: boundedText(range && range.blockId, 128),
      layer: range && range.layer === 'translation' ? 'translation' : 'source',
      start: Math.max(0, Math.round(Number(range && range.start) || 0)),
      end: Math.max(0, Math.round(Number(range && range.end) || 0)),
      highlight: typeof (range && range.highlight) === 'string' ? range.highlight.slice(0, 16) : null,
      line: range && TEXT_ANNOTATION_LINES.includes(range.line) ? range.line : 'none',
      lineWidth: range && [1, 2, 3].includes(Number(range.lineWidth)) ? Number(range.lineWidth) : 2
    }))
  }
  try {
    if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > MAX_TEXT_ANNOTATION_BYTES) return undefined
  } catch (_error) {
    return undefined
  }
  return payload
}
```

在 `pinAPI` 对象内（例如 `onScreenDiffFrame` 之后）加：

```js
  // Feature 4: main -> renderer annotation command (right-click "文字标注").
  onTextAnnotationCommand: (callback) => {
    const handler = (_event, payload) => {
      const allowed = ['toggle', 'enable', 'disable']
      const action = payload && typeof payload.action === 'string' && allowed.includes(payload.action) ? payload.action : 'toggle'
      callback({ action })
    }
    ipcRenderer.on('pin:text-annotation-command', handler)
    return () => ipcRenderer.removeListener('pin:text-annotation-command', handler)
  },
  // Feature 4: renderer -> main persistence. null means "no annotations left,
  // delete the sidecar". Returns false when the envelope is rejected here.
  textAnnotationsChanged: (payload) => {
    const normalized = normalizeTextAnnotationPayload(payload)
    if (normalized === undefined) return false
    ipcRenderer.send('pin:context-menu', null, { type: 'text-annotations', payload: normalized })
    return true
  },
```

### 6.3 `main/domains/pin/index.js`

**(a) 顶部 require**（`const pinScreenDiff = require(...)` 之后）：

```js
// Feature 4: per-image text annotation sidecars; the pure rules live in the service.
const crypto = require('node:crypto')
const { createTextAnnotationStore } = require('../../services/text-annotation-store')
```

**(b) 模块级纯函数**（`normalizeOnionStateCommand` 附近；供 domain 与测试复用）：

```js
const TEXT_ANNOTATION_COMMAND_TYPE = 'text-annotations'
const MAX_TEXT_ANNOTATION_RANGES = 2000
const MAX_TEXT_ANNOTATION_BYTES = 512 * 1024

function normalizeTextAnnotationCommand(command) {
  if (!command || typeof command !== 'object' || command.type !== TEXT_ANNOTATION_COMMAND_TYPE) return null
  if (command.payload === null) return { type: TEXT_ANNOTATION_COMMAND_TYPE, payload: null }
  const payload = command.payload
  if (!payload || typeof payload !== 'object' || payload.schema !== 1) return null
  if (!Array.isArray(payload.layers) || !Array.isArray(payload.ranges)) return null
  if (payload.ranges.length > MAX_TEXT_ANNOTATION_RANGES) return null
  let text = ''
  try {
    text = JSON.stringify(payload)
  } catch (_error) {
    return null
  }
  if (text.length > MAX_TEXT_ANNOTATION_BYTES) return null
  return { type: TEXT_ANNOTATION_COMMAND_TYPE, payload }
}
```

并在文件底部 `module.exports` 的纯契约导出里加上 `normalizeTextAnnotationCommand`（与 `normalizeWorkspaceSnapshotPin` 并列）。

**(c) 域内 store / 摘要助手**（`let suspendedWorkspace = null` 之后，`clock` 已定义）：

```js
// Feature 4: text annotations are keyed by the IMAGE DIGEST (content), not by a
// window/history id, so a restored workspace pin or a re-opened history entry finds
// its marks again. Root: <userData>/text-annotations (mirrors the snapshot dir rule).
let textAnnotationStore = typeof deps.textAnnotationStore === 'object' ? deps.textAnnotationStore : null

function resolveTextAnnotationsDirectory() {
  try {
    const { app } = require('electron')
    if (app && typeof app.getPath === 'function') return path.join(app.getPath('userData'), 'text-annotations')
  } catch {}
  return path.join(os.tmpdir(), 'highlighter-text-annotations')
}

function getTextAnnotationStore() {
  if (!textAnnotationStore) {
    textAnnotationStore = createTextAnnotationStore({
      root: resolveTextAnnotationsDirectory(),
      clock: () => clock(),
      log: (message, detail) => log(message, detail)
    })
  }
  return textAnnotationStore
}

function imageDigestOf(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

function resolveInitialTextAnnotations(imageDigest, given) {
  if (given && typeof given === 'object') return given
  if (!imageDigest) return null
  try {
    const loaded = getTextAnnotationStore().load(imageDigest)
    return loaded ? loaded.annotations : null
  } catch (_error) {
    return null
  }
}

function applyTextAnnotationsCommand(win, command) {
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed()) || !win._pinData) return null
  const payload = command.payload
  win._pinData.textAnnotations = payload
  // D05: a "do not record history" capture keeps its marks session-only.
  if (win._skipHistory || win._pinData.meta?.skipHistory === true) return { status: 'ok', persisted: false }
  const digest = win._pinData.imageDigest
  if (!digest) return { status: 'ok', persisted: false }
  const store = getTextAnnotationStore()
  if (payload === null) {
    store.delete(digest)
  } else {
    const saved = store.save({
      imageDigest: digest,
      imageVersion: payload.imageVersion,
      highlightOpacity: payload.highlightOpacity,
      layers: payload.layers,
      ranges: payload.ranges
    })
    if (!saved.ok) log('Pin text annotations save failed:', saved.code)
  }
  store.prune()
  return { status: 'ok', persisted: true }
}
```

**(d) 快照纯数据**（`normalizeWorkspaceSnapshotPin` 的 return 里，`annotations` 附近）：

```js
    textAnnotations: raw.textAnnotations === undefined ? null : cloneJsonValue(raw.textAnnotations),
```

`capturePinPlacement` 的 return 里加：

```js
      textAnnotations: data.textAnnotations === undefined ? null : cloneJsonValue(data.textAnnotations),
```

**(e) `createPinWindow`**：`_pinData = { ... pinEditable: null }` 里补：

```js
        imageDigest: imageDigestOf(image.bytes),
        textAnnotations: null,
```

在 `if (options.editableSnapshot) attachPinEditable(win, options.editableSnapshot)` 之后：

```js
      // Feature 4: restore the workspace-inline payload first, else the digest sidecar.
      win._pinData.textAnnotations = resolveInitialTextAnnotations(win._pinData.imageDigest, options.textAnnotations)
```

**(f) `updatePinWindow`**：`nextData` 里补（重新标注=新图，旧标注不迁移）：

```js
      imageDigest: imageDigestOf(image.bytes),
      textAnnotations: null,
```

**(g) `sendPinImage`**：presentation 已经整体透传 `_pinData`（只剔除 `imageId`/`pinEditable`），
因此 `imageDigest` 与 `textAnnotations` 会自动进入 `pin:init`/`pin:update`，无需改代码；
如需显式说明可在注释里补一句。

**(h) 工作区快照恢复**（`restoreWorkspaceSnapshot` 的循环里）：

```js
          const win = createPinWindow(bytes, snapshotRestoreMeta(item.pin), {
            textAnnotations: item.pin.textAnnotations || null
          })
```

崩溃恢复（`recoverPin`）同理：`createPinWindow(bytes, entry.meta || {}, { reuseImageId: entry.imageId, textAnnotations: resolveInitialTextAnnotations(imageDigestOf(bytes)) })`。

**(i) renderer 命令接入 `handlePinContextMenu`**（`normalizeViewExportCommand` 之前或之后均可）：

```js
    const textAnnotationCommand = normalizeTextAnnotationCommand(command)
    if (textAnnotationCommand) return applyTextAnnotationsCommand(win, textAnnotationCommand)
```

**(j) 右键菜单入口**（识别三项之后、`...livePinMenuItems(win)` 之前）：

```js
      {
        label: t('pin.text-annotation.enable'),
        enabled: !!getSettings().plugins.ocr,
        click: () => sendToRenderer(win, 'pin:text-annotation-command', { action: 'toggle' })
      },
```

**(k) 历史恢复钩子（best-effort）**：凡是“从历史图片重新打开贴图”的路径，在读到图片字节后：

```js
const digest = crypto.createHash('sha256').update(bytes).digest('hex')
const loaded = getTextAnnotationStore().load(digest)
createPinWindow(bytes, meta, { textAnnotations: loaded ? loaded.annotations : null })
```

历史删除/清理时同理 `store.delete(digest)`；拿不到摘要时可只 `store.prune()`（200 条 LRU 兜底）。

> 说明：`imageDigest` 是本功能唯一新增的主进程字段（最小接线）；若 Lead 在别处已有内容摘要，可直接复用它的 hex 字符串，不必重复计算。

### 6.4 `pin/pin.js`

**(a) 实例化**（`const WORKSPACE_NAME_MAX = 64` 之后）：

```js
  // Feature 4: text annotations (model + renderer; the renderer builds its own DOM).
  const annotationApi = window.pinTextAnnotation || null
  const annotation = annotationApi && typeof annotationApi.create === 'function'
    ? annotationApi.create({
        ocrOverlay,
        rotor: document.getElementById('rotor'),
        t,
        getViewScale: () => {
          const natural = Number(settings.pixelWidth) || 1
          const factor = Number(settings.displayScaleFactor) || 1
          const displayed = activeSurface && activeSurface.offsetWidth ? activeSurface.offsetWidth : natural
          return (displayed / natural) * factor
        },
        onChange: (payload) => {
          if (typeof window.pinAPI.textAnnotationsChanged === 'function') window.pinAPI.textAnnotationsChanged(payload)
        },
        onModeChange: (active) => {
          document.body.classList.toggle('pin-text-annotation-mode', active)
        }
      })
    : null
```

**(b) 结果同步**：`renderRecognition()` 里，在 `if (!displayed) { ocrOverlay.replaceChildren() ... return }` 之前加 `annotation?.setRecognition(null)`；
在 `window.OcrTextOverlay.renderBlocks(...)` 之后加：

```js
    // Feature 4: rebuild/relocate the annotation state for this text layer.
    annotation?.setRecognition(result, {
      translated: translating,
      showSource: translating && showSource
    })
```

**(c) 图片/初始化 payload**：`applyPinData` 里 `settings = data` 之后加：

```js
    annotation?.setImage(data.imageDigest, data.textAnnotations)
```

**(d) 主进程命令**：在 `window.pinAPI.onRecognition(setRecognition)` 之后：

```js
  if (typeof window.pinAPI.onTextAnnotationCommand === 'function') {
    window.pinAPI.onTextAnnotationCommand(({ action }) => {
      if (!annotation) return
      const shouldDisable = action === 'disable' || (action !== 'enable' && annotation.isEnabled())
      if (shouldDisable) {
        annotation.disable()
        return
      }
      const result = annotation.enable()
      if (!result.ok) showToast('pin.text-annotation.no-text')
    })
  }
```

**(e) 几何刷新**：

- `onRotationChanged` 处理器末尾加 `annotation?.refresh()`；
- `onZoomChanged` 处理器末尾加 `annotation?.refresh()`；
- `addEventListener('resize', queueRecognitionLayout)` 改为 `addEventListener('resize', () => { queueRecognitionLayout(); annotation?.refresh() })`；
- `onInterfaceLanguage` 处理器里加 `annotation?.refreshLanguage()`；
- `pagehide` 处理器里加 `annotation?.flush()`（模块自身也监听 pagehide，双保险）。

**(f) 视图导出**：`composeViewExport` 的 `planViewExport({ ... })` 入参加一行：

```js
        annotations: annotation ? annotation.exportDecorations() : [],
```

其余（`drawViewExport`、PNG 回传、`view-export-result`）不变；绘制顺序由 6.5 的处理保证。

### 6.5 `pin/pin-view-export.js`（标注层接口）

> 为什么必须改这里：高亮要在“图片之后、OCR 文字之前”绘制，线要在“OCR 文字之后”绘制；`pin.js` 只能整块调用 `drawViewExport`，无法插到中间。
> 该文件不在任务给本子代理的可编辑范围内，故只给片段。

**(a) 工厂内常量/助手**（`const VALID_ROTATIONS = ...` 之后）：

```js
  // Feature 4: the text-annotation layer is planned with the same picture matrix as
  // the OCR chips. MAX_ANNOTATION_RECTS is the same bounded payload the renderer caps.
  const MAX_ANNOTATION_RECTS = 4000

  function textAnnotationApi() {
    if (typeof require === 'function') {
      try {
        return require('../shared/text-annotation.js')
      } catch (_error) {}
    }
    const globalRoot = typeof globalThis === 'object' ? globalThis : (typeof window === 'object' ? window : null)
    return globalRoot && globalRoot.textAnnotation ? globalRoot.textAnnotation : null
  }

  function planAnnotationRects(annotations, pictureRect, viewport, rotation, scale, longCapture) {
    const api = textAnnotationApi()
    if (!api || !Array.isArray(annotations) || !annotations.length) return []
    const marks = annotations
      .filter((mark) => mark && (mark.kind === 'highlight' || mark.kind === 'line'))
      .slice(0, MAX_ANNOTATION_RECTS)
    return api.mapDecorationRects(marks, {
      pictureRect,
      viewport,
      rotation,
      scale,
      clipHeight: longCapture ? viewport.height * scale : 0
    }).slice(0, MAX_ANNOTATION_RECTS)
  }
```

**(b) `planViewExport`**：在 `const ocrBlocks = planOcrBlocks(...)` 之前加：

```js
    const annotationRects = planAnnotationRects(source.annotations, pictureRect, viewport, rotation, scale, longCapture)
```

return 里加 `annotationRects,`（与 `ocrBlocks` 并列即可）。

**(c) `drawViewExport`**：把 `for (const block of plan.ocrBlocks) drawOcrBlock(context, block)` 前后改成：

```js
    // Feature 4: wash BELOW the text chips, lines ABOVE them - the same z-order the
    // live pin uses (#pinTextAnnotationWash / #pinTextAnnotationLines).
    for (const mark of plan.annotationRects || []) {
      if (mark.kind !== 'highlight') continue
      context.save()
      context.globalAlpha = Math.max(0, Math.min(1, Number(mark.opacity) || 0.35))
      context.fillStyle = mark.color
      context.fillRect(mark.rect.x, mark.rect.y, mark.rect.width, mark.rect.height)
      context.restore()
    }
    for (const block of plan.ocrBlocks) drawOcrBlock(context, block)
    for (const mark of plan.annotationRects || []) {
      if (mark.kind !== 'line') continue
      context.save()
      context.globalAlpha = 1
      context.fillStyle = mark.color
      context.fillRect(mark.rect.x, mark.rect.y, mark.rect.width, mark.rect.height)
      context.restore()
    }
```

（蓝色系统选区、快捷栏、焦点环都不在 `annotationRects` 里，因此天然被导出排除。）

### 6.6 接线后的最小自检

```bash
node --test test/text-annotation.test.js test/text-annotation-store.test.js test/u02-pin-view-export.test.js
node scripts/check-i18n.js        # locale 已计入，接线只是加载脚本，不应改变 key 集
node --check pin/pin.js && node --check pin/pin-view-export.js && node --check preload-pin.js
```

真实窗口手验清单（本环境无 GUI，未做）：右键“文字标注”→ 拖选/双击/三击/Shift+方向键/Ctrl+A/C → 三色三线型切换与取消 → Esc 三级 → 缩放 100/150%、旋转 90° 后装饰贴合 → “导出当前视图”PNG 含标注且不含选区/快捷栏 → 保存工作区、重启后恢复 → 历史重开恢复 → 私密截图（本次不记历史）关闭后 sidecar 不存在。

## 7. 假设、风险与未验项

**已验证（可复现）**

- 80 个 node:test 用例：字素区间/样式命令/撤销重做/序列化重挂/装饰投影/导出几何/存储原子性与 LRU/快捷栏布局/源码接线。
- `node --check` 全部新文件；`node scripts/check-i18n.js` exit 0（三语键集对称、命名合规、pin 区域 0 未迁移 CJK，TOTAL 605 ≤ 606）。

**假设（实现取舍，已写入代码注释）**

1. 原生选区 + DOM 顺序即阅读顺序：`renderBlocks` 按 `textBlocks` 顺序 append，原生拖选跨块是连续 DOM Range；Ctrl+A 用首/末文本节点建 Range，因此复制顺序 = OCR 顺序。若 Lead 后续改成按视觉坐标重排 DOM，需要同步调整 `selectLayerAll`。
2. 复制文本块间用 `\n`（与现有“复制全部”`result.text` 一致）；块内逐字一致。
3. 标注模式下 OCR 芯片背景半透明（否则高亮被不透明卡片遮挡）；退出交互后标注仍显示。颜色/透明度取 `state.highlightOpacity`（默认 .35，API 可调 20%–55%，快捷栏未放滑杆）。
4. 线型颜色固定为 `LIMITS.lineColor = '#E53935'`（契约里线型无颜色字段；三色只属于高亮），下划线 `baseline + 2px`，删除线 `baseline - 0.3em`，线宽按 `getViewScale()` 与页面缩放同倍率。
5. 竖排（vertical-rl）芯片：装饰按列矩形绘制，下划线下在列右侧、删除线在列中线（需求未规定竖排线位置）。
6. 导出几何对 0/90/180/270 精确；装饰自带角度（OCR 芯片轻微斜切）在导出映射中忽略（DOM 显示正确），属已知 2px 级误差来源，验收样本为轴对齐文本。
7. 已知可接受的行为：重新 OCR/换译文导致 `imageVersion` 变化时按“唯一同文本”重挂，重挂会重置撤销历史（范围已尽力保留，历史不再跨图版本）；无匹配进 `needsRelocation` 不静默挂载。
8. 主进程 new IPC 通道为零：persist 走 `pin:context-menu` envelope，主→渲染通道不需要 sender policy；renderer 保存的 `payload.imageDigest` 被忽略，一律用窗口 `_pinData.imageDigest`，防伪造。

**未验项 / 风险**

1. **真实 Electron 与 DOM 行为未验**：选区转换、Range 测量、快捷栏定位、芯片半透明观感、Esc 与 pin.js 快捷键竞争、旋转/缩放后的贴合，都需要真机手验（本环境禁止启动 Electron）。
2. **验收里的像素级比对未做**：100%/150%/旋转 90° 的 PNG 与视图截图比对、双栏 12 块真实 Ctrl+A/C、500 块真实首绘 p95、重启后工作区/历史恢复，都依赖 §6 接线 + 真机。
3. **imageDigest 接线**：本功能不改变主进程摘要语义，但要求 Lead 在 `_pinData` 增加内容摘要字段并透传到渲染进程；若历史记录是“重新编码过的可编辑快照”（字节变化），sidecar 摘要会不匹配→按零标注打开，需 Lead 决定是否用原图摘要索引。
4. **`_skipHistory` 私密截图**：片段只保证“不写 sidecar”，但工作区快照是用户显式保存行为（需求允许显式保存落盘）；是否允许私密图进工作区快照由 Lead 现有策略决定。
5. **i18n 预算**：本功能在 `shared/locales/pin-text-annotation.js` 增加 48 个键（三语各 16），不增加 `--max 606` 统计；但 `pin/` 与 `main/` 新代码无中文，**接线片段里不要加中文字面量**（菜单 label 用 `t('pin.text-annotation.enable')`）。
6. **`test/u02-pin-view-export.test.js` 的 3 个新用例只断言纯几何/源码接线**；Lead 应用 6.5 后，`planViewExport` 的 `annotationRects` 行为还没有独立用例（可让 Lead 或我后续补一条：传入 annotations 断言 wash/line 顺序）。
7. 旧历史记录没有标注字段：`deserialize`/快照 normalizer 对缺字段返回空状态，不抛错（模型级已覆盖）；端到端旧记录打开待手验。
