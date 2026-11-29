# 功能 5 · 智能拆图 交付文档

任务：task-4（功能 5，需求文档 §5，P1）
仓库：F:\workspace\Highlighter（Electron 43 / CommonJS / classic script + CSP）
状态：**子代理实现完成，待 Lead 接线与全量门禁**。本任务未提交 git。

## 1. 范围与结论

已交付「智能 / 均等 / 精确」三模式拆图编辑器：

- 纯几何共享模块（UMD）：三模式切线计算、半开区间分块、勾选、导出计划、就地校验。
- 主进程 service：流式读图（头检查 + 尺寸/解码预算）、限额条带预览、0..255 墨迹投影、逐块原分辨率导出（临时文件 + 原子发布、同名自动编号、部分失败/取消报告、重试只补剩余、无临时残片）。
- 拆图编辑器窗口（新窗口）：画布 + 标尺 + 240px 参数栏（窄窗收底部）、切线点按/拖动/Delete/撤销/重做/重置、块勾选、智能线待确认、导出进度与重试、三语文案。
- 宿主窗口：窗口创建与三个入口放在 main/domains/long-capture（受 main.js 行数上限约束）；新增 main/ipc/image-split-ipc.js 注册编辑器通道；capture-ipc 增加 capture:start-split。
- 确定性验收全部落成测试并通过（见 §5）。

智能模式只看「当前成品图的像素投影 + 当前图 OCR 行框」，不做跨语言语义切分（与 plan §6 假设 A3 一致）。

## 2. 文件清单

新增：

| 文件 | 行数 | 说明 |
|---|---|---|
| shared/image-split.js | 约 820 | 纯几何 UMD，globalThis.imageSplit |
| shared/locales/image-split.js | 约 300 | image-split.* 三语（100 key × 3 语言） |
| main/services/image-split-service.js | 约 433 | openImage / previewTile / profiles / exportBlocks |
| main/ipc/image-split-ipc.js | 约 351 | 编辑器通道 + capture 入口工厂 + 行框映射 |
| image-split/image-split.html | 121 | 编辑器页面（CSP、locale/i18n/共享模块加载顺序、data-i18n） |
| image-split/image-split.css | 258 | 画布/标尺/240px 参数栏/窄窗底部参数区/进度条 |
| image-split/image-split.js | 约 1255 | 画布渲染、标尺、拖动、键盘、模式参数、导出、进度 |
| preload-image-split.js | 58 | imageSplitAPI（9 通道 + init/progress/语言广播） |
| test/image-split.test.js | 约 600 | 几何 + 编辑器源码契约 + 域/IPC 接线契约（27 用例） |
| test/image-split-service.test.js | 约 422 | 真实 sharp + 临时目录（14 用例） |
| docs/plans/2026-11-29-feature-5-delivery.md | 本文 | 交付说明 |

修改：

| 文件 | 变更 |
|---|---|
| main/domains/long-capture/index.js | 新增当前拆图会话状态；openImageSplitEditor / openImageSplitEditorFromFile / openImageSplitEditorFromCapture / getImageSplitState / ownsImageSplitWindow / closeImageSplit；shutdown 时一并关闭；返回对象导出这些方法 |
| main/ipc/capture-ipc.js | 新增 ipcMain.handle('capture:start-split', controller.startSplit) |

未修改（受保护/Lead 独占）：main.js、main/ipc/index.js、main/services/ipc-security.js、既有 preload-*.js、pin/*、capture/capture.*、shared/locales/{zh-CN,en-US,zh-TW}.js、package.json。

## 3. 公开接口

### 3.1 shared/image-split.js（window.imageSplit / require）

~~~js
MODES = ['smart', 'equal', 'precise']
AXES = ['vertical', 'horizontal', 'grid']        // vertical=竖切线(切宽/X)；horizontal=横切线(切高/Y)
LIMITS = { maxBlocks:100, maxEdge:65535, maxPixels:80000000, previewEdge:2048,
           smartSearchRatio:0.2, ocrGuardPx:2 } // 复制/贴图上限镜像，供 UI 披露
createState({ width, height, mode, axis, params, ocrBoxes, profiles }) -> state
refresh(state)
setMode(state, mode, options) -> { state, errors, needsConfirm?, pendingMode? }
setParams(state, patch) -> { state, errors }     // 失败保留上一次有效布局
setProfiles(state, profiles) / setOcrBoxes(state, boxes) -> { state, errors }
computeEqualCuts(length, count) -> [{ position, remainder }]
computePreciseCuts(length, { unit:'pixels'|'percent', step }) -> [{ position, ... }]
computeSmartCuts({ length, expectedBlocks, profiles, ocrBoxes }, options) -> { cuts, warnings }
setCut(state, axis, index, position, { unit, scale }) -> { state, errors }
addCut(state, axis, position, options) -> { state, errors, index }
removeCut / resetCuts / confirmCut(state, ...) -> { state, errors }
blocks(state) -> [{ index,row,column,x0,y0,x1,y1,width,height,selected }]  // 行优先
toggleBlock / selectAll / selectedIndices
exportPlan(state) -> [{ index,x0,y0,width,height }]                        // 排除触碰未确认 unsafe 线的块
pendingBlockCount(state) / validate(state) -> { ok, errors:[{code,path,message,params?}] }
~~~

约定：块一律半开区间 [x0,x1) × [y0,y1)；切线 position 为「p 与 p-1 之间」，故内部切线 1..length-1；percent 逐条按原长换算并 Math.round（正半像素向上），如 1001 的 25% = 250/501/751。

### 3.2 main/services/image-split-service.js

~~~js
createImageSplitService({ sharp, fs, path, clock, limits }) -> {
  LIMITS,
  openImage({ filePath | buffer }) -> { ok,width,height,format,bytes,limits } | { ok:false,code,width,height,limits,message }
  previewTile({ filePath|buffer, x0,y0,x1,y1,maxEdge }) -> { png,width,height,sourceWidth,sourceHeight,x0,y0,x1,y1,scale }
  profiles({ filePath|buffer, axis, strips }) -> { values:number[], length, axis, strips }
  exportBlocks({ filePath|buffer, plan, directory, baseName, signal, onProgress }) ->
    { written:[{index,fileName,path}], failed:[{index,code}], cancelled }
}
~~~

- 解码预算：默认 maxEdge 200000 / maxPixels 200000000（与 LongCaptureSession 同档）。理由：拆图是流式的，200×70000 这类“只能保存的长图”必须能重新打开并切块；shared LIMITS 的 65535/80M 仍是复制/贴图口径，validate() 只校验几何。
- 导出：并发 1；sharp.extract 原分辨率 → 临时文件 .highlighter-split-*.png → 硬链接原子发布（同名 EEXIST 自动 _001/_002…，链接不可用时退 COPYFILE_EXCL）；失败/取消即停，报告已写与待补（not-attempted / cancelled），清理临时文件；baseName 清洗 Windows 保留字符并截断 80。

### 3.3 main/ipc/image-split-ipc.js

~~~js
createImageSplitIpcController({ service, getSession, closeSession, ocrController, dialog, path, log, getSettings })
registerImageSplitIpc({ ipcMain, imageSplitDomain, service, ocrController, dialog, path, log, getSettings })
createImageSplitCaptureEntry({ getDomain }) -> { startSplit(event, payload) }
~~~

编辑器通道（handle）：image-split:preview / profiles / ocr-boxes / open / save-dialog / export
（listener）：image-split:ready / cancel / close
推送（main -> renderer，无需 sender 策略）：image-split:init / image-split:progress

- 图像源由域会话持有；renderer 不提交路径。open/save-dialog 走原生对话框，export 只提交块矩形。
- 导出目录记忆在会话内，重试不再弹目录框。
- ocr-boxes：只对一张 ≤2048 长边的限额预览调用 ocrController.ocr(null,{imageBuffer})，行框按 imageWidth/Height 映射回源像素并外接矩形化；OCR 不可用返回 { boxes:[], warning:'ocr-unavailable' }，智能模式退回像素空白建议。

### 3.4 域入口（main/domains/long-capture/index.js）

~~~js
openImageSplitEditor({ mode, imageData|filePath, meta }) -> { ok, mode }
openImageSplitEditorFromFile() -> { canceled } | { ok, mode }     // 原生“打开 PNG”，默认精确模式
openImageSplitEditorFromCapture(event, payload) -> { ok, mode }   // capture:start-split 用
getImageSplitState() / ownsImageSplitWindow(win) / closeImageSplit()
~~~

窗口：page image-split/image-split.html，preload preload-image-split.js，role 'image-split'，1180×820（min 720×560），普通可缩放窗口；同一时刻仅一个拆图窗口（再次打开会替换旧窗口）。

### 3.5 preload-image-split.js

window.imageSplitAPI：ready / onInit / onProgress / onInterfaceLanguage / preview / profiles / ocrBoxes / open / saveDialog / exportBlocks / cancel / close。入参在 preload 与主进程双重限界（plan ≤100 块、baseName ≤80、数值 finite）。

### 3.6 文案

shared/locales/image-split.js 注册 image-split.* 共 100 key × zh-CN/en-US/zh-TW，key 形如 image-split.<module>.<semantic>，通过 scripts/check-i18n.js 的对称差/命名检查；image-split.html 的 data-i18n* 与渲染层 t() 静态 key 均有测试逐条核对三语存在。

## 4. 与需求的对应

| 需求点 | 落点 |
|---|---|
| 三模式 + 方向/份数/步长/百分比/绝对坐标 | shared/image-split.js；image-split.js 参数栏；文案 image-split.params.* |
| 智能：±20% 搜索、先段间后行间、2px OCR 保护边、同等候取最近、无安全切线 unsafe+warnings | computeSmartCuts + test/image-split.test.js |
| 均等：余数依序给前几块，同轴差 ≤1 | computeEqualCuts 测试 |
| 精确：像素/百分比、逐条换算正半像素向上、保留尾块、重复/越界/零步长就地报错 | computePreciseCuts + setParams/setCut/validate 测试 |
| 画布 + 240px 参数栏（窄窗底部）、顶部/左侧源像素标尺、切线 1px/选中 2px、命中 ≥10 CSS px | image-split.html/.css/.js；测试断言 HIT_PX=10、240px、860px 断点 |
| 点标尺加线、拖动、Delete、撤销、重置、恢复等分 | addCut/setCut/removeCut/undo/redo/resetCuts；ruler pointerdown 测试断言 |
| 块序号与尺寸、待确认橙虚线、点击块勾选、全选、底栏勾选数/格式/进度 | drawBlocks / drawCuts / statusbar |
| 打开 PNG 走限额条带解码 + 预览、超限显示实测与支持上限 | service.openImage/previewTile；openImageSplitEditorFromFile |
| 逐块原尺寸导出、临时文件+原子发布、同名 _001、部分导出保留编号、重试只补剩余、取消/失败列已写+待补并清残片 | service.exportBlocks + publishExclusive；service 测试 |
| ≤100 块、同时编码 1 块 | LIMITS.maxBlocks / setParams / exportBlocks 顺序循环 |
| 文案 locale 域 image-split.* | shared/locales/image-split.js |

## 5. 测试与门禁结果（本机实测）

命令与结果：

1) 语法（全部新/改文件）：
   node --check shared/image-split.js shared/locales/image-split.js main/services/image-split-service.js main/ipc/image-split-ipc.js main/domains/long-capture/index.js main/ipc/capture-ipc.js preload-image-split.js image-split/image-split.js test/image-split.test.js test/image-split-service.test.js
   → 全部通过（exit 0）。

2) 针对性测试：
   node --test test/image-split.test.js test/image-split-service.test.js test/long-capture-domain.test.js test/long-capture-output.test.js
   → tests 50 / pass 50 / fail 0（新模块 41 用例 + 既有 long-capture 回归 9 用例）。

3) i18n 门禁：
   node scripts/check-i18n.js → 三语 key 对称差 ok、key shape ok；TOTAL 605（上限 606），未新增未迁移 CJK 行（新 main 代码注释/字面量全英文）。
   node scripts/check-i18n.js --max 606 → exit 0。

确定性验收证据（均已在测试中断言）：

| 验收 | 测试名 |
|---|---|
| 900×2400 三段文章：Y=800/1600 候选穿正文，智能线落段间空白带且与 2px 保护后的 OCR 框交集为空 | smart split moves Y=800/Y=1600 into the paragraph bands and avoids every protected box |
| 1001×601 两行三列 → 334/334/333 + 301/300，逐像素拼回一致 | 1001x601 in a 3x2 grid exports six PNGs that rebuild the source pixel for pixel |
| 宽 1000 每 300 → 300/300/300/100；50% 预览第二条线 600→601 → 300/301/299/100；X=1001 越界且旧布局可恢复 | precise pixel steps / a cut moved in a 50% preview / X=1001 is rejected in place |
| 宽 1001 的 25% → 250/501/751 | precise percent steps are converted one by one |
| 100 块上限、零面积/越界/重复/零步长就地报错 | zero step, coincident rounding and the 100-block ceiling are in-place errors + validate 测试 |
| 200×70000 长图：头检查/预算内、限额条带预览、精确每 10000 → 七张 200×10000 | a 200x70000 long capture is opened, previewed and exported without a whole-image canvas |
| 导出 1/3/6 遇同名 + 模拟磁盘满：原文件不变、报告已写/待补、重试只补剩余、无临时残片 | an existing file is never overwritten / a disk-full failure stops the run |
| 取消导出 | cancellation writes nothing |

未跑（按要求）：npm test、npm run check、Electron 启动、e2e、真实 OCR/真机视觉验收。

## 6. Lead 接线清单（我名下不得编辑的文件；片段可直接粘贴/微调）

注意 main.js 行数：当前 1204 行、上限 1205。下面第 6.2 项只加 1 行（1205/1205），其余接线都在 main.js 之外完成。

### 6.1 main/services/ipc-security.js

(a) 在 capture surface 的 handles 数组里加一行：
~~~js
      'capture:start-split',
~~~

(b) 在 IPC_SURFACES 里新增 surface（放在 record-frame 前后均可）：
~~~js
  {
    role: 'image-split',
    page: 'image-split/image-split.html',
    handles: [
      'image-split:preview',
      'image-split:profiles',
      'image-split:ocr-boxes',
      'image-split:open',
      'image-split:save-dialog',
      'image-split:export'
    ],
    listeners: ['image-split:ready', 'image-split:cancel', 'image-split:close']
  },
~~~
说明：secureIpcMain.assertComplete() 要求声明即注册；main/ipc/index.js 的 9 个注册与上表一一对应。

### 6.2 main.js（+1 行，≤160 字符）

authorizeIpcRole 内、long-capture 分支旁：
~~~js
  if (role === 'image-split') return longCaptureDomain?.ownsImageSplitWindow(win) === true
~~~

### 6.3 main/ipc/index.js

顶部 require：
~~~js
const { registerImageSplitIpc, createImageSplitCaptureEntry } = require('./image-split-ipc')
const { createImageSplitService } = require('../services/image-split-service')
~~~

registerAllIpc 内（构造一次，注册编辑器通道）：
~~~js
  const imageSplitService = createImageSplitService({ sharp: require('sharp'), fs, path, clock: () => Date.now() })
  registerImageSplitIpc({
    ipcMain,
    imageSplitDomain: longCaptureDomain,
    service: imageSplitService,
    ocrController,
    dialog,
    path,
    log,
    getSettings
  })
~~~

capture 控制器 spread（现有三行旁加第四行）：
~~~js
      ...createImageSplitCaptureEntry({ getDomain: () => longCaptureDomain }),
~~~

### 6.4 capture 入口（capture/capture.*，Lead 独占）

capture-ipc 已加 ipcMain.handle('capture:start-split', controller.startSplit)，handler 由 6.3 的 spread 提供，无需在 capture 域再加方法。渲染层“更多 -> 拆图”按钮点击时把当前成品图（应用遮挡/输出样式后的合成 canvas）转 data URL 后调用：

~~~js
const composed = composeFinishedOutput(outputCanvas, currentOutputStyle()) || outputCanvas
await window.captureAPI.startSplit({ imageData: composed.toDataURL('image/png') })
~~~

preload-capture.js 增加：
~~~js
  startSplit: (payload) => ipcRenderer.invoke('capture:start-split', payload),
~~~
（具体合成入口以 capture.js 现有“保存/贴图”分支拿到的 canvas 为准；只传 dataUrl，不传路径。）

### 6.5 贴图右键“拆图”（可选，Lead 独占 pin/*）

pin 角色通道与上下文菜单都在 main/domains/pin/index.js，建议不新增 IPC 通道、复用 pin:context-menu 的 command 分支，并避免 main.js 再涨行数：

1) main/ipc/index.js 的 registerAllIpc 调用处，把现有 longCaptureDomain, 一行改为 longCaptureDomain, pinDomain,（同一行内追加，行数不变）；
2) main/ipc/index.js 内加：
~~~js
  if (pinDomain && typeof pinDomain.setImageSplitOpener === 'function') {
    pinDomain.setImageSplitOpener((payload) => longCaptureDomain.openImageSplitEditor(payload))
  }
~~~
3) main/domains/pin/index.js 增加：
~~~js
  let imageSplitOpener = null
  // 在 createPinController 返回对象里加：
  setImageSplitOpener: (fn) => { imageSplitOpener = typeof fn === 'function' ? fn : null },
~~~
上下文菜单新增一项（与现有 pin.recognition.ocr / translate 同级；文案 key 由 Lead 决定，可先用 pin.menu.split 并在 shared/locales/pin.js 补三语）：
~~~js
{ label: t('pin.menu.split'), click: () => { if (imageSplitOpener) imageSplitOpener({ imageData: <当前贴图 PNG buffer>, meta: { source: 'pin' } }) } }
~~~

### 6.6 package.json（Lead）

build.files 增加两项：
~~~json
      "preload-image-split.js",
      "image-split/**/*",
~~~

### 6.7 scripts/check-js.js / scripts/check-i18n.js（Lead，建议）

- scripts/check-js.js：sourceDirectories 增加 'image-split'（否则新窗口脚本不进语法门禁；根目录 preload-image-split.js 已自动包含）。
- scripts/check-i18n.js：SCAN_AREAS 增加 'image-split'（这样 data-i18n 缺 key 会失败；本模块全部 key 三语齐备，测试已逐条核对；image-split/ 下注释与文案全英文，预计不增加未迁移 CJK 计数）。

### 6.8 无需接线

- 窗口关闭：main/domains/data-root 的 shutdown 已调用 longCaptureDomain.shutdown()，我在其内部加了 closeImageSplit()，应用退出会关闭拆图窗口。
- 长图超限“仅可保存”分支：保存成功后可直接调用 domain.openImageSplitEditorFromFile()（或把保存路径交给 openImageSplitEditor({ filePath })），无需先建贴图。

## 7. 假设 / 风险 / 未验项

1. **轴语义**：vertical = 竖切线（切宽，块左右排列），horizontal = 横切线（切高，块上下排列），grid = 两轴。已写入交付文档与模块注释；渲染层默认：高图 horizontal、宽图 vertical。若产品定义相反，只需改渲染层默认与文案，几何不受影响。
2. **智能模式依赖像素投影 + 当前图 OCR 行框**：不做语义切分；OCR 未启用/失败时仅按像素空白建议（UI 显示“文字识别不可用”提示）。≤2048 限额预览做 OCR 再按比例映射回源像素，超长图的行框会有缩放误差（≤源图 1 像素量级），尚无用真实长图 OCR 的实测证据。
3. **导出目录与路径**：renderer 不提交路径；export 返回 written[].path（契约要求），UI 只显示目录名与文件名。若安全评审要求 path-free，可把 written 改成仅 fileName。
4. **同名冲突语义**：baseName_001.png 已存在时新文件为 baseName_001_001.png（按“原名_001 后缀”理解），测试已锁定；若产品期望 baseName_002.png 顺延，改 publishExclusive 一处。
5. **原子发布**：优先硬链接（同卷、原子 EEXIST），FAT/exFAT 或链接不可用时退 COPYFILE_EXCL（非原子但独占且不覆盖）；未在真实可移动介质上验证。
6. **性能**：profiles 为 JS 逐像素投影；200×70000（14M 像素）单轴实测在测试内 <1s（本机）。智能模式对超长图会请求两轴 profile + 一次限额 OCR，首次进入可能数百 ms；未做资源预算面板。
7. **UI 真机未验**：未启动 Electron，画布/标尺/拖动/高 DPI 视觉、窄窗折叠、键盘焦点、深色主题均只有源码契约测试，未做真实窗口验收；CSP 已按仓库约定（script-src 'self'，connect-src 'none'），预览图走 data: URL。
8. **入口未接**：capture/capture.* 与 pin 右键菜单、package.json/ipc-security/main.js/ipc/index.js 均需 Lead 按 §6 应用；在这些接线完成前编辑器窗口不会出现在真实应用里。
9. **check-i18n 余量**：全套 605/606；若其他功能再新增 main/ 下中文行会撞上限，建议后续统一改英文或由 Lead 调整基线。
10. 未跑 npm test / npm run check / Electron / e2e / 真实 OCR，均按任务约束留给 Lead 收尾。

## 8. 对既有测试的影响

1. **test/ipc-module-contracts.test.js（capture 顺序断言）**：capture-ipc 里新通道是条件注册——
   if (typeof controller.startSplit === 'function') ipcMain.handle('capture:start-split', controller.startSplit)
   ——因此该测试用不含 startSplit 的假 controller 时通道数不变，现有顺序断言保持通过（已实测）。生产路径由 main/ipc/index.js 的 spread 提供 startSplit，会正常注册。
2. **test/ipc-security.test.js**：Lead 在 IPC_SURFACES 新增 image-split surface 后，该文件的“policy 覆盖注册”用例需要同步（当前工作区已有其他功能新增的通道，本机跑该文件时已因别的功能报 211 !== 199，与本功能无关；Lead 收尾时统一更新）。
3. **test/i18n-contract.test.js**：WINDOW_AREAS 未包含 image-split，所以本功能不影响；若 Lead 要把它纳入窗口契约，请在该数组加 'image-split'（已核对：html 加载 shared/locales/image-split.js，所有 data-i18n key 三语齐备）。
4. **test/long-capture-domain.test.js / test/long-capture-output.test.js**：已随本功能修改回归，node --test 实测通过（9/9）。
5. **scripts/check-js.js / check-i18n.js**：建议按 §6.7 把 image-split 纳入扫描；不纳入也不会失败，只是少一道门禁。
