# Highlighter 主窗 Rust + egui 迁移

本文档记录把 Electron 主设置窗口（`config/config.html`）迁移到 Rust + eframe/egui 原生 GUI 的目标、架构、逐页状态与验收方式。工作分支为 `rust/gui-main-window`，crate 位于 `native/gui`。

> 当前状态（2026-12-14）：主窗口 15 个路由全部由原生 egui 渲染；设置、历史、用量、剪贴板、模型、更新、数据目录等写操作经本地认证桥回到 Electron 主进程（唯一写入者）；打包版默认由 Rust 主窗接管入口，可用设置/环境变量回滚。剪贴板面板、本地搜索、识别结果的表格/二维码窗口、文档识别窗口、图片拆分编辑器、段落审阅、划词 AI 结果窗口已迁为原生；贴图窗口的静态贴图主路径已改由原生 `--window pin` 渲染（Pin 域仍在主进程；标注/OCR 文本层/实时窗口贴图/长截图贴图仍回退 WebView）；录制工作台与编辑器、长截图覆盖层、截图标注工具栏仍由 WebView 渲染，属于本分支剩余工作。PDF/打印导出已由原生页面触发，复用主进程 `printToPDF` 的不可见辅助页，不存在用户可见的打印 WebView 窗口。

> 新会话交接：`docs/gui-rewrite/handoff-2026-12-14.md`（含分支/提交、验证基线、剩余 5 项的文件地图与建议路径）。

## 1. 目标与边界

- **渲染层替换**：主设置窗口与已迁移的辅助窗口用 eframe/egui 0.32.3 绘制，不加载 WebView。
- **布局守恒**：224px 侧栏、76px 品牌区、48px 标题栏、34px 状态栏、980px 内容列、24px padding、40px 导航行、48px 表单行、1120×760 默认 / 880×620 最小窗口不得改动。
- **视觉参考 Arke**：只借用暖纸面、橙色强调、圆角卡片和柔和阴影；Arke 不是布局规范。
- **单一写入者**：Electron 主进程继续拥有 `config.json`、`history.json`、`usage.db`、`clipboard.sqlite3`、录制数据库与数据根迁移；原生侧只通过桥发起命令，不直接写用户数据。
- **可回滚**：原生入口是打包默认值，但保留环境变量与设置开关；任何一步失败都能回到 WebView 主窗。

## 2. 布局守恒表

| 项目 | 数值 | WebView 来源 | 原生实现 |
| --- | --- | --- | --- |
| 侧栏宽度 | 224px | `config/config.css:36` | `SIDEBAR_WIDTH`；`shell.rs` `SidePanel::exact_width(224)` |
| 品牌区高度 | 76px | `config/config.css:37` | `BRAND_HEIGHT` |
| 标题栏高度 | 48px | `config/config.css:50` | `TITLEBAR_HEIGHT` |
| 状态栏高度 | 34px | `config/config.css:63` | `STATUS_RAIL_HEIGHT`；仅首页/功能设置/模型显示 |
| 内容列最大宽度 | 980px | `config/config.css:57` | `CONTENT_MAX_WIDTH` |
| 内容 padding | 24px | `config/config.css:56` | `CONTENT_PADDING` |
| 导航行高 | 40px | `config/config.css:13` | `NAV_ROW_HEIGHT` |
| 表单行高 | 48px | `config/config.css:13` | `FORM_ROW_HEIGHT`（带说明 58px） |
| 操作控件最小高 | 30px | `config/config.css:13` | `ACTION_MIN_HEIGHT` |
| 默认窗口 | 1120×760 | `main.js:874-875` | `DEFAULT_WINDOW_*` / `cli::Options::window_size` |
| 最小窗口 | 880×620 | `main.js:876-877` | `with_min_inner_size` |
| 卡片圆角基准 | 13px | `shared/tokens.css:93` | `Settings::radius()`，范围 6–16 |

导航顺序与分组以 `config/config.html` 为准，`src/ui/route.rs` 的 `NAV_GROUPS` 与之对应；关于固定在侧栏底部。状态栏显示集合与 `config/routes/shared.js` 的 `showOn` 一致。

## 3. 架构

### 3.1 进程与生命周期

```text
Highlighter.exe (Electron)
├─ 主进程：唯一写入者、托盘、采集/录制/OCR/Everything/剪贴板 sidecar
├─ 本地桥：127.0.0.1:<ephemeral> + 32-byte token + gui-bridge.json
├─ 主窗：HighlighterGui.exe（Rust/egui，隐藏到托盘，可被桥唤醒）
└─ 辅助窗：HighlighterGui.exe --window clipboard|search|...（每个窗口一个进程）
```

- `main.js` 的 `createMainWindow(route)` 在原生入口启用时调用 `guiHost.open(route)`，不再创建 WebView 主窗；返回值保持 `BrowserWindow|null` 兼容旧调用点。
- `guiHost` 负责启动、复用、唤醒、隐藏与退出 Rust 进程；退出时先广播 `window.quit`，再 `kill` 兜底，并清理辅助窗进程。
- Rust 侧 `--hide-on-close` 让关闭按钮隐藏到托盘；`window.open`/`window.focus`/`window.hide`/`window.quit` 由桥事件驱动。
- `--parent-pid` 监视 Electron 进程；父进程消失时原生窗口退出，避免孤儿进程。

### 3.2 本地桥协议

`main/services/gui-bridge.js`：

- HTTP 仅绑定 `127.0.0.1`，端口 0（临时端口）；
- `Authorization: Bearer <token>`，token 每次进程启动随机生成，常量时间比较；
- 请求体上限 2 MiB，方法表显式，未知方法返回 `BRIDGE_UNKNOWN_METHOD`；
- 响应：`{"ok":true,"result":...}` 或 `{"ok":false,"error":{"code","message"}}`；
- `GET /events?after=N` 返回主进程推送（窗口打开/聚焦/隐藏/退出、后续数据事件）；
- locator `gui-bridge.json` 写入 Electron userData，并在启动 Rust 时用 `--bridge <path>` 显式传入；Rust 也支持 `HIGHLIGHTER_GUI_BRIDGE` 与 `%APPDATA%` 默认发现；
- 无桥/桥不可达时 Rust 进入只读模式：页面可看、可本地预览主题，但写操作返回错误提示，绝不落盘。

命令路由在 `main/services/gui-commands.js`，覆盖：

| 域 | 命令 |
| --- | --- |
| 设置/模型/AI | `settings.get/update/reset`、`models.test`、`ai.complete`、`ai.translate` |
| 历史 | `history.list/sources/stats/delete/delete-many/clear/cleanup/export/export-pdf/copy/copy-path/reveal/open-folder/tags/ocr-state/index-ocr` |
| 用量 | `usage.status/refresh/clear/export/import` |
| 剪贴板 | `status/list/detail/thumbnail/copy/paste/set-pinned/delete/set-paused/clear/copy-text/open-panel/close` |
| 应用/数据 | `app.info/open-external/open-data-directory/open-save-directory/open-log-directory/choose-directory/execute-function`、`data-root.get/open/change/backup-*` |
| 更新/设备/搜索/OCR/录制 | `update.*`、`device-battery.snapshot/refresh`、`search.status/query/open-path/reveal-path/copy-path`、`ocr.status`、`record.workbench-*`、`record.project-list/open/rename/delete/reveal/salvage` |
| 刷新 | `workspace.revision`（config/history/usage/clipboard 的 size+mtime 签名） |

Rust 客户端 `src/bridge.rs` 用 `std::net::TcpStream` 手写 HTTP/1.1，不引入 HTTP 依赖；请求在线程池外按需起线程，结果通过 `take(id)` 取回；后台 1.5s 轮询 `/events` 与 `workspace.revision`，并用 `Context::request_repaint` 唤醒隐藏窗口。数据变化时 `AppState::reload_workspace` 重读文件，因此在截图/删除/设置修改后无需重启。

### 3.3 页面契约

`shell.rs` 为每帧构造 `PageCtx`：`palette/lang/theme_mode/radius/icons/images/bridge/actions`。页面把副作用追加到 `actions`，绘制结束后统一执行：

| `AppAction` | 行为 |
| --- | --- |
| `Toast` | 底部提示 |
| `Navigate` | 切页并清空侧栏搜索 |
| `Preview` | 全屏图片预览 |
| `SetThemeMode/SetLanguage/SetRadius/SetAccent` | 即时应用并去抖保存到 `config.json` |
| `SaveSettings(Value)` | 合并进 250ms 去抖的 `settings.update`，由桥写回 |

`AppState` 持有 `Workspace`（只读数据）、`Bridge`、主题/语言/窗口状态与 15 个页面的 `*State`。设置写入失败会 toast 错误，页面草稿保留；成功由 revision 轮询触发数据重载。

### 3.4 数据层与只读边界

`src/data/mod.rs` 读取：

```text
config/config.json          -> Settings
config/history.json         -> Vec<HistoryEntry>
usage/usage.db              -> UsageSummary（SQLite 只读）
clipboard/clipboard.sqlite3 -> Vec<ClipboardEntry> + ClipboardStats
```

数据根发现顺序：`--data-root` → `HIGHLIGHTER_DATA_ROOT` → `%APPDATA%` locator → 已有 `config/config.json` 的目录 → 默认设置 + 演示数据。SQLite 以只读打开，WAL 回退时立即 `PRAGMA query_only=ON`。写操作只经桥回主进程；`--demo` 不读取任何用户数据。

`Settings` 已覆盖主窗所有页面读取的字段：外观、语言、剪贴板、截图（含水印/注解/历史修订）、OCR、录制、搜索分类、AI/提供方/分配、代理、划词工具栏、插件、固定内容、贴图、系统（含 `nativeGuiMain` 回滚开关）。

### 3.5 Locale、图标、字体

- `shared/locales/*.js` 经 `npm run gui:locales` 导出为 `assets/locales.json`，编译进二进制；`i18n::t/pick/pick3` 解析，缺失回退 key。
- SVG 图标复用仓库现有资源，由 `resvg`/`tiny-skia` 栅格化为 64px alpha 掩码再 tint；纹理缓存。
- 字体从 Windows 字体目录读取（Segoe UI / Semibold / 微软雅黑 / Cascadia Mono），`HIGHLIGHTER_GUI_FONT_DIR` 可覆盖；缺失时回退 egui 默认字体。

### 3.6 入口、打包与回滚

- **打包默认**：`package.json` 的 `extraResources` 携带 `native/gui/HighlighterGui.exe`；`prebuild:win` 与 `prebuild:win:portable` 先执行 `npm run build:gui`。
- **开发默认 WebView**：`HIGHLIGHTER_GUI_MAIN=1` 才在 `npm start` 中启用原生主窗，避免现有 runtime probe/E2E 被改变。
- **回滚开关**：`HIGHLIGHTER_GUI_MAIN=0|false|off` 或设置 `system.nativeGuiMain=false`（系统设置页提供开关，重启生效）。exe 缺失/桥启动失败时 `guiHost.enabled()` 为 false，自动回到 WebView 主窗。
- **托盘/快捷键**：托盘“显示主窗”、`showOrHideMainWindow`、`openCaptureHistory`、`translation`、`chat`、`openRecording` 等继续调用 `createMainWindow`，在原生模式下路由到 Rust；游戏模式/语言/主题广播保持原逻辑。
- **显示/隐藏快捷键**：`showOrHideMainWindow` 在原生宿主运行时经桥发送 `window.toggle`，由 Rust 维护可见状态并在隐藏/显示之间切换；宿主未运行时回退到 Electron 逻辑。

## 4. 页面状态

`--route` 取值与导航 key 一致；15/15 已移植。

| 分组 | 页面 | key | 状态 |
| --- | --- | --- | --- |
| — | 首页 / 快捷功能 | `home` | 已移植 |
| 工具箱 | 翻译 | `translation` | 已移植：双栏文本、语言交换、桥翻译、复制/清空 |
| 工具箱 | 对话 | `chat` | 已移植：消息流、Ctrl+Enter、桥对话、失败气泡 |
| 工具箱 | 截图历史 | `history` | 已移植：统计/筛选/批量/网格/预览；删除/导出/PDF/定位/清空走桥 |
| 工具箱 | 录制 | `recording` | 已移植：模式/目标/参数/开始/项目列表与操作；音频预检未等价迁移 |
| 工具箱 | 设备电量 | `device-battery` | 已移植：快照卡/刷新/轮询/空态/错误 |
| 工具设置 | 划词工具栏 | `selection-toolbar` | 已移植：启用/动作排序/自定义动作/提示词/语言/追问/结果窗尺寸 |
| 工具设置 | 本地搜索 | `local-search` | 已移植：引擎状态/匹配/上限/排序/分类编辑/快捷键 |
| 工具设置 | 剪贴板设置 | `clipboard-history` | 已移植：采集/容量/释放/排除/管理；打开原生面板 |
| 工具设置 | 用量 | `usage` | 已移植：周期/来源/热力图/趋势/Token/模型排行；扫描/清除走桥 |
| 设置 | 通用设置 | `settings-general` | 已移植：外观/界面/启动托盘/模块，全部即时写回 |
| 设置 | 功能设置 | `settings-function` | 已移植：截图输出/OCR/录制默认值三 tab |
| 设置 | 模型 | `models` | 已移植：提供方/模型/测试/拉取/功能分配/默认参数 |
| 设置 | 系统设置 | `settings-system` | 已移植：数据目录/备份恢复/更新/代理/诊断/重置/入口回滚 |
| 侧栏底部 | 关于 | `about` | 已移植 |

### 4.1 已迁移的辅助窗口

| 窗口 | 入口 | 状态 |
| --- | --- | --- |
| 剪贴板面板 | 托盘/快捷键/设置页“打开” | 原生 `--window clipboard`：列表/搜索/类型筛选/复制/固定/删除/清空/缩略图；与主进程 sidecar 共用数据 |
| 本地搜索 | 托盘/快捷键/设置页“打开” | 原生 `--window search`：搜索/结果/打开/定位/复制路径；Everything 未就绪显示错误 |
| 识别结果（表格/二维码） | 采集工具栏/历史 OCR | 原生 `--window recognition --payload <json>`：表格网格、二维码文本、复制、打开链接、导出 Excel/Markdown；源图预览 |
| 文档识别结果 | 采集“文档识别” | 原生 `--window document-recognition --payload <json>`：源图/区域、块编辑、公式、重试、上移下移、Markdown 复制/导出、图表导出/复制、源图拖拽框选图表 |
| 段落审阅 | OCR 译文“段落对照” | 原生 `--window paragraph-review --payload <json>`：段落卡片、原文/译文复制、行内编辑、重试/恢复、全部复制；状态轮询 `paragraph.state`，动作走 `paragraph.action` |
| 图片拆分编辑器 | 截图/贴图/历史“拆分图片” | 原生 `--window image-split --payload <json>`：智能空白带（OCR 框保护）/等分/精确/网格切线、撤销重做、缩放、导出；文本框叠加绘制仍待补 |
| 贴图窗口（静态贴图主路径） | 截图/剪贴板/文件/录制“贴图” | 原生 `--window pin --payload <json>`：显示/缩放平移/旋转/不透明度/点击穿透/复制/保存/关闭/拖动吸附/右键菜单（复制/保存/旋转/置顶开关/穿透/关闭）；托盘显隐与置顶、工作区快照走 Pin 域。崩溃恢复的 `reuseImageId` 重建也走原生 pin（恢复后推送 placement）；标注/可编辑快照、OCR 文本层、实时窗口贴图、长截图贴图保留 WebView 回退（创建时自动选择，解析到 OCR 文本层的贴图也回退） |

### 4.2 仍由 WebView 渲染的窗口

以下窗口尚未迁移，原生入口启用时仍由 Electron 创建（不影响主窗与已迁移面板）：

- 划词 action/结果窗：工具栏 AI 动作已切到原生 `--window action`，通过 `action.poll` 回放流式事件、`action.ask/stop` 跟进；置顶、打开设置与重试按钮尚未接宿主，SelectionWindowManager 仍负责回收/托盘；
- 录制控制条：原生 `--window record-control` 渲染器（`aux_record_control.rs`）与接管已落地。native GUI host 启用时（打包默认；`guiHost.enabled()`），状态进入 recording/paused 会隐藏 WebView 控制窗（保留采集引擎与 `getDisplayMedia` 手势）、打开原生条（计时/暂停继续/完成/麦克风静音/更多）；finalizing 时关闭原生条并恢复 WebView；用户关闭原生条或点“更多”则该 take 余下时间交回 WebView（标注工具/音量/放弃本次/关闭等仍在 WebView 更多面板）。原生条现在显示捕获模式（全屏/区域/窗口）、系统音徽标（payload.mode/systemAudio），并从 state 里显示 error/saveProgress 文本（record.js reportState 附带、reportError 会 reportState；normalizeRecordState 保留两个字段）；倒计时、音频预检仍只在 WebView 界面。录制编辑器仍是 WebView；
- 贴图窗口的高级路径：静态贴图与**崩溃恢复重建窗口**已走原生 `--window pin`（见 §4.1）。标注/可编辑快照、OCR/翻译结果、实时窗口贴图、长截图贴图以及“导出当前视图/PDF”仍由 WebView pin 负责（解析到 OCR 文本层的贴图同样回退）；这些入口在创建时自动保留 WebView 窗口，不会进入原生贴图；实时窗口贴图新增原生 pin 的 opt-in 帧路径（`HIGHLIGHTER_NATIVE_PIN_LIVE=1` 且 guiHost enabled；5fps frames 路径、`image` 命令 / `frame-shown` 回执；DWM fluid、暂停/恢复/控制菜单仍 WebView；默认仍 WebView）。第 28 轮原生 pin 接回「标注」：StartAnnotation → `pin.action annotate` → `startPinReannotation` 打开 capture editor（live 先 freezeLivePin）；updatePinWindow 经 `image` pin-session 命令刷新原生 pin（无 generation/sequence 不发 frame-shown）；annotate 仅对非 longCapture / 无 pinEditable / 无 textAnnotations 的原生 pin 开放；第 29 轮：原生 pin 的「导出当前视图 / PDF」走 `main/services/pin-native-view-export.js` 的 `planNativePinView`/`composeNativePinView`（sharp 复刻 viewport×scaleFactor、zoom/pan/rotation/clip、16384/24MP 预算）；新 pin actions export-view/export-pdf/pan；zoom 回传 panX/panY；aux_pin 32 ktest；`test/pin-native-export.test.js` 11。live pin 导出仍不可用；第 30 轮：long-capture 贴图在预算内（edge≤16384、≤24MP、source≤32MiB）走原生 pin（nativeLongCaptureEligible；wheel scroll、width-fit 顶部、rotate 仍排除、新增 split 动作）；原生 pin 几何改用 native_pixels_per_point（pixelWidth×zoom/ppp，view-export 同步）；aux_pin 38 ktest；test/pin-native-long-capture.test.js 9；第 31 轮：原生 pin OCR 文字层——payload ocrBlocks（≤200 block）+ 只读覆盖层（zoom/pan/rotation 映射）、右键 显示/隐藏文字层/复制识别文字/识别文字（OCR）、ocr-blocks/ocr-status session 命令、PinAction::RecognizeText/CopyOcrText；pinFromCapture('ocr') 改走原生 pin 并 publishNative；仅 ocrSupplement 的文本层不再强制 WebView（layers/ranges 仍 WebView）；aux_pin 45 ktest；test/pin-native-ocr-layer.test.js 5。第 32 轮：OCR 层纳入 export-view/PDF 合成（planNativePinView 按 aux_pin 同一变换映射 ocrBlocks；composeNativePinView SVG overlay；_pinOcrBlocks/_pinOcrVisible + ocr-visibility 动作）；QA 修复 ocrSupplement-only 原生 pin 的 annotate 恢复 true（nativeTextLayerNeedsWebView）；aux_pin 45 ktest；test/pin-native-export-ocr.test.js 10、test/pin-native-ocr-annotate.test.js 2。第 33 轮：translate 也走原生 pin（runPinRecognition('translate') → ocr-status + ocr-blocks 译文；nativeTranslatedBlocksFromResult；右键 翻译文字 PinAction::TranslateText；aux_pin 47 ktest；test/pin-native-translate.test.js 8）。annotate 动作/可编辑 layers/annotation scan 仍 WebView；
- 长截图选区覆盖层：已切原生。`--window long-capture-overlay`（`aux_long_capture.rs`）按 payload displayBounds/selectionBounds 覆盖显示器，轮询 `long-capture.overlay-state`（selectionBounds/editing/lockedAxis/active），editing 切换 MousePassthrough/Focus，拖完发 `long-capture.overlay-bounds`；long-capture 域在 native host enabled 时不再 load WebView overlay 页，改为打开原生 overlay（失败/禁用自动回退 WebView），`overlaySnapshot()`/`applyOverlayBounds()` 提供状态与共用 clamp。**长截图 controller（滚动/预览/拼接）仍是 WebView**。
- 长截图 controller（滚动/预览/拼接面板）：原生渲染器（`aux_long_capture_controller.rs`）+ `--window long-capture-controller` 宿主 + `long-capture.controller-state` / `long-capture.controller-action` 桥（`controllerSnapshot`/`controllerAction`：status/axis/width/height/strips/confidence/hasContent/selectionEditing/trimStart/trimEnd；toggle/set-axis/adjust-selection/trim/pin/save/fast-save/copy/close）；宿主每 200ms 轮询并 adopt（拖动/DragValue 输入/400ms grace 时不覆盖本地值）；`long-capture:state` 上报状态与置信度，`long-capture:controller-command` 把主进程动作转给仍作采集引擎的 WebView controller。`guiHost.enabled()` 时默认隐藏 WebView 控制窗并打开原生 controller（`HIGHLIGHTER_NATIVE_LONG_CONTROLLER=0` 回滚；失败回退 WebView；quit_on_blur 豁免）；controller-state 现带 `previewBase64/previewWidth/previewHeight`（WebView 预览缩略图，400ms 节流、上限 320KiB），Rust 解码缓存纹理并 contain-fit 画进预览区。**默认已是原生 controller**；帧采集与 matcher/拼接仍在隐藏的 WebView long-capture.js 引擎页。第 30 轮：opt-in `HIGHLIGHTER_NATIVE_LONG_ENGINE=1` 的原生帧引擎 `main/services/long-capture-native-engine.js`（主进程周期截图→裁剪→灰度 matcher→扩展/粘滞带裁剪→sharp PNG→session.addStrip；状态/置信度回填；WebView 页面转 passive）；23 test。第 31 轮：native engine 默认启用（native controller active 时；HIGHLIGHTER_NATIVE_LONG_ENGINE=0/false/no/off 回滚 WebView engine）；attach 失败时 WebView engine 继续；runtime frame 错误 → paused + snapshot.error，toggle 重试；新增 main/services/long-capture-preview.js（LongCapturePreviewReporter，sharp 合成 trimmed strips，360 边长，320KiB，400ms coalescing，addStrip/trim 失效）恢复 controllerSnapshot previewBase64；25 + 15 preview tests。第 33 轮 QA 修复：controller state 解析 error 并在状态区显示（capture-failed 本地化）；LongCaptureNativeEngine.reset() bump generation 修 race；capture canvas 过小选区 → SelectionCleared → WebView 清 selection。
- 录制编辑器：原生渲染器 seed 已落地（`aux_record_editor.rs`：项目摘要/时长/分辨率/fps/音轨、裁剪时间线双滑块拖动 + 100ms 最小范围、恢复完整范围、导出/关闭 action、recoverable 标记；4 kittest + 亮暗截图）。已接 `--window record-editor` 宿主（payload 渲染、Close 关闭、Export → `record.editor-export` 桥命令）；`record.editor-export` 已在主进程实现（controller.editorExportFromBridge → bridgeEditorExport：把 startMs/endMs/format/resolution/quality 翻译为导出服务 request，默认保存目录输出，ownerId='bridge:native-editor'，返回 {status:'accepted', task, targetPath}）；**产品入口默认仍是 WebView**；新增 opt-in 接管：`HIGHLIGHTER_NATIVE_RECORD_EDITOR=1` 且 guiHost enabled 时 `openEditor()` 走 `openNativeEditor`（key=project.id，nativeEditorProjects 跟踪 lease，窗口退出→releaseProjectSession，close/shutdown 也会关原生窗），时间线/预览/字幕/缩放等仍在 WebView `record/editor.html`； 另：导出设置（格式 MP4/GIF/WebM、分辨率 source/1080p/720p/480p、质量 standard/high/ultra）已可点选，Export action 带 format/resolution/quality 并由宿主传入 `record.editor-export` payload。 导出状态回显：`record.editor-export` 返回 `requestId`，host 每 300ms 轮询 `record.editor-export-status`（`editorExportStatusFromBridge` → exportService.status，ownerId 'bridge:native-editor'）并在窗口里显示 排队中/导出中/导出完成(路径)/导出失败(code)/已取消。 另：`record.editor-reload` 桥（editorReloadFromBridge → bridgeEditorReload → editorInitPayload；recoverable 先 attemptProjectRecovery）与标题栏「重新载入」按钮：host 收到 reply 后用新 payload 重建 RecordEditorPayload/State。 另：`record.editor-thumbnail` 桥（ffmpeg 抽 480 宽首帧 → base64 PNG）+ 宿主启动时请求 timeMs=0 的静帧，base64 解码 + image crate 解码为 egui TextureHandle 画到 stage（保持宽高比居中）；reload 后重新请求。 拖动 trim 手柄结束（`RecordEditorState::is_dragging()` 为 false）且 trim_start 变化后，宿主以 trim_start_ms 作为 timeMs 重新取静帧（拖动中不刷新）。 新增（第 26 轮）：原生 `cursor_ms` 播放头（独立于 trim_start）、逐帧（±round(1000/fps)，缺省 30fps）、播放/暂停（egui 时钟，到 trim_end 停；预览跟随 cursor，播放中 100ms 节流，拖动 trim 手柄期间不刷新，拖完 cursor 回 trim_start）；`record.editor-open-webview` 桥 + 标题栏「在网页编辑器中打开」（先释放 native lease 再开 WebView editor）与 `nativeEditorEditCompatible` 门（非默认 keepRanges/zoomSegments/audioGainSegments/format/gif/style 时即使 opt-in 也回退 WebView）。15 kittest。**默认入口已切换**：`guiHost.enabled()` 且项目 edit 通过 `nativeEditorEditCompatible` 时走原生（`HIGHLIGHTER_NATIVE_RECORD_EDITOR=0` 强制 WebView，`=1` 强制原生并绕过兼容门）；原生窗口有「在网页编辑器中打开」提示/按钮。16 kittest。第 28 轮：`record.editor-save-draft` 桥（expectedRevision + 单段 keepRanges CAS，保留 style/zoom 等字段）；payload 读 edit.revision + 第一段 keepRanges 初始化 trim；400ms debounce 自动保存、Close/Esc 先 flush、Conflict/Saved 状态；`nativeEditorEditCompatible` 接受单段 keepRanges。22 ktest。第 29 轮：`record.editor-rename` / `record.editor-reveal` / `record.editor-cancel-export` 桥 + 原生改名内联编辑、打开素材文件夹、取消导出按钮、导出进度 %（ExportStatus::Cancelling）；28 ktest；`test/record-editor-actions.test.js` 8。第 30 轮：recovery salvage 桥（record.editor-salvage / record.editor-cancel-salvage + Retry/Salvage/Cancel UI）、GIF edge/fps 与 video fps 选项（export payload gif {edge,fps} / video.fps）、record again/back（record.editor-rerecord / record.editor-back）；33 ktest；test/record-editor-parity-rest.test.js 9。第 31 轮：多段 timeline——payload 解析全部 keepRanges→keep_ranges/active_range、段块渲染/选中、边界邻段 clamp、在播放头拆分（≥100ms、≤20 段）、删除当前段、播放跳过空段；SaveDraft 带 ranges；Export 带 segments→request.segments；nativeEditorEditCompatible 接受合法多段（zoom/demo/audio 仍 WebView）；aux_record_editor 42 ktest；test/record-editor-multirange.test.js 6 + record-editor-multirange.png。第 32 轮：timeline undo/redo（50 步、拖拽一步、Ctrl+Z/Ctrl+Y、undo 标脏走草稿）；OS close/Alt+F4 拦截（close_requested → CancelClose → 保存后关窗）、record-editor 不再 quit_on_blur；Back/Rerecord/OpenWebView 前 flush；aux_record_editor 50 ktest；test/record-editor-undo-close.test.js 6。第 33 轮：zoom segments——解析 edit.zoomSegments 归一化（≤8、≥600ms、scale 1.25–3）、Add zoom at playhead（2.0×/1.2s）、Remove zoom、timeline 琥珀带；SaveDraft zoomSegments；Export request.demo {style, zooms, clicks:[]}；nativeEditorEditCompatible 放行 canonical zoom；aux_record_editor 56 ktest；test/record-editor-zoom.test.js 6 + 截图。仍缺 demo/event track、audio gain/silence 与 Electron quit 的 flush。
- 截图选择/标注工具栏：原生工具栏（`aux_capture_toolbar.rs`：12 个工具按钮 选择/矩形/椭圆/箭头/直线/画笔/高亮/马赛克/文字/序号/水印/放大镜 + 撤销/重做/复制/固定到屏幕/保存/取消；按 state 高亮当前工具、can_undo/can_redo 的禁用语义、has_selection 门控复制/固定/保存；7 kittest + 亮暗截图）+ `--window capture-toolbar` 宿主；`capture.toolbar-state` / `capture.toolbar-action` 桥（`toolbarSnapshot`/`applyToolbarAction`）；capture 页面 `reportToolbarState` 去重上报（render/setTool）、`onToolbarCommand` 收到命令走同一处理路径（setTool/undoAnnotations/redoAnnotations/performAction/closeCaptureWindow）；宿主每 160ms 轮询 `adopt_polled`（1.5s pending tool TTL；state 为 null 关窗）。**产品入口已接（默认 guiHost.enabled 开启）**：普通截图窗口（region/fullscreen，非文档/贴图重标/画布）在 `capture:init.nativeToolbar=true` 时隐藏 WebView `#toolbar` 及依赖面板，原生 toolbar 按 `windowBounds`（1260x150，工作区底部居中 + clamp）定位、always-on-top、无 taskbar、不因失焦关闭；capture 关闭 → 关原生窗，原生异常退出 → 恢复 WebView 工具栏，Close/Escape → 走 `capture.toolbar-action`。第 28 轮原生 toolbar 加颜色（7 色）/宽度（2/4/8）控件（state color/width/styleEditable；action set-color/set-width → capture.js setAnnotationColor/setAnnotationWidth）；仍未原生化：其余工具选项/自定义取色/水印/放大镜/遮挡面板（原生模式隐藏）、选区框、标注画布、文字/马赛克合成（仍 WebView）；第 29 轮新增 `--window capture-canvas` 原生画布 seed（`aux_capture_canvas.rs`：截图纹理 + 选区外遮罩 + 选区虚线框/8 手柄/尺寸徽标 + 提示、拖动新建/移动/缩放 + 8 向 cursor、SelectionChanged→`capture.canvas-action`（主进程未实现）；14 ktest + capture-canvas-{light,dark}.png；**未接产品入口**，标注工具/文字/马赛克/合成仍 WebView）。第 30 轮：canvas 加注释模型（Rect/Ellipse/Arrow/Line/Pen/Highlight/Text）、源像素↔视图映射、工具条（7 工具 + undo/redo/clear + Ctrl+Z/Ctrl+Y）、undo/redo 历史与 draft；annotation-added/undone/redone/cleared 走 capture.canvas-action；23 ktest + capture-canvas-annotations.png；第 31 轮：capture.canvas-state / capture.canvas-action 桥（selection clamp、annotations 校验 ≤200/≤10000 点、undo/redo 栈）；HIGHLIGHTER_NATIVE_CAPTURE_CANVAS=1 + guiHost.enabled 时普通截图 opt-in 接管：打开 --window capture-canvas 传 imageBase64/selection/scale，capture:init.nativeCanvas + body.native-canvas 隐藏 WebView stage，canvas exit 恢复 WebView stage；main.js deps（仍 1245）；test/capture-canvas-bridge.test.js 17。**未默认**；第 32 轮：导出合成 main/services/capture-canvas-compose.js（sharp + SVG；annotation 绝对源像素坐标；crop 同 WebView getSourcePixelRect；7 类图形像素校验；80MP 预算）→ copy/save/pin/exportPdf 在 native canvas 组合时用 composed buffer，失败回退 WebView buffer；新 test 21；第 33 轮：CanvasTool Text + Mosaic——inline TextEdit（Enter/blur commit、Esc cancel）、mosaic 12px 块平均（paint_mosaic 读原图像素）、capture-canvas-compose.js mosaic 导出镜像；aux_capture_canvas 31 ktest；test/capture-canvas-mosaic.test.js 6；截图 4 张。toolbar 点击仍只命令 WebView canvas；
- PDF/打印：没有用户可见窗口；原生历史页的 PDF 按钮已调用主进程 `history.export-pdf`，主进程用不可见的 `capture/print.html` + `printToPDF` 生成文件。该页面不参与用户界面，保留为打印后端。

这些是后续批次的工作；本轮不把主窗页面当成全部，但也不会在文档里把未迁移项写成已完成。

## 5. 验证

### 5.1 门禁

```powershell
cargo fmt --manifest-path native/gui/Cargo.toml --check
cargo clippy --manifest-path native/gui/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path native/gui/Cargo.toml
npm run test:gui
npm run build:gui
native\gui\bin\HighlighterGui.exe --demo --smoke
node --test test/gui-bridge.test.js test/gui-commands.test.js
npm test
npm run check
```

最近一次本分支结果：

```text
cargo test         401 passed / 2 ignored（44 lib + 357 集成；RUST_TEST_THREADS=1）
cargo clippy       ok
cargo fmt --check  ok
npm run build:gui  ok（HighlighterGui.exe 10,397,696 bytes）
native\gui\bin\HighlighterGui.exe --demo --smoke                exit 0
native\gui\bin\HighlighterGui.exe --window clipboard --demo --smoke exit 0
native\gui\bin\HighlighterGui.exe --window search --demo --smoke    exit 0
native\gui\bin\HighlighterGui.exe --window pin --payload .tmp-test/pin-smoke-payload.json --demo --smoke  exit 0
node --test gui-*  32 passed（gui-bridge + gui-commands + pin-native-session；第 26 轮新增桥测试各自独立文件）
npm run verify:gui ok（bin 与 packaged 哈希一致；--require-signature 在无证书时按预期失败）
electron-builder --win dir / nsis portable --x64  ok
  dist/Highlighter-Setup-5.2.1.exe      165,608,426 bytes
  dist/Highlighter-5.2.1-portable.exe   151,919,290 bytes
  resources/native/gui/HighlighterGui.exe 10,075,136 bytes；packaged --demo --smoke exit 0
仓库 npm test      4167 passed / 0 failed
npm run check      ok
真实数据 --smoke   exit 0；config/history/usage/clipboard size+mtime 不变
```

（具体数字以最终门禁日志为准；两个 ignored 是真实用户库只读探针和文档画廊生成器。`electron-builder` / `verify:gui` / 打包产物行是 pin 原生入口之前的结果；pin 改动后重跑了上表其余门禁与 `npm run build:gui`，见 validation 的 “Native pin window” 节。）

可复现的证据记录（命令、真实数据前后 size/mtime、安装包大小、签名状态）见
[`gui-rewrite/validation-2026-12-14.md`](gui-rewrite/validation-2026-12-14.md)。

本轮（第 26–34 轮）的收尾总结见 [`gui-rewrite/final-summary-2026-12-15.md`](gui-rewrite/final-summary-2026-12-15.md)，剩余 WebView 回退限制见该文。

### 5.2 证据截图

全部页面亮/暗截图由 `tests/gallery.rs` 生成并写入 `docs/gui-rewrite/screenshots/`：

```powershell
cargo test --manifest-path native/gui/Cargo.toml --test gallery -- --ignored
```

| 页面 | 亮色 | 暗色 |
| --- | --- | --- |
| 首页 | ![首页亮色](gui-rewrite/screenshots/home-light.png) | ![首页暗色](gui-rewrite/screenshots/home-dark.png) |
| 翻译 | ![翻译亮色](gui-rewrite/screenshots/translation-light.png) | ![翻译暗色](gui-rewrite/screenshots/translation-dark.png) |
| 对话 | ![对话亮色](gui-rewrite/screenshots/chat-light.png) | ![对话暗色](gui-rewrite/screenshots/chat-dark.png) |
| 截图历史 | ![历史亮色](gui-rewrite/screenshots/history-light.png) | ![历史暗色](gui-rewrite/screenshots/history-dark.png) |
| 录制 | ![录制亮色](gui-rewrite/screenshots/recording-light.png) | ![录制暗色](gui-rewrite/screenshots/recording-dark.png) |
| 设备电量 | ![电量亮色](gui-rewrite/screenshots/device-battery-light.png) | ![电量暗色](gui-rewrite/screenshots/device-battery-dark.png) |
| 划词工具栏 | ![划词亮色](gui-rewrite/screenshots/selection-toolbar-light.png) | ![划词暗色](gui-rewrite/screenshots/selection-toolbar-dark.png) |
| 本地搜索 | ![搜索亮色](gui-rewrite/screenshots/local-search-light.png) | ![搜索暗色](gui-rewrite/screenshots/local-search-dark.png) |
| 剪贴板设置 | ![剪贴板亮色](gui-rewrite/screenshots/clipboard-light.png) | ![剪贴板暗色](gui-rewrite/screenshots/clipboard-dark.png) |
| 用量 | ![用量亮色](gui-rewrite/screenshots/usage-light.png) | ![用量暗色](gui-rewrite/screenshots/usage-dark.png) |
| 通用设置 | ![设置亮色](gui-rewrite/screenshots/settings-general-light.png) | ![设置暗色](gui-rewrite/screenshots/settings-general-dark.png) |
| 功能设置 | ![功能设置亮色](gui-rewrite/screenshots/settings-function-light.png) | ![功能设置暗色](gui-rewrite/screenshots/settings-function-dark.png) |
| 模型 | ![模型亮色](gui-rewrite/screenshots/models-light.png) | ![模型暗色](gui-rewrite/screenshots/models-dark.png) |
| 系统设置 | ![系统亮色](gui-rewrite/screenshots/settings-system-light.png) | ![系统暗色](gui-rewrite/screenshots/settings-system-dark.png) |
| 关于 | ![关于亮色](gui-rewrite/screenshots/about-light.png) | ![关于暗色](gui-rewrite/screenshots/about-dark.png) |

子视图证据：`home-shortcuts-*`、`models-provider-editor-light`、`models-feature-light`、`function-settings-*-{capture,ocr,record}`、`local-search-editor-light`、`selection-toolbar-*`，位于 `native/gui/target/screenshots/`，可按需复制到文档目录。原生识别窗：![识别表格](gui-rewrite/screenshots/recognition-table-light.png) ![识别二维码暗色](gui-rewrite/screenshots/recognition-qr-dark.png) ![识别文档亮色](gui-rewrite/screenshots/recognition-document-light.png)。原生文档识别窗：![文档识别亮色](gui-rewrite/screenshots/document-recognition-light.png) ![文档识别暗色](gui-rewrite/screenshots/document-recognition-dark.png)。原生拆分编辑器：![拆分亮色](gui-rewrite/screenshots/image-split-light.png) ![拆分暗色](gui-rewrite/screenshots/image-split-dark.png)。贴图渲染器：![贴图亮色](gui-rewrite/screenshots/pin-light.png) ![贴图暗色](gui-rewrite/screenshots/pin-dark.png)。划词结果渲染器：![划词亮色](gui-rewrite/screenshots/action-result-light.png) ![划词暗色](gui-rewrite/screenshots/action-result-dark.png)。段落审阅：![段落亮色](gui-rewrite/screenshots/paragraph-review-light.png) ![段落暗色](gui-rewrite/screenshots/paragraph-review-dark.png)。

### 5.3 真实数据只读冒烟

```powershell
# 运行前后对比 config.json / history.json / usage.db / clipboard.sqlite3 的 size+mtime
native\gui\bin\HighlighterGui.exe --data-root <真实数据根> --smoke
```

`--smoke` 隐藏窗口约 2 秒退出，退出码 0 表示 winit/eframe/字体/数据读取成功。不得用真实数据根做写回验证；写回验证使用 `--demo` + 临时 fixture 或打包后副本。

### 5.4 入口与回滚

```powershell
# 开发中启用原生主窗
$env:HIGHLIGHTER_GUI_MAIN="1"; npm start
# 回滚
$env:HIGHLIGHTER_GUI_MAIN="0"; npm start
```

打包版默认原生；设置 → 系统设置 → “原生主窗口入口”关闭后重启回退 WebView。

## 6. 已知限制与风险

- **辅助窗口未全部迁移**：录制控制条、录制编辑器、长截图覆盖层、截图标注工具栏仍是 WebView；贴图静态主路径已原生，标注/OCR 文本层/实时窗口贴图/长截图贴图仍回退 WebView。
- **原生贴图的已知差异**：不透明度作用于图片本体（工具栏不随之变淡）；缩放/平移在固定窗口内进行，不重建窗口 bounds；右键菜单已有 复制原图/保存原图/旋转 90°/置顶开关/点击穿透/不透明度 ±10%/关闭贴图，标注、OCR、工作区保存、导出当前视图等仍只在 WebView pin 内。
- **音频预检未等价**：录制页没有 WebView 的麦克风电平预检；录制参数、开始/聚焦、项目操作可用。
- **未在真实安装包/双显示器实机验收**：本机只有单显示器，未打开可见测试窗口；打包构建、NSIS/portable、签名、托盘与更新路径需要真实桌面会话验证。
- **截图不是像素基线**：kittest 仅断言尺寸、颜色种类、标题/关键控件与交互；hosted GPU/DPI/字体差异会改变像素。
- **繁体中文回退**：`pick()` 调用点回退简体；`pick3()` 才有独立繁体。
- **依赖系统字体**：精简 Windows/N 版可能缺少 Semibold/微软雅黑。
- **桥是本地信任边界**：token + loopback，不防同机同用户进程；如果要防本地恶意程序，需要额外 ACL/命名管道，本轮未做。
- **签名证书未配置**：本机没有代码签名证书，`electron-builder` 日志为 “no code signing certificate configured, signing is skipped”，`Highlighter.exe`、安装包和 `HighlighterGui.exe` 均为 `NotSigned`。`scripts/sign-gui-exe.js` 已作为 `afterPack` 钩子接入：发布机设置 `WINDOWS_CERTIFICATE_FILE`（或文件路径形式的 `CSC_LINK`）后会签名 `HighlighterGui.exe`，签名失败会让构建失败；证书本身是外部依赖。
