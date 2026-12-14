# Highlighter Rust GUI 重写 — 新会话交接（2026-12-14 第 26 轮后）

> 新会话从这里开始。更详细的历史见 `docs/gui-rewrite/handoff-2026-12-14.md`（0.1 追加日志 / 0.2 快照）、`docs/rust-gui-rewrite.md`（§4.2 窗口表 / §5.1 门禁 / §6 限制）与 `docs/gui-rewrite/validation-2026-12-14.md`（最后有「第 26 轮」节）。

## 0. 一眼状态

- 仓库：`F:\workspace\Highlighter`，分支 `rust/gui-main-window`，代码 HEAD `7261d63`（其后是第 26 轮文档提交），工作区干净（未 push）。
- Goal（保持 active，未完成）：`goal-461e3b8d-a7cb-4541-9618-f85f34b72334`。
- Timeline：tree `tree-5bee7eb238eaaa3c`（4 个 pending 叶子 + `final`；本轮四条支线并行完成 4 个增量并已合并）。
- 最新门禁：`cargo test` **296 passed / 2 ignored**（29 targets）；`npm test` **3939 passed**；`gui-*` node tests **32**；`npm run check` / `cargo fmt --check` / clippy 全 ok；`npm run build:gui` 10,193,408 bytes；main + capture-toolbar / long-capture-controller / record-editor / pin / long-capture-overlay 的 `--demo --smoke` 全 exit 0。

## 1. 本轮已完成（4 条并行支线，cherry-pick 合并）

合并顺序：`9e63cdf` → `fa8ea83` → `7ed7dc3` → `7261d63`（都从 `a7ceb85` 的 worktree 分支出发；`.tmp-teams/*` 与 `rust/gui-r26-*` 分支为临时物，已合并后删除）。

### pin 崩溃恢复走原生（`9e63cdf`）
- `main/domains/pin/index.js`：`createPinWindow` 原生资格去掉 `reuseImageId` 排除（崩溃恢复的重建窗口是纯位图）；`recoverPin` 在 `applyRecoveredPlacement` 后 `pushNativePinState`（rotation/zoom/opacity/always-on-top/click-through/bounds 进 native 命令队列）；按 digest 解析到 OCR 文本层的贴图仍回退 WebView（`hasTextLayer`）。
- 新 `test/pin-native-recovery.test.js`（8 passed）。

### capture toolbar 状态桥（`fa8ea83`）
- `gui-commands`：`capture.toolbar-state` / `capture.toolbar-action`；`main/ipc/index.js` 注入 `getCaptureDomain`。
- capture 域：`toolbarSnapshot()` / `applyToolbarAction()` / controller `toolbarState`（`capture:toolbar-state` 监听 + `ipc-security` allowlist）；preload `reportToolbarState` / `onToolbarCommand`；`capture/capture.js` 在 render/setTool 去重上报，并处理 `select-tool/undo/redo/copy/pin/save/close`（复用 `setTool`/`undoAnnotations`/`redoAnnotations`/`performAction`/`closeCaptureWindow`）。
- `auxiliary.rs`：capture-toolbar 每 160ms 轮询 → `CaptureToolbarState::adopt_polled`（1.5s pending-tool TTL）；state 为 null 时关窗。Rust `aux_capture_toolbar` 7 kittest。
- 新 `test/capture-toolbar-bridge.test.js`（9 passed）。**仍未接产品入口**：原生工具栏窗口还不会随截图自动打开（未定位/未置顶），也未隐藏 WebView `#toolbar`；选区框/标注画布/文字/马赛克合成仍在 WebView。

### 长截图 controller 桥（`7ed7dc3`）
- `gui-commands`：`long-capture.controller-state` / `long-capture.controller-action`；long-capture 域 `controllerSnapshot()` / `controllerAction()`（toggle/set-axis/adjust-selection/trim/pin/save/fast-save/copy/close）。
- 通道：`long-capture:state`（renderer→main，status/confidence）、`long-capture:controller-command`（main→renderer：toggle/set-axis/set-capturing/sync-selection/sync-total）；`preload-long-capture.js` 增 `reportState` / `onControllerCommand`；`long-capture:state` 进 ipc-security。
- `auxiliary.rs`：每 200ms 轮询 adopt（`should_adopt_polled`：pointer/keyboard 活动或 400ms grace 内不覆盖本地值）；`aux_long_capture_controller` 5 kittest。
- **opt-in 接管**：`HIGHLIGHTER_NATIVE_LONG_CONTROLLER=1` 且 guiHost enabled 时隐藏 WebView 控制窗 → 原生 controller（WebView 仍加载作采集引擎，失败回退）；main.js 仍 1245 行。默认仍 WebView。
- 新 `test/long-capture-controller-bridge.test.js`（11 passed）。仍缺：默认产品入口、原生预览画布；帧采集/matcher/拼接仍在 `long-capture/long-capture.js`。

### 录制编辑器播放/逐帧 + WebView 交接（`7261d63`）
- `aux_record_editor.rs`：`cursor_ms` 播放头（独立 trim_start）、逐帧（±round(1000/fps)，30fps 回退）、播放/暂停（egui 时钟，trim_end 停；预览跟随 cursor，播放 100ms 节流；拖动 trim 时停刷，拖完 cursor=trim_start）。
- 新 `RecordEditorAction::OpenWebView` + `record.editor-open-webview` 桥（`bridgeEditorOpenWebView`：先删 native lease/关 native 窗，再开 WebView editor）；`nativeEditorEditCompatible` 门（有非默认 keepRanges/zoomSegments/audioGainSegments/format/gif/style 的项目即使 opt-in 也回退 WebView）。
- `aux_record_editor` 15 kittest；新 `test/record-editor-webview-handoff.test.js`（5 passed）；`docs/gui-rewrite/screenshots/record-editor-{light,dark}.png` 已刷新。**默认仍 opt-in**（`HIGHLIGHTER_NATIVE_RECORD_EDITOR=1`）。

## 2. 仍未完成（Timeline pending 叶子）

| id | 内容 | 还差什么 |
|---|---|---|
| `capture-toolbar-product` | 截图选择/标注工具栏 | 产品入口（原生 toolbar 随截图打开、定位/置顶、隐藏 WebView `#toolbar`，失败回退）；选区框 + 标注画布 + 文字/马赛克合成 |
| `lc-controller-bridge` | 长截图 controller | 默认产品入口（现在仅 env opt-in）；原生预览画布；帧采集/matcher/拼接原生化（现仍在 WebView） |
| `rec-editor-default` | 录制编辑器默认入口 | 仍 opt-in。还缺：多段 timeline/剪切/撤销重做、zoom、demo 样式/事件涟漪、音频增益/静音去除、fps/GIF 选项、进度/取消、草稿自动保存/CAS、recovery salvage/retry、record again/back/reveal 等；可用 `nativeEditorEditCompatible` 做资格门 |
| `pin-advanced-rest` | 贴图高级路径 | 标注/可编辑快照、OCR/翻译 recognition 动作、实时窗口贴图、长截图贴图、导出当前视图/PDF、OCR 文本层（本轮已做崩溃恢复 reuseImageId → 原生） |
| `final` | 最终全量门禁、文档与总结 | 上面完成后再做；**不要提前标 done** |

本轮已完成并已记录：`capture-toolbar-bridge-state`、`long-capture-controller-bridge-state`、`record-editor-playback`、`record-editor-webview-handoff`、`pin-native-recovery`。

## 3. 关键实现速查

- **gui-commands 新命令**：`capture.toolbar-state` / `capture.toolbar-action`、`long-capture.controller-state` / `long-capture.controller-action`、`record.editor-open-webview`；此前已有的 `record.control-*`、`record.editor-*`、`long-capture.overlay-*`、`pin.poll/action`。
- **新通道**：`capture:toolbar-state`（renderer→main）、`capture:toolbar-command`（main→renderer）、`long-capture:state`（renderer→main）、`long-capture:controller-command`（main→renderer）。
- **Rust 轮询/采纳**：`auxiliary.rs` 的 capture-toolbar ~line 911、long-capture-controller（搜 `controller-state`）；`aux_capture_toolbar::CaptureToolbarState::adopt_polled`；`aux_long_capture_controller::should_adopt_polled` / `adopt`。
- **record editor**：`aux_record_editor.rs` 的 `cursor_ms/playing/play_clock_s/webview_error` 与 `preview_time_ms` / `step_frame` / `toggle_playback` / `advance_playback`；宿主 thumbnail 循环按 `preview_time_ms` 请求。
- **pin eligibility**：`createPinWindow` 的 `useNativePin`（`!options.disableNative && !options.editableSnapshot && !meta?.longCapture && !hasTextLayer && nativePinAvailable() && startNativePinWindow(...)`）；恢复入口 `recoverPin`。
- **main.js 1245 行硬上限**（`node scripts/check-architecture.js`）；最长行 160。
- **截图**：kittest 写 `native/gui/target/screenshots/`，复制到 `docs/gui-rewrite/screenshots/`。

## 4. 环境 / 验证陷阱（务必）

- **cargo 测试目标目录**：`CARGO_TARGET_DIR=F:\workspace\Highlighter\.tmp-test\cargo-target2`，`RUST_TEST_THREADS=1`，建议 `cargo test --test <name> -- --test-threads=1`。`npm run build:gui` 走 `native/gui/target`（release），约 50s。
- WARP 偶发 `0xC0000005` 崩溃；崩掉的 test exe 进程可能残留并锁住 exe（LNK1104），`Get-Process | Where-Object ProcessName -like 'aux_record_editor*' | Stop-Process -Force` 后可重跑。
- **npm test 四陷阱**：清 `ELECTRON_RUN_AS_NODE`；`TMP`/`TEMP`/`HIGHLIGHTER_E2E_DATA_ROOT_BASE` = `F:\workspace\Highlighter\.tmp-test`；`NODE_OPTIONS=--require F:\workspace\Highlighter\.tmp-test\electron-no-sandbox-hook.cjs`。
- 已知 flake：`test/clipboard-coordination.test.js` 的 lease 100-round（单跑通过即 flake；本轮首跑 Lease round 1 失败，单跑 4/4 ×2 后全量复跑 3939 全绿）；WARP kittest 崩溃。
- `npm run check` 含 `check:i18n`：**不要在 JS/HTML 里新增中文**（un-migrated CJK 上限 606）；Rust 源码中文不受限。
- 可见窗口只能放副屏；本会话没开过可见窗口（只跑 `--smoke` 无头 / kittest）。
- commit 前跑：`cargo fmt`、clippy `--all-targets -- -D warnings`、相关 ktest、`npm run check`；更新 `docs/rust-gui-rewrite.md` §4.2 / §5.1 计数、`handoff-2026-12-14.md` 追加、`validation-2026-12-14.md` 新节，然后 `git add -A && git commit`。

## 5. 建议起手式（新会话）

1. `git status --short --branch; git log --oneline -5` 确认 HEAD（`7261d63` 之后的文档提交）、干净。
2. 读本文件 + `docs/rust-gui-rewrite.md` §4.2/§6 + validation 最后「第 26 轮」节。
3. `timeline_pull` tree `tree-5bee7eb238eaaa3c`，从 4 个 pending 叶子中选一个：建议先做 `capture-toolbar-product` 的产品入口（桥已就绪：把原生 toolbar 随 capture window 打开、定位/置顶、隐藏 `#toolbar`、失败回退），或 `lc-controller-bridge` 的默认接管/原生预览。
4. 每步：改代码 → 补 ktest / node test → 截图 → 文档 → commit → 更新 `timeline_tasks` note；**不得声称全部完成**，goal 保持 active。
5. 不要参考其他 `rust/r1-*` 等分支。
