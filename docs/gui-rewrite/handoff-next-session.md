# Highlighter Rust GUI 重写 — 新会话交接（2026-12-14 第 27 轮后）

> 新会话从这里开始。更详细的历史见 `docs/gui-rewrite/handoff-2026-12-14.md`（0.1 追加日志 / 0.2 快照）、`docs/rust-gui-rewrite.md`（§4.2 窗口表 / §5.1 门禁 / §6 限制）与 `docs/gui-rewrite/validation-2026-12-14.md`（最后有「第 26 / 27 轮」节）。

## 0. 一眼状态

- 仓库：`F:\workspace\Highlighter`，分支 `rust/gui-main-window`，代码 HEAD `3d39b7f`（其后是第 27 轮文档提交），工作区干净（未 push）。
- Goal（保持 active，未完成）：`goal-461e3b8d-a7cb-4541-9618-f85f34b72334`。
- Timeline：tree `tree-5bee7eb238eaaa3c`（5 个 pending 叶子：`capture-toolbar-canvas`、`lc-controller-native-engine`、`rec-editor-parity-rest`、`pin-advanced-remaining`、`final-closeout`）。
- 最新门禁：`cargo test` **306 passed / 2 ignored**（44 lib + 262 集成，29 targets）；`npm test` **3974 passed**；`gui-*` node tests **32**；`npm run check` / `cargo fmt --check` / clippy 全 ok；`npm run build:gui` 10,205,696 bytes；main + capture-toolbar / long-capture-controller / record-editor / pin / long-capture-overlay 的 `--demo --smoke` 全 exit 0。

## 1. 本轮已完成（第 27 轮，4 条并行支线 + 合并修复）

合并序列：`4fd91c5` → `39ef964` → `fd68958` → `3d7180e` → `72f75f2` → `3d39b7f`（都从 edeea26 的 worktree 分支 cherry-pick；`.tmp-teams/r27-*` 与 `rust/gui-r27-*` 临时分支已清理）。

### capture toolbar 产品入口（`4fd91c5`）
- capture 域新 deps `canOpenNativeCaptureToolbar` / `openNativeCaptureToolbar` / `closeNativeCaptureToolbar`。`sendCaptureInit` 前 `openNativeToolbarForCapture` 打开 `capture-toolbar`（payload = toolbar state + `placeCaptureToolbar(captureBounds, workArea)` 的 `windowBounds`：1260×150，工作区底部居中 16px clamp）。成功 → `capture:init.nativeToolbar=true`。
- 仅普通截图 editor（mode region/fullscreen；非 documentEditor/editPin/pinEditable/imageBounds）；`guiHost.enabled()` 时默认开启（无 env）。
- capture 窗口 closed → `closeNativeToolbarFor`（owner 守卫）；`capture.toolbar-action {action:'close'}` 设 `_nativeToolbarClosing` 再转发 `capture:toolbar-command`；原生异常退出 → `capture:native-toolbar` false 恢复 WebView #toolbar。
- capture.js/css：`body.native-toolbar` 隐藏 `#toolbar` 及 watermark/magnifier/redact/outputStyle/region/skipHistory 面板（`nativeToolbarActive()` 守卫）；preload `onNativeToolbarChange`。
- auxiliary.rs：capture-toolbar 的 `windowBounds` 定位/always-on-top/no taskbar/non-resizable；`quit_on_blur` 豁免；失焦重新置顶；Escape → capture.toolbar-action close。Rust `aux_capture_toolbar::window_bounds`。
- tests：`test/capture-toolbar-product-entry.test.js` 13 passed；aux_capture_toolbar 8 ktest。**仍未原生**：颜色/宽度/各工具选项/水印/放大镜/遮挡/输出样式面板（原生模式隐藏，WebView-only 功能不可用）、选区框、标注画布、文字/马赛克合成。

### record editor 默认入口切换（`39ef964`）
- `main.js` 的 `canOpenNativeEditor` 不再要求 env（`guiHost.enabled()` 即可）。
- `main/domains/record/index.js` 新增 `nativeRecordEditorPreference(env)` 三态：unset→auto；`HIGHLIGHTER_NATIVE_RECORD_EDITOR=0` → 强制 WebView；`=1` → 强制 native（绕过兼容门）。auto 时由 `nativeEditorEditCompatible(edit)` 门控（多段/zoom/demo/音频增益/非默认 format-gif-style → 回退 WebView）。`nativeEditorEnv` 注入缝。
- aux_record_editor 提示语「多段剪切、缩放、演示样式、音频增益等高级编辑：请点『在网页编辑器中打开』」+ OpenWebView 按钮 Default 样式。
- tests：`test/record-editor-default-eligibility.test.js` 7；aux_record_editor 16 ktest。**仍缺**：draft 自动保存/CAS、多段 timeline/cuts、zoom、demo/events、audio gain/silence、GIF fps/edge、export progress/cancel、rename、recovery salvage UI、record again/back/reveal。

### long-capture controller 原生预览 + 默认接管（`fd68958`）
- `long-capture.js` reportState 带 `preview {base64,width,height}`（现有 preview canvas 裁剪缩略图，边 ≤360，400ms 节流，≤320KiB）；main `normalizeControllerPreview`（边 ≤1024，≤512KiB）→ `controllerSnapshot` 带 `previewBase64/previewWidth/previewHeight`；Rust `preview_base64` 状态 + `sync_long_controller_preview`（base64 变了才解码）→ 纹理 contain-fit（`preview_target_rect`）。
- 默认接管：`main.js` gate = `guiHost.enabled() && nativeLongControllerTakeoverEnabled()`（unset/1/true→on，0/false/no/off→off）。`quit_on_blur` 合并条件豁免 `long-capture-controller` 与 `capture-toolbar`。
- finish 相关：无内容拒绝（no-content）、finish 前停采集/取消选区编辑；controller hide + onExit 关会话等原有路径不变（失败回退 WebView）。
- tests：`test/long-capture-controller-preview.test.js` 8；bridge 11；aux_long_capture_controller 7 ktest。**仍未原生**：帧采集/matcher/拼接（隐藏 WebView 引擎页），footer selection size 仍取 init payload。

### 实时窗口贴图原生帧（`72f75f2`，opt-in）
- `HIGHLIGHTER_NATIVE_PIN_LIVE=1` 且 guiHost.enabled 才启用：pin 域 `sendLiveMessage` 把 `pin:live-frame` PNG 作为 `image` pin-session 命令（base64+width/height+generation/sequence）；native ready → `live.start`；`frame-shown` → `live.command shown`；show/hide → `live.suspend`；`pin-native-session` enqueue `image` 丢弃过期排队帧。
- `aux_pin::replace_image` 保留 zoom/rotation/opacity/AOT/click-through；auxiliary.rs `image` 命令 → `pin.action frame-shown` + `images.forget_bytes` 淘汰旧纹理；`images.rs ImageCache::forget_bytes`。
- tests：`test/pin-native-live.test.js` 7；aux_pin +5 ktest；images 1 unit。**默认仍 WebView**；仅 5fps frames 路径；DWM fluid、暂停/恢复/rate/控制菜单未迁移；freezeLivePin/updatePinWindow 未接。

### 合并修复（`3d7180e`、`3d39b7f`）
- 合并后两个 source-contract 断言要接受合并后的 `quit_on_blur` 多 kind 条件（`3d7180e`）。
- 合并后 `main.js` 变成 1246 行（> 1245 ceiling）→ `3d39b7f` 合并一行注释修回 1245（check-architecture ok，longest 158/160）。合并多份 main.js 改动后必须跑 `node scripts/check-architecture.js`。

## 2. 仍未完成（Timeline pending 叶子）

| id | 内容 | 还差什么 |
|---|---|---|
| `capture-toolbar-canvas` | 截图选区/标注画布 | 选区框、标注画布、文字/马赛克合成原生化；原生 toolbar 模式下的颜色/宽度/水印/放大镜/遮挡面板 |
| `lc-controller-native-engine` | 长截图引擎原生化 | 帧采集/matcher/拼接仍在隐藏 WebView 引擎页；footer selection size 仍取 init payload |
| `rec-editor-parity-rest` | 录制编辑器剩余 parity | 多段 timeline/cuts、zoom、demo/event track、audio gain/silence、GIF fps/edge、export progress/cancel、draft autosave/CAS、rename、recovery salvage UI、record again/back/reveal |
| `pin-advanced-remaining` | 贴图其余高级路径 | 标注/可编辑快照、OCR/翻译 recognition 动作、长截图贴图、导出当前视图/PDF、OCR 文本层；live pin 默认仍是 WebView |
| `final-closeout` | 最终收尾 | 上面完成后再做最终全量门禁、文档与总结；**不要提前标 done** |

本轮已 done 的子任务：`capture-toolbar-product-entry`、`rec-editor-default-switch`、`lc-controller-product-entry`、`pin-native-live`、`round27-gates`（此前：桥状态/预览/播放/handoff/pin recovery）。

## 3. 关键实现速查

- **gui-commands 新命令**：`capture.toolbar-state` / `capture.toolbar-action`、`long-capture.controller-state` / `long-capture.controller-action`、`record.editor-open-webview`；此前 `record.control-*`、`record.editor-*`、`long-capture.overlay-*`、`pin.poll/action`。
- **新通道**：`capture:toolbar-state`、`capture:toolbar-command`、`capture:native-toolbar`、`long-capture:state`、`long-capture:controller-command`；pin 侧 `image` / `frame-shown` pin-session 协议。
- **capture 域**：`toolbarSnapshot` / `applyToolbarAction` / `openNativeToolbarForCapture` / `placeCaptureToolbar`；`capture:init.nativeToolbar`；`_nativeCaptureToolbar` / `_nativeToolbarClosing`。
- **long-capture 域**：`controllerSnapshot` / `controllerAction` / `normalizeControllerPreview` / `nativeLongControllerTakeoverEnabled`；`controllerPreview` 状态。
- **record 域**：`nativeRecordEditorPreference`、`nativeEditorEditCompatible`、`bridgeEditorOpenWebView`、`tryOpenNativeEditor`。
- **pin**：`canOpenNativeLivePin`、`sendLiveMessage`、`getLivePinSession`、`_nativePin`、`allowNative` 排除 `_nativePin`；`aux_pin.rs` `replace_image` / `apply_image_command` / `PinImageAck`。
- **main.js 1245 行硬上限**（`node scripts/check-architecture.js`）；最长行 160；`npm run check` 还要过 i18n 606 与 review-evidence。
- **截图**：kittest 写 `native/gui/target/screenshots/`，复制到 `docs/gui-rewrite/screenshots/`。

## 4. 环境 / 验证陷阱（务必）

- **cargo 测试目标目录**：`CARGO_TARGET_DIR=F:\workspace\Highlighter\.tmp-test\cargo-target2`，`RUST_TEST_THREADS=1`，建议 `cargo test --test <name> -- --test-threads=1`。`npm run build:gui` 走 `native/gui/target`（release），约 45–60s。
- 并行 teammate 共用一个 cargo target 会造成锁等待/LNK1104 偶发，等空闲后重试。WARP 偶发 `0xC0000005`；残留 test exe 锁住 exe 时 `Get-Process | Where-Object ProcessName -like 'aux_record_editor*' | Stop-Process -Force` 后重跑。
- **npm test 四陷阱**：清 `ELECTRON_RUN_AS_NODE`；`TMP`/`TEMP`/`HIGHLIGHTER_E2E_DATA_ROOT_BASE` = `F:\workspace\Highlighter\.tmp-test`；`NODE_OPTIONS=--require F:\workspace\Highlighter\.tmp-test\electron-no-sandbox-hook.cjs`。
- 已知 flake：`test/clipboard-coordination.test.js` 的 lease 100-round（单跑通过即 flake）；WARP kittest 崩溃。
- **worktree 并行陷阱**：worktree 的 node_modules 若是指向主 checkout 的 junction，`test/selection-native-build.test.js` 的 realpath 断言会在 worktree 失败（主 checkout 通过）；worktree 内可忽略该失败。合并后 main.js 行数可能各分支单独看都 <=1245 但合并后超 1 行。
- `npm run check` 含 `check:i18n`：**不要在 JS/HTML 里新增中文**（un-migrated CJK 上限 606）；Rust 源码中文不受限。
- 可见窗口只能放副屏；本会话没开过可见窗口（只跑 `--smoke` 无头 / kittest）。
- commit 前跑：`cargo fmt`、clippy `--all-targets -- -D warnings`、相关 ktest、`npm run check`；更新 `docs/rust-gui-rewrite.md` §4.2 / §5.1 计数、`handoff-2026-12-14.md` 追加、`validation-2026-12-14.md` 新节，然后 `git add -A && git commit`。

## 5. 建议起手式（新会话）

1. `git status --short --branch; git log --oneline -5` 确认 HEAD（`3d39b7f` 之后的文档提交）、干净。
2. 读本文件 + `docs/rust-gui-rewrite.md` §4.2/§6 + validation 最后「第 27 轮」节。
3. `timeline_pull` tree `tree-5bee7eb238eaaa3c`，从 5 个 pending 叶子中选一个。建议：`capture-toolbar-canvas`（选区/标注画布原生化，最大缺块）或 `pin-advanced-remaining`（OCR/翻译 recognition 动作、标注重入、长截图贴图、导出视图/PDF）。
4. 每步：改代码 → 补 ktest / node test → 截图 → 文档 → commit → 更新 `timeline_tasks` note；**不得声称全部完成**，goal 保持 active。
5. 不要参考其他 `rust/r1-*` 等分支。
