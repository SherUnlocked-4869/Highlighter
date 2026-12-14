# Highlighter Rust GUI 重写 — 新会话交接（2026-12-15 第 29 轮后，**已暂停**）

> 新会话从这里开始。更详细的历史见 `docs/gui-rewrite/handoff-2026-12-14.md`（0.1 追加日志 / 0.2 快照）、`docs/rust-gui-rewrite.md`（§4.2 窗口表 / §5.1 门禁 / §6 限制）与 `docs/gui-rewrite/validation-2026-12-14.md`（最后有「第 26–29 轮」节）。
> **暂停指示**：用户讨论 `note-cc8364f4328b1d29` 要求「第 29 轮完成后先暂停任务推进，等我让你继续时你再继续推进」。叶子已暂停、goal 已 pause；**等用户明确说继续**再 `update_goal` resume / 恢复叶子。不要自动开工。

## 0. 一眼状态

- 仓库：`F:\workspace\Highlighter`，分支 `rust/gui-main-window`，代码 HEAD `1e4c327`（其后是第 29 轮文档提交），工作区干净（未 push）。
- Goal：`goal-461e3b8d-a7cb-4541-9618-f85f34b72334`（本轮结束时按用户要求 **paused**）。
- Timeline：tree `tree-5bee7eb238eaaa3c`（5 个 pending 叶子已标 paused：`capture-toolbar-canvas`、`lc-controller-native-engine`、`rec-editor-parity-rest`、`pin-advanced-remaining`、`final-closeout`）。
- 最新门禁：`cargo test` **339 passed / 2 ignored**（44 lib + 295 集成）；`npm test` **4013 passed**；`gui-*` node tests **32**；`npm run check` / `cargo fmt --check` / clippy 全 ok；`npm run build:gui` 10,266,112 bytes；main + capture-toolbar / long-capture-controller / record-editor / pin / long-capture-overlay 的 `--demo --smoke` 全 exit 0。

## 1. 第 29 轮已完成（3 条并行支线）

合并序列（从 ee10c29 的 worktree 分支 cherry-pick）：`80b2285` → `baa2255` → `a6cc006`。

### 原生 capture canvas seed（`80b2285`）
- 新 `native/gui/src/aux_capture_canvas.rs`（728 行）+ `--window capture-canvas` 宿主分支（lib.rs 注册）。payload: displayBounds/captureBounds/selectionBounds(+selection 别名)/scaleFactor/imageBase64/imagePath。
- 渲染：截图纹理 + 选区外 rgba(0,0,0,.46) 遮罩 + accent 虚线框 + 8×8 手柄 + 尺寸徽标 + 提示；交互：外拖新建/内拖移动/手柄缩放（clamp、最小 3 DIP、cursor）；release → SelectionChanged；Escape → Close。
- 宿主：kind 表（captureBounds 定位、always-on-top、no taskbar、non-resizable）；SelectionChanged → `capture.canvas-action`（仅 bridge online；**主进程 handler 未实现**）。
- tests：tests/aux_capture_canvas.rs 14 ktest + `docs/gui-rewrite/screenshots/capture-canvas-{light,dark}.png`；smoke exit 0。**未接产品入口**；标注工具/文字/马赛克/合成/OCR/导出仍 WebView。

### record editor 动作桥（`baa2255`）
- `record.editor-rename`（bridgeEditorRename → service.renameProject）→ 原生 header 内联改名（Enter 保存、Esc 先取消、失败行）。
- `record.editor-reveal`（bridgeEditorReveal → sourcePathOf → shell.showItemInFolder）→ 「打开素材文件夹」按钮。
- `record.editor-cancel-export`（bridgeEditorCancelExport → exportService.cancel({taskId, ownerId:'bridge:native-editor'})，requestId 回退）→ Cancel 按钮（Queued/Running）；ExportStatus::Cancelling。
- 导出进度 % ← task.progress（export_progress Option<u8>）；失败 detail ← task.error.code。
- tests：aux_record_editor 28 ktest；新 `test/record-editor-actions.test.js` 8。仍缺：多段 timeline/zoom/demo/audio/GIF 选项/recovery salvage/record again/back；OS Alt+F4 不 flush。

### pin 原生视图 / PDF 导出（`a6cc006`）
- 新 `main/services/pin-native-view-export.js`：planNativePinView（viewport×display scaleFactor、pixel×zoom、clamp_pan、rotation、clip、16384/24MP 预算）+ composeNativePinView（sharp resize→rotate→extract→composite）。
- pin 域：exportPinView / exportPinToPdf 对 `_nativePin` 走 compose；新 pin actions `export-view` / `export-pdf` / `pan`；zoom 接受 panX/panY；_pinPan、_pinNativeZoom（原生 zoom 0.1–8）。
- aux_pin：右键菜单 导出当前视图 / 导出 PDF（PinAction::ExportView / ExportPdf）；缩放后拖动释放发 PanTo；ZoomTo 带 panX/panY。aux_pin 32 ktest；新 `test/pin-native-export.test.js` 11。
- 仍 WebView-only：live pin export 返回 unavailable、long-capture pin、OCR/translate 动作、OCR 文本层。

## 2. 第 26–28 轮摘要（详见 validation）

- 26：`9e63cdf` pin 崩溃恢复→原生；`fa8ea83` capture toolbar 状态桥；`7ed7dc3` long-capture controller 桥；`7261d63` record editor 播放/逐帧 + WebView 交接 + 兼容门。
- 27：`4fd91c5` capture toolbar 产品入口；`39ef964` record editor 默认入口；`fd68958` long-capture controller 预览+默认接管；`72f75f2` live pin 原生帧 opt-in；（3d7180e/3d39b7f 合并修复）。
- 28：`1375e25` 原生 pin 标注重入；`1712cc7` capture toolbar 颜色/宽度；`7ad72e0` record editor 草稿保存（keepRanges CAS）；127a97f rustfmt。
- 默认开关：capture-toolbar 默认 on；record editor 兼容 edit 默认原生（env 0/1 强制）；long-capture controller 默认原生（env=0 回滚）；live pin 仅 `HIGHLIGHTER_NATIVE_PIN_LIVE=1`。

## 3. 仍未完成（Timeline 叶子已 paused）

| id | 内容 | 还差什么 |
|---|---|---|
| `capture-toolbar-canvas` | 截图选区/标注画布 | 画布 seed 已有（80b2285），待：产品入口/状态同步、标注工具（pen/shapes/text/serial/watermark/mosaic/magnifier）、撤销重做、文字/马赛克合成、导出/OCR |
| `lc-controller-native-engine` | 长截图引擎原生化 | 帧采集/matcher/拼接仍在隐藏 WebView 引擎页；footer selection size 仍取 init payload |
| `rec-editor-parity-rest` | 录制编辑器剩余 parity | 多段 timeline/cuts、zoom、demo/event track、audio gain/silence、GIF fps/edge、recovery salvage UI、record again/back/reveal（reveal 已做）；OS Alt+F4 flush |
| `pin-advanced-remaining` | 贴图其余高级路径 | OCR/翻译 recognition 动作、长截图贴图、OCR 文本层；live pin 默认仍 WebView |
| `final-closeout` | 最终收尾 | 上面完成后再做最终全量门禁、文档与总结；**不要提前标 done** |

本轮新增 done 子任务：`capture-canvas-seed`、`record-editor-actions`、`pin-native-view-export`、`round29-gates`（若未建，以 commit 为准）。

## 4. 关键实现速查（第 29 轮新增）

- `--window capture-canvas`：`aux_capture_canvas.rs`（payload `imageBase64`/`imagePath`、`capture.canvas-action` 桥方法名，未实现）。
- record：新 `record.editor-rename` / `record.editor-reveal` / `record.editor-cancel-export` 桥 + `ExportStatus::Cancelling` / `export_progress`。
- pin：`main/services/pin-native-view-export.js`（planNativePinView / composeNativePinView）；pin actions export-view / export-pdf / pan；zoom 带 panX/panY。
- 此前：`capture.toolbar-state/action`（+color/width/styleEditable）、`long-capture.controller-state/action`、`record.editor-*`、`long-capture.overlay-*`、`pin.poll/action`、`pin.action annotate`、`record.editor-save-draft`。
- **main.js 1245 行硬上限**（`node scripts/check-architecture.js`）；最长行 160；`npm run check` 还要过 i18n 606 与 review-evidence。
- **截图**：kittest 写 `native/gui/target/screenshots/`，复制到 `docs/gui-rewrite/screenshots/`。

## 5. 环境 / 验证陷阱（务必）

- **cargo 测试目标目录**：`CARGO_TARGET_DIR=F:\workspace\Highlighter\.tmp-test\cargo-target2`，`RUST_TEST_THREADS=1`，建议 `cargo test --test <name> -- --test-threads=1`。`npm run build:gui` 走 `native/gui/target`（release），约 45–60s。
- 并行 teammate 共用一个 cargo target 会造成锁等待/LNK1104 偶发，等空闲后重试。WARP 偶发 `0xC0000005`；残留 test exe 锁住 exe 时 `Get-Process | Where-Object ProcessName -like 'aux_record_editor*' | Stop-Process -Force` 后重跑。
- **npm test 四陷阱**：清 `ELECTRON_RUN_AS_NODE`；`TMP`/`TEMP`/`HIGHLIGHTER_E2E_DATA_ROOT_BASE` = `F:\workspace\Highlighter\.tmp-test`；`NODE_OPTIONS=--require F:\workspace\Highlighter\.tmp-test\electron-no-sandbox-hook.cjs`。
- 已知 flake：`test/clipboard-coordination.test.js` 的 lease 100-round（单跑通过即 flake；第 29 轮首跑 Lease round 93，单跑 4/4 后复跑 4013 全绿）；WARP kittest 崩溃。
- worktree 并行的 node_modules junction 会让 `test/selection-native-build.test.js` realpath 断言失败（主 checkout 通过），worktree 内可忽略；合并后 main.js 行数可能超 1 行，合并后立刻跑 check-architecture / fmt / clippy。
- `npm run check` 含 `check:i18n`：**不要在 JS/HTML 里新增中文**（un-migrated CJK 上限 606）；Rust 源码中文不受限。
- 可见窗口只能放副屏；本会话没开过可见窗口（只跑 `--smoke` 无头 / kittest）。
- commit 前跑：`cargo fmt`、clippy `--all-targets -- -D warnings`、相关 ktest、`npm run check`；更新 `docs/rust-gui-rewrite.md` §4.2 / §5.1 计数、`handoff-2026-12-14.md` 追加、`validation-2026-12-14.md` 新节，然后 `git add -A && git commit`。

## 6. 等用户说继续之后的起手式

1. 用户明确说「继续」后：`update_goal` resume（goal id 同上），把 paused 的 5 个叶子改回 pending（`timeline_tasks`）。
2. `git status --short --branch; git log --oneline -5` 确认 HEAD（`1e4c327` 之后的文档提交）、干净。
3. 读本文件 + `docs/rust-gui-rewrite.md` §4.2/§6 + validation「第 29 轮」节。
4. `timeline_pull` tree `tree-5bee7eb238eaaa3c`，从 5 个 pending 叶子选一个。建议：`capture-toolbar-canvas` 的产品入口（把 `--window capture-canvas` 接到截图流程并处理 `capture.canvas-action`）、或 `lc-controller-native-engine`、或 `pin-advanced-remaining`（OCR 识别动作）。
5. 每步：改代码 → 补 ktest / node test → 截图 → 文档 → commit → 更新 `timeline_tasks` note；**不得声称全部完成**。
6. 不要参考其他 `rust/r1-*` 等分支。
