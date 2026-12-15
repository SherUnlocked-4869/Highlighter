# Highlighter Rust GUI 重写 — 新会话交接（2026-12-15 第 31 轮后）

> 新会话从这里开始。更详细的历史见 `docs/gui-rewrite/handoff-2026-12-14.md`（0.1 追加日志 / 0.2 快照）、`docs/rust-gui-rewrite.md`（§4.2 窗口表 / §5.1 门禁 / §6 限制）与 `docs/gui-rewrite/validation-2026-12-14.md`（最后有「第 26–31 轮」节）。

## 0. 一眼状态

- 仓库：`F:\workspace\Highlighter`，分支 `rust/gui-main-window`，代码 HEAD `61977e1`（其后是第 31 轮文档提交），工作区干净（未 push）。
- Goal：`goal-461e3b8d-a7cb-4541-9618-f85f34b72334`（active/armed）。
- Timeline：tree `tree-5bee7eb238eaaa3c`；pending 叶子：`capture-toolbar-canvas`、`rec-editor-parity-rest`、`pin-advanced-remaining`、`final-closeout`（`lc-controller-native-engine` 第 31 轮后已 fulfilled → 本轮可标 done）。
- 最新门禁：`cargo test` **375 passed / 2 ignored**（44 lib + 331 集成）；`npm test` **4101 passed**；`gui-*` node tests **32**；`npm run check` / `cargo fmt --check` / clippy 全 ok；`npm run build:gui` 10,348,544 bytes；main + capture-toolbar / long-capture-controller / record-editor / pin / long-capture-overlay / capture-canvas 7 条 `--demo --smoke` 全 exit 0。

## 1. 第 31 轮已完成（4 条并行支线）

合并序列（从 bf29fe3 的 worktree 分支 cherry-pick）：`1453bad` → `64a50e7` → `3380c6d` → `61977e1`。

### long-capture 原生引擎默认 + 主进程预览（`1453bad`）
- native engine 默认启用（native controller active 时）；`HIGHLIGHTER_NATIVE_LONG_ENGINE=0/false/no/off` 回滚 WebView engine。attach 失败 → WebView engine 继续；runtime frame error → paused + `controllerSnapshot().error`，toggle 重试。
- 新 `main/services/long-capture-preview.js`（LongCapturePreviewReporter + buildLongCapturePreview / planLongCapturePreview）：sharp 合成 trimmed stitched extent，max edge 360，≤320KiB，400ms coalescing，onStrip/trim 失效 → `state.controllerPreview` → controllerSnapshot previewBase64 恢复。
- tests：long-capture-native-engine 25 + long-capture-native-preview 15；long-capture node 88 passed。仍：主线程计算；无真实 Electron 抓帧验证。

### capture canvas 桥 + opt-in 接管（`64a50e7`）
- `capture.canvas-state` / `capture.canvas-action` 桥：selection clamp、annotations 校验（≤200、≤10000 点）、undo/redo 快照栈；状态在 `win._captureCanvasState`。
- `HIGHLIGHTER_NATIVE_CAPTURE_CANVAS=1` + guiHost.enabled：普通截图 init 后打开 `--window capture-canvas`（imageBase64 等）；`capture:init.nativeCanvas` → `body.native-canvas` 隐藏 WebView stage；canvas exit 恢复 WebView stage；main.js deps（仍 1245 行）。
- tests：新 `test/capture-canvas-bridge.test.js` 17。**未默认**；导出未合成 native annotations（只同步 selection）；toolbar 点击仍只命令 WebView canvas。

### 原生 pin OCR 文字层 + OCR 识别动作（`3380c6d`）
- aux_pin：payload `ocrBlocks`（≤200 block、text≤400、4 角）；只读 OCR 框+文字覆盖层按 zoom/pan/rotation 映射；右键 隐藏/显示文字层、复制识别文字、识别文字（OCR）；`ocr-blocks`/`ocr-status` session 命令；PinAction::RecognizeText / CopyOcrText。
- main：仅 ocrSupplement 的 textAnnotations 不再强制 WebView（layers/ranges 仍 WebView）；`pinFromCapture('ocr')` 改走原生 pin，ready 后 runPinRecognition('ocr') → publishNative（ocr-blocks/ocr-status）。
- tests：新 `test/pin-native-ocr-layer.test.js` 5；aux_pin 45 ktest；pin-ocr-layer-{light,dark}.png。仍 WebView：translate/annotate 动作、可编辑 layers/ranges；export 不含 OCR 框。

### record editor 多段 timeline（`61977e1`）
- payload 解析全部 keepRanges → keep_ranges/active_range；段块渲染/选中、边界邻段 clamp、在播放头拆分（≥100ms、≤20 段）、删除当前段、播放跳过空段。
- SaveDraft 带 ranges；Export 带 segments → request.segments；`nativeEditorEditCompatible` 接受合法多段（zoom/demo/audio 仍 WebView）。
- tests：aux_record_editor 42 ktest；新 `test/record-editor-multirange.test.js` 6；record-editor-multirange.png。仍：zoom/demo/audio、Alt+F4 flush、timeline undo。

## 2. 第 26–30 轮摘要（详见 validation）

- 26：pin 崩溃恢复→原生；capture toolbar 状态桥；long-capture controller 桥；record editor 播放/逐帧 + WebView 交接 + 兼容门。
- 27：capture toolbar 产品入口；record editor 默认入口；long-capture controller 预览+默认接管；live pin 原生帧 opt-in。
- 28：原生 pin 标注重入；capture toolbar 颜色/宽度；record editor 草稿保存（keepRanges CAS）。
- 29：capture canvas seed；record editor 动作桥（rename/reveal/cancel-export/progress）；pin 原生视图/PDF 导出。
- 30：capture canvas 标注（工具条 + undo/redo）；record editor salvage/GIF/fps/rerecord/back；long 原生帧引擎 opt-in；原生 long-capture 贴图 + DPI 修正。
- 默认开关：capture-toolbar 默认 on；record editor 兼容 edit 默认原生（env 0/1 强制）；long-capture controller 默认原生（env=0 回滚）；long native engine 默认 on（env=0 回滚）；live pin 仅 `HIGHLIGHTER_NATIVE_PIN_LIVE=1`；native capture canvas 仅 `HIGHLIGHTER_NATIVE_CAPTURE_CANVAS=1`。

## 3. 仍未完成（Timeline pending 叶子）

| id | 内容 | 还差什么 |
|---|---|---|
| `capture-toolbar-canvas` | 截图选区/标注画布 | canvas 标注 seed + 桥 + opt-in 接管已到（未默认）；待：导出合成 native annotations、text/serial/watermark/mosaic/magnifier 工具、默认启用、Rust 状态轮询、toolbar↔canvas 联动 |
| `rec-editor-parity-rest` | 录制编辑器剩余 parity | zoom segments、demo/event track、audio gain/silence、OS Alt+F4 draft flush、timeline undo（多段 timeline 已做） |
| `pin-advanced-remaining` | 贴图其余高级路径 | translate/annotate recognition 动作、可编辑 text-annotation layers/ranges、OCR 框导出（OCR 文字层 + ocr 动作已做） |
| `final-closeout` | 最终收尾 | 全部叶子完成后最终全量门禁、文档与总结；**不要提前标 done** |

## 4. 关键实现速查（第 31 轮新增）

- `main/services/long-capture-preview.js`（`buildLongCapturePreview` / `LongCapturePreviewReporter`）；engine 默认 gate `nativeLongEngineEnabled()`（env 0 回滚）。
- capture：`capture.canvas-state` / `capture.canvas-action`；`openNativeCanvasForCapture`；`capture:init.nativeCanvas`；`body.native-canvas`；`capture:native-canvas` / `capture:native-canvas-selection` 通道；`HIGHLIGHTER_NATIVE_CAPTURE_CANVAS`。
- pin：`ocrBlocks` payload；`ocr-blocks` / `ocr-status` pin-session 命令；`PinAction::RecognizeText` / `CopyOcrText`；`publishNative`；`pin.action ocr` / `copy-ocr-text`。
- record：`keep_ranges` / `active_range`；`SaveDraft.ranges`；`Export.segments`；`nativeEditorEditCompatible` 多段。
- 此前：`capture.toolbar-state/action`、`long-capture.controller-state/action`、`record.editor-*`、`pin.poll/action`、`pin.action annotate`、`record.editor-save-draft`、`capture.canvas-action`（此前无 handler）。
- **main.js 1245 行硬上限**（`node scripts/check-architecture.js`）；最长行 160；`npm run check` 还要过 i18n 606 与 review-evidence。

## 5. 环境 / 验证陷阱（务必）

- **cargo 测试目标目录**：`CARGO_TARGET_DIR=F:\workspace\Highlighter\.tmp-test\cargo-target2`，`RUST_TEST_THREADS=1`，建议 `cargo test --test <name> -- --test-threads=1`。`npm run build:gui` 走 `native/gui/target`（release），约 45–60s。
- 并行 teammate 共用一个 cargo target 会造成锁等待/LNK1104 偶发，等空闲后重试。WARP 偶发 `0xC0000005`；残留 test exe 锁住 exe 时 `Get-Process | Where-Object ProcessName -like 'aux_record_editor*' | Stop-Process -Force` 后重跑。
- **npm test 四陷阱**：清 `ELECTRON_RUN_AS_NODE`；`TMP`/`TEMP`/`HIGHLIGHTER_E2E_DATA_ROOT_BASE` = `F:\workspace\Highlighter\.tmp-test`；`NODE_OPTIONS=--require F:\workspace\Highlighter\.tmp-test\electron-no-sandbox-hook.cjs`。
- 已知 flake：`test/clipboard-coordination.test.js` lease 100-round；另：第 31 轮首跑 `test/u02-pin-renderer-runtime.test.js` latin-i glyph parity 在与 cargo test 并行的高负载下失败，standalone 通过（重跑 npm 全量 4101 全绿）。跑完全量门禁不要和 cargo 并行。
- worktree 并行的 node_modules junction 会让 `test/selection-native-build.test.js` realpath 断言失败（主 checkout 通过），worktree 内可忽略；合并后 main.js 行数可能超 1 行，合并后立刻跑 check-architecture / fmt / clippy。
- **文档追加陷阱**：`tools.read` 可能截断长行；用 `validation-...md` 末尾的 `tail` 做 edit 锚点时，若用 `slice(n-3)` 可能不唯一/错位（第 30→31 轮曾把新节插进第 30 轮中间，后已修复）。追加后务必检查 `## 第 N 轮` 顺序与尾行。
- `npm run check` 含 `check:i18n`：**不要在 JS/HTML 里新增中文**（un-migrated CJK 上限 606）；Rust 源码中文不受限。
- 可见窗口只能放副屏；本会话没开过可见窗口（只跑 `--smoke` 无头 / kittest）。
- commit 前跑：`cargo fmt`、clippy `--all-targets -- -D warnings`、相关 ktest、`npm run check`；更新 `docs/rust-gui-rewrite.md` §4.2 / §5.1 计数、`handoff-2026-12-14.md` 追加、`validation-2026-12-14.md` 新节，然后 `git add -A && git commit`。

## 6. 建议起手式（新会话）

1. `git status --short --branch; git log --oneline -5` 确认 HEAD（`61977e1` 之后的文档提交）、干净。
2. 读本文件 + `docs/rust-gui-rewrite.md` §4.2/§6 + validation「第 31 轮」节。
3. `timeline_pull` tree `tree-5bee7eb238eaaa3c`，从 pending 叶子选一个。建议：`capture-toolbar-canvas`（导出合成 native annotations + 默认启用 / 更多工具）、或 `rec-editor-parity-rest`（zoom/demo/audio/Alt+F4）、或 `pin-advanced-remaining`（translate/annotate）。`lc-controller-native-engine` 已完成可标 done。
4. 每步：改代码 → 补 ktest / node test → 截图 → 文档 → commit → 更新 `timeline_tasks` note；**不得声称全部完成**。
5. 不要参考其他 `rust/r1-*` 等分支。
