# Highlighter 全量 Rust + GUI 重写 — 前后端后续计划

> 2026-12-15。本文是「把剩余前端（WebView UI）与 Electron/Node 后端**全部**重写为 Rust + egui」的总计划。
> 仅覆盖 UI 渲染层剩余的清单见 [`next-full-rewrite-plan.md`](next-full-rewrite-plan.md)；已交付与门禁见 [`final-summary-2026-12-15.md`](final-summary-2026-12-15.md)。

## 0. 一句话结论

UI 渲染层已基本原生（主窗 15 路由 + 大多数辅助窗），但 **Electron 仍是宿主与全部后端**。要让 Highlighter 变成真正的 Rust + GUI 应用，需要：
1. **后端迁出**：用 Rust host 取代 Electron main（`main.js` + `main/services` 137 文件 ~38.7k 行 + `main/domains` 17 文件 ~17.7k 行 + `main/ipc` 25 文件 ~2.7k 行 + preload ~1.2k 行，另有 ~38.6k 行 WebView 渲染页），
2. **前端收尾**：把仍由 WebView 渲染的界面（capture canvas 默认化、record editor demo/audio、pin 可编辑图层等）补成原生，
3. 最终**去掉 Electron/Node 运行时**：单一 Rust host + egui 窗口 + Rust services + 自带的 Windows 安装/更新。

基线：分支 `rust/gui-main-window`，HEAD `a13bb20` 之后（本轮文档提交 `2331706`），ahead 76，未 push；最终门禁 `cargo test` 401 passed / 2 ignored、`npm test` 4167 passed、build 10,397,696 bytes、7 条 `--smoke` exit 0（2026-12-15）。

## 1. 现状盘点

### 已经是 Rust 的部分（可复用）
- `native/gui`（45,373 行 Rust）：eframe/egui 0.32.3，主窗 15 路由 + 全部已迁移辅助窗（clipboard / search / recognition / document-recognition / paragraph-review / image-split / pin / record-control / record-editor / long-capture overlay + controller / capture-toolbar / capture-canvas / action …）。
- 现有 Rust/C# 辅助进程：`native/selection-host`（7,898 行，划词/选区 host）、`native/clipboard`（5,332）、`native/everything-search`（1,973）、`native/window-frames`（916）、`native/ocr`（667）、`native/capture-helper`（366）、`native/matcher-wasm`（861）、`native/shutter-sound`、`native/smart-select`（C#）、`native/focused-window`（C#）、`native/device-battery`（C#）、`vendor/selection-hook`（Node N-API 插件）。
- 本地认证桥：`main/services/gui-bridge.js` + `gui-commands.js` + `gui-host.js`（Rust 通过 HTTP + token 调 Electron 主进程）。桥是当前前后端的接缝，后端迁走后将消失。
- 数据与契约：`docs/rust-gui-rewrite.md`（§3 架构 / §4.2 窗口表 / §5.1 门禁 / §6 限制）、`docs/gui-rewrite/validation-2026-12-14.md`（逐轮证据）。

### 仍是 Electron / Node 的部分（要迁）

| 簇 | 粗量（行） | 主要文件 |
|---|---|---|
| GUI 桥/命令/宿主 | ~2.5k | `gui-bridge.js`、`gui-commands.js`（1,033）、`gui-host.js`、`ipc-security.js` |
| 数据 / 设置 / 数据根 / 备份 | ~7.9k | `settings-*.js`、`data-root*.js`、`data-root-backup.js`（1,569）、`encrypted-backup.js`（627）、`backup-migrations.js`、`appearance-migration.js` |
| 历史 / 用量 | ~6.7k | `history-service.js`（1,270）、`history-file-reader.js`、`history-ocr-indexer.js`、`usage-*.js`（`usage-query.js` 670、`usage-store.js` 633…） |
| 剪贴板 | ~0.9k + native | `clipboard-*.js`、`native/clipboard`（Rust） |
| AI / 模型 / 翻译 | ~3.7k | `ai-providers.js`、`ai-*.js`、`credential-store.js`（570）、`coding-plan-service.js`、`translation-proxy-service.js`（535）、`proxy-bridge-controller.js`、`paragraph-translation.js` |
| 捕获 / 贴图 / 长截图 | ~7.4k | `capture-*`、`pin-*`（`pin-image-store.js` 530）、`long-capture-*.js`、`native-capture.js`、`cursor-provider.js`、`live-window-pin.js` |
| 录制 | ~3.9k | `recording-service.js`（928）、`recording-export-service.js`（994）、`recording-project-service.js`（752）、`recording-salvage.js`（634）、`recording-probe.js` |
| 选择 / 钩子 / 窗口 / 托盘 / 快捷键 | ~8.7k | `selection-*.js`（`selection-hook-service.js` 540）、`selection-window-manager.js`（709）、`pointer-*`、`window-*`、`shortcut-service.js`、`tray-*.js`、`tray-only-launch.js` |
| OCR / 文档 / 段落 / 搜索 / 其他 | ~3k | `ocr-service.js`（909）、`document-recognition.js`（874）、`paragraph-review.js`、`everything-service.js`（633）、`device-battery-*.js`、`file-icon-lookup.js`、`pdf-export.js`（604）、`export-result-service.js`、`table-workbook.js`、`text-annotation-store.js` |
| Domains | ~17.7k | `main/domains/record/index.js`（4,862）、`pin/index.js`（4,445）、`capture/index.js`（2,309）、`selection/index.js`（1,237）、`long-capture/index.js`（906）、`clipboard/index.js`（863）、`search/index.js`（834）、`recognition/index.js`（684）、`data-root/index.js`（431）、`settings-effects/index.js`、`tray`、`update` |
| IPC 面 | ~2.7k（25 files） | `main/ipc/*.js`（`ipc-security.js` 461） |
| preload / 渲染页 | ~1.2k + ~38.6k | `preload*.js`（15 个）；`capture/` 10,392、`record/` 10,516、`pin/` 4,183、`long-capture/` 2,080、`config/` 1,818（WebView 回退主窗）、`search` `clipboard` `recognition` `action` `image-split` 等 |
| 入口 | ~1.2k | `main.js`（gate 数 1245 行上限） |

（以上行数为 `Measure-Object` 粗量，用于定规模；不要求逐行相等。未计 `node_modules`、测试与 Playwright e2e。）

### 前端剩余（WebView UI）
见 [`next-full-rewrite-plan.md`](next-full-rewrite-plan.md)：
- capture canvas 仍 opt-in（缺 serial/watermark/magnifier、多行 text、toolbar↔canvas 联动、poller、默认启用）
- record editor 缺 demo/event track、audio gain/silence、Electron quit flush、zoom 参数编辑
- pin 缺 annotate recognition / 可编辑 text-annotation layers/ranges / annotation scan；live pin 默认 WebView
- record control 缺 倒计时 / 音频预检 / 更多面板；action 窗若干按钮未接

## 2. 目标架构

### 2.1 进程与 crate 布局（建议）

```text
Highlighter.exe (Rust, native/highlighter-app)
 ├─ highlighter-core     领域模型 + 设置/数据根/历史/用量/剪贴板/录制库/项目 schema + SQLite + 路径 + 迁移/备份
 ├─ highlighter-platform Win32：单实例锁、托盘/菜单、全局快捷键、通知、对话框、剪贴板监听、文件图标、电源/电池、窗口枚举/DPI
 ├─ highlighter-ai       LLM providers（reqwest + SSE）、credential store、翻译/对话协议
 ├─ highlighter-capture  屏幕捕获（WGC）、长截图帧引擎（迁入）、录制（WGC + WASAPI）、导出（ffmpeg sidecar）
 ├─ highlighter-app      host：state owner、命令/事件总线、窗口管理、生命周期/更新
 └─ native/gui (eframe)  现有 45k 行 GUI：主窗 + 所有原生辅助窗（可先沿用 `--window` 子进程模式）
```

- **桥消失**：后端在 host 内后，`gui-bridge.js`/`gui-commands.js`/`gui-host.js` 先由「in-process 命令/事件总线」替代。若保留「每窗一个 GUI 进程」的现状，则用**本地命名管道/IPC**（无 HTTP，可保留 token）取代 127.0.0.1 HTTP 桥；推荐最终单进程 + eframe multi-viewport。
- **数据格式不动**：`config.json`（config 目录）、`history.json`、`history/` 图片、`usage.db`、`clipboard.sqlite3`、`recordings/<id>/project.json + source`、workspace snapshots 等保持与原版兼容；新 host 必须能直接打开老数据。
- **单一写入者**变成「Rust host 单一写入者」；GUI 仍只读 + 发命令。

### 2.2 关键技术选型（Electron/Node → Rust）

| 能力 | 现在（Electron/Node） | Rust 方案（建议） |
|---|---|---|
| 托盘/菜单/快捷键/单实例 | Electron `Tray`/`Menu`/`globalShortcut`/`requestSingleInstanceLock` | `tray-icon` + `muda` + `global-hotkey` + `windows`（单实例 mutex/窗口枚举） |
| 窗口 | BrowserWindow | 已有 eframe/egui；辅助窗沿用 `--window`（或 multi-viewport） |
| 屏幕捕获 | Electron `desktopCapturer` / 现有 capture-helper（Rust）/ NativeImage | `windows` crate 的 Windows Graphics Capture（WGC）或 GDI BitBlt；复用/合并现有 capture-helper，display 枚举 + DPI |
| 录制 | renderer `getDisplayMedia` + MediaRecorder（WebView） | WGC 帧 + WASAPI loopback/mic（`windows`/`cpal`）→ 用 ffmpeg 编码/封装（现 `ffmpeg-static` 二进制仍可外置） |
| 音频 | Web Audio / getUserMedia | WASAPI（cpal 或 windows crate）；音频预检 = 电平采样 |
| 剪贴板 | Electron clipboard + 现有 `native/clipboard`（Rust） | 已有 Rust crate；补 Windows 剪贴板监听（AddClipboardFormatListener / 轮询） |
| 划词 / 选择 hook | `vendor/selection-hook`（Node N-API）+ `native/selection-host`（Rust 已有） | 以 selection-host 为主直接内嵌；去掉 N-API |
| Everything 搜索 | child_process 调 `native/everything-search` | 复用同一 Rust 二进制（或内嵌 library） |
| OCR | `native/ocr` + JS 后处理（920 行） | OCR crate 已有；把服务层后处理迁 Rust |
| 文档识别/段落审阅 | JS 逻辑 + OCR | 迁 Rust；模型调用走 reqwest |
| SQLite | better-sqlite3 或 node 驱动 | `rusqlite`（bundled） |
| 设置/数据校验 | 手写 normalize/validation | Rust serde + 同值测试（golden fixtures） |
| AI HTTP/SSE | `openai` npm / fetch / EventSource | `reqwest`（rustls/native-tls）+ `eventsource-stream` 或手写 SSE |
| 凭据存储 | electron safeStorage / DPAPI | Windows Credential Manager / DPAPI（`windows` crate） |
| 文件对话框/打开目录 | `dialog` / `shell.openPath` | `rfd` 或 Win32 `IFileOpenDialog`；`opener`/`ShellExecuteW` |
| 通知 | Electron Notification | Windows toast（winrt-notification / windows crate） |
| 自动更新 | electron-updater | 自研 updater（下载 + 签名校验 + 运行安装器）；签名 `signtool` |
| PDF/打印 | 隐藏 `capture/print.html` + `printToPDF` | 无 Electron 后需替换：`printpdf`/`typst` 生成，或用 WebView2 控件打印（引入 Edge WebView2 runtime） |
| 文件图标 | Electron nativeImage / SHGetFileInfo | Win32 `SHGetFileInfo` |
| 设备电量 | C# helper | Win32 `GetSystemPowerStatus`/battery |
| 打包 | electron-builder NSIS/portable + `npm run build:gui` | Rust 构建产出自带；NSIS/WiX/Inno 或 cargo-wix；签名 |
| i18n | shared/locales → assets/locales.json | 已有 Rust i18n 资源（可复用） |
| 测试 | node --test（4167）、Playwright e2e、kittest | Rust 单测 + 组合；e2e 可保留少量；golden 对拍 |

## 3. 分阶段路线（后端 W0–W10）

每阶段都要：写对应 Rust 单测（移植 JS 现有断言最好）、golden fixtures、验收命令；UI 对应阶段见 §4 并行。

### W0 合同冻结 + 测试基盘（最先做，别跳过）
- 产出 ① 数据文件 JSON schema / fixtures（从一个真实数据根的**副本**提取，只读）；② 命令清单：`gui-commands.js` handlers + `main/ipc` channels → Rust command enum；③ 共享测试向量：settings normalize/validation、usage 查询、history 读、recording schema 等由 JS 生成的 golden 结果；④ `native/highlighter-core` crate 骨架 + CI 入口。
- 出口：`cargo test -p highlighter-core` 跑 golden 对拍；命令/事件表有 checklist；无任何行为变化（Electron 仍宿主）。

### W1 数据核心：设置 + 数据根 + 备份 + i18n
- 源：`settings-service/defaults/normalize/validation`、`data-root.js`、`data-root-migration*`、`data-root-backup.js`、`encrypted-backup.js`、`backup-migrations.js`、`appearance-migration.js`、`shortcut-migration.js`、`docs` 里的数据根说明。
- 要点：原子写、`config.json` 字段默认/迁移、`--data-root`/`HIGHLIGHTER_DATA_ROOT` 查找顺序、备份/恢复（zip + 加密）、data-root 切换与迁移锁（`isMigrationInProgress`）。给 Rust 一个 CLI `highlighter-core settings get/set` 供对拍。
- 出口：Rust 读写的 config.json 与 JS 完全一致（规范化后）；备份/恢复测试通过；`data-root` 迁移路径有 golden。

### W2 只读数据 + 基础服务：历史 / 用量 / 剪贴板存储 / 日志诊断
- 源：`history-service.js`、`history-file-reader.js`、`history-ocr-indexer.js`、`usage-*.js`（query/store/feature/collector…）、`clipboard-*.js` 存储、`app-logger.js`、`diagnostics-service.js`。
- `rusqlite` 只读/读写（usage、clipboard）；原子 JSON 写 history；usage 扫描 worker（`usage-scan-worker.js`）→ Rust 线程。
- 出口：同 fixture 下 query 结果一致；已有 Rust 页面能读同一目录（现在已通过 IPC 读，进一步直读）。

### W3 AI / 模型 / 翻译 / 凭据
- 源：`ai-providers.js`、`ai-protocol-adapters.js`、`ai-model-capabilities.js`、`ai-feature-router.js`、`ai-image-conversion.js`、`ai-document.js`、`credential-store.js`、`coding-plan-service.js`、`translation-proxy-service.js`、`proxy-bridge-controller.js`、`action-conversation.js`、`paragraph-translation.js`。
- `reqwest` + SSE 流式（chat / translate）、超时/重试、provider 兼容字段；凭据 → Windows Credential Manager / DPAPI 迁移（读旧 electron-store 加密值）。
- 出口：chat/translate 流式对拍；模型列表/测试/功能分配命令可用；凭据可迁移。

### W4 搜索 / OCR / 文档识别 / 段落审阅
- 源：`everything-service*.js`、`ocr-service.js`、`document-recognition.js`、`paragraph-review.js`、`export-result-service.js`。
- 复用 `native/everything-search`、`native/ocr`；导出（Excel via `table-workbook` → Rust 用 `rust_xlsxwriter` 或继续 CSV/TSV）。
- 出口：同查询同结果；OCR 输出结构与现有页面契约一致。

### W5 选区 / 剪贴板监听 / 托盘 / 全局快捷键
- 源：`selection-*.js`、`selection-window-manager.js`、`selection-hook-service.js`、`pointer-*`、`shortcut-service.js`、`tray-menu.js`、`tray-icon.js`、`tray-only-launch.js`。
- 复用 `native/selection-host`（Rust）——把 N-API `vendor/selection-hook` 的路径替换为 selection-host；托盘菜单/快捷键/Rust 事件环。
- 出口：划词、粘贴、快捷键、托盘显隐与现有行为一致（含单实例）。

### W6 捕获链路 + 贴图域 + 长截图
- 源：`main/domains/capture/index.js`、`capture-*.js`、`pin-*.js`、`long-capture-*.js`、`native-capture.js`、`cursor-provider.js`、`live-window-pin.js`、`window-frames-probe.js`。
- 屏幕捕获（WGC/GDI）→ PNG → 捕获窗口；DPI/多屏/光标；贴图域（pin-image-store、geometry、snapshot、workspace）迁 Rust；长截图引擎有 JS 参照（`long-capture-native-engine.js`）。
- 出口：静态截图、贴图、长截图端到端在 Rust host 下工作；数据与旧版兼容。

### W7 录制链路
- 源：`recording-service.js`、`recording-export-service.js`、`recording-project-service.js`、`recording-salvage.js`、`recording-probe.js`、`main/domains/record/index.js`。
- 最大难点：`getDisplayMedia` → WGC；音频混合 → WASAPI；导出（`ffmpeg` 子进程、项目/草稿/分段/zoom/audio gain）；崩溃 salvage。
- 出口：录屏→项目→编辑器→导出 mp4/gif/webm 全流程在 Rust host 下；老项目可打开。

### W8 平台外壳
- 单实例、托盘、全局快捷键、通知、自启动、对话框/打开目录、文件图标、设备电量、电源事件、窗口管理、**更新服务**（替换 electron-updater）、日志/诊断。
- 出口：所有非 UI 系统集成不依赖 Electron。

### W9 前端收尾（与 W1–W8 并行）
- 按 `next-full-rewrite-plan.md` 的 WP-1..WP-6：capture canvas 默认化、record editor demo/audio/quit flush、pin 可编辑图层、record control 剩余、action 窗按钮、long-capture worker 化。
- 最终必须「所有用户可见窗口都是 egui 窗口」。

### W10 打包 / 切换 / 删除 Electron
- 新安装包（NSIS/WiX/Inno）+ 签名 + 自动更新 + portable；从旧 Electron 安装迁移（userData 同路径）；双版本过渡：`--legacy-electron` 回滚或独立 installer。
- **删 Electron 的 exit criteria**：`main.js`、`main/services`、`main/domains`、`main/ipc`、preload、WebView 渲染页（含 config.html 回退）都不再是入口；`package.json` 去掉 electron/electron-builder/相关 npm 依赖与 scripts；不再需要 `gui-bridge/gui-commands/gui-host`；Rust host 能直接读/写所有旧数据；双屏/DPI 真机 + 打包验收通过；更新器可用。
- 出口：安装后不再有 Electron/Node 运行时；旧数据升级成功；可卸载并回滚旧版。

## 4. 依赖 / 顺序建议

```text
W0 ─ W1 ─ W2 ─┬─ W3 ── W4 ──┐
               ├─ W5 ────────┤
               └─ W6 ── W7 ──┴─ W8 ─ W10
前端 WP-1..6（可并行）──────────┘
```
- 先做 W0/W1（数据契约是一切的地基）；W3/W4/W5 可并行；W6→W7 是最大块；W8 接近尾段；W9 前端与后端并行推进；W10 最后。
- 每个阶段独立可验收、可回滚：旧 Electron 仍是默认宿主，Rust host 以 `--engine=rust`（或单独 exe）试验；验收通过再切默认。

## 5. 兼容 / 迁移 / 回滚

- **数据目录**：`%APPDATA%/Highlighter`（以现 `data-root` 代码为准）+ `--data-root` 覆盖；必须同时支持现有 `config/config.json` 等路径与旧版本。
- **迁移**：Rust 读旧格式 → 在内存规范化 → 写回；不能破坏不确定字段（保留未知键）；迁移前自动备份（已有 `data-root-backup` 机制）。
- **双跑**：过渡期不允许新旧同时写（单实例锁覆盖两版）；先 Rust host 只读验证（`--smoke`/golden），通过后切换写入。
- **回滚**：保留旧 Electron 构建；设置项/命令行开关回 Electron；新版本安装器要能卸载/回退。

## 6. 验证 / 验收

- **对拍**：用 JS 实现产出 golden（settings normalize、history/usage 查询、recording schema、export request 等），Rust 测试读同一 fixtures 断言相等。
- **测试门禁**：`cargo test --workspace`、clippy、fmt；node 测试在迁移期间保持绿；新增 Rust 测试覆盖；e2e 可用 playwright 过渡。
- **真机**：副屏可见窗口、100/125/150% DPI、多显示器、IME、注销/重启、睡眠恢复、双屏拖拽、剪贴板/选区/快捷键边界。
- **性能**：保留 `scripts/run-perf-gate.js`（`HIGHLIGHTER_PERF_STRICT=1`）或 Rust 等价；启动时间、内存、捕获延迟给出前后数（当前无基线，先测）。
- **打包/安全**：`verify:gui`、electron-builder（过渡期）→ Rust 安装器、签名、`verify:fuses`（Electron 特有，可退休）、update/rollback。
- **文档**：每阶段 §5.1 计数、validation、handoff；最终 `final-summary`。

## 7. 风险 / 开放问题

1. **规模**：`main/services` 38.7k + domains 17.7k + ipc 2.7k + 渲染页 38.6k 行 JS；这不是一个 sprint，至少是多个里程碑（见 W0–W10）。
2. **Windows 专属能力**：WGC/WASAPI/DWM/DPI/IME/Toast/更新签名。无 Windows 环境或无声卡/多屏的 CI 难以自动验证。
3. **录制** 是最大风险：`getDisplayMedia` + MediaRecorder 的编码/延迟/音画同步/长录制/崩溃 salvage 都要用 WGC+WASAPI+ffmpeg 重建。
4. **AI 提供方兼容**：请求字段、SSE 细节、代理、超时、错误语义；要对照现有实现。
5. **更新/打包/签名**：electron-updater 替换需要设计；签名证书是外部依赖。
6. **打印/PDF**：`printToPDF` 没有直接 Rust 等价（Rust PDF 库或 WebView2）；可能影响历史导出。
7. **测试债务**：4167 个 node 测试中很多是 JS 源码契约测试，不能直接迁；要决定「保留哪些」与「重写哪些」。
8. **数据兼容**：绝不能悄悄改写旧数据（先备份、可回滚）。
9. **并行**：前端剩余 WP-1（capture canvas default）与后端 W6 有耦合，顺序要协调。

## 8. 开工第一周清单

1. `git status --short --branch` 确认基线（`a13bb20` 之后，干净）；读 `final-summary-2026-12-15.md`、`docs/rust-gui-rewrite.md` §3/§6。
2. 建 `native/highlighter-core` crate（lib + CLI），加 `Cargo.toml` workspace 成员与 CI 入口。
3. 从 `shared/` + `config/__fixtures__`（如有）+ 真实数据根副本生成 golden fixtures（settings / history / usage / clipboard / recordings schema）。
4. 列 `gui-commands.js` handlers + `main/ipc` 的 channel 清单为 Markdown 表（作为 W1–W8 的 checklist）。
5. 从 W1（settings/data-root）开始：`highlighter-core::settings` 读/规范化/写 + `cargo test` 对拍；再 W2。
6. 前端剩余可并行按 `next-full-rewrite-plan.md` 的 WP-1 开始（capture canvas 默认化）。
7. 每个里程碑后跑：`cargo fmt --check` / clippy / `cargo test` → 再 `npm test`（**不要并行**）→ `npm run check` → `npm run build:gui` → 7 条 `--smoke`；更新文档/记录。

## 9. 附：现有 Rust/平台资产清单

| 目录 | 行数 | 说明 |
|---|---|---|
| `native/gui` | 45,373 | eframe/egui 主窗 + 辅助窗（本分支） |
| `native/selection-host` | 7,898 | 划词/选区 host（Rust，注意它与 Node 侧 `vendor/selection-hook` 并存） |
| `native/clipboard` | 5,332 | 剪贴板 Rust |
| `native/everything-search` | 1,973 | Everything 搜索 helper（Rust） |
| `native/matcher-wasm` | 861 | 长截图 matcher wasm |
| `native/window-frames` | 916 | 窗口框探测 |
| `native/ocr` | 667 | OCR |
| `native/capture-helper` | 366 | 捕获 helper |
| `native/smart-select`、`focused-window`、`device-battery` | C# | 待迁 Rust（可先用现有 exe） |
| `native/shutter-sound` | Rust | 快门声 |
| `vendor/selection-hook` | N-API | 待由 selection-host 取代 |

（行数均为粗量；以 `cargo test` / gate 结果为准。）
