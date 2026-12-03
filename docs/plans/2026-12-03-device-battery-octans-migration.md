# 设备电量实现迁移：BrimDeck (.NET/WPF) → Octans (C11)

- 日期：2026-12-03。
- 状态：已实现并通过本机无硬件门禁与服务层实机联调；CI、安装包与多设备真机矩阵待跑。
- 源快照：本地 `F:\workspace\Octans-main`（Octans v1.2.30，`include/octans_version.h`；快照无 `.git`，按内容固定）。上游 <https://github.com/s0ng1v/Octans>。
- 目标：保留 Electron 页面、`device-battery-service.js`、IPC、i18n 与全部既有 Node 测试契约，替换 `native/device-battery` 的 .NET 10/WPF 自包含 sidecar。

## 1. 迁移结果

| 项 | 迁移前 | 迁移后 |
|---|---|---|
| sidecar | `HighlighterDeviceBattery.exe` + 自包含 .NET 运行时，157.7 MiB / 276 文件 | 单个 MSVC/C11 PE，395,776 B（约 386 KiB） |
| 安装包内该组件（压缩） | 49.02 MiB | 约 0.19 MiB（deflate 后），预计 Setup 减少约 48.8 MiB |
| 页面打开时进程 | 85 MiB WS / 21 线程；稳态 CPU 约 0.6% 单核（旧实现记录） | 18.2 MiB WS / 3.5 MiB private / 14 线程；22.6 s 内 CPU 62 ms（等待为主） |
| 页面关闭 | 进程退出，0 | 同左，进程退出，0 |
| 采集引擎 | BrimDeck C# 移植（约 10.5k 行） | vendored Octans core+engine（13 个 C11 源文件，84 家具名品牌协议 + 通用 HID/BT/XInput 兜底） |
| 构建要求 | .NET SDK 10.0.404 + NuGet | Visual Studio 2022 C++ Build Tools（MSVC v143，`/std:c11`） |
| 生命周期 | 250 ms Dispatcher tick + 事件 | 工作线程同步 poll（初始强扫，之后 15 s 间隔）+ stdin 命令泵 + 刷新预算看门狗 |

页面、`main/`、`preload.js`、`config/routes/device-battery.js`、i18n 均未改动；Electron 只改了一处：`START_TIMEOUT` 15 s → 30 s（见 §4）。

## 2. 代码结构

```
native/device-battery/
├─ build.ps1                  # vswhere 定位 vcvars64 → cl 编译 → link → bin/ 原子发布；-Verify 门禁
├─ host/                      # C11 宿主（Highlighter 自有）
│  ├─ main.c                  # CLI/参数校验/state-dir 校验/退出码
│  ├─ watch.c                 # 工作线程、刷新预算看门狗、合成模式、停机
│  ├─ snapshot.c              # Highlighter JSON Lines 编码、系统电量、枚举/来源映射
│  ├─ pipe_io.c               # stdout 有界队列 + stdin 命令泵（refresh/stop/EOF）
│  ├─ sha256.c                # 行 ID 摘要（原始设备 key 不出进程）
│  ├─ buffer.c / smoke.c      # 缓冲与无硬件自检
├─ vendor/octans/             # 固定版 Octans core/engine/include/tests（见其 UPSTREAM.md）
└─ bin/                       # 构建产物，只含 exe
```

宿主与引擎的边界：引擎只在工作线程被 `octans_engine_poll()` 调用，`get_devices()` 也在同一线程读取，避免与写入的 merge 状态竞争。stdout 由独立 writer 线程消费有界队列，刷新回执不会普通快照覆盖。stdin 阅读线程在 `stop`/EOF 时先置停止标记，工作线程每轮循环同时检查该标记，避免停机瞬间再开一轮 poll。

## 3. 与既有契约的兼容

- 文件名、开发/打包路径、`--watch --state-dir <abs>`、`refresh <id>`、`stop`、JSON Lines schema、`loading → ready/partial`、45 s 心跳、刷新回执 `complete|partial`、退出码 2/3/4 与 stderr 诊断码全部保留。
- `--version` 仍输出 `HighlighterDeviceBattery 1`；`--smoke` 保留无硬件自检；`--smoke-pipe` 用真实线程/管道路径跑合成快照。
- 行 ID 继续用 SHA-256 摘要（沿用旧实现隐私约定），Electron 再以进程内 HMAC 投影给渲染器。
- 刷新预算：Octans poll 同步且不可取消，宿主在收到 `refresh` 时开始 poll，8 s 内完成则回 `complete`；超时由看门狗用上一份快照回 `partial`，随后 poll 完成时再推普通快照。主进程的 17 s 兜底与 5 s 冷却仍在。
- 停机：poll 不可取消；父进程 2.8 s 强杀前，sidecar 自身 2 s drain 后以 `drain-timeout`(4) 退出；空闲时 stop 实测 95 ms 退出 0。

## 4. 关键取舍

1. **state-dir 沙箱**：给 vendored `octans_config_t` 增加 `state_dir` 字段，`engine.c` 的 `config.ini`/`devices.ini` 改写到 `--state-dir` 下（P1/P2，见 `native/device-battery/vendor/octans/UPSTREAM.md`）。主程序不再创建或读取 `%APPDATA%\Octans`。命名互斥体 `Local\OctansHidPollMutex` 保留，与用户已安装的 Octans 串行化 HID 轮询，避免抢同一个接收器报告。
2. **系统电量**：Octans 不含本机电池，宿主用 `GetSystemPowerStatus` 复刻旧实现的 `state/percent/acOnline/charging` 解码。
3. **枚举映射**：kind/conn/power_state/brand → Highlighter 的 `kind/source/charging/estimated/stale`；`parts` 恒为 `[]`。
4. **启动超时**：本机 BrimDeck 首次枚举约 1–2 s，Octans 冷 poll 实测 11.8 s（2.4G 接收器；协议等待为主），把主进程 `START_TIMEOUT` 从 15 s 提到 30 s，避免慢机器上误报 `unavailable`。页面在等待期间显示 loading。
5. **丢失的覆盖**（本轮明确不迁移）：BLE GATT 分项（左/右/盒）、Apple 邻近广播、Phone Link 卡片、`phone` 设备类型；蓝牙改读 Windows `DEVPKEY_Bluetooth_Battery` 缓存，可能滞后。相同 VID:PID 的多个 2.4G 同型号设备会按 Octans 合并规则折叠成一张卡。
6. **许可**：Octans 在 About 中自声明 GPL-3.0（快照内无 LICENSE 文件），GPL-3.0 全文随附 `docs/third-party/LICENSE-Octans-GPL-3.0.txt`；来源与改动见 `docs/third-party/NOTICE-Octans-device-battery.md`。旧的 BrimDeck Apache-2.0 代码与声明随本次迁移删除。

## 5. 改动清单

- 新增：`native/device-battery/host/`（7 个 C 源文件 + 头文件）、`vendor/octans/`（31 个文件）、构建脚本重写、`vendor/octans/UPSTREAM.md`、`native/device-battery/README.md`、Octans NOTICE + GPL 全文。
- 删除：`native/device-battery` 的 C# 项目（`Program.cs`、`Protocol.cs`、`Smoke.cs`、`WatchOutput.cs`、`Loc.cs`、csproj、`global.json`、`packages.lock.json`、`app.manifest`）、`Vendor/BrimDeck.Core|Native|Tests`、BrimDeck NOTICE/LICENSE。
- 修改：`main/services/device-battery-service.js`（START_TIMEOUT）、`scripts/verify-release.ps1`（单 exe 载荷 + 拒绝陈旧 .NET 运行时）、`test/device-battery-packaging.test.js`、`test/release-gates.test.js`、`.github/workflows/{windows-ci,release,unsigned-release}.yml`（移除 4 处 `setup-dotnet`）、`README.md`、`docs/third-party/README.md`、`.gitignore`、本文件、`CHANGELOG.md`。
- 未改：`package.json` / `electron-builder*.cjs` 的 `extraResources`（`from: native/device-battery/bin` → `to: native/device-battery`，目录内现在只有一个 exe）；页面、IPC、i18n、E2E fake 路径、`test/device-battery-{service,ipc,page}.test.js`。

## 6. 验证记录（2026-12-03，本机）

- `pwsh -NoProfile -File native/device-battery/build.ps1 -Verify`：通过；vendored `test_engine.c` **1796/1796**，`--version`/`--smoke`（93 项）/`--smoke-pipe`（early EOF、active EOF、三次刷新回执 + 晚到读数 + stop）全部通过。
- `npm test`（按仓库 AGENTS.md 的受限会话配方：清除 `ELECTRON_RUN_AS_NODE`、临时目录放在仓库内、临时 spawn hook 补 `--no-sandbox`）：**3710/3710 通过**。未处理环境时同一套件有 13 项 Electron/GUI 测试失败，均为该脚本宿主的环境陷阱，与本迁移无关。
- `npx playwright test e2e/device-battery.spec.js`（fake sidecar E2E）：1 passed。
- `npm run test:coverage`：通过（critical 21 项、All files 93.76% lines）。
- `node --test test/device-battery-{packaging,service,ipc,page}.test.js test/release-gates.test.js test/release-size.test.js`：通过。
- `npm run check` / `npm run check:version`：通过（architecture / i18n / review evidence；版本 5.2.0）。
- 生产服务层实机联调（`createDeviceBatteryService` + 真实 exe，MCHOSE A7 V2 Ultra+ / K87S 2.4G）：loading → ready **11.50 s**（2 台设备）；`refresh()` 回 `complete` **6.53 s**；页面关闭 `paused` 快照保留旧读数；state dir 创建成功；无 invalid-output / 无重启。
- 资源：进程 WS 18.2 MiB、private 3.6 MiB、14 线程；22.0 s 内 CPU 62 ms；空闲 stop 99 ms 退出 0，poll 中 stop 2 s 后退出 4（与旧实现 drain 语义一致）。
- 沙箱：带 `--state-dir` 运行时 `%APPDATA%\Octans` 未被创建或改写（对比测试前后的目录/文件时间）。
- 尚未执行：`npm run build:native` 全量（会 stop 用户正在运行的 Highlighter，未在本会话执行）、`npm run verify:package`（需完整安装包构建与真实桌面）、GitHub CI、多设备真机矩阵（BLE/耳机/手柄/睡眠唤醒）。

## 7. 风险与后续

1. **许可分发**：GPL-3.0 全文与来源声明已随仓库提供；若后续确认 Octans 的实际授权与声明不一致，需要按上游授权重新评估。
2. **慢 poll**：本机刷新一次完整轮询 6–21 s（MCHOSE 接收器/协议重试），已由 8 s 刷新回执预算与 30 s 启动超时兜底；如需更快，需要改 Octans 协议重试策略，超出本次“迁移”范围。
3. **覆盖回退**：BLE 分项、Apple 广播、Phone Link、`phone` 类型不再上报；页面仍保留对应 i18n/字段，后续如需要可单独补一个补充采集器。
4. **真机验收**：需要用户在目标设备上按 `docs/plans/2026-11-20-device-battery-monitor-plan.md` 的实机清单重测：连接方式、读数、断连/重连、离页停止、睡眠唤醒、与已安装 Octans/MCHOSE HUB 共存。
5. **CI 首次运行**：workflow 与打包测试已同步，但未在 GitHub Runner 上实际跑过。
