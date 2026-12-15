# Highlighter Rust GUI 重写 — 后续全量重写计划（仅 UI 渲染层）

> **本文只覆盖前端（WebView UI）剩余。包含 Electron 后端迁出的前后端全量计划见 [`full-stack-rust-rewrite-plan.md`](full-stack-rust-rewrite-plan.md)。**

> 基线：2026-12-15 第 34 轮收尾（goal complete）。本文件是「下一段」的总计划：把仍由 WebView 渲染的界面与各自剩余 parity 全部原生化，并列出顺序、验收、风险与文件地图。
> 相关：`docs/rust-gui-rewrite.md`（架构 / §4.2 / §5.1 / §6）、`docs/gui-rewrite/final-summary-2026-12-15.md`（已交付 + 已知限制）、`docs/gui-rewrite/validation-2026-12-14.md`（第 26–34 轮逐轮证据）、`docs/gui-rewrite/handoff-next-session.md`。

## 0. 开工前先核对基线

- 分支 `rust/gui-main-window`，HEAD `a13bb20`，工作区干净，相对 origin **ahead 76（未 push）**。
- 最终门禁（2026-12-15 fresh）：`cargo test` **401 passed / 2 ignored**（44 lib + 357 集成，29 targets）；`npm test` **4167 passed**；`cargo fmt --check` / `clippy --all-targets -- -D warnings` / `npm run check` 通过；`npm run build:gui` → `HighlighterGui.exe` **10,397,696 bytes**；main + 6 个辅助窗共 7 条 `--demo --smoke` exit 0；`node --test gui-bridge gui-commands pin-native-session` 32 passed。
- 硬约束（不要破坏）：
  - `main.js` **1245 行硬上限**（`node scripts/check-architecture.js`）；最长行 160（现 158）。
  - JS/HTML **不得新增中文**（`node scripts/check-i18n.js --max 606`）。
  - **单一写入者**：Electron 主进程拥有 `config.json` / `history.json` / `usage.db` / `clipboard.sqlite3` / 录制库；Rust 只经认证桥（`main/services/gui-bridge.js` + `gui-commands.js`）发命令。
  - **可回滚**：`HIGHLIGHTER_GUI_MAIN=0` 或设置 `system.nativeGuiMain=false` 回 WebView 主窗；每个新窗口保留 WebView 回退，直到验收通过。
  - 可见测试窗口只能完整落在**副屏**（无副屏先问用户）；优先 kittest / `--smoke` / 无头。
  - 新窗口走 `guiHost.openWindow(kind, payload, { key, onExit })`（`main/services/gui-host.js`），经 `main.js` 注入依赖；注意 1245 行 ceiling。
  - 文档/进度每轮更新：`docs/rust-gui-rewrite.md` §4.2/§5.1 计数、`handoff-2026-12-14.md` 追加、`validation-2026-12-14.md` 新节，最后 commit。

## 1. 进度盘点（第 34 轮后）

### 已原生（可参照实现）
- 主设置窗 15/15 路由（home、translation、chat、history、recording、device-battery、selection-toolbar、local-search、clipboard-history、usage、settings-general、settings-function、models、settings-system、about）。
- 辅助窗：clipboard、search、recognition、document-recognition、paragraph-review、image-split、pin（静态 / 崩溃恢复 / 标注重入 / OCR+translate 文字层 / 视图+PDF 导出 / 长截图 / DPI 修正）、record-control（recording/paused）、record-editor（兼容 edit 默认）、long-capture overlay + controller（默认）、capture-toolbar（默认）、capture-canvas（opt-in）、action。
- 长截图 native 帧引擎（默认，`HIGHLIGHTER_NATIVE_LONG_ENGINE=0` 回滚 WebView engine）+ 主进程预览。

### 仍为 WebView 或部分回退（= 本计划范围）

| # | 区域 | 现状 / 差距 |
|---|---|---|
| 1 | 截图编辑主画布 | native canvas **opt-in**（`HIGHLIGHTER_NATIVE_CAPTURE_CANVAS=1`）；默认走 `capture/capture.html`。缺 serial / watermark / magnifier 工具、多行 text 编辑、toolbar↔canvas 联动、Rust 状态轮询；输出合成未覆盖 live pin / split / record-history / output-style / cursor overlay |
| 2 | 录制编辑器 | 兼容 edit 默认原生；**demo/event track、audio gain/silence、非 canonical zoom/edit** 回退 `record/editor.html`；Electron quit（`guiHost` kill）不 flush 草稿；zoom 只有默认参数增删、不在 undo 栈 |
| 3 | 贴图 pin | 静态 / 长截图 / OCR 文字层 / translate / 标注重入 / 导出 / 恢复已原生；**annotate recognition、可编辑 text-annotation layers/ranges、annotation scan** 仍 `pin/pin.html`；live pin 默认 WebView（原生帧需 `HIGHLIGHTER_NATIVE_PIN_LIVE=1`；缺 pause/resume/rate/fluid/freeze/reselect、DWM 需可见 WebView shell） |
| 4 | 录制控制条 | recording/paused 已原生条；**倒计时、音频预检、更多面板（标注/音量/放弃/关闭）** 仍 `record/record.html` |
| 5 | 划词 / action 窗 | 结果窗原生；`action` 的置顶、打开设置、重试按钮尚未接宿主；悬浮工具栏取决于 selection 后端（rust 自绘 / legacy `toolbar/toolbar.html`）；SelectionWindowManager 仍负责回收/托盘 |
| 6 | 长截图引擎细节 | native engine 在主线程（未 worker_threads）；预览每次全量重算；无真实 Electron 桌面抓帧验证；隐藏 WebView 引擎页仍保留 |
| 7 | 验证 / 发布 | 未做副屏真机可见窗口验收；未重跑 electron-builder / verify:gui / 签名 / fuses / update；未开 perf gate |

## 2. 工作包（建议按顺序）

### WP-1 capture canvas 默认化（P0，最大剩余块）

**目标**：普通截图窗口默认使用 `--window capture-canvas` 的原生画布（截图 / 选区 / 标注），WebView 只留回退。

改哪里：`native/gui/src/aux_capture_canvas.rs`、`native/gui/src/auxiliary.rs`（capture-canvas 分支）、`main/domains/capture/index.js`（`_captureCanvasState` / `applyToolbarAction` / `_nativeCaptureCanvas`）、`main/services/capture-canvas-compose.js`、`capture/capture.js` + `capture.css`、`preload-capture.js`、`main.js`（`canOpenNativeCaptureCanvas` 等 deps，注意 ceiling）。

步骤：
1. **toolbar ↔ canvas 联动**：目前 native toolbar 的 `capture.toolbar-action` 转发 `capture:toolbar-command` 到 WebView capture 页面，而 native canvas 有自己的 Rust `CanvasTool` 状态（两者脱节）。把 canvas 状态（tool/color/width/undo/redo）接进同一条工具状态链：capture 域 `applyToolbarAction` 在 nativeCanvas 时把命令送 native canvas（增加 host → window 的命令通道或轮询 `capture.canvas-state`），并让 host 轮询 `capture.canvas-state` 采纳状态（参照 `capture.toolbar-state` 的 adopt/pending 机制）。
2. **工具补齐**：serial（递增序号）、watermark（水印文本/预设）、magnifier（放大镜）；多行 text 编辑（现在 TextEdit 单行，Enter 提交）。在 `aux_capture_canvas.rs` 加 `CanvasTool`/`AnnotationKind` 与渲染；如需导出，`capture-canvas-compose.js` 同步实现（SVG overlay 或 per-kind）。
3. **compose 补齐**：当前只覆盖 copy/save/pin/exportPdf；live pin / split / record-history 的 buffer 仍走 WebView；output-style frame、cursor overlay 不合成。逐项把 composed buffer 接上，或明确文档化回退。
4. **默认启用**：补齐 1–3 后，把 `canOpenNativeCaptureCanvas` 的 env 条件去掉（`guiHost.enabled()` 即可），加 `HIGHLIGHTER_NATIVE_CAPTURE_CANVAS=0` kill switch；eligibility 保持与 capture-toolbar 相同（region/fullscreen，非 documentEditor/editPin/pinEditable/imageBounds，auto-action 除外）。

验收：默认截图链（选区→标注→copy/save/pin/exportPdf）得到含标注的输出像素；7 条 smoke 里 capture-canvas exit 0；capture-* + gui-* node 全绿；ktest 覆盖新工具；`npm run check` ok；文档计数刷新。

### WP-2 录制编辑器剩余 parity（P0）

改哪里：`native/gui/src/aux_record_editor.rs`、`auxiliary.rs`、`main/domains/record/index.js`、`shared/recording-demo.js`、导出 normalizer。

1. **demo style / event track**：解析 `edit.style`、`request.demo` 的 clicks/ripples；WebView `readEventTrack`（`editorEvents`）→ 原生播放/导出。
2. **audio gain / silence**：`edit.audioGainSegments` 的编辑/持久化/导出映射。
3. **Electron quit flush**：`recordDomain.shutdown → disposeRecordingResources → closeNativeEditor → guiHost.closeWindow → aux.kill()` 会强杀；加优雅关闭（先保存/握手，再 kill；或关闭前 flush 草稿）。
4. **zoom 参数编辑**：scale/focus/easing 编辑器 + zoom 入 undo 栈。
5. 每完成一项再扩 `nativeEditorEditCompatible`（现在只放行 canonical single/multi range + canonical zoom）。

验收：对应 edit 项目 `tryOpenNativeEditor` 走 native；导出请求与 WebView 一致（normalizer 单测）；关闭/退出不丢草稿；aux_record_editor ktest + record-editor node tests；check。

### WP-3 贴图 pin 最后缺口（P1）

改哪里：`main/domains/pin/index.js`、`native/gui/src/aux_pin.rs`、`auxiliary.rs`、`pin/pin.js`（参考）。

- **annotate recognition / 可编辑 text-annotation layers/ranges**：需原生绘制并编辑 `textAnnotations`（schema / layers / ranges / ocrSupplement）；现阶段只读 OCR 层。
- **annotation scan**（区域 OCR 扫描）flow。
- **live pin 默认原生**：补 pause/resume/rate/fluid/freeze/reselect 控制；DWM 流体展示目前依赖可见 WebView shell（`shell-hidden`），需换原生实现才能默认。
- **translate**：source/translation 切换、段落对照（段落审阅 native 窗已有，可接）。

### WP-4 长截图引擎硬化（P1）

- 把 frame capture / matcher 移到 worker_threads（主线程现在做 sharp 解码+匹配）。
- 预览增量 cache（现在每次全量重算）。
- 真实 Electron 桌面抓帧验证；之后可移除隐藏 WebView engine 页与 fallback 代码路径。
- 评估 `long-capture-preview` 的 1px 高裁剪过小边界。

### WP-5 录制控制条补全（P1）

`native/gui/src/aux_record_control.rs` + `main/domains/record/index.js` + `record/record.js`：倒计时、音频预检（麦克风电平）、更多面板（标注、音量、放弃本次、关闭）。补齐后控制条 100% 原生，可删 WebView 回退。

### WP-6 划词 / action 窗收尾（P2）

- action 窗：置顶、打开设置、重试按钮接宿主（`action.open-settings` 已实现部分；见 `aux_action.rs` / `selectionDomain`）。
- selection toolbar：若 rust selection backend 已覆盖日常路径，把 legacy `toolbar/toolbar.html` 明确标记回退与清理策略；SelectionWindowManager 回收/托盘逻辑保持。

### WP-7 验证与发布（P0，收尾必做）

- **副屏真机**：每个原生窗至少跑一遍可见快速验证（遵守副屏规则）：焦点、置顶、DPI（100/125/150%）、多显示器、输入法。
- **打包**：`npm run verify:gui`、electron-builder（dir/nsis/portable）、`verify:package`（需真实安装）、签名、fuses、update 路径；`resources/native/gui/HighlighterGui.exe` 与 bin 哈希一致。
- **CI / 性能**：`scripts/run-perf-gate.js`（`HIGHLIGHTER_PERF_STRICT=1`）、`npm run test:coverage`、`windows-ci.yml` 全绿。
- 更新 §5.1 门禁、§5.2 截图、§6 限制。

### WP-8（可选，另立阶段）Electron 后端迁出

UI 层完成后，若要把「Electron 内容」也搬走，才评估：托盘/快捷键、capture engine、录制 getDisplayMedia、OCR/AI、剪贴板 watcher、Everything 搜索、selection hook、更新、本地桥、存储写入。**风险远高于 UI 重写**（单一写入者、数据一致性、迁移、签名）；建议先做长截图 matcher 这类已可独立运行的模块，再逐步评估。

## 3. 建议里程碑

| 里程碑 | 内容 | 出口条件 |
|---|---|---|
| M1 | WP-1 capture canvas 默认化 | 默认截图链原生 + 导出含标注 + 全部门禁绿 |
| M2 | WP-2 record editor 全量 | demo/audio/quit flush/zoom 参数 + 兼容门放宽 + 全绿 |
| M3 | WP-3/4/5/6 清尾 | 剩余 WebView 回退只剩文档化项 |
| M4 | WP-7 验证发布 | 真机 + 打包 + CI 证据 + 文档 |
| M5（可选） | WP-8 Electron 后端评估 | 仅先做独立模块试点 |

## 4. 每个工作包的统一流程（Definition of Done）

- [ ] 先读 `docs/gui-rewrite/handoff-next-session.md` + `final-summary-2026-12-15.md` + 对应 validation 节
- [ ] 从 `timeline_pull` 拿叶子 / 建子任务，worktree 并行（`.tmp-teams/*`，分支 `rust/gui-rN-*`），cherry-pick 合并
- [ ] 新命令/桥/事件：gui-commands 校验 + 域方法 + 宿主轮询/adopt + 渲染器报告与命令（参照 `capture.toolbar-state` / `long-capture.controller-state`）
- [ ] 测试：Rust ktest（`native/gui/tests/`）、node 独立 test 文件（勿动共享测试太多）、`readSource()` 用于跨行源码断言
- [ ] `main.js` 行数（`node scripts/check-architecture.js`）、i18n 606、check-js、`cargo fmt --check`、`clippy --all-targets -D warnings`
- [ ] 门禁：先 `cargo test`（`CARGO_TARGET_DIR=F:\workspace\Highlighter\.tmp-test\cargo-target2`, `RUST_TEST_THREADS=1`），再 `npm test`（**不要并行**），`npm run check`，`npm run build:gui`，7 条 `--demo --smoke`
- [ ] 截图刷新（`docs/gui-rewrite/screenshots/`）；文档计数与 §4.2/§5.1/§6 更新；validation 新节 + handoff 追加
- [ ] 提交（conventional commit）；timeline note；不要 push（除非用户要求）

## 5. 环境 / 验证陷阱（务必）

- `CARGO_TARGET_DIR=F:\workspace\Highlighter\.tmp-test\cargo-target2`，`RUST_TEST_THREADS=1`；测试用 `--test <name> -- --test-threads=1`。`npm run build:gui` 走 `native/gui/target`（release，约 45–60s）。
- **不要并行跑 cargo test 与 npm test**（第 31 轮并行时 `u02-pin-renderer-runtime` glyph parity 失败，单独跑绿）。
- 并行 teammate 共用 cargo target 有锁等待/LNK1104；等待空闲后重试。WARP 偶发 0xC0000005。
- `npm test` 四件套：清 `ELECTRON_RUN_AS_NODE`；`TMP`/`TEMP`/`HIGHLIGHTER_E2E_DATA_ROOT_BASE` = `F:\workspace\Highlighter\.tmp-test`；`NODE_OPTIONS=--require F:\workspace\Highlighter\.tmp-test\electron-no-sandbox-hook.cjs`。
- 已知 flake：`test/clipboard-coordination.test.js` lease 100-round；`capture-skip-history` 的 5ms timer 偶发。单跑复核。
- worktree 的 node_modules junction 会让 `test/selection-native-build.test.js` realpath 断言失败（主 checkout 通过）；合并后 main.js 行数可能超 1 行 → 立刻跑 `check-architecture` / `fmt` / `clippy` / `check-js`。
- **文档追加**：`tools.read` 会截断长行；validation 用 node 文件 append（写 block 文件再 append），不要用 tail 锚点；追加后检查 `## 第 N 轮` 顺序。
- `main.js` 不得再长；需要新 deps 时合并/删空行；`guiHost` 的 openWindow payload 通过 `--payload <json>` 文件传给 Rust。
- 可见窗口只能副屏；没有副屏先问用户。
- 提交前 `git diff --check`；`npm run check` 里的 i18n 会拦新增中文。

## 6. 关键文件地图（现状）

| 窗口 / 域 | Rust 渲染/宿主 | 桥命令 | 主进程域 + WebView 回退 | 测试 |
|---|---|---|---|---|
| capture toolbar | `aux_capture_toolbar.rs` + `auxiliary.rs` | `capture.toolbar-state` / `capture.toolbar-action` | `main/domains/capture/index.js`；`capture/capture.js`（`#toolbar` 隐藏） | `test/capture-toolbar-*.test.js`；`native/gui/tests/aux_capture_toolbar.rs` |
| capture canvas | `aux_capture_canvas.rs` + `auxiliary.rs` | `capture.canvas-state` / `capture.canvas-action`（no Rust poller yet） | capture 域 + `main/services/capture-canvas-compose.js`；`capture/capture.js` | `test/capture-canvas-*.test.js`；`tests/aux_capture_canvas.rs` |
| record control | `aux_record_control.rs` | `record.control-state/action` | record 域；`record/record.js` | `test/record-control-*.test.js` |
| record editor | `aux_record_editor.rs` | `record.editor-*`（export/reload/thumbnail/save-draft/rename/...） | record 域；`record/editor.js` | `test/record-editor-*.test.js`；`tests/aux_record_editor.rs` |
| long-capture controller | `aux_long_capture_controller.rs` | `long-capture.controller-state/action` | long-capture 域 + `main/services/long-capture-native-engine.js` + `long-capture-preview.js`；`long-capture/long-capture.js` (hidden engine fallback) | `test/long-capture-*.test.js`；`tests/aux_long_capture_controller.rs` |
| long-capture overlay | `aux_long_capture.rs` | `long-capture.overlay-state/bounds` | long-capture 域；`long-capture/overlay.js` | `test/long-capture-overlay-native.test.js` |
| pin | `aux_pin.rs` | `pin.poll` / `pin.action`（annotate/ocr/translate/ocr-visibility/export-view/export-pdf/pan/split…） | pin 域 + `pin-native-session.js` + `pin-native-view-export.js`；`pin/pin.js` | `test/pin-native-*.test.js`；`tests/aux_pin.rs` |
| action 结果窗 | `aux_action.rs` | `action.poll/ask/stop/retry/open-settings/close` | selection 域；`action/action.html` | `test/action-*.test.js` |
| recognition/document/paragraph/image-split | `aux_recognition.rs` / `aux_document.rs` / `aux_paragraph.rs` / `aux_image_split.rs` | `paragraph.state/action` 等 | recognition/paragraph 域 | 对应 tests |
| PDF/打印 | —（不可见 `capture/print.html` + printToPDF） | `history.export-pdf` | `main/services/pdf-export.js` | `test/pdf-export*.test.js` |

## 7. 建议起手式（新会话 / 新 goal）

1. `git status --short --branch; git log --oneline -5` 确认 HEAD `a13bb20` 之后、干净。
2. 读本文件 + `final-summary-2026-12-15.md` + `validation-2026-12-14.md` 第 33–34 轮。
3. `timeline_pull`（tree `tree-5bee7eb238eaaa3c` 已 done；可新建 tree）→ 从 WP-1 开始。
4. 每个工作包拆 2–4 个子任务，并行 worktree（注意共享 main.js/gui-commands/auxiliary.rs 的冲突与行数）。
5. 每轮按 §4 checklist 走；不要一次性声称完成，验收以门禁与真机证据为准。
