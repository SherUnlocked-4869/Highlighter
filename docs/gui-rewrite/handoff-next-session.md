# Highlighter Rust GUI 重写 — 新会话交接（2026-12-15 第 30 轮后）

> 新会话从这里开始。更详细的历史见 `docs/gui-rewrite/handoff-2026-12-14.md`（0.1 追加日志 / 0.2 快照）、`docs/rust-gui-rewrite.md`（§4.2 窗口表 / §5.1 门禁 / §6 限制）与 `docs/gui-rewrite/validation-2026-12-14.md`（最后有「第 26–30 轮」节）。

## 0. 一眼状态

- 仓库：`F:\workspace\Highlighter`，分支 `rust/gui-main-window`，代码 HEAD `7dc8dfa`（其后是第 30 轮文档提交），工作区干净（未 push）。
- Goal：`goal-461e3b8d-a7cb-4541-9618-f85f34b72334`。第 29 轮后曾按用户讨论暂停；用户已说「继续推进吧」，timeline 叶子已恢复 pending。**模型调用 update_goal resume 被拒绝（需用户侧 resume）**，若 goal 仍 paused 不影响本会话继续。
- Timeline：tree `tree-5bee7eb238eaaa3c`（5 个 pending 叶子：`capture-toolbar-canvas`、`lc-controller-native-engine`、`rec-editor-parity-rest`、`pin-advanced-remaining`、`final-closeout`）。
- 最新门禁：`cargo test` **359 passed / 2 ignored**（44 lib + 315 集成）；`npm test` **4054 passed**；`gui-*` node tests **32**；`npm run check` / `cargo fmt --check` / clippy 全 ok；`npm run build:gui` 10,312,704 bytes；main + capture-toolbar / long-capture-controller / record-editor / pin / long-capture-overlay / capture-canvas 7 条 `--demo --smoke` 全 exit 0。

## 1. 第 30 轮已完成（4 条并行支线）

合并序列（从 8b66f1a 的 worktree 分支 cherry-pick）：`880bb6a` → `32376c0` → `5829d2a` → `7dc8dfa`。

### 原生 long-capture 引擎（`880bb6a`，opt-in）
- 新 `main/services/long-capture-native-engine.js`（376 行）：注入 captureFrame → sharp decode（srgb+alpha raw）→ 选区裁剪 → analysis resize（vertical: analysisWidth=min(96,cropW)）→ matcher.js toGrayscale/findBestShift → matcher-worker 语义（extendExtent/maxPosition、sticky stripCutRect、append/prepend）→ full-res crop → sharp PNG → session.addStrip。
- domain：仅 native controller 打开且 `HIGHLIGHTER_NATIVE_LONG_ENGINE=1` 时 attach；toggle 驱动 engine.toggle；set-axis reset；adjust-selection/finish/close pause/dispose；onState 更新 controllerStatus/confidence/overlayActive（engine 活跃时忽略 WebView 报告）。long-capture.js 收到 native-engine 命令后 passive（停 stream/worker/timers）。
- tests：新 `test/long-capture-native-engine.test.js` 23（synthetic frames 全流程、sticky、horizontal、pause、domain、VM；行覆盖 96.8%）。**默认关闭**；原生预览未接；主线程计算；未在真实 Electron 抓帧。

### record editor 剩余 parity（`32376c0`）
- recovery salvage UI：payload 读 `recovery.errorCode`；Retry（Reload）/ Salvage → `record.editor-salvage` / 取消 → `record.editor-cancel-salvage`；状态 running/cancelling/cancelled/done/reused/disk-full/no-playable/unavailable/failed；成功按 reload 采纳 payload；晚到回执忽略。
- GIF/fps：`gif_edge`(1280/960/640/480)、`gif_fps`(10/15/20)、`video_fps`(Source/30/60，按 source fps)；export payload → videoFps/gifFps/gifEdge → request.gif {edge,fps} / request.video.fps；GIF 60s/1200 帧预算提示与禁用；修 gif-invalid-fps。
- record again / back：`record.editor-rerecord` / `record.editor-back`；共享 rerecordProject。
- tests：aux_record_editor 33 ktest；新 `test/record-editor-parity-rest.test.js` 9；record-editor-recovery-{light,dark}.png。**仍缺**：multi-range timeline/cuts、zoom、demo/event track、audio gain/silence、OS Alt+F4 flush。

### capture canvas 标注（`5829d2a`）
- `aux_capture_canvas.rs`：CanvasTool (Select/Rect/Ellipse/Arrow/Line/Pen/Highlight)、AnnotationKind (+Text)、CanvasAnnotation {kind,points,color,width,text}、payload annotations；CanvasGeometry source↔view。
- 渲染 rect/ellipse/arrow/line/pen/highlight/text + draft；工具条（7 工具 + undo/redo/clear + Ctrl+Z/Ctrl+Y）、undo/redo 历史；形状工具拖动以源像素建 annotation（clamp 选区，<3px 丢弃）；Select 仍走选区手势。
- actions AnnotationAdded/Undone/Redone/Cleared → `capture.canvas-action`（主进程未实现）。aux_capture_canvas 23 ktest（+9）+ capture-canvas-annotations.png。**无产品入口**；mosaic/watermark/export/OCR 仍缺。

### 原生 long-capture 贴图 + DPI 修正（`7dc8dfa`）
- createPinWindow：长截图在预算内走原生 pin：edge≤16384、≤24MP、source≤32MiB（nativeLongCaptureEligible）；payload 增 longCapture；annotate 仍 false；rotate 仍排除；新 split 动作。
- aux_pin：long_capture 顶 anchored（同 WebView scrollTop 0）、wheel 滚动 clamp、width-fit 拖动移窗/zoom 后 pan；long capture 纹理上限 8192；PinAction::Split + 右键「拆分图片」。
- **DPI 修正**：aux_pin 几何用 native_pixels_per_point（display size = pixelWidth×zoom/ppp），view-export 同步（baseWidth = pixelWidth×zoom physical）。
- tests：新 `test/pin-native-long-capture.test.js` 9；aux_pin 38 ktest；更新 export/session/recovery 期望。>预算仍 WebView；>8192 纹理略软；re-annotation/OCR 文本层仍不可用。

## 2. 第 26–29 轮摘要（详见 validation）

- 26：pin 崩溃恢复→原生；capture toolbar 状态桥；long-capture controller 桥；record editor 播放/逐帧 + WebView 交接 + 兼容门。
- 27：capture toolbar 产品入口；record editor 默认入口；long-capture controller 预览+默认接管；live pin 原生帧 opt-in。
- 28：原生 pin 标注重入；capture toolbar 颜色/宽度；record editor 草稿保存（keepRanges CAS）。
- 29：capture canvas seed（--window capture-canvas，80b2285）；record editor 动作桥（rename/reveal/cancel-export/progress，baa2255）；pin 原生视图/PDF 导出（a6cc006）。
- 默认开关：capture-toolbar 默认 on；record editor 兼容 edit 默认原生（env 0/1 强制）；long-capture controller 默认原生（env=0 回滚）；live pin 仅 `HIGHLIGHTER_NATIVE_PIN_LIVE=1`；long engine 仅 `HIGHLIGHTER_NATIVE_LONG_ENGINE=1`。

## 3. 仍未完成（Timeline pending 叶子）

| id | 内容 | 还差什么 |
|---|---|---|
| `capture-toolbar-canvas` | 截图选区/标注画布 | canvas 标注 seed 已到（标注工具 + undo）；待：产品入口/状态同步（capture.canvas-action 主进程 handler）、文字/马赛克/序号/水印/放大镜合成、导出/OCR |
| `lc-controller-native-engine` | 长截图引擎原生化 | opt-in 原生帧引擎已做（880bb6a）；待：默认开启、原生预览接回、主线程移 worker、真实 Electron 抓帧验证 |
| `rec-editor-parity-rest` | 录制编辑器剩余 parity | multi-range timeline/cuts、zoom、demo/event track、audio gain/silence、OS Alt+F4 flush（已做 salvage/GIF/fps/rerecord/back） |
| `pin-advanced-remaining` | 贴图其余高级路径 | OCR/翻译 recognition 动作、OCR 文本层（long-capture pin / export-view / annotate / live frames 已做） |
| `final-closeout` | 最终收尾 | 上面完成后再做最终全量门禁、文档与总结；**不要提前标 done** |

本轮新增 done 子任务：`capture-canvas-annotations`、`record-editor-parity-round30`、`long-capture-native-engine`、`pin-native-long-capture`、`round30-gates`。

## 4. 关键实现速查（第 30 轮新增）

- `main/services/long-capture-native-engine.js`：`LongCaptureNativeEngine`（captureFrame、toGrayscale/findBestShift、stripCutRect、cropRgba、nativeLongEngineEnabled）；domain `nativeLongEngineEnv`。
- record：`record.editor-salvage` / `record.editor-cancel-salvage` / `record.editor-rerecord` / `record.editor-back`；状态 gif_edge/gif_fps/video_fps；ExportAction 带 videoFps/gifFps/gifEdge。
- canvas：`aux_capture_canvas.rs` CanvasTool / AnnotationKind / CanvasAnnotation / `bridge_payload()`；`capture.canvas-action` 仍无主进程 handler。
- pin：`nativeLongCaptureEligible`、payload.longCapture、`PinAction::Split`、aux_pin native_pixels_per_point 几何（view-export 同步）。
- 此前：`capture.toolbar-state/action`（+color/width/styleEditable）、`long-capture.controller-state/action`、`record.editor-*`、`long-capture.overlay-*`、`pin.poll/action`、`pin.action annotate`、`record.editor-save-draft`。
- **main.js 1245 行硬上限**（`node scripts/check-architecture.js`）；最长行 160；`npm run check` 还要过 i18n 606 与 review-evidence。
- **截图**：kittest 写 `native/gui/target/screenshots/`，复制到 `docs/gui-rewrite/screenshots/`。

## 5. 环境 / 验证陷阱（务必）

- **cargo 测试目标目录**：`CARGO_TARGET_DIR=F:\workspace\Highlighter\.tmp-test\cargo-target2`，`RUST_TEST_THREADS=1`，建议 `cargo test --test <name> -- --test-threads=1`。`npm run build:gui` 走 `native/gui/target`（release），约 45–60s。
- 并行 teammate 共用一个 cargo target 会造成锁等待/LNK1104 偶发，等空闲后重试。WARP 偶发 `0xC0000005`；残留 test exe 锁住 exe 时 `Get-Process | Where-Object ProcessName -like 'aux_record_editor*' | Stop-Process -Force` 后重跑。
- **npm test 四陷阱**：清 `ELECTRON_RUN_AS_NODE`；`TMP`/`TEMP`/`HIGHLIGHTER_E2E_DATA_ROOT_BASE` = `F:\workspace\Highlighter\.tmp-test`；`NODE_OPTIONS=--require F:\workspace\Highlighter\.tmp-test\electron-no-sandbox-hook.cjs`。
- 已知 flake：`test/clipboard-coordination.test.js` 的 lease 100-round（单跑通过即 flake）；WARP kittest 崩溃。
- worktree 并行的 node_modules junction 会让 `test/selection-native-build.test.js` realpath 断言失败（主 checkout 通过），worktree 内可忽略；合并后 main.js 行数可能超 1 行，合并后立刻跑 check-architecture / fmt / clippy。
- `npm run check` 含 `check:i18n`：**不要在 JS/HTML 里新增中文**（un-migrated CJK 上限 606）；Rust 源码中文不受限。
- 可见窗口只能放副屏；本会话没开过可见窗口（只跑 `--smoke` 无头 / kittest）。
- commit 前跑：`cargo fmt`、clippy `--all-targets -- -D warnings`、相关 ktest、`npm run check`；更新 `docs/rust-gui-rewrite.md` §4.2 / §5.1 计数、`handoff-2026-12-14.md` 追加、`validation-2026-12-14.md` 新节，然后 `git add -A && git commit`。

## 6. 建议起手式（新会话）

1. `git status --short --branch; git log --oneline -5` 确认 HEAD（`7dc8dfa` 之后的文档提交）、干净。
2. 读本文件 + `docs/rust-gui-rewrite.md` §4.2/§6 + validation「第 30 轮」节。
3. `timeline_pull` tree `tree-5bee7eb238eaaa3c`，从 5 个 pending 叶子选一个。建议：`capture-toolbar-canvas` 的产品入口（capture.canvas-action handler，把 `--window capture-canvas` 接进截图流程）；或 `rec-editor-parity-rest` 的 multi-range timeline；或 `pin-advanced-remaining` 的 OCR 动作；或 `lc-controller-native-engine` 默认开启 + 原生预览。
4. 每步：改代码 → 补 ktest / node test → 截图 → 文档 → commit → 更新 `timeline_tasks` note；**不得声称全部完成**。
5. 不要参考其他 `rust/r1-*` 等分支。
