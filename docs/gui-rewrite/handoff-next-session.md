# Highlighter Rust GUI 重写 — 新会话交接（2026-12-15 第 33 轮后）

> **2026-12-15 第 34 轮：最终收尾已完成，goal complete。** 见 `docs/gui-rewrite/final-summary-2026-12-15.md`（交付清单 / 最终门禁 / 仍 WebView 回退限制）。本文件下方为第 33 轮状态快照。
> 新会话从这里开始。更详细的历史见 `docs/gui-rewrite/handoff-2026-12-14.md`（0.1 追加日志 / 0.2 快照）、`docs/rust-gui-rewrite.md`（§4.2 窗口表 / §5.1 门禁 / §6 限制）与 `docs/gui-rewrite/validation-2026-12-14.md`（最后有「第 26–33 轮」节）。

## 0. 一眼状态

- 仓库：`F:\workspace\Highlighter`，分支 `rust/gui-main-window`，代码 HEAD `d91f18a`（其后是第 33 轮文档提交），工作区干净（未 push）。
- Goal：`goal-461e3b8d-a7cb-4541-9618-f85f34b72334`（active/armed）。
- Timeline：tree `tree-5bee7eb238eaaa3c`；pending 叶子：`capture-toolbar-canvas`、`rec-editor-parity-rest`、`pin-advanced-remaining`、`final-closeout`。
- 最新门禁：`cargo test` **401 passed / 2 ignored**（44 lib + 357 集成）；`npm test` **4167 passed**；`gui-*` node tests **32**；`npm run check` / `cargo fmt --check` / clippy 全 ok；`npm run build:gui` 10,397,696 bytes；7 条 `--demo --smoke` 全 exit 0。

## 1. 第 33 轮已完成（4 条并行支线）

合并序列（从 1273801 的 worktree 分支 cherry-pick）：`6b25f83` → `aa2be47` → `f15c33d` → `d91f18a`。

### pin translate 走原生（`6b25f83`）
- pinFromCapture 放行 translate 到原生 pin（ready 后 runPinRecognition('translate')）；runPinRecognition 经 pin session 发 ocr-status（recognizing/translating/empty/failed/translation-failed）+ ocr-blocks 译文。
- `nativeTranslatedBlocksFromResult` 镜像 WebView OcrTextOverlay 译文模式（paragraph.quad / 未译回退 source lines / 缩放 / ≤200 blocks）；onParagraphProgress 流式；win._pinOcrText 译文；_pinOcrBlocks 镜像用于 export。
- PinAction::TranslateText 右键「翻译文字」；OcrStatus::{Translating, TranslationFailed}。新 `test/pin-native-translate.test.js` 8；aux_pin 47 ktest。
- 仍 WebView：annotate recognition、可编辑 text-annotation layers/ranges、annotation scan。

### capture canvas 文字 + 马赛克（`aa2be47`）
- CanvasTool Text + Mosaic（9 tools）。Text：click/drag 锚点 → inline egui TextEdit（Enter/blur commit，Esc cancel），font size = max(14,width*5)；Mosaic：AnnotationKind::Mosaic，paint_mosaic 12 source px 块平均原图像素。
- capture 域 CAPTURE_CANVAS_ANNOTATION_KINDS += mosaic；capture-canvas-compose.js 加 applyMosaicPixels/composeMosaicCapture；auxiliary 解码 image 一次。
- tests：aux_capture_canvas 31 ktest；新 `test/capture-canvas-mosaic.test.js` 6；截图 mosaic/text 四张。仍缺 serial/watermark/magnifier、多行 text、toolbar↔canvas 联动、poller、默认启用。

### QA 低置信问题修复（`f15c33d`）
- LongCaptureControllerState 增 `error` 字段并显示本地化 capture-failed；LongCaptureNativeEngine.reset() bump generation（in-flight frame 失效）；CaptureCanvasAction::SelectionCleared → capture 域清 selection → capture.js 清 selection。
- 新 `test/qa-r33-followups.test.js` 4。

### record editor zoom segments（`d91f18a`）
- 解析/edit.zoomSegments 归一化（≤8、≥600ms、scale 1.25–3）；Add zoom at playhead（2.0×/1.2s）、Remove zoom、timeline 琥珀带；SaveDraft zoomSegments；Export request.demo {style, zooms, clicks:[]}；nativeEditorEditCompatible 放行 canonical zoom。
- tests：aux_record_editor 56 ktest；新 `test/record-editor-zoom.test.js` 6；record-editor-zoom(-multirange).png。
- 仍缺：demo/event track、audio gain/silence、Electron quit flush；zoom 无 scale/focus 编辑器、不在 undo 栈。

## 2. 第 26–32 轮摘要（详见 validation）

- 26：pin 崩溃恢复→原生；capture toolbar 状态桥；long-capture controller 桥；record editor 播放/逐帧 + WebView 交接 + 兼容门。
- 27：capture toolbar 产品入口；record editor 默认入口；long-capture controller 预览+默认接管；live pin 原生帧 opt-in。
- 28：原生 pin 标注重入；capture toolbar 颜色/宽度；record editor 草稿保存。
- 29：capture canvas seed；record editor 动作桥；pin 原生视图/PDF 导出。
- 30：capture canvas 标注；record salvage/GIF/fps/rerecord/back；long 原生帧引擎 opt-in；原生 long-capture 贴图 + DPI 修正。
- 31：long 引擎默认 + 主进程预览；capture canvas 桥 + opt-in 接管；pin OCR 文字层；record 多段 timeline。
- 32：capture canvas 导出合成；pin OCR 层纳入导出；record undo/redo + close flush；QA 修复。
- 默认开关：capture-toolbar 默认 on；record editor 兼容 edit 默认原生（env 0/1 强制）；long-capture controller 默认原生（env=0 回滚）；long native engine 默认 on（env=0 回滚）；live pin 仅 HIGHLIGHTER_NATIVE_PIN_LIVE=1；native capture canvas 仅 HIGHLIGHTER_NATIVE_CAPTURE_CANVAS=1。

## 3. 仍未完成（Timeline pending 叶子）

| id | 内容 | 还差什么 |
|---|---|---|
| `capture-toolbar-canvas` | 截图选区/标注画布 | 文字/马赛克已做；待：serial/watermark/magnifier 工具、多行 text、toolbar↔canvas 联动、Rust state poller、默认启用 |
| `rec-editor-parity-rest` | 录制编辑器剩余 parity | demo/event track、audio gain/silence、Electron quit flush（zoom/multirange/undo/draft/salvage 已做） |
| `pin-advanced-remaining` | 贴图其余高级路径 | annotate recognition 动作、可编辑 text-annotation layers/ranges、annotation scan（ocr/translate done） |
| `final-closeout` | 最终收尾 | 全部叶子完成后最终全量门禁、文档与总结；**不要提前标 done** |

## 4. 关键实现速查（第 33 轮新增）

- pin：`nativeTranslatedBlocksFromResult` / `pinFromCapture` translate native / `PinAction::TranslateText` / `OcrStatus::{Translating, TranslationFailed}` / `ocr-status` phases。
- canvas：`CanvasTool::{Text, Mosaic}`、`AnnotationKind::Mosaic`、TextEditorState、paint_mosaic、`MOSAIC_CELL=12`、`composeMosaicCapture`/`applyMosaicPixels`；`SelectionCleared`。
- QA：`LongCaptureControllerState.error`；`LongCaptureNativeEngine.reset()` generation。
- record：`ZoomSegment`、`add_zoom_at_cursor`/`remove_zoom`、`request.demo = {style, zooms, clicks: []}`、`nativeZoomSegments`。
- 此前：`capture.toolbar-state/action`、`capture.canvas-state/action`、`long-capture.controller-state/action`、`record.editor-*`、`pin.poll/action`、`pin.action annotate/ocr/translate/ocr-visibility`、`record.editor-save-draft`。
- **main.js 1245 行硬上限**（`node scripts/check-architecture.js`）；最长行 160；`npm run check` 还要过 i18n 606 与 review-evidence。

## 5. 环境 / 验证陷阱（务必）

- **cargo 测试目标目录**：`CARGO_TARGET_DIR=F:\workspace\Highlighter\.tmp-test\cargo-target2`，`RUST_TEST_THREADS=1`。`npm run build:gui` 走 `native/gui/target`（release），约 45–60s。
- **不要并行跑 cargo test 与 npm test**：并行时 `u02-pin-renderer-runtime` glyph parity 曾在负载下失败；分开即可。
- 并行 teammate 共用 cargo target 有锁等待/LNK1104；等空闲重试。WARP 偶发 0xC0000005。
- **npm test 四陷阱**：清 `ELECTRON_RUN_AS_NODE`；`TMP`/`TEMP`/`HIGHLIGHTER_E2E_DATA_ROOT_BASE` = `F:\workspace\Highlighter\.tmp-test`；`NODE_OPTIONS=--require F:\workspace\Highlighter\.tmp-test\electron-no-sandbox-hook.cjs`。
- 已知 flake：`test/clipboard-coordination.test.js` lease 100-round；`capture-skip-history` 5ms timer 偶发；均单跑复核。
- worktree 的 node_modules junction 会让 `test/selection-native-build.test.js` realpath 断言失败（主 checkout 通过）；合并后 main.js 行数可能超 1 行，合并后立刻跑 check-architecture / fmt / clippy。
- **文档追加陷阱**：`tools.read` 可能截断长行；validation 用 node 文件 append（写 block 文件再 append），不要用 tail 作 edit 锚点；追加后检查 `## 第 N 轮` 顺序。
- `npm run check` 含 `check:i18n`：不要在 JS/HTML 里新增中文（CJK 上限 606）。
- 可见窗口只能放副屏；本会话没开过可见窗口（只跑 `--smoke` 无头 / kittest）。

## 6. 建议起手式（新会话）

1. `git status --short --branch; git log --oneline -5` 确认 HEAD（`d91f18a` 之后的文档提交）、干净。
2. 读本文件 + `docs/rust-gui-rewrite.md` §4.2/§6 + validation「第 33 轮」节。
3. `timeline_pull` tree `tree-5bee7eb238eaaa3c`：可选 `capture-toolbar-canvas`（serial/watermark/magnifier/默认启用）、`rec-editor-parity-rest`（demo/audio）、`pin-advanced-remaining`（annotate/editable layers）；接近收尾时可做 `final-closeout`。
4. 每步：改代码 → 补 ktest / node test → 截图 → 文档 → commit → 更新 `timeline_tasks` note；**不得声称全部完成**。
5. 不要参考其他 `rust/r1-*` 等分支。
