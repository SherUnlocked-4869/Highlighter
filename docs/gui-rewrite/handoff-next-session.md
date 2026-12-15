# Highlighter Rust GUI 重写 — 新会话交接（2026-12-15 第 32 轮后）

> 新会话从这里开始。更详细的历史见 `docs/gui-rewrite/handoff-2026-12-14.md`（0.1 追加日志 / 0.2 快照）、`docs/rust-gui-rewrite.md`（§4.2 窗口表 / §5.1 门禁 / §6 限制）与 `docs/gui-rewrite/validation-2026-12-14.md`（最后有「第 26–32 轮」节）。

## 0. 一眼状态

- 仓库：`F:\workspace\Highlighter`，分支 `rust/gui-main-window`，代码 HEAD `fa1ff4d`（其后是第 32 轮文档提交），工作区干净（未 push）。
- Goal：`goal-461e3b8d-a7cb-4541-9618-f85f34b72334`（active/armed）。
- Timeline：tree `tree-5bee7eb238eaaa3c`；pending 叶子：`capture-toolbar-canvas`、`rec-editor-parity-rest`、`pin-advanced-remaining`、`final-closeout`。
- 最新门禁：`cargo test` **383 passed / 2 ignored**（44 lib + 339 集成）；`npm test` **4140 passed**；`gui-*` node tests **32**；`npm run check` / `cargo fmt --check` / clippy 全 ok；`npm run build:gui` 10,359,808 bytes；main + capture-toolbar / long-capture-controller / record-editor / pin / long-capture-overlay / capture-canvas 7 条 `--demo --smoke` 全 exit 0。

## 1. 第 32 轮已完成（4 条并行支线）

合并序列（从 f060672 的 worktree 分支 cherry-pick）：`cf6a43a` → `1a005c7` → `dfc5f72` → `fa1ff4d`。

### 原生 capture canvas 导出合成（`1a005c7`）
- 新 `main/services/capture-canvas-compose.js`：captureSourcePixelRect / planCaptureCanvasExport / buildCaptureCanvasOverlaySvg / composeCaptureCanvasExport（sharp metadata→extract→SVG overlay→PNG，80MP 预算）。
- annotation 绝对源像素；selection DIP → crop 同 WebView getSourcePixelRect（100/125% DPI 逐字节一致）；7 类图形（rect/ellipse/line/arrow/pen/highlight/text）像素校验。
- capture 域：canvas 打开时保留 `_nativeCanvasSource`；copy/save/pin/exportPdf 在 native canvas 有 selection/annotations 时用 composed PNG，失败回退 WebView buffer；exportPdf 丢 stale dataUrl。
- tests：新 `test/capture-canvas-compose.test.js` 21。**仍 opt-in**（`HIGHLIGHTER_NATIVE_CAPTURE_CANVAS=1`）。
  仍未完成：text/serial/watermark/mosaic/magnifier、text 编辑、toolbar↔canvas 联动、Rust state poller、output-style/cursor overlay 合成、默认启用。

### 原生 pin OCR 层纳入导出（`dfc5f72`）
- `planNativePinView` 增 ocrBlocks 映射（zoom/rotation/pan/scaleFactor/clip；<1pt 丢弃、showText ≥10×10pt、font 62% box height clamp 8–22pt、radius 2pt、stroke 1pt）；`composeNativePinView` 增 SVG OCR overlay；exportPinView/PDF 均含。
- pin 域镜像 `win._pinOcrBlocks` / `win._pinOcrVisible`；native `ocr-visibility` 动作；aux_pin `PinAction::OcrVisibility`。
- tests：新 `test/pin-native-export-ocr.test.js` 10；aux_pin 45 ktest。仍：translate 动作、可编辑 layers/ranges、annotation scan。

### record editor timeline undo/redo + close flush（`fa1ff4d`）
- RecordEditorState：undo/redo 栈（limit 50，per-gesture snapshot，拖动一步，no-op 不入栈）；Undo/Redo 按钮 + Ctrl+Z/Y/Shift+Z（rename 输入框打开时不抢）；undo 标脏走草稿。
- OS close / Alt+F4：viewport close_requested → request_close → CancelClose + 强制 debounce SaveDraft → 保存 reply 后关窗；record-editor 不再 quit_on_blur；Back/Rerecord/OpenWebView 前 flush。
- tests：aux_record_editor 50 ktest（+8）；新 `test/record-editor-undo-close.test.js` 6。仍缺：zoom segments、demo/event track、audio gain/silence；Electron quit 的 kill 未 flush。

### QA 复核（`cf6a43a`）
- 确认并修复：ocrSupplement-only 的原生 pin 在 round 31 后 annotate 被 false → `!nativeTextLayerNeedsWebView(data.textAnnotations)`；新 `test/pin-native-ocr-annotate.test.js` 2。
- QA 低置信观察（未修）：native long engine error 未在 Rust state 渲染；LongCaptureNativeEngine.reset() 不 bump generation（窄 race）；capture canvas 过小选区清空本地但无 selection-changed；main.js 1245 满额。

## 2. 第 26–31 轮摘要（详见 validation）

- 26：pin 崩溃恢复→原生；capture toolbar 状态桥；long-capture controller 桥；record editor 播放/逐帧 + WebView 交接 + 兼容门。
- 27：capture toolbar 产品入口；record editor 默认入口；long-capture controller 预览+默认接管；live pin 原生帧 opt-in。
- 28：原生 pin 标注重入；capture toolbar 颜色/宽度；record editor 草稿保存。
- 29：capture canvas seed；record editor 动作桥（rename/reveal/cancel-export/progress）；pin 原生视图/PDF 导出。
- 30：capture canvas 标注（工具条+undo/redo）；record salvage/GIF/fps/rerecord/back；long 原生帧引擎 opt-in；原生 long-capture 贴图 + DPI 修正。
- 31：long 引擎默认 + 主进程预览；capture canvas 桥 + opt-in 接管；pin OCR 文字层；record 多段 timeline。
- 默认开关：capture-toolbar 默认 on；record editor 兼容 edit 默认原生（env 0/1 强制）；long-capture controller 默认原生（env=0 回滚）；long native engine 默认 on（env=0 回滚）；live pin 仅 HIGHLIGHTER_NATIVE_PIN_LIVE=1；native capture canvas 仅 HIGHLIGHTER_NATIVE_CAPTURE_CANVAS=1。

## 3. 仍未完成（Timeline pending 叶子）

| id | 内容 | 还差什么 |
|---|---|---|
| `capture-toolbar-canvas` | 截图选区/标注画布 | canvas 导出合成已做；待：text/serial/watermark/mosaic/magnifier 工具、text 编辑、toolbar↔canvas 联动、Rust state poller、默认启用 |
| `rec-editor-parity-rest` | 录制编辑器剩余 parity | zoom segments、demo/event track、audio gain/silence、Electron quit 的 flush |
| `pin-advanced-remaining` | 贴图其余高级路径 | translate/annotate recognition 动作、可编辑 text-annotation layers/ranges、annotation scan |
| `final-closeout` | 最终收尾 | 全部叶子完成后最终全量门禁、文档与总结；**不要提前标 done** |

## 4. 关键实现速查（第 32 轮新增）

- `main/services/capture-canvas-compose.js`（captureSourcePixelRect / planCaptureCanvasExport / buildCaptureCanvasOverlaySvg / composeCaptureCanvasExport）；capture 域 `_nativeCanvasSource` / `composeNativeCanvasBuffer` / copy/save/pin/exportPdf 替换。
- `main/services/pin-native-view-export.js` 的 OCR 映射/compose；pin `_pinOcrBlocks` / `_pinOcrVisible`；`ocr-visibility` pin action。
- record：undo_stack/redo_stack、`close_requested` → `CancelClose`、`defer_action_when_dirty`。
- 此前：`capture.toolbar-state/action`、`capture.canvas-state/action`、`long-capture.controller-state/action`、`record.editor-*`、`long-capture.overlay-*`、`pin.poll/action`、`pin.action annotate/ocr/ocr-visibility`、`record.editor-save-draft`。
- **main.js 1245 行硬上限**（`node scripts/check-architecture.js`）；最长行 160；`npm run check` 还要过 i18n 606 与 review-evidence。

## 5. 环境 / 验证陷阱（务必）

- **cargo 测试目标目录**：`CARGO_TARGET_DIR=F:\workspace\Highlighter\.tmp-test\cargo-target2`，`RUST_TEST_THREADS=1`。`npm run build:gui` 走 `native/gui/target`（release），约 45–60s。
- **不要并行跑 cargo test 与 npm test**：第 31 轮并行时 `u02-pin-renderer-runtime` glyph parity 在负载下失败；分开跑 4101 绿。
- 并行 teammate 共用 cargo target 有锁等待/LNK1104；等空闲重试。WARP 偶发 0xC0000005；残留 test exe 锁住 exe 时 Stop-Process 后重跑。
- **npm test 四陷阱**：清 `ELECTRON_RUN_AS_NODE`；`TMP`/`TEMP`/`HIGHLIGHTER_E2E_DATA_ROOT_BASE` = `F:\workspace\Highlighter\.tmp-test`；`NODE_OPTIONS=--require F:\workspace\Highlighter\.tmp-test\electron-no-sandbox-hook.cjs`。
- 已知 flake：`test/clipboard-coordination.test.js` lease 100-round。
- worktree 的 node_modules junction 会让 `test/selection-native-build.test.js` realpath 断言失败（主 checkout 通过）；合并后 main.js 行数可能超 1 行，合并后立刻跑 check-architecture / fmt / clippy。
- **文档追加陷阱**：`tools.read` 可能截断长行；validation 追加用 node 文件 append（读入 block 文件再 append），不要用 `slice(n-3)` tail 作 edit 锚点（曾把第 31 轮节插进第 30 轮中间）。追加后检查 `## 第 N 轮` 顺序。
- `npm run check` 含 `check:i18n`：不要在 JS/HTML 里新增中文（CJK 上限 606）；Rust 中文不受限。
- 可见窗口只能放副屏；本会话没开过可见窗口（只跑 `--smoke` 无头 / kittest）。

## 6. 建议起手式（新会话）

1. `git status --short --branch; git log --oneline -5` 确认 HEAD（`fa1ff4d` 之后的文档提交）、干净。
2. 读本文件 + `docs/rust-gui-rewrite.md` §4.2/§6 + validation「第 32 轮」节。
3. `timeline_pull` tree `tree-5bee7eb238eaaa3c`，从 pending 叶子选一个：`capture-toolbar-canvas`（canvas 更多工具 + 默认启用）、`rec-editor-parity-rest`（zoom/demo/audio）、`pin-advanced-remaining`（translate/annotate）。
4. 每步：改代码 → 补 ktest / node test → 截图 → 文档 → commit → 更新 `timeline_tasks` note；**不得声称全部完成**。
5. 不要参考其他 `rust/r1-*` 等分支。
