# 2026-12-07 常驻资源回收：隐藏主窗与空闲缓存

> 目标：把应用在托盘常驻时的资源占用降到最低。本轮修的是"本该归还却没归还"的部分，
> 不是把 Electron 换成别的架构。1% 的字面目标为什么不可达见 §5。

## 1. 结论

- **空闲 CPU 不是问题。** 安装版托盘 30 分钟只用 2.13 个 CPU 秒（约 **0.12% 单核**），60 秒窗口
  测得 0.05–0.11 个 CPU 秒（0.08–0.18% 单核）；没有轮询热点，也没有缓慢增长。
- **内存稳态是 329.7 MiB，瞬态是 396.8 MiB。** 31 个一分钟样本里整树私有提交稳定在 328.7–330.2
  MiB（隐藏窗已回收）；抓到隐藏主窗仍在的瞬态时为 396.8 MiB，多出 renderer 32.3 MiB、GPU 29.1 MiB。
- **隐藏主窗有两条路从不回收 renderer。** `window:close` 会 arm 回收器，但托盘/快捷键的
  `mainWindow.hide()` 不会；忙状态（截图编辑器、长截图、数据根迁移）在 5 分钟到点时跳过后也
  没有通知补排。结果是隐藏主窗的 renderer（45–52 MiB）可能整场会话都在。
- **本轮修复后**，托盘隐藏路径的整树私有提交在 5 分钟后从 405.2 MiB 降到 **265.1 MiB**，
  renderer 数量 2 → 0（同一台机器、同一份隔离配置、AB 各一次完整轨迹）。
- **AB 对照**：同一场景、每次全新数据根。`master` 隐藏后 330 秒仍是 312.0 MiB / 1 个 renderer
  （孤儿主窗），本分支 265.1 MiB / 0 个 renderer，差 **46.9 MiB**；修复前这个 renderer 不会自己消失。
- **三轮开关浸泡**：每轮隐藏 320 秒后都回到 0 个 renderer（265.2 / 277.7 / 272.8 MiB），
  差异只在 GPU 进程 ±12 MiB 的波动，browser 与划词宿主稳定，没有随开关次数增长。
- **GPU 进程的 60 MiB 常驻无法由应用侧归还**：第一个窗口显示前 67.8 MiB，显示并销毁后
  126.8–135.9 MiB，10 分钟空闲后仍是 132 MiB，专用显存 70.4 MiB。这是 Chromium 显示合成器的
  常驻成本，不是本项目的泄漏（§3.3）。

## 2. 测量方法

- 采样器：`scripts/memory-snapshot.js`（只读，按进程树取 Private Bytes / 专用显存）。
- 安装版：`D:\Program Files\Highlighter` 5.2.0，用户数据根 `E:\document\highlighter`（200 条历史），
  托盘稳态；单次 8 样本 × 2 s、60 秒 CPU 差、30 分钟 × 1 分钟三条轨迹。
- 开发版：本仓库 `master` / 本分支，`PORTABLE_EXECUTABLE_DIR` 指向隔离数据根，
  `--start-to-tray --inspect=<port>` 启动；通过 CDP 打开主窗、移到副屏、隐藏、等待回收。
  同一场景 AB 各跑一次，数据根每次全新。
- 口径：所有数字都是进程私有提交（Private Bytes）之和；工作集求和会重复计算共享页，
  只用于说明"任务管理器里看起来很大"的原因。

### 2.1 安装版 30 分钟托盘轨迹

31 个样本（60 s 间隔，主进程父链）：整树私有提交 329.7 MiB 起止相同，**最低 328.7 / 最高 330.2**
（波动 0.5%），没有缓慢增长；同期 CPU 共 2.13 s（browser 1.11、GPU 0.80、划词宿主 0.17、
Network 0.05），折合 **0.12% 单核**。这条轨迹里隐藏主窗的 renderer 已被回收（进程表无 renderer），
所以 329.7 MiB 是"隐藏窗已回收"的稳态；另一次 8 样本采样抓到隐藏窗仍在的瞬态，整树 396.8 MiB
（多出 renderer 32.3、GPU 高 29.1、browser 高 5.7）。本轮修的就是让所有隐藏路径都能走到这个稳态。

## 3. 发现

### 3.1 隐藏主窗的两条回收缺口

| 路径 | 修复前 | 代价 |
| --- | --- | --- |
| 托盘/快捷键 `hide()` | 从不 arm 回收器 | renderer 45–52 MiB 常驻整场 |
| 截图/长截图/迁移忙时到点跳过 | 只记 miss，无通知 | 同上，且 `docs/performance/2026-12-02-runtime-resource-investigation.md` 已实测 30 分钟仍在 |

### 3.2 空闲后仍被缓存持有

- OCR `resultCache`（12 条识别结果）在空闲停 sidecar 时不清，`stop({ clearCaches })` 才会清；
  但那条路径同时会清 `validatedModelHashes`，下次启动要重新哈希模型（实测 +576 ms），
  所以空闲停只应清结果缓存。
- Everything `resultCache`（最多 24 组查询结果）在 `shutdownSidecar()` 后仍留在内存里，
  而 sidecar 已经停了，命中它只能先重启 sidecar。

### 3.3 GPU 进程的常驻不是泄漏，但回落滞后且不彻底

同一实例、0 个窗口时 GPU 私有 67.8 MiB；打开一次主窗后 128–136 MiB，销毁窗口 10 分钟后仍为
132 MiB。安装版 30 分钟轨迹里 GPU 则从隐藏窗仍在时的 153.6 MiB 回落到 124.5 MiB（−29.1），
专用显存 27.9 MiB。也就是说：窗口（renderer 与其合成表面）消失后 GPU 会延迟回落一部分，但仍
比"从未开过窗口"的 67.8 MiB 高约 57 MiB，回落时机不受应用控制。安装版 153.6 MiB 是这条曲线
加用户数据页的结果。

## 4. 改动

| 文件 | 改动 |
| --- | --- |
| `main/services/main-window-hints.js`（新） | 每个窗口 `hide` 时若它是主窗就 arm 回收器；`closed` 时延后一 tick 发一次 work-idle 提示 |
| `main/services/main-window-reclaimer.js` | 新增 `notifyWorkIdle()`：只复活 `main-busy` 造成的 miss，其余跳过仍不重试；装配层接上 hints |
| `main.js` | 装配处传 `app`，由 hints 模块接线（main.js 仍在 1205 行上限内） |
| `main/services/ocr-service.js` | 空闲停 sidecar 前清 `resultCache`，保留模型摘要记忆 |
| `main/services/everything-service.js` | `shutdownSidecar()` 清 `resultCache` |

测试：`test/main-window-reclaimer.test.js`（work-idle 提示、窗口替换/销毁、非 busy 跳过不复活、
hints 模块的 arm/hint/异常路径）、`test/ocr-service.test.js`、`test/everything-service.test.js` 共
新增 7 个用例，相关文件 134/134 通过。

### 4.1 AB 轨迹（隔离数据根，`scenario-hide.js`）

| 阶段 | master | 本分支 |
| --- | ---: | ---: |
| 托盘基线（启动 4 s） | 285.5 MiB / 1 renderer | 290.3 MiB / 1 renderer |
| 打开主窗 | 404.5 MiB / 2 | 405.9 MiB / 2 |
| `hide()` 后 1.5 s | 404.1 MiB / 2 | 405.2 MiB / 2 |
| 再等 330 s | **312.0 MiB / 1** | **265.1 MiB / 0** |

托盘基线里的 1 个 renderer 是启动时预建的划词工具栏（5 分钟未显示自行销毁）；`hide()` 是托盘/
快捷键路径，不经过 `window:close`。

### 4.2 三轮开关浸泡（同一实例连续开/关）

| 轮次 | 打开时 | 隐藏 320 s 后 | 隐藏后 renderer |
| --- | ---: | ---: | ---: |
| 1 | 401.1 MiB / 2 | 265.2 MiB | 0 |
| 2 | 330.3 MiB / 1 | 277.7 MiB | 0 |
| 3 | 330.6 MiB / 1 | 272.8 MiB | 0 |

每一轮都回到 0 个 renderer；三轮的整树差全部落在 GPU 进程（127.0 / 138.6 / 134.5 MiB，±12 波动，
非单调增长），browser 89.9–90.7、划词宿主 26.3–26.5 稳定。第 2、3 轮打开时的 1 个 renderer 是主窗，
预建的划词工具栏只在启动后的第一个 5 分钟存在。

## 5. 1% 为什么不可达

| 组成 | 托盘空闲实测 | 能否再降 |
| --- | ---: | --- |
| Electron 主进程 | 87–116 MiB | 否（V8 + Chromium 原生） |
| GPU 进程 | 68–153 MiB | 只有关硬件加速 |
| 划词宿主（Electron Utility） | 26–67 MiB | 只有原生化/退出 |
| Network Service | 12 MiB | 否 |
| Crashpad | 10 MiB | 否 |
| 渲染器（隐藏窗/预建工具栏） | 0–45 MiB | 本轮已回收 |
| OCR sidecar（热启） | 0–62 MiB | 已按空闲退出 |

整树的理论下限（全部窗口回收、助手退出、划词宿主仍在）：**约 206 MiB**（开发版隔离实测
205.8–206.0 MiB）。相对安装版稳态 329.7 MiB 是 62%，相对瞬态 396.8 MiB 是 52%，也就是说
"不换架构"最多把常驻减半。1% 即 3.3–4.0 MiB，比一个空 Electron 主进程（87–90 MiB）小一个
数量级以上。

修复后的 265.1 MiB 正好等于该场景各进程地板之和（browser 90.1 + GPU 126.8 + 划词宿主 26.3 +
Network 12.1 + Crashpad 9.8），**没有剩下可回收的项**；再往下只能换架构或砍功能。

要真正接近 1%，只有一条路：**原生托盘守护进程 + 按需启动 Electron**（托盘、快捷键、划词钩子
留在约 4–8 MiB 的 C++ 进程里，Electron 只在功能被调用时启动、用完退出）。代价是 F1 首帧
+600–900 ms（冷启动实测 599 ms 到服务就绪），并失去常驻划词/剪贴板的即时性，工作量按
`docs/plans/2026-12-06-highlighter-optimization-roadmap.md` §5.3 的划词宿主原生化估算为 6–10 人日，
且需要真机验收。另一条"把工作集 trim 到接近 0"的做法只改任务管理器读数、不改提交量，
下次交互要付出缺页代价，不建议作为产品行为。

## 6. 下一步（按收益排序）

1. 贴图"隐藏全部"后仍保留每个窗口的 renderer（29–33 MiB/窗，最多 20 窗）。改成隐藏超时后销毁、
   从 workspace 快照重建，是本仓库剩余最大的一块；风险在 placement/opacity/rotation/编辑态恢复。
2. 划词宿主 64 MiB 常驻（原生化或按需）。
3. 预建划词工具栏 5 分钟窗口期可缩到 2 分钟（每次启动省 20–30 MiB，代价是 2 分钟后首次划词重建）。
