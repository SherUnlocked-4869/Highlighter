# Highlighter 原生 GUI（Rust + egui）

`native/gui` 是 Highlighter 的原生窗口宿主：用 [eframe/egui](https://github.com/emilk/egui) 0.32.3 直接绘制主设置窗口与已迁移的辅助窗口，不再嵌入 WebView。Electron 主进程继续拥有采集、录制、OCR、托盘、全局快捷键与数据写入；原生窗口通过本地认证桥发起动作。

> 状态（2026-12-14）：主窗 15/15 路由原生渲染；设置/历史/用量/剪贴板/模型/更新/数据目录等写操作经桥回到 Electron；打包版默认由 Rust 主窗接管入口，可用设置或环境变量回滚。剪贴板面板、本地搜索、表格/二维码识别、文档识别、图片拆分编辑器、段落审阅、划词 AI 结果窗口已原生；贴图的静态贴图主路径已走原生 `--window pin`（标注/OCR 文本层/实时窗口贴图等仍回退 WebView）；录制控制条/编辑器、长截图覆盖层、截图标注工具栏仍由 WebView 渲染（见根目录 `docs/rust-gui-rewrite.md` §4.2）。

## 目标

- 主窗布局尺度与 `config/config.html` 一致：224px 侧栏、48px 标题栏、34px 状态栏、980px 内容列、24px padding、40px 导航行、48px 表单行、1120×760 / 880×620。
- 复用现有数据文件、`shared/locales` 文案与仓库 SVG 图标。
- 视觉参考 Arke：暖纸面、单一橙色强调、圆角卡片与柔和阴影；不改变信息架构。
- 每个页面独立验收：渲染、交互、桥调用、截图与布局断言。

## 依赖与环境

- Rust 2021，eframe/egui 0.32.3。
- `image`、`serde`/`serde_json`、`resvg`/`tiny-skia`、`rusqlite`（bundled，只读）、`chrono`、`windows`（DWM 圆角/暗色边框、父进程监视）。
- 测试依赖 `egui_kittest`（wgpu + eframe），无窗口渲染。
- Windows 目标：字体来自 `%WINDIR%\Fonts`；产物为单 exe；无边框自绘标题栏。

## 运行

```powershell
cargo run --manifest-path native/gui/Cargo.toml
npm run gui:dev
```

带演示数据/主题/路由：

```powershell
cargo run --manifest-path native/gui/Cargo.toml -- --demo --theme dark --route models
npm run gui:dev -- --demo --lang en-US --route settings-system
```

### 命令行

| 参数 | 说明 |
| --- | --- |
| `--data-root <path>` | 指定数据根 |
| `--demo` | 确定性演示数据，不读取用户数据 |
| `--smoke` | 隐藏窗口启动约 2 秒后退出 |
| `--bridge <path>` | Electron 桥 locator（`gui-bridge.json`），由宿主自动传入 |
| `--hide-on-close` | 关闭时隐藏而不是退出（Electron 托盘持有退出） |
| `--parent-pid <n>` | 监视 Electron 进程，父进程消失时退出 |
| `--window <kind>` | 运行辅助窗口：`clipboard`、`search`、`recognition`、`document-recognition`、`image-split`、`action`、`paragraph-review`、`pin` |
| `--theme <light\|dark\|auto>` | 覆盖主题 |
| `--route <name>` | 启动页面（`home`、`translation`、…、`about`） |
| `--lang <zh-CN\|zh-TW\|en-US>` | 覆盖语言 |
| `--size <WxH>` / `--width` / `--height` | 窗口尺寸 |
| `-h`, `--help` | 帮助 |

未知参数以退出码 2 结束。

## 桥与写入边界

- 主进程启动 `main/services/gui-bridge.js`：loopback HTTP、临时端口、随机 Bearer token、`gui-bridge.json` locator；协议见 `docs/rust-gui-rewrite.md` §3.2。
- Rust `src/bridge.rs` 用 `std::net` 手写 HTTP/1.1，异步请求 + `/events` + `workspace.revision` 轮询；无桥时只读并提示。
- **数据写入只发生在 Electron 主进程**：`settings.update`、`history.delete`、`usage.clear`、`clipboard.clear`、`update.*` 等命令复用既有服务；Rust 侧只读 `config/history/usage/clipboard`。
- 数据变化后 revision 轮询触发 `Workspace` 重载，无需重启。

开发时始终使用 `--demo` 或临时 fixture 验证写回；真实数据根只做只读 `--smoke`。

## 构建

```powershell
node scripts/build-gui.js   # npm run build:gui
```

`cargo build --locked --release --manifest-path native/gui/Cargo.toml --target-dir native/gui/target`，再原子复制为 `native/gui/bin/HighlighterGui.exe`。electron-builder 的 `extraResources` 把它放到安装包的 `resources/native/gui/HighlighterGui.exe`；`prebuild:win`/`prebuild:win:portable` 会先构建它。

## 入口与回滚

- 打包版默认启用原生主窗：`system.nativeGuiMain` 默认 `true`。
- 开发版默认 WebView（保护现有 runtime/E2E）：`$env:HIGHLIGHTER_GUI_MAIN="1"; npm start`。
- 回滚：`$env:HIGHLIGHTER_GUI_MAIN="0"`，或系统设置关闭“原生主窗口入口”后重启。exe 缺失时自动回退 WebView。
- 退出：Rust 窗口关闭 = 隐藏到托盘；Electron 退出时广播 `window.quit` 并兜底 kill。

## 测试

```powershell
cargo test --manifest-path native/gui/Cargo.toml
npm run test:gui
```

- 单元测试在 `src/**`：桥解析/HTTP 响应、主题对比度、路由、locale、数据解析、字体、页面纯函数。
- 集成测试在 `tests/`：15 页亮/暗 kittest 渲染、交互、布局尺度、数据层；截图写入 `native/gui/target/screenshots/`。
- 文档画廊（ignored）：`cargo test --manifest-path native/gui/Cargo.toml --test gallery -- --ignored`，同时写入 `docs/gui-rewrite/screenshots/`。
- 启动冒烟：`native\gui\bin\HighlighterGui.exe --demo --smoke`；辅助窗：`--window clipboard --demo --smoke`、`--window search --demo --smoke`。
- 发布包检查：`npm run verify:gui` 校验 `native/gui/bin` 与安装包副本的 SHA-256 一致、`app.asar` 含桥模块；`--require-signature` 在无证书时按预期失败。
- 最近门禁（2026-12-15 上午，第 31 轮后）：`cargo test` 全绿（375 passed，44 lib + 331 集成，2 ignored；`RUST_TEST_THREADS=1`）；`cargo clippy --all-targets -- -D warnings`、`cargo fmt --check` 全绿；`npm run check` 通过；`npm run build:gui` ok（10,348,544 bytes）且 main / capture-toolbar / long-capture-controller / record-editor / pin / long-capture-overlay / capture-canvas 的 `--demo --smoke` 均 exit 0；仓库 `npm test` 4101 passed。

## 目录

```text
native/gui/
├─ assets/                 # locales.json（导出）+ 少量新增 SVG
├─ src/
│  ├─ main.rs              # 入口；主窗/辅助窗分发、父进程监视
│  ├─ app.rs               # AppState、主题、桥事件、settings 去抖、数据重载
│  ├─ aux.rs               # 辅助窗口（剪贴板面板、本地搜索）
│  ├─ bridge.rs            # 本地 JSON-RPC 客户端 + 事件/revision 轮询
│  ├─ cli.rs               # 命令行
│  ├─ theme.rs / fonts.rs / icons.rs / i18n.rs / windows.rs
│  ├─ data/                # 只读 settings/history/usage/clipboard
│  └─ ui/
│     ├─ shell.rs          # 侧栏/标题栏/状态栏/页面宿主/浮层
│     ├─ route.rs          # 导航与路由 key
│     ├─ widgets.rs        # 卡片/表单行/按钮/开关/标签等
│     ├─ images.rs         # 路径/内存图片纹理缓存
│     └─ pages/            # 15 个页面
└─ tests/                  # kittest、布局、数据层、画廊
```

## 页面状态

| 页面 | `--route` | 状态 |
| --- | --- | --- |
| 首页 | `home` | 已移植；6 组 tab、功能行、快捷键键帽、首次引导 |
| 翻译 | `translation` | 已移植；双栏、语言交换、桥翻译、复制/清空 |
| 对话 | `chat` | 已移植；消息流、Ctrl+Enter、桥对话 |
| 截图历史 | `history` | 已移植；筛选/批量/网格/预览；删除/导出/PDF/定位/清空 |
| 录制 | `recording` | 已移植；模式/目标/参数/开始/项目操作；无音频预检 |
| 设备电量 | `device-battery` | 已移植；快照/轮询/空态/错误 |
| 划词工具栏 | `selection-toolbar` | 已移植；动作排序/自定义动作/提示词/语言/追问/结果窗 |
| 本地搜索 | `local-search` | 已移植；引擎状态/匹配/上限/排序/分类编辑 |
| 剪贴板设置 | `clipboard-history` | 已移植；采集/容量/释放/排除/管理/原生面板 |
| 用量 | `usage` | 已移植；周期/来源/热力图/趋势/Token/模型排行 |
| 通用设置 | `settings-general` | 已移植；外观/界面/启动托盘/模块，全部即时写回 |
| 功能设置 | `settings-function` | 已移植；截图输出/OCR/录制三个 tab |
| 模型 | `models` | 已移植；提供方/模型/测试/拉取/功能分配/默认参数 |
| 系统设置 | `settings-system` | 已移植；数据/备份/更新/代理/诊断/重置/入口回滚 |
| 关于 | `about` | 已移植 |

## 当前限制

- 录制控制条与编辑器、长截图覆盖层、截图标注工具栏仍由 WebView 渲染（截图标注工具栏已有原生壳渲染器 seed `aux_capture_toolbar.rs`（5 kittest，未接宿主/入口）；录制编辑器已有原生渲染器 seed `aux_record_editor.rs`（4 kittest，未接宿主/入口）；长截图选区覆盖层已切原生（`aux_long_capture.rs` + `--window long-capture-overlay` + overlay-state/bounds 桥 + domain 接管，失败回退 WebView；9 kittest）；controller 仍 WebView；录制控制条的原生渲染器 `aux_record_control.rs` 已落地并通过 6 项 kittest；`--window record-control` 可单独运行；native host 启用时 recording/paused 由原生条接管（默认；「更多」按钮把该 take 交回 WebView 以使用标注/音量/放弃等完整面板）——错误/保存进度/倒计时/音频预检还未接）；主窗、剪贴板面板、本地搜索、表格/二维码识别窗、文档识别窗、图片拆分编辑器（智能空白带分析）、段落审阅、划词 AI 结果窗、贴图静态主路径（`--window pin`）、入口/桥/打包已原生。PDF/打印由原生页面触发的不可见 `printToPDF` 后端完成，不是用户可见窗口。原生贴图的标注/OCR 文本层/实时窗口贴图仍回退 WebView。
- 录制页没有麦克风电平预检。
- 未在真实安装包与双显示器实机验收；打包/签名/托盘/更新路径需真实桌面会话确认。
- 本机无代码签名证书，`HighlighterGui.exe`/安装包均为 `NotSigned`；`scripts/sign-gui-exe.js` 已接入 `afterPack`，发布机设置 `WINDOWS_CERTIFICATE_FILE` 或文件路径形式的 `CSC_LINK` 即会签名，证书本身是外部依赖。
- 桥是 loopback + token 的本地信任边界，不防同机同用户恶意进程。
- 截图只作证据，不作像素 golden；繁体中文在 `pick()` 处回退简体。

完整架构、协议、命令清单、截图画廊与风险见 `docs/rust-gui-rewrite.md`。
