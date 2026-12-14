# Highlighter 原生 GUI（Rust + egui）

`native/gui` 是 Highlighter 主设置窗口的 Rust 原生实现，用 [eframe/egui](https://github.com/emilk/egui) 0.32.3 直接绘制页面，不再嵌入 WebView。它按现有 Electron 页面逐页迁移，当前处于**只读预览**里程碑：外壳、导航和部分页面已经可用，设置写回、动作执行和其余窗口仍由 Electron 负责。

> 状态：实验性内部 crate，尚未接入 `npm start` 或 electron-builder。产品入口仍然是 Electron；这里的新增 npm script 只用于开发、构建和验证。

## 目标

- 用一个原生窗口替换主设置窗口的渲染层，布局尺度与 `config/config.html` 保持一致（224px 侧栏、48px 标题栏、34px 状态栏、980px 内容列、24px 内容 padding、40px 导航行、48px 表单行）。
- 复用现有数据文件、`shared/locales` 文案和仓库内 SVG 图标，不复制第二套内容。
- 视觉语言参考 Arke：暖纸面、单一橙色强调、圆角卡片和柔和阴影；Arke 只提供材质与色彩方向，不改变现有信息架构。
- 每个页面可以独立验收：渲染、交互状态、截图和布局断言都留在 crate 内。

## 依赖与环境

- Rust 2021 edition，eframe / egui 0.32.3。
- `image`（PNG/JPEG/WebP/GIF 解码）、`serde` + `serde_json`（设置与 locale）、`resvg` + `tiny-skia`（SVG 图标栅格化）、`rusqlite`（bundled，只读打开用量/剪贴板数据库）、`chrono`（本地时间聚合）。
- 测试依赖 `egui_kittest` 0.32.3，带 `wgpu` 与 `eframe` feature，用无窗口渲染做截图冒烟测试。
- 目标平台是 Windows：字体从 `%WINDIR%\Fonts` 读取，产物是 `.exe`，窗口使用无边框自绘标题栏。

完整依赖与 release profile 见 `Cargo.toml`；版本锁定在 `Cargo.lock`，构建脚本使用 `--locked`。

## 运行

从仓库根目录执行：

```powershell
cargo run --manifest-path native/gui/Cargo.toml
# 或者
npm run gui:dev
```

带演示数据、固定主题和页面启动：

```powershell
cargo run --manifest-path native/gui/Cargo.toml -- --demo --theme dark --route usage --size 1120x760
npm run gui:dev -- --demo --lang en-US --route settings-general
```

### 命令行参数

| 参数 | 说明 |
| --- | --- |
| `--data-root <path>` | 指定 Highlighter 数据根，覆盖自动发现逻辑。 |
| `--demo` | 使用确定性演示数据，不读取任何用户数据。 |
| `--smoke` | 隐藏窗口启动并在约 2 秒后自动退出，用于启动/生命周期冒烟测试，不占用桌面。 |
| `--readonly` / `--read-only` | 保留的只读标志；当前里程碑始终只读，写回尚未实现。 |
| `--theme <light\|dark\|auto>` | 覆盖 `config.json` 中的主题偏好。 |
| `--route <name>` | 启动页面，取值见下方页面表（如 `home`、`history`、`usage`、`settings-general`、`clipboard-history`、`about`）。 |
| `--lang <zh-CN\|zh-TW\|en-US>` / `--language` | 覆盖界面语言。 |
| `--size <WxH>` | 初始窗口尺寸，默认 `1120x760`。 |
| `--width <n>` / `--height <n>` | 单独覆盖宽或高。 |
| `-h`, `--help` | 打印帮助并退出。 |

未知参数会打印错误并以退出码 2 结束。窗口默认 1120×760，最小 880×620（`src/main.rs`）。

## 数据根与只读边界

数据根按以下顺序发现（`src/data/mod.rs`）：

1. `--data-root <path>`；
2. 环境变量 `HIGHLIGHTER_DATA_ROOT`；
3. `%APPDATA%\highlighter-snowshot`、`%APPDATA%\Highlighter` 或 `%APPDATA%\highlighter` 下的 `Highlighter.location.json` 中的 `dataRoot`；
4. 上述目录中存在 `config\config.json`（或旧版根目录 `config.json`）时直接使用；
5. 都找不到时打印警告并使用默认设置 + 演示数据。

读取的文件：

- `config/config.json`（兼容旧版根目录 `config.json`）；
- `config/history.json` 以及 `history/` 下缩略图/原图路径；
- `usage/usage.db`（SQLite）；
- `clipboard/clipboard.sqlite3`（SQLite）。

**当前阶段没有任何写操作。** `Workspace::load_root` 把 `readonly` 恒设为 `true`，设置页里的主题、语言、圆角、主色只修改进程内状态，不落盘；SQLite 优先以 `SQLITE_OPEN_READ_ONLY` 打开，WAL 数据库只读打开失败时回退普通连接并立即 `PRAGMA query_only=ON`，不执行写 SQL。开发时请始终使用 `--demo` 或临时 fixture，不要写入用户的 Highlighter 数据目录（本机示例：`D:\documet\highlighter`，只允许只读）。

## 构建

```powershell
node scripts/build-gui.js
# 或者
npm run build:gui
```

脚本执行：

```text
cargo build --locked --release --manifest-path native/gui/Cargo.toml --target-dir native/gui/target
```

然后以原子方式把 `native/gui/target/release/highlighter-gui.exe` 复制为：

```text
native/gui/bin/HighlighterGui.exe
```

先写入 `HighlighterGui-<pid>.tmp.exe` 再重命名，避免覆盖正在运行的可执行文件时留下半个文件；失败时以非零退出码结束并保留旧产物。脚本设置 `windowsHide`，不执行 `cargo fmt`，也不改任何源码。`native/gui/target/` 与 `native/gui/bin/` 已在 `.gitignore` 中。

## 测试

```powershell
cargo test --manifest-path native/gui/Cargo.toml
# 或者
npm run test:gui
```

- 单元测试在 `src/**` 内：主题对比度、路由、locale 解析、数据解析、字体发现等。
- 集成测试用 `egui_kittest` 的 wgpu 后端进行无头渲染，位于 `tests/`。它们把截图写入：

```text
native/gui/target/screenshots/
```

各页测试会留下 `home-light/dark`、`history-light/dark`、`usage-light/dark`、`settings-general-light/dark`、`clipboard-light`、`about-light/dark` 等证据 PNG。完整亮/暗画廊由 ignored 用例统一生成：

```powershell
cargo test --manifest-path native/gui/Cargo.toml --test gallery -- --ignored
```

断言检查“渲染出了真实内容”（颜色种类、关键文案、行位置），不把像素当 golden——不同 GPU/DPI 的栅格化结果不同。文档画廊位于 `docs/gui-rewrite/screenshots/`。

构建产物还可以做一次隐藏窗口的启动冒烟（不会显示窗口，约 2 秒后退出）：

```powershell
native\gui\bin\HighlighterGui.exe --demo --smoke --theme light --route home
```

退出码 0 表示 winit/eframe/字体初始化成功；`--smoke` 只验证启动与生命周期，不用于查看渲染结果。

最近一次门禁（2026-12-14）：`cargo test` 55 passed / 2 ignored，`cargo clippy --all-targets -- -D warnings` 与 `cargo fmt --check` 全绿，`npm run build:gui` 产出 8.5 MB exe；仓库根 `npm test` 3852 passed、`npm run check` 通过。

只生成 locale 文件、不跑测试：

```powershell
npm run gui:locales
```

该命令把 `shared/locales/*.js` 的 `zh-CN` / `zh-TW` / `en-US` 表导出到 `native/gui/assets/locales.json`，随后由 `include_str!` 编译进二进制。

## 字体与图标来源

字体不随包分发，直接使用 Windows 已安装字体（`src/fonts.rs`）：

| 用途 | 首选文件 |
| --- | --- |
| 正文/比例字体 | `segoeui.ttf` 或 `SegUIVar.ttf` |
| 展示/半粗标题 | `seguisb.ttf` 或 `segoeuib.ttf` |
| 中文 | `msyh.ttc`（微软雅黑），粗体 `msyhbd.ttc` |
| 快捷键键帽/等宽 | `CascadiaMono.ttf`，回退 `consola.ttf` |

可用 `HIGHLIGHTER_GUI_FONT_DIR` 指向其他字体目录，便于测试或精简系统。字体缺失时回退到 egui 默认字体（此时中文可能显示为 tofu），不会阻止程序启动。

图标复用仓库现有 SVG：`config/icons/*.svg`、`capture/icons/*.svg`，少量新增图标在 `native/gui/assets/icons/`。`src/icons.rs` 用 resvg/usvg 把 SVG 栅格化为 64px 白色 alpha 掩码，再按界面颜色 tint；纹理按图标缓存，不维护第二套图标资源。

## 目录结构

```text
native/gui/
├─ Cargo.toml / Cargo.lock
├─ assets/
│  ├─ icons/               # 新增 SVG（trash/check/plus/chevron/filter）
│  └─ locales.json         # npm run gui:locales 生成，被 include_str! 嵌入
├─ src/
│  ├─ main.rs              # eframe 入口、viewport、窗口尺寸
│  ├─ lib.rs               # crate 模块导出
│  ├─ app.rs               # AppState、主题生命周期、AppAction 应用
│  ├─ cli.rs               # --data-root/--demo/--smoke/--theme/--route/--lang/--size
│  ├─ theme.rs             # 布局常量、亮暗 Palette、圆角/对比度
│  ├─ windows.rs           # Windows 11 DWM 圆角与暗色边框
│  ├─ fonts.rs             # Windows 字体栈
│  ├─ icons.rs             # SVG 栅格化与图标缓存
│  ├─ i18n.rs              # t/pick/pick3 与 Language
│  ├─ data/                # 只读数据层（settings/history/usage/clipboard）
│  └─ ui/
│     ├─ mod.rs            # PageCtx、AppAction
│     ├─ shell.rs          # 侧栏/标题栏/状态栏/页面宿主/浮层
│     ├─ route.rs          # 导航分组、页面 key、移植状态
│     ├─ widgets.rs        # 卡片、表单行、按钮、开关、标签等共享控件
│     ├─ images.rs         # 缩略图解码与纹理缓存
│     └─ pages/            # home/history/usage/settings/clipboard/about/placeholder
└─ tests/                  # egui_kittest 快照与数据层集成测试
```

`target/`（构建缓存、截图）和 `bin/`（构建产物）不提交。

## 页面状态

导航顺序与 `config/config.html` 一致，侧栏分组不可在迁移期间重排。

| 页面 | `--route` | 状态 |
| --- | --- | --- |
| 首页 / 快捷功能 | `home` | 已移植：分组 tabs、功能行、快捷键键帽、状态栏。 |
| 截图历史 | `history` | 已移植：统计卡、筛选、批量条、缩略图网格、加载更多、预览。 |
| 用量 | `usage` | 已移植：覆盖状态、周期/来源筛选、26 周热力图、趋势、Token 与模型排行。 |
| 通用设置 | `settings-general` | 已移植：外观、界面、启动与托盘的 48px 表单行。 |
| 剪贴板设置 | `clipboard-history` | 已移植：采集开关、容量/保留期、释放时机、排除应用、容量卡。 |
| 关于 | `about` | 已移植：品牌卡、版本、简介、项目主页、软件更新入口与数据目录。 |
| 翻译 | `translation` | 占位页（导航与外框完整）。 |
| 对话 | `chat` | 占位页。 |
| 录制 | `recording` | 占位页。 |
| 设备电量 | `device-battery` | 占位页。 |
| 划词工具栏 | `selection-toolbar` | 占位页。 |
| 本地搜索 | `local-search` | 占位页。 |
| 功能设置 | `settings-function` | 占位页。 |
| 模型 | `models` | 占位页。 |
| 系统设置 | `settings-system` | 占位页。 |

占位页由 `src/ui/pages/placeholder.rs` 渲染统一的空状态，说明“此页面尚未迁移”；侧栏、标题栏、语言和主题在这些页面上仍然可用。

## 当前限制

- 只读：没有 IPC/写回通道，保存按钮只更新进程内状态或弹出“尚未写回”提示。
- 数据在启动时加载一次，不监听 Electron 侧的文件变化；重启 GUI 才会看到新数据。
- 九个页面仍是占位页；剪贴板面板、录制编辑、识别、搜索等其它窗口仍由 WebView 提供。
- 繁体中文在 `pick()` 调用点上回退到简体中文；需要独立文案时使用 `pick3()`。
- 尚未接入 electron-builder，`build:gui` 不修改安装包内容。

更完整的迁移范围、布局守恒表、架构说明和后续计划见 `docs/rust-gui-rewrite.md`。
