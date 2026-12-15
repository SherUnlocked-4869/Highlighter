# Highlighter Rust GUI 重写 — 收尾总结（2026-12-15）

> 本文件总结 2026-12-14 晚 → 2026-12-15 上午的连续 8 轮（第 26–33 轮）收尾工作。逐轮证据见 `docs/gui-rewrite/validation-2026-12-14.md` 的「第 26–33 轮」节；更早历史见 `docs/gui-rewrite/handoff-2026-12-14.md`。

## 状态

- 仓库 `F:\workspace\Highlighter`，分支 `rust/gui-main-window`，代码 HEAD `efec5c2`（其后是收尾文档提交），工作区干净，未 push。
- 自第 25 轮交接点 `a7ceb85` 起：**41 commits，87 files changed，+25,246 / −554**；相对 `origin/rust/gui-main-window` ahead 75（含发端以来的累计）。
- 最终门禁（本轮 fresh run，顺序执行、未与 cargo 并行）：
  - `cargo fmt --check` ok；`cargo clippy --all-targets -- -D warnings` ok
  - `cargo test` **401 passed / 2 ignored**（44 lib + 357 集成，29 targets；`RUST_TEST_THREADS=1`）
  - `npm test` **4167 passed / 0 failed**
  - `npm run check` ok（check-js 764 files；main.js 1245/1245；i18n 606；review-evidence ok）
  - `npm run build:gui` ok → `HighlighterGui.exe` 10,397,696 bytes
  - main + capture-toolbar / long-capture-controller / record-editor / pin / long-capture-overlay / capture-canvas 共 7 条 `--demo --smoke` 全 exit 0
  - `node --test gui-bridge gui-commands pin-native-session` → 32 passed；`git diff --check` ok

## 第 26–33 轮主要交付（按窗口域）

### 截图工具栏 / 原生 capture canvas
- capture toolbar 状态桥（`capture.toolbar-state/action`，报告/命令通道，宿主 160ms 轮询 + adopt_polled）→ **产品入口默认**（随普通截图窗口打开、windowBounds 定位、置顶、隐藏 WebView #toolbar、异常退出回退）。颜色/宽度控件已补。
- 原生 capture canvas：seed（截图纹理、选区遮罩/手柄、拖动新建/移动/缩放）→ 标注（rect/ellipse/arrow/line/pen/highlight + text + mosaic；undo/redo；工具条；Ctrl+Z/Y）→ `capture.canvas-state/action` 桥 → **opt-in 接管**（`HIGHLIGHTER_NATIVE_CAPTURE_CANVAS=1`，隐藏 WebView stage，exit 恢复）→ 导出合成（`capture-canvas-compose.js`：sharp+SVG，crop 对齐 getSourcePixelRect，7 类图形 + mosaic）。
- 导出合成接到 copy/save/pin/exportPdf（composed buffer，失败回退 WebView buffer）；过小选区清空 → `SelectionCleared` 合同。

### 长截图 controller / 原生帧引擎
- `long-capture.controller-state/action` 桥、controllerSnapshot/controllerAction；controller 默认接管 + 原生预览（previewBase64，400ms 节流）。
- **原生 long-capture 帧引擎** `main/services/long-capture-native-engine.js`：主进程抓帧→裁剪→灰度 matcher→sticky 带裁剪→sharp PNG→session.addStrip；默认启用（`HIGHLIGHTER_NATIVE_LONG_ENGINE=0` 回滚 WebView engine）；`long-capture-preview.js` 主进程合成预览；error 状态显示、reset generation race 修复。

### 录制编辑器
- 播放头/逐帧/播放；默认入口切换（`guiHost.enabled()` + `nativeEditorEditCompatible`，env 0/1 强制）；WebView 交接按钮；草稿保存（keepRanges CAS）；rename/reveal/cancel-export/progress；recovery salvage UI；GIF edge/fps 与 video fps 选项；record again/back。
- **多段 timeline**（keep_ranges/active_range、段选中/边界拖动/拆分/删除）、timeline undo/redo、OS close/Alt+F4 保存草稿、Back/Rerecord/OpenWebView 前 flush、zoom segments（增删 + 琥珀带 + SaveDraft + Export request.demo）。

### 贴图（pin）
- 崩溃恢复 reuseImageId → 原生；静态 pin 右键菜单/颜色/不透明度等（此前轮）；实时窗口贴图原生帧 opt-in（`HIGHLIGHTER_NATIVE_PIN_LIVE=1`，5fps frames + image 命令/frame-shown）。
- 原生 **标注重入**（StartAnnotation → capture editor；updatePinWindow 经 image 命令刷新）；原生 **视图/PDF 导出**（sharp 合成，含当前 zoom/pan/rotation/clip）。
- **OCR 文字层**（只读框/文字覆盖、显示/隐藏、复制识别文字；ocr 动作走原生 pin）；OCR 层纳入导出；**translate 走原生**（ocr-status + ocr-blocks 译文）；长截图贴图原生（预算内：edge≤16384、≤24MP、32MiB）+ DPI 修正（native_pixels_per_point）+ split 动作。

### QA
- QA 修复：ocrSupplement-only 原生 pin 的 annotate 被 false；long engine error 显示；reset race；SelectionCleared。

## 仍为 WebView 回退 / 已知限制（诚实清单）

- **native capture canvas 仍 opt-in**（`HIGHLIGHTER_NATIVE_CAPTURE_CANVAS=1`）：缺 serial/watermark/magnifier 工具、多行 text 编辑、toolbar↔canvas 状态联动、Rust 状态轮询；native canvas 只在 copy/save/pin/exportPdf 时合成 annotations（live pin / split / record-history 不合成；output-style frame、cursor overlay 不含）；无真机/桌面可见窗口验证。
- **record editor** 仍 WebView 的能力：demo/event track、audio gain/silence；Electron quit 的 kill 路径未 flush；zoom 只支持默认参数增删（无 scale/focus 编辑器，不在 undo 栈）；非 canonical zoom/edit 回退 WebView。
- **pin**：annotate recognition / 可编辑 text-annotation layers/ranges / annotation scan 仍 WebView；live pin 默认仍 WebView（opt-in frames 路径）；native translate 无 source/translation 切换/段落对照。
- **long-capture**：原生 engine 在主线程计算（未用 worker）；无真实 Electron 桌面抓帧验证；预览每次全量重算。
- **全局**：本会话未开可见窗口（副屏不可用），仅 `--smoke` / kittest / node 测试；electron-builder 打包与签名验证未在本轮重跑；`main.js` 恰在 1245 行 ceiling。

## 后续可做（若继续）

1. native capture canvas 默认启用（先补 toolbar↔canvas 联动、serial/watermark/magnifier、多行 text、state poller）。
2. record editor demo/event track、audio gain/silence、Electron quit flush、zoom 参数编辑器。
3. pin annotate recognition / 可编辑文字图层 / annotation scan。
4. 可见副屏真机验收与完整打包验证。

> 后续 UI 剩余计划见 [`next-full-rewrite-plan.md`](next-full-rewrite-plan.md)；**前后端全量（含 Electron 后端迁出到 Rust）计划见 [`full-stack-rust-rewrite-plan.md`](full-stack-rust-rewrite-plan.md)**。
