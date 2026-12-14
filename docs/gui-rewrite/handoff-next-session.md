# Highlighter Rust GUI 重写 — 新会话交接（2026-12-14 第 25 轮 / goal round 25 后）

> 新会话从这里开始。更详细的历史见 `docs/gui-rewrite/handoff-2026-12-14.md`（0.1 追加日志 / 0.2 快照）、`docs/rust-gui-rewrite.md`（§4.2 窗口表 / §5.1 门禁 / §6 限制）与 `docs/gui-rewrite/validation-2026-12-14.md`。

## 0. 一眼状态

- 仓库：`F:\workspace\Highlighter`，分支 `rust/gui-main-window`，HEAD `3ebfd52`，相对起点 `d5886f07` **ahead 33**，工作区干净（未 push）。
- Goal（保持 active，未完成）：`goal-0df2b3b1-4d61-44e3-850f-558952c7c708`。
- Timeline：tree `tree-c71a59a4f9dfa9fa`（进度 76%，4 个 pending 叶子 + `final`）。
- 最新门禁：`cargo test` **288 passed / 2 ignored**（29 targets）；`npm test` **3906 passed**；`gui-*` node tests **32**；`npm run check` / `cargo fmt --check` / clippy 全 ok。

## 1. 本轮已完成（按窗口）

### 贴图 pin
- `e740f75` 静态贴图主路径切原生 `--window pin`（pin-native-session、gui-host keyed 多实例、`pin.poll`/`pin.action`、真实 click-through、拖动/吸附/opacity）。
- `1eed58a` + `18cedcb` 原生右键菜单：复制原图 / 保存原图 / 旋转 90° / 置顶开关（`PinAction::SetAlwaysOnTop` → `pin.action always-on-top`） / 点击穿透 / 不透明度 ±10% / 关闭贴图。aux_pin 24 kittest。

### 录制控制条
- `146be3c` → `fdf9757` → `dbced27` 原生条 + 默认接管（recording/paused 时隐藏 WebView 控制窗、原生条显示、dismiss 交回）。
- `33f9a8c` 模式标签 + 系统音徽标；`b8e21ed` error / saveProgress 显示。

### 长截图选区覆盖层（产品入口已原生）
- `ec79784` → `57e8b99` → `23b8d68`：渲染器 → 宿主 + 桥（`long-capture.overlay-state` / `overlay-bounds`）→ domain 接管（失败回退 WebView）。

### 录制编辑器（本轮重点，已可 opt-in 接管）
- `3e3de5c` renderer seed → `e938fea` `--window record-editor` 宿主分支 → `0c8a9ad` 导出设置（ExportFormat/Resolution/Quality）。
- `a709653` `record.editor-export` 桥（controller.editorExportFromBridge → bridgeEditorExport → export service；默认目录，ownerId `bridge:native-editor`，返回 task/targetPath）→ `b4a2ca2` 导出状态轮询（`record.editor-export-status`、ExportStatus、300ms 轮询）。
- `bde78bf` **opt-in 原生接管**：`main.js` 注入 `canOpenNativeEditor`（`guiHost.enabled() && process.env.HIGHLIGHTER_NATIVE_RECORD_EDITOR === '1'`）/`openNativeEditor`（key=payload.project.id）/`closeNativeEditor`；record 域 `nativeEditorProjects`、`tryOpenNativeEditor`（openEditor 走 native、已开复用、onExit→releaseProjectSession）、close/shutdown、busy 判定。**默认仍 WebView editor**。
- `29277d5` `record.editor-reload` 桥（bridgeEditorReload；recoverable 先 attemptProjectRecovery）+ 标题栏「重新载入」按钮；host 用 reply payload 重建 state。
- `d72ac19` 静帧预览：`record.editor-thumbnail` 桥（ffmpeg `-ss … -frames:v 1 -vf scale=480:-2 -f image2pipe -vcodec png pipe:1` → base64）+ `RecordEditorCtx.preview: Option<&TextureHandle>` + base64/`image` 解码 + `ctx.load_texture`。
- `8a14f17` 预览跟随 trim 起点（`RecordEditorState::is_dragging()`；拖动结束且 trim_start 变了 → 以 trim_start_ms 重新取帧）。
- 测试：aux_record_editor **9 kittest**；Node：`test/record-editor-export-bridge.test.js`、`test/record-editor-native-takeover.test.js`（3）、`test/gui-commands.test.js` 新增路由测试。

### 截图选择/标注工具栏（仅 seed + 宿主分支）
- `4aecc19` `aux_capture_toolbar.rs`（12 工具按钮 + undo/redo/copy/pin/save/close；5 kittest；亮暗截图）→ `7027450` `--window capture-toolbar` 宿主分支（state parse、action → `capture.toolbar-action` 桥调用，**该桥在主进程尚未实现**）。

### 长截图 controller（仅 seed + 宿主分支）
- `574daf3` `aux_long_capture_controller.rs`（payload/state parse、状态/宽高/段数/置信度、方向、选区调整、trim DragValue、开始/暂停、贴图/保存/快存/复制并关闭；4 kittest）→ `a464c5e` `--window long-capture-controller` 宿主分支（action → `long-capture.controller-action` 桥调用，**未实现**）。

### 文档/门禁提交
- `60ddafb` `ecc8097` `1405d4a` `38d9345` `3382d07` `3ebfd52` 等：§5.1 计数、validation 各节、handoff 快照 0.2 已刷新（最新：cargo 288 / npm 3906 / gui-* 32）。

## 2. 仍未完成（Timeline pending 叶子）

| id | 内容 | 还差什么 |
|---|---|---|
| `rec-editor-default` | 录制编辑器默认入口切换 | timeline、播放/逐帧、字幕/缩放等 parity；现在 `HIGHLIGHTER_NATIVE_RECORD_EDITOR=1` 才走 native |
| `capture-toolbar-product` | 截图选择/标注工具栏 | `capture.toolbar-action` 桥、选区框 + 标注画布 + 文字/马赛克合成、domain 产品入口 |
| `lc-controller-bridge` | 长截图 controller | `long-capture.controller-action` 桥、帧采集/matcher/拼接面板、domain 接管（engine 在 WebView `long-capture/long-capture.js`） |
| `pin-advanced-rest` | 贴图高级路径 | 标注/OCR 文本层/实时窗口贴图/长截图贴图/崩溃恢复/导出视图/PDF/工作区快照（创建时仍回退 WebView） |
| `final` | 最终全量门禁、文档与总结 | 上面完成后再做；**不要提前标 done** |

已 done 的子任务（记录进度）：`rec-editor-seed-host`、`rec-editor-export`、`rec-editor-takeover`、`rec-editor-preview`、`capture-toolbar-seed`、`lc-controller-seed`、`pin-context-menu`。

## 3. 关键实现速查

- **窗口 kind 表**：`native/gui/src/auxiliary.rs` 顶部（pin / record-control / record-editor / capture-toolbar / long-capture-overlay / long-capture-controller 的大小、app id、状态字段、`new()` payload 解析）。轮询块在 update() 中（record 相关 ~line 900–1100），渲染 match 在 ~line 1450+。
- **Rust 模块**：`aux_pin.rs`、`aux_record_control.rs`、`aux_record_editor.rs`（`RecordEditorPayload/State/Action`、`ExportStatus`、`RecordEditorCtx { palette, lang, preview }`、`decode_base64`）、`aux_long_capture.rs`、`aux_long_capture_controller.rs`、`aux_capture_toolbar.rs`。
- **record 域桥函数**（`main/domains/record/index.js` 内，controller 方法名在 `createRecordingController()` 里）：`editorExportFromBridge`、`editorExportStatusFromBridge`、`editorReloadFromBridge`、`editorThumbnailFromBridge`、`editorReloadFromBridge`，以及 `tryOpenNativeEditor`/`nativeEditorProjects`。
- **gui-commands 已实现**：`record.control-state` / `record.control-action`、`record.editor-export` / `record.editor-export-status` / `record.editor-reload` / `record.editor-thumbnail`、`long-capture.overlay-state` / `long-capture.overlay-bounds`、`pin.poll` / `pin.action`。**未实现**：`capture.toolbar-action`、`long-capture.controller-action`。
- **main.js 注入**：~line 700 一组 native record-control deps + `canOpenNativeEditor`（env 门控）/`openNativeEditor`/`closeNativeEditor`。`main.js` 有 **1245 行硬上限**（`node scripts/check-architecture.js`）、最长行 160；加行必须删空行/合并行。
- **截图**：渲染测试写 `native/gui/target/screenshots/`（CARGO_MANIFEST_DIR），复制到 `docs/gui-rewrite/screenshots/`（record-editor-{light,dark}、capture-toolbar-{light,dark}、long-capture-controller-{light,dark}、pin、record-control 等）。

## 4. 环境 / 验证陷阱（务必）

- **cargo 测试目标目录**：`CARGO_TARGET_DIR=F:\workspace\Highlighter\.tmp-test\cargo-target2`，`RUST_TEST_THREADS=1`，建议 `cargo test --test <name> -- --test-threads=1`。
- WARP 偶发 `0xC0000005` 崩溃；崩掉的 test exe 进程可能残留并锁住 exe（LNK1104），`Get-Process | Where-Object ProcessName -like 'aux_record_editor*' | Stop-Process -Force` 后可重跑。默认 `native/gui/target` 之前也被锁过，别用。
- **npm test 四陷阱**：清 `ELECTRON_RUN_AS_NODE`；`TMP`/`TEMP`/`HIGHLIGHTER_E2E_DATA_ROOT_BASE` = `F:\workspace\Highlighter\.tmp-test`；`NODE_OPTIONS=--require F:\workspace\Highlighter\.tmp-test\electron-no-sandbox-hook.cjs`。
- 已知 flake：`test/clipboard-coordination.test.js` 的 lease 100-round（单跑通过即 flake）；WARP kittest 崩溃。
- `npm run check` 含 `check:i18n`：**不要在 JS/HTML 里新增中文注释**（un-migrated CJK 上限 606）；Rust 源码中文不受限。
- 可见窗口只能放副屏；本会话没开过可见窗口（只跑 `--smoke` 无头 / kittest）。
- commit 前跑：`cargo fmt`、clippy `--all-targets -- -D warnings`、相关 ktest、`npm run check`；更新 `docs/rust-gui-rewrite.md` §4.2 / §5.1 计数、`handoff-2026-12-14.md` 追加「本轮追加 N」、`validation-2026-12-14.md` 新节，然后 `git add -A && git commit`。

## 5. 建议起手式（新会话）

1. `git status --short --branch; git log --oneline -3` 确认 HEAD `3ebfd52`、干净。
2. 读本文件 + `docs/rust-gui-rewrite.md` §4.2/§6 + `docs/gui-rewrite/handoff-2026-12-14.md` 的 0.1/0.2。
3. `timeline_pull` tree `tree-c71a59a4f9dfa9fa`，从 4 个 pending 叶子中选一个（建议 `capture-toolbar-product` 或 `lc-controller-bridge`，或继续推进 `rec-editor-default`）。
4. 每步：改代码 → 补 ktest / node test → 截图 → 文档 → commit → 更新 `timeline_tasks` note；**不得声称全部完成**，goal 保持 active。
5. 不要参考其他 `rust/r1-*` 等分支。
