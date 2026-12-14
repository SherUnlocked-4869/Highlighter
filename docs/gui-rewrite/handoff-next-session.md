# Highlighter Rust GUI 重写 — 新会话交接（2026-12-14 第 28 轮后）

> 新会话从这里开始。更详细的历史见 `docs/gui-rewrite/handoff-2026-12-14.md`（0.1 追加日志 / 0.2 快照）、`docs/rust-gui-rewrite.md`（§4.2 窗口表 / §5.1 门禁 / §6 限制）与 `docs/gui-rewrite/validation-2026-12-14.md`（最后有「第 26 / 27 / 28 轮」节）。

## 0. 一眼状态

- 仓库：`F:\workspace\Highlighter`，分支 `rust/gui-main-window`，代码 HEAD `127a97f`（其后是第 28 轮文档提交），工作区干净（未 push）。
- Goal（保持 active，未完成）：`goal-461e3b8d-a7cb-4541-9618-f85f34b72334`。
- Timeline：tree `tree-5bee7eb238eaaa3c`（5 个 pending 叶子：`capture-toolbar-canvas`、`lc-controller-native-engine`、`rec-editor-parity-rest`、`pin-advanced-remaining`、`final-closeout`）。
- 最新门禁：`cargo test` **317 passed / 2 ignored**（44 lib + 273 集成）；`npm test` **3994 passed**；`gui-*` node tests **32**；`npm run check` / `cargo fmt --check` / clippy 全 ok；`npm run build:gui` 10,221,568 bytes；main + capture-toolbar / long-capture-controller / record-editor / pin / long-capture-overlay 的 `--demo --smoke` 全 exit 0。

## 1. 第 28 轮已完成（3 条并行支线 + 合并修复）

合并序列（从 4d90c82 的 worktree 分支 cherry-pick）：`1375e25` → `1712cc7` → `7ad72e0` → `127a97f`。

### 原生 pin 标注重入（`1375e25`）
- auxiliary.rs：`PinAction::StartAnnotation` → bridge `pin.action` {pinId, action:'annotate'}。
- pin 域 `handleNativePinAction` 增 case 'annotate'（in-flight 守卫；live 先 `freezeLivePin`，失败拒绝）→ `startPinReannotation(win, {})` 打开 capture editor（image 模式）；`startNativePinWindow` 的 `annotate = !longCapture && !pinEditable && !textAnnotations`。
- `sendPinImage` 对原生 pin 走 pin-session `image` 命令（imageBase64+宽高，不带 generation/sequence → 不发 frame-shown）；`updatePinWindow` 对原生 pin 先 `pushNativePinState` 再 `sendPinImage`；取消/关闭 → bringPinToFront → 原生 show。
- tests：`test/pin-native-annotate.test.js` 7；aux_pin 30 ktest。**仍 WebView-only**：OCR 文本层/识别结果发布、long capture、editable snapshot。

### capture toolbar 颜色/宽度（`1712cc7`）
- `capture.toolbar-state` 增 color(#rrggbb) / width(2|4|8) / styleEditable；`capture.toolbar-action` 增 `set-color` / `set-width`；capture 域 normalize 校验复用 `capture/annotation-style.js` 常量；capture.js → `setAnnotationColor` / `setAnnotationWidth`。
- Rust `CaptureToolbarState` 增 color/width/style_editable；toolbar 加 7 色 swatches + 3 宽度按钮（styleEditable=false 禁用）；pending 守卫 {tool,color,width}（1.5s TTL）；压缩间距保持 1260x150 一行；亮暗截图刷新。
- tests：aux_capture_toolbar 12 ktest（+4）；`test/capture-toolbar-style.test.js` 6。**仍缺**：per-tool 选项、自定义取色、水印/放大镜/遮挡/输出样式等面板（原生模式隐藏）。

### record editor 草稿保存（`7ad72e0`）
- 新桥 `record.editor-save-draft` → `editorSaveDraftFromBridge` → `bridgeEditorSaveDraft`：单段 keepRanges {id,startMs,endMs} 并入 project.edit（保留 style/zoom 等）→ `sanitizeDraftEdit` → `service.updateDraft` CAS → {ok:true,revision} 或 revision-conflict。
- payload 读 `project.edit.revision` + 第一段 keepRanges → `RecordEditorState::new` trim 初值；DraftStatus (Idle/Dirty/Saving/Saved/Conflict/Failed) + 400ms debounce + 拖完/重置标脏 + Close/Esc 先 flush + 成功采纳 revision。
- `nativeEditorEditCompatible` 接受恰好一段 keepRanges（多段仍回退 WebView）。
- tests：`test/record-editor-draft-save.test.js` 7；aux_record_editor 22 ktest（+6）。**仍缺**：OS Alt+F4 关闭不 flush；多段 timeline/zoom/demo/audio/GIF 选项/export progress/rename/recovery UI 等未变。

### 合并修复（`127a97f`）
- 合并后 `cargo fmt --check` 在 aux_pin 新 ktest 失败 → rustfmt 提交。合并后务必跑 fmt/clippy；main.js 仍 1245 行。

## 2. 第 26–27 轮摘要（详情见 validation 对应节）

- 26 轮：`9e63cdf` pin 崩溃恢复 reuseImageId→原生；`fa8ea83` capture toolbar 状态桥；`7ed7dc3` long-capture controller 桥；`7261d63` record editor 播放/逐帧 + WebView 交接 + 兼容门。
- 27 轮：`4fd91c5` capture toolbar 产品入口（默认随截图打开、隐藏 WebView #toolbar）；`39ef964` record editor 默认入口（兼容 edit）；`fd68958` long-capture controller 原生预览 + 默认接管；`72f75f2` live pin 原生帧（opt-in）；（`3d7180e`/`3d39b7f` 合并修复）。
- 默认开关：capture-toolbar 默认 on（guiHost.enabled）；record editor `nativeEditorEditCompatible` 时默认原生（env `HIGHLIGHTER_NATIVE_RECORD_EDITOR=0/1` 强 WebView/native）；long-capture controller 默认原生（`HIGHLIGHTER_NATIVE_LONG_CONTROLLER=0` 回滚）；live pin 仅 `HIGHLIGHTER_NATIVE_PIN_LIVE=1` 时原生帧。

## 3. 仍未完成（Timeline pending 叶子）

| id | 内容 | 还差什么 |
|---|---|---|
| `capture-toolbar-canvas` | 截图选区/标注画布 | 选区框、标注画布、文字/马赛克合成原生化；其余工具选项（per-tool/fill/dash/radius/alpha） |
| `lc-controller-native-engine` | 长截图引擎原生化 | 帧采集/matcher/拼接仍在隐藏 WebView 引擎页；footer selection size 仍取 init payload |
| `rec-editor-parity-rest` | 录制编辑器剩余 parity | 多段 timeline/cuts、zoom、demo/event track、audio gain/silence、GIF fps/edge、export progress/cancel、rename、recovery salvage UI、record again/back/reveal；OS Alt+F4 flush |
| `pin-advanced-remaining` | 贴图其余高级路径 | OCR/翻译 recognition 动作、长截图贴图、导出当前视图/PDF、OCR 文本层（标注重入已做） |
| `final-closeout` | 最终收尾 | 上面完成后再做最终全量门禁、文档与总结；**不要提前标 done** |

本轮新增 done 子任务：`pin-native-annotate`、`capture-toolbar-style`、`record-editor-draft-save`、`round28-gates`。

## 4. 关键实现速查（第 28 轮新增）

- 新桥：`record.editor-save-draft`；新 action：`capture.toolbar-action` 的 `set-color` / `set-width`；`pin.action annotate`。
- capture toolbar state 新字段：`color` `width` `styleEditable`；Rust `aux_capture_toolbar::{PALETTE, WIDTH_PRESETS}`；`CaptureToolbarPending`。
- record：`bridgeEditorSaveDraft`、`editorSaveDraftFromBridge`；`RecordEditorPayload` 读 edit revision/keepRanges；`DraftStatus`、`request_close`；`nativeEditorEditCompatible` 单段放行。
- pin：`handleNativePinAction('annotate')`、`startPinReannotation`、`sendPinImage` 的 native image 命令分支；aux_pin `apply_image_command`。
- 此前：`capture.toolbar-state/action`、`long-capture.controller-state/action`、`record.editor-open-webview`、`record.editor-*`、`long-capture.overlay-*`、`pin.poll/action`。
- **main.js 1245 行硬上限**（`node scripts/check-architecture.js`）；最长行 160；`npm run check` 还要过 i18n 606 与 review-evidence。
- **截图**：kittest 写 `native/gui/target/screenshots/`，复制到 `docs/gui-rewrite/screenshots/`。

## 5. 环境 / 验证陷阱（务必）

- **cargo 测试目标目录**：`CARGO_TARGET_DIR=F:\workspace\Highlighter\.tmp-test\cargo-target2`，`RUST_TEST_THREADS=1`，建议 `cargo test --test <name> -- --test-threads=1`。`npm run build:gui` 走 `native/gui/target`（release），约 45–60s。
- 并行 teammate 共用一个 cargo target 会造成锁等待/LNK1104 偶发，等空闲后重试。WARP 偶发 `0xC0000005`；残留 test exe 锁住 exe 时 `Get-Process | Where-Object ProcessName -like 'aux_record_editor*' | Stop-Process -Force` 后重跑。
- **npm test 四陷阱**：清 `ELECTRON_RUN_AS_NODE`；`TMP`/`TEMP`/`HIGHLIGHTER_E2E_DATA_ROOT_BASE` = `F:\workspace\Highlighter\.tmp-test`；`NODE_OPTIONS=--require F:\workspace\Highlighter\.tmp-test\electron-no-sandbox-hook.cjs`。
- 已知 flake：`test/clipboard-coordination.test.js` 的 lease 100-round（单跑通过即 flake）；WARP kittest 崩溃。
- **worktree 并行陷阱**：worktree 的 node_modules 若是指向主 checkout 的 junction，`test/selection-native-build.test.js` 的 realpath 断言会在 worktree 失败（主 checkout 通过）；worktree 内可忽略该失败。合并后 main.js 行数可能各分支单独看都 <=1245 但合并后超 1 行；合并后立即跑 fmt/clippy/check。
- `npm run check` 含 `check:i18n`：**不要在 JS/HTML 里新增中文**（un-migrated CJK 上限 606）；Rust 源码中文不受限。
- 可见窗口只能放副屏；本会话没开过可见窗口（只跑 `--smoke` 无头 / kittest）。
- commit 前跑：`cargo fmt`、clippy `--all-targets -- -D warnings`、相关 ktest、`npm run check`；更新 `docs/rust-gui-rewrite.md` §4.2 / §5.1 计数、`handoff-2026-12-14.md` 追加、`validation-2026-12-14.md` 新节，然后 `git add -A && git commit`。

## 6. 建议起手式（新会话）

1. `git status --short --branch; git log --oneline -5` 确认 HEAD（`127a97f` 之后的文档提交）、干净。
2. 读本文件 + `docs/rust-gui-rewrite.md` §4.2/§6 + validation 最后「第 28 轮」节。
3. `timeline_pull` tree `tree-5bee7eb238eaaa3c`，从 5 个 pending 叶子中选一个。建议：`capture-toolbar-canvas`（选区/标注画布原生化，最大缺块）；或 `pin-advanced-remaining`（OCR/翻译 recognition 动作、长截图贴图、导出视图/PDF）；或 `rec-editor-parity-rest`（多段 timeline 等）。
4. 每步：改代码 → 补 ktest / node test → 截图 → 文档 → commit → 更新 `timeline_tasks` note；**不得声称全部完成**，goal 保持 active。
5. 不要参考其他 `rust/r1-*` 等分支。
