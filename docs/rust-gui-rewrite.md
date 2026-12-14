# Highlighter 主窗 Rust + egui 迁移

本文档记录把 Electron 主设置窗口（`config/config.html`）逐页迁移到 Rust + eframe/egui 原生 GUI 的目标、边界、架构与验收方式。当前工作分支为 `rust/gui-main-window`，新 crate 位于 `native/gui`。

## 1. 背景与目标

Electron 主设置窗口由 WebView 渲染，页面数量多、交互密集。迁移不追求一次性替换整个应用，而是保留现有信息架构与布局尺度，用原生窗口逐页接管渲染，先完成“只读预览”里程碑：

- **渲染层替换**：用 eframe/egui 0.32.3 绘制主窗口，不再加载 WebView。
- **布局守恒**：侧栏、标题栏、状态栏、内容列、导航行、表单行、默认/最小窗口尺寸必须与现有页面一致，导航顺序与分组不得重排。
- **视觉参考 Arke**：只借用暖纸面、橙色强调、圆角卡片和柔和阴影的材质语言；Arke 不是布局或功能规范。
- **数据复用**：直接读取 Electron 写入的 `config/`、`usage/`、`clipboard/` 数据，不复制业务逻辑。
- **可独立验收**：每个页面有渲染/交互测试与截图，整体保持可编译、可运行。

本阶段**不修改**现有 WebView 页面、Electron 主进程、preload 或 IPC 行为；Rust GUI 是独立的、手动启动的预览入口。

## 2. 布局守恒表

下表是迁移的硬约束。WebView 数值来自当前分支的 CSS 与主窗口创建代码；原生实现集中在 `native/gui/src/theme.rs` 的常量与 `src/ui/` 的布局代码中。

| 项目 | 数值 | WebView 来源 | 原生实现 |
| --- | --- | --- | --- |
| 侧栏宽度 | 224px | `config/config.css:36` `.sidebar{width:224px}` | `SIDEBAR_WIDTH`；`shell.rs` 用 `SidePanel::exact_width(224)` |
| 品牌区高度 | 76px | `config/config.css:37` `.brand{height:76px}` | `BRAND_HEIGHT`；侧栏顶部可拖拽品牌块 |
| 标题栏高度 | 48px | `config/config.css:50` `.titlebar{height:48px}` | `TITLEBAR_HEIGHT`；顶部 `TopBottomPanel` |
| 状态栏高度 | 34px | `config/config.css:63` `.status-rail{height:34px}` | `STATUS_RAIL_HEIGHT`；仅首页/截图与录制/AI 与模型显示（与 `routes/shared.js` 的 showOn 一致） |
| 内容列最大宽度 | 980px | `config/config.css:57` `.page{max-width:980px}` | `CONTENT_MAX_WIDTH`；`widgets::page_shell` 居中 |
| 内容 padding | 24px | `config/config.css:56` `#view{padding:24px}` | `CONTENT_PADDING`；内容区左右留白 |
| 导航行高 | 40px | `config/config.css:13` `--nav-row-size:40px` | `NAV_ROW_HEIGHT`；`shell.rs` 的 `nav_item` |
| 表单行高 | 48px | `config/config.css:13` `--form-row-size:48px` | `FORM_ROW_HEIGHT`；`widgets::form_row`（带说明时 58px） |
| 操作控件最小高 | 30px | `config/config.css:13` `--action-min-size:30px` | `ACTION_MIN_HEIGHT`；按钮/键帽/标签页 |
| 默认窗口 | 1120×760 | `main.js:874-875` | `DEFAULT_WINDOW_WIDTH/HEIGHT`；`cli::Options::window_size` |
| 最小窗口 | 880×620 | `main.js:876-877` | `MIN_WINDOW_WIDTH/HEIGHT`；`main.rs` `with_min_inner_size` |
| 卡片圆角基准 | 13px | `shared/tokens.css:93` `--radius:13px` | `Settings::radius()` 默认 13；`Palette` 派生圆角 |

补充约定：

- **导航不重排**：分组与顺序以 `config/config.html` 为准，`src/ui/route.rs` 的 `NAV_GROUPS` 与之对应；关于固定在侧栏底部。
- **状态栏随页面显隐**：WebView 只在首页、截图与录制、AI 与模型显示状态栏（`config/routes/shared.js:134` 的 `showOn`），原生 `Route::shows_status_rail` 保持同一集合。
- **圆角是派生值**：WebView 的 `--radius-sm = radius - 3`、`--radius-lg = radius + 5`（`shared/tokens.css:222-223`）；原生 `Palette` 使用 `radius_sm = radius - 3`、`radius_lg = radius + 5`，默认 13 / 10 / 18，与 WebView 一致。
- **不逐像素复刻 Arke**：Arke 仅作为材质、色彩与层级参考；布局尺度、文案和交互仍以现有 WebView 页面为准。

## 3. 架构

### 3.1 入口与生命周期

`src/main.rs`：

1. `Options::parse` 解析命令行；`--help` 打印帮助并以 0 退出，未知参数打印错误并以退出码 2 退出。
2. `Workspace::load(&options)` 加载只读数据（`--demo` 时使用确定性演示数据）。
3. 构造 `egui::ViewportBuilder`：标题 `Highlighter`、无系统装饰（`with_decorations(false)`）、初始尺寸 `--size`/默认 1120×760、最小 880×620、可缩放。
4. `eframe::run_native` 创建 `AppState`。

`src/app.rs` 的 `AppState` 持有：`Workspace`、`Options`、当前 `Route`、语言、主题模式、`Theme`、强调色、圆角、图标/图片缓存、各页面的本地状态，以及 toast 与预览浮层状态。`AppState::new` 在首帧前安装字体，并从设置与命令行解析主题、语言、强调色、圆角和启动页面。

`eframe::App::update` 每帧：重新解析系统主题（`auto` 模式）、应用 `Theme`、调用 `shell::render`、处理 toast 过期与重绘请求。

### 3.2 窗口外壳

`src/ui/shell.rs` 的 `render` 按顺序搭建窗口：

1. 绘制四段背景渐变（暖纸面材质）；
2. 左侧 `SidePanel`（224px）：品牌块、搜索框、分组导航、底部“关于”；
3. 顶部 `TopBottomPanel`（48px）：页面标题、拖拽区、双击最大化、最小化/关闭按钮；
4. 可选状态栏 `TopBottomPanel`（34px）：OCR 引擎、模型、快捷键配置数、本地搜索状态；
5. `CentralPanel`：`widgets::page_shell` 把内容限制在 980px、左右 24px padding，再按 `Route` 分发页面；
6. 全屏图片预览浮层与底部 toast 浮层。

拖拽使用 `ViewportCommand::StartDrag`，窗口按钮使用 `ViewportCommand::Minimized/Close/Maximized`。预览支持 Esc 或点击空白关闭；toast 2.8 秒后自动消失。

`src/windows.rs` 在真实窗口上补齐 winit 无边框窗口缺失的 Windows 11 外观：通过 `DwmSetWindowAttribute` 设置 `DWMWA_WINDOW_CORNER_PREFERENCE`（圆角）与 `DWMWA_USE_IMMERSIVE_DARK_MODE`（暗色边框），主题切换时同步更新；kittest 无窗口渲染拿不到 HWND，会安全跳过。

### 3.3 页面契约：PageCtx 与 AppAction

页面不直接修改 `AppState`。`shell.rs` 为每次绘制构造 `PageCtx`，字段包括：

| 字段 | 用途 |
| --- | --- |
| `palette` | 当前亮/暗主题的完整颜色表，页面不得硬编码颜色。 |
| `lang` | 当前界面语言。 |
| `theme_mode` / `radius` | 当前主题模式与圆角，供控件回显。 |
| `icons` | 图标纹理缓存，页面共享。 |
| `images` | 缩略图/预览纹理缓存。 |
| `actions` | 本次绘制产生的 `AppAction`，绘制结束后统一执行。 |

页面把副作用追加到 `actions`，由 `AppState::apply_action` 统一消费，避免在面板借用期间修改窗口状态：

| `AppAction` | 行为 |
| --- | --- |
| `Toast(String)` | 显示底部提示，用于“尚未写回”等反馈。 |
| `Navigate(Route)` | 切换页面并清空侧栏搜索。 |
| `Preview(String)` | 打开全屏图片预览。 |
| `SetThemeMode(ThemeMode)` | 切换亮/暗/跟随系统并重建主题。 |
| `SetLanguage(Language)` | 切换界面语言（仅进程内，暂不写回）。 |
| `SetRadius(f32)` | 圆角限制在 6–16 并重建主题。 |
| `SetAccent(String)` | 解析 `#rgb`/`#rrggbb`/`#rrggbbaa`，重建主题。 |

页面本地状态（筛选、分页、开关、输入框等）由各自的 `*State` 持有，例如 `HistoryState`、`UsageState`、`SettingsState`、`ClipboardState`。这样页面重绘不依赖全局可变状态，也方便用 kittest 单独驱动。

### 3.4 主题与视觉

`src/theme.rs` 同时承载布局常量与设计系统：

- `Palette` 为亮/暗两套完整颜色（背景、侧栏、标题栏、状态栏、表面阶梯、发丝线、正文/次级文字、强调色、成功/警告/危险、阴影）；页面只通过 `PageCtx.palette` 取色，不硬编码颜色。
- 默认强调色为 `#c2410c`（暖橙），可在设置页修改；`ensure_contrast` 会把用作文字的强调色向黑/白混合，直到对比度达到 4.5:1，避免用户选浅色后不可读。
- 圆角由 `Settings::radius()` 提供（默认 13，范围限定 6–16），`Palette` 派生 `radius_sm`/`radius_lg`。
- 卡片使用 1px 发丝线 + 柔和阴影 + 暖白表面，强调色只用于选中态、主按钮和少量状态点；这是 Arke 参考在原生侧的实现方式。
- egui 没有 CSS `backdrop-filter`，玻璃/模糊效果改为绘制背景渐变与半透明表面近似；不承诺与 WebView 逐像素一致。

### 3.5 数据层

`src/data/mod.rs` 的 `Workspace` 在启动时一次性加载：

```text
config/config.json          -> data::settings::Settings
config/history.json         -> Vec<data::history::HistoryEntry> + 缩略图路径
usage/usage.db              -> data::usage::UsageSummary（SQLite 只读）
clipboard/clipboard.sqlite3 -> Vec<data::clipboard::ClipboardEntry> + ClipboardStats
```

数据根发现顺序：`--data-root` → `HIGHLIGHTER_DATA_ROOT` → `%APPDATA%` 下 locator 文件（`highlighter-snowshot`/`Highlighter`/`highlighter` 的 `Highlighter.location.json#dataRoot`）→ `%APPDATA%` 下已有 `config/config.json`（或旧版根目录 `config.json`）的目录 → 默认设置 + 演示数据。

容错策略：单个文件缺失、JSON 损坏或数据库表不存在时，记录到 `Workspace.warnings` 并回退为空数据/默认值，窗口仍然打开。`--demo` 完全绕过用户数据，使用固定的历史、用量、剪贴板与设置样例。

**只读边界**：`Workspace::load_root` 把 `readonly` 恒设为 `true`；用量/剪贴板数据库优先以 `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX` 打开，WAL 数据库只读打开失败时回退到普通连接并立即执行 `PRAGMA query_only=ON`，整个 crate 没有任何写 SQL 或文件写入路径。数据在启动时加载一次，不监听文件变化；Electron 侧更新数据后需要重启 GUI 才能看到。

### 3.6 Locale 导出

WebView 的文案在 `shared/locales/*.js`，以 `globalThis.__LOCALES` 注册。原生侧不复制文案，而是：

```text
shared/locales/*.js --(scripts/export-gui-locales.js)--> native/gui/assets/locales.json
                                                        --(include_str!)--> 编译进二进制
```

`npm run gui:locales` 生成 `zh-CN`、`zh-TW`、`en-US` 三张表（键排序、只保留字符串）。`src/i18n.rs` 提供：

- `t(lang, key)`：按 key 取表，缺失时回退到 key 本身；
- `pick(lang, zh_cn, en_us)`：页面内联的中英双语；繁体中文目前回退简体；
- `pick3(lang, zh_cn, zh_tw, en_us)`：需要独立繁体文案时使用；
- `format_configured` / `format_count`：替换 `{configured}`、`{total}`、`{count}` 占位符。

### 3.7 图标与图片

`src/icons.rs` 直接复用仓库 SVG（`config/icons/*.svg`、`capture/icons/*.svg` 与 `native/gui/assets/icons/` 少量新增），用 `resvg::usvg` 解析、`tiny-skia` 栅格化为 64×64 白色 alpha 掩码，再通过 egui tint 着色；纹理按图标缓存。这样原生导航与 WebView 使用同一套图标语义，不需要维护第二套资源。

`src/ui/images.rs` 负责截图缩略图和预览：从磁盘读取 PNG/JPEG/WebP/GIF，`image::thumbnail` 限制最大边（列表 480px，预览 1600px），纹理按路径与尺寸缓存；失败路径会被记住，避免每帧重复读盘。

### 3.8 字体

不随包分发字体，从 Windows 字体目录加载：Segoe UI（`segoeui.ttf`/`SegUIVar.ttf`）、Semibold（`seguisb.ttf`/`segoeuib.ttf`）、微软雅黑（`msyh.ttc`/`msyhbd.ttc`）、Cascadia Mono（回退 Consolas）。`HIGHLIGHTER_GUI_FONT_DIR` 可覆盖字体目录。缺失字体时回退 egui 默认字体，程序仍可启动，但中文可能显示为 tofu。

## 4. 页面状态

导航分组与 `config/config.html` 一致；`--route` 使用下表的 key。

| 分组 | 页面 | key | 状态 |
| --- | --- | --- | --- |
| — | 首页 / 快捷功能 | `home` | 已移植 |
| 工具箱 | 翻译 | `translation` | 占位 |
| 工具箱 | 对话 | `chat` | 占位 |
| 工具箱 | 截图历史 | `history` | 已移植 |
| 工具箱 | 录制 | `recording` | 占位 |
| 工具箱 | 设备电量 | `device-battery` | 占位 |
| 工具设置 | 划词工具栏 | `selection-toolbar` | 占位 |
| 工具设置 | 本地搜索 | `local-search` | 占位 |
| 工具设置 | 剪贴板设置 | `clipboard-history` | 已移植 |
| 工具设置 | 用量 | `usage` | 已移植 |
| 设置 | 通用设置 | `settings-general` | 已移植 |
| 设置 | 功能设置 | `settings-function` | 占位 |
| 设置 | 模型 | `models` | 占位 |
| 设置 | 系统设置 | `settings-system` | 占位 |
| 侧栏底部 | 关于 | `about` | 已移植 |

已移植页面：

- **首页**：六个分组 tab、功能行（图标/标题/说明/快捷键键帽）、快捷键录制状态、状态栏。
- **截图历史**：统计卡、搜索/来源/标签筛选、批量操作条、240px 最小列宽的缩略图网格、加载更多、图片预览。
- **用量**：覆盖状态卡、周期 tabs、来源筛选、26 周活跃热力图、使用趋势、7/30 天统计、Token 总数与模型排行；数据来自 `usage.db` 只读聚合，空数据有明确空状态。
- **通用设置**：外观（主题/主色/圆角/紧凑/皮肤/透明度/自定义 CSS）、界面（语言/缩放）、启动与托盘的 48px 表单行；主题/语言/圆角/主色通过 `AppAction` 即时生效，其余控件本地联动并提示尚未写回。
- **剪贴板设置**：启用/暂停、采集类型开关、数量与容量、释放时机、排除应用、保存/管理入口，以及 `ClipboardStats` 容量卡。
- **关于**：品牌卡、版本（来自根 `package.json` 注入的 `HIGHLIGHTER_VERSION`）、简介、项目主页、软件更新入口与只读数据目录提示。

其余九个页面由 `src/ui/pages/placeholder.rs` 渲染统一的“此页面尚未迁移”空状态。导航、标题栏、主题、语言和窗口拖拽在所有页面上都可用，保证迁移期间外壳完整。

## 5. 与 Electron 的关系

- **不修改现有页面与行为**：`config/` 下的 HTML/CSS/JS、Electron 主进程、preload、IPC 均保持原样；本分支只新增 `native/gui` crate、构建脚本、npm script 和文档。
- **产品入口仍是 Electron**：`npm start` 仍启动现有应用和 WebView 主窗口；Rust GUI 通过 `cargo run` / `HighlighterGui.exe` 手动启动，尚未接入 Electron 生命周期或安装包。
- **共享数据与资源**：两边读同一份数据根、同一套 locale 和 SVG 图标；原生侧只读，写入仍由 Electron 主进程负责。
- **当前是只读预览**：主题、语言、圆角、强调色的修改只影响当前进程内的原生窗口，不写 `config.json`；设置页的保存、历史删除、用量清除、打开文件夹、检查更新等动作尚未连接到主进程。
- **npm 脚本是增量入口**：`package.json` 只增加 `build:gui`、`gui:dev`、`gui:locales`、`test:gui` 四个脚本，不改依赖、不改 electron-builder 配置、不改锁文件。
- **后续写回路径**：计划通过 preload/IPC（或本地 RPC）把保存、删除、扫描、打开目录等动作转发给 Electron 主进程，由主进程保持唯一写入者；在此之前原生侧不落盘。

## 6. 验证方式

### 6.1 编译与测试

在仓库根目录执行：

```powershell
cargo check --manifest-path native/gui/Cargo.toml
cargo test --manifest-path native/gui/Cargo.toml
# 或通过 npm
npm run test:gui
```

- `cargo check` 验证 crate 与测试目标可编译；
- `cargo test` 运行 `src/**` 单元测试与 `tests/` 集成测试，包括路由、主题对比度、数据解析、字体发现和页面渲染；
- 测试不依赖网络、不写用户数据；需要 GPU 适配器的截图测试使用 `egui_kittest` 的 wgpu 后端，无头运行。

最近一次门禁（2026-12-14，本分支）：

```text
cargo test        55 passed / 0 failed / 2 ignored
cargo clippy --all-targets -- -D warnings   ok
cargo fmt --check                            ok
npm run build:gui                            ok（HighlighterGui.exe 8,507,392 bytes）
HighlighterGui.exe --demo --smoke            exit 0
HighlighterGui.exe --data-root <真实根> --smoke exit 0（前后数据文件 size/mtime 不变）
仓库 npm test                               3852 passed / 0 failed
npm run check                                ok
```

两个 ignored 用例分别是真实用户库只读探针（需要 `HIGHLIGHTER_REAL_DATA_ROOT`）和文档画廊生成器；普通门禁不会读个人数据。

### 6.2 kittest 截图

快照测试把渲染结果写到：

```text
native/gui/target/screenshots/
```

各页测试会在 `target/screenshots` 下留下证据 PNG（`home-light/dark`、`history-light/dark`、`usage-light/dark`、`settings-general-light/dark`、`clipboard-light`、`about-light/dark` 等）。文档里的完整画廊使用 `tests/gallery.rs` 的 ignored 用例生成：

```powershell
cargo test --manifest-path native/gui/Cargo.toml --test gallery -- --ignored
```

它会以 1120×760、100% 缩放、demo 数据渲染所有已移植页面与一个占位页的亮/暗两套截图。断言检查画布尺寸、颜色种类、关键文案和控件坐标，不把 PNG 当 golden——hosted GPU、DPI 与字体回退会改变像素。截图只作为“页面确实渲染了内容”的证据，且 demo 数据不含个人截图。

### 6.2.1 证据画廊

| 页面 | 亮色 | 暗色 |
| --- | --- | --- |
| 快捷功能 / 首页 | ![首页亮色](gui-rewrite/screenshots/home-light.png) | ![首页暗色](gui-rewrite/screenshots/home-dark.png) |
| 快捷键 tab | ![快捷键亮色](gui-rewrite/screenshots/home-shortcuts-light.png) | ![快捷键暗色](gui-rewrite/screenshots/home-shortcuts-dark.png) |
| 截图历史 | ![历史亮色](gui-rewrite/screenshots/history-light.png) | ![历史暗色](gui-rewrite/screenshots/history-dark.png) |
| 用量 | ![用量亮色](gui-rewrite/screenshots/usage-light.png) | ![用量暗色](gui-rewrite/screenshots/usage-dark.png) |
| 通用设置 | ![设置亮色](gui-rewrite/screenshots/settings-light.png) | ![设置暗色](gui-rewrite/screenshots/settings-dark.png) |
| 剪贴板设置 | ![剪贴板亮色](gui-rewrite/screenshots/clipboard-light.png) | ![剪贴板暗色](gui-rewrite/screenshots/clipboard-dark.png) |
| 关于 | ![关于亮色](gui-rewrite/screenshots/about-light.png) | ![关于暗色](gui-rewrite/screenshots/about-dark.png) |
| 占位页（截图与录制） | ![占位亮色](gui-rewrite/screenshots/placeholder-light.png) | ![占位暗色](gui-rewrite/screenshots/placeholder-dark.png) |

### 6.3 构建与真机运行

```powershell
node scripts/build-gui.js
# 或
npm run build:gui
```

脚本执行 `cargo build --locked --release --manifest-path native/gui/Cargo.toml --target-dir native/gui/target`，并把 `highlighter-gui.exe` 原子复制为 `native/gui/bin/HighlighterGui.exe`。然后：

```powershell
native\gui\bin\HighlighterGui.exe --demo --theme light --route home --size 1120x760
native\gui\bin\HighlighterGui.exe --demo --theme dark --route usage
native\gui\bin\HighlighterGui.exe --data-root <副本数据根> --route history
native\gui\bin\HighlighterGui.exe --demo --smoke --route home
```

最后一条使用隐藏窗口做启动/生命周期冒烟：窗口放在屏幕外并约 2 秒后自动退出，退出码 0 表示 winit/eframe/字体初始化成功，不用于查看渲染结果。

真机验收清单：

1. 窗口默认 1120×760，最小可缩到 880×620，标题栏按钮/拖拽/双击最大化正常；
2. 侧栏 224px、品牌区 76px、标题栏 48px、状态栏 34px，内容列最宽 980px 且居中、左右 24px；
3. 导航行 40px、表单行 48px，长文案不裁切、不溢出；
4. 亮/暗主题、`zh-CN`/`en-US`、`--route` 全页面可达，占位页显示统一空状态；
5. 首页/历史/用量/剪贴板/设置/关于使用 `--demo` 数据时无 panic、无空白页；
6. 使用真实数据根时只读：运行前后对比文件时间戳/哈希，确认没有写入。

### 6.4 package.json 校验

增加脚本后校验 JSON：

```powershell
node -e "JSON.parse(require('node:fs').readFileSync('package.json','utf8')); console.log('package.json OK')"
```

同时确认 `package-lock.json`、`Cargo.toml`、`Cargo.lock` 没有因本次改动发生变化（`git diff -- package-lock.json native/gui/Cargo.toml native/gui/Cargo.lock` 为空）。

## 7. 已知限制与后续计划

### 7.1 已知限制

- **无写回**：没有 IPC/主进程桥，设置保存、主题持久化、剪贴板管理、历史删除、用量清除等都不会落盘；界面只更新本地状态或用 toast 说明。
- **无实时刷新**：数据只在启动时读取一次；Electron 侧新增截图/用量/剪贴板记录后需重启 GUI。
- **九个页面仍是占位**：翻译、对话、录制、设备电量、划词工具栏、本地搜索、功能设置、模型、系统设置尚未迁移。
- **只接管主设置窗口**：剪贴板面板、录制编辑器、识别、搜索等其它窗口仍由 WebView 提供。
- **非像素级视觉一致**：egui 没有 CSS 玻璃模糊/backdrop-filter，渐变与阴影为近似；Arke 视觉语言本身也不要求与现有页面逐像素相同。
- **依赖系统字体**：精简 Windows 或 N 版可能缺少 Segoe UI Semibold/微软雅黑，中文或粗体可能回退；不随包分发字体。
- **繁体中文回退**：`pick()` 的调用点显示简体中文；只有显式使用 `pick3()` 的文案有独立繁体。
- **未接入打包**：`build:gui` 只产出 `native/gui/bin/HighlighterGui.exe`，不进入 electron-builder 的 extraResources/安装包，也没有签名、自动更新或托盘集成。
- **可访问性未逐页验收**：键盘焦点、屏幕阅读器和完整键盘遍历沿用 egui 默认能力，尚未逐页做可访问性测试。
- **截图不是像素基线**：kittest 断言内容与布局，不锁定像素；不同机器/DPR 的截图会有差异。

### 7.2 后续计划

1. **写回通道（下一里程碑）**：通过 preload/IPC 或本地 RPC 连接 Electron 主进程，实现设置保存、剪贴板管理、历史删除、用量扫描/清除、打开目录、检查更新等动作；主进程保持唯一写入者。
2. **剩余页面**：按现有布局逐页迁移九个占位页，每页补 kittest 截图与布局断言，并保持导航/权限/空状态一致。
3. **数据刷新**：增加文件监听或 IPC 推送，让历史/用量/剪贴板在窗口打开期间更新，而不是重启后生效。
4. **其它窗口**：评估剪贴板面板、录制编辑器、识别结果、搜索等窗口的迁移顺序，优先复用 `PageCtx`/`widgets` 与既有数据层。
5. **发布集成**：与 Electron 打包流程对接（`extraResources`、安装/卸载、签名、版本检查），在布局与行为验收通过后再考虑替换 WebView 主窗口入口。
