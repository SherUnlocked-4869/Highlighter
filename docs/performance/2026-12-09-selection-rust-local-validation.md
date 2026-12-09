# 划词 Rust 链路 · 本机安装包验收清单（2026-12-09）

产物目录：`dist/rust-selection-5.2.1/`（未签名，Windows SmartScreen 可能拦截，选择“仍要运行”）。

| 文件 | 大小 | SHA-256（前缀） |
| --- | ---: | --- |
| `Highlighter-Setup-5.2.1-rust-selection.exe` | 154.42 MiB | `8eeb650dae70…` |
| `Highlighter-5.2.1-rust-selection-portable.exe` | 142.01 MiB | `17929bf922cf…` |

完整校验和见同目录 `SHA256SUMS.txt`，构建信息见 `BUILD-INFO.txt`。版本号仍为 5.2.1（同版本覆盖安装即可；
安装器允许修改安装目录）。静态发布校验已通过：`verify-release.ps1 -SkipFuseVerification -SkipSbom`。

安装后启动应用，按下面顺序检查。全部通过即可认为 Rust 链路在本机可用；任何一步异常，把日志和现象发回。

## 0. 确认安装包内容（安装前，解包目录即可查）

```powershell
Get-Item "dist\win-unpacked\resources\native\selection-host\HighlighterSelectionHost.exe"
```

应为约 660 KiB 的 Rust 可执行文件（本次打包内为 675,840 B）。若不存在，说明是旧包。

## 0.5 先做这一步：关闭「剪贴板历史」，并重启应用

当前回退矩阵里，**开启剪贴板历史（或划词复制兜底）会主动走旧 C++ 宿主**（日志 reason 会是
`clipboard-leases` / `clipboard-fallback`），这不是 Rust 后端失败。要验证 Rust 链路：

1. 设置 → 剪贴板 → 关闭「剪贴板历史」（如果开着）；
2. 设置 → 划词 → 确认「复制兜底」关闭；
3. 完全退出应用再启动（托盘退出），或等一次划词让后端自动切换后看日志。

## 1. 启动后确认原生宿主在运行

```powershell
Get-Process HighlighterSelectionHost -ErrorAction SilentlyContinue |
  Select-Object Id, ProcessName, @{n='WS_MiB'; e={[math]::Round($_.WorkingSet64/1MB,1)}}
```

预期：**有一个进程**，Working Set 约 10 MiB。没有该进程而划词又能用，说明回退到了旧宿主，需要看日志。

日志位置（默认用户目录；如果改过数据目录，在数据目录下的 `logs/app.log`）：

```
%APPDATA%\Highlighter\logs\app.log
```

搜索 `Selection backend`，预期出现：

```
Selection backend: {"backend":"rust","reason":"native"}
```

若看到 `{"backend":"legacy"...}`，看 `reason`：`host-missing`（安装包缺文件）、`disabled`（安装包里
`main.js` 缺装配，说明装到了旧包）、`clipboard-leases`（剪贴板历史还开着）、`clipboard-fallback`
（划词复制兜底还开着）——后两种是**预期回退**，不是缺陷。日志里还应出现
`Selection host stderr: ... WinHTTP AI transport ready`（AI 传输就绪）与
`selection-host: hook started`。

## 2. 划词工具栏（主路径）

1. 打开浏览器或记事本，选中一段文字。
2. 预期：工具栏立刻出现在选区下方/上方，按钮数量与设置一致（复制/搜索/翻译/解释/自定义）。
3. 鼠标悬停有高亮；点击「复制」后剪贴板内容等于选区；点击空白处工具栏消失；按任意键、滚轮也消失。
4. 观察任务管理器：响应期间 `HighlighterSelectionHost.exe` CPU/内存不应明显跳变（工具栏常驻，无渲染器重建）。

回归对照（可选）：把整个应用换成旧宿主跑一轮：
`$env:HIGHLIGHTER_SELECTION_BACKEND='legacy'; & "$env:LOCALAPPDATA\Programs\Highlighter\Highlighter.exe"`
再划词，对比工具栏出现速度与 `app.log` 中的 backend。

## 3. AI 动作（翻译/解释）

1. 在设置里确认模型供应商可用。
2. 划词 → 点「翻译」：结果窗（Electron 窗口，外观与旧版一致）出现并流式输出。
3. 结果窗内追问一轮（若开启多轮）、复制对话、点击外部隐藏、托盘恢复结果窗。
4. 日志中 AI 请求应正常完成；若配置了非默认供应商也可顺带验证。

## 4. 兜底路径（预期行为，不是缺陷）

- 打开「剪贴板历史」或「划词复制兜底」后：下一次划词会切回旧 C++ 宿主（`Selection backend: ... legacy`），
  功能不受影响；关回再切回 Rust。
- 若某个应用选中文字但工具栏不出现（UIA 未覆盖的应用），请记录应用名——这是预期内的覆盖差异，
  不是崩溃。

## 5. 需要重点盯的真机风险

- 混合 DPI / 多显示器：工具栏位置、大小、点击命中是否正常（本机单屏无法覆盖）。
- 中文输入法、终端、VS Code/浏览器内嵌区。
- 高负载/睡眠唤醒后：划词是否仍然立即响应（宿主有心跳与自动重启）。
- 安装包覆盖安装后旧用户数据是否正常读取。

## 6. 卸载/回退

- 控制面板卸载即可；如需完全回退到旧版，重新安装上一版 Setup（5.2.1 旧包 / 5.2.0）。
- 本次包未签名，仅用于本机验证，不要分发。

## 7. 收集信息（出问题时）

```powershell
# 应用日志（最后 300 行）
Get-Content "$env:APPDATA\Highlighter\logs\app.log" -Tail 300
# 原生宿主直接在惩罚日志在应用日志里以 "Selection host stderr:" 前缀出现
```
