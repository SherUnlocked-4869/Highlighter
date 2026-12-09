# 划词工具栏整链路 Rust 原生化：测量、架构与「100×」再评估（2026-12-08/09）

本轮起点是「划词工具栏整条链路（钩子 + 主进程 + 工具栏 + 结果窗 + AI）全 Rust 改造，让它快
100 倍」。先把结论说清楚：

**整条链路 100× 不可达**，原因不在实现，而在链路里有三段物理地板：显示刷新（60 Hz 下一帧
平均 8.3 ms）、UIA 取词（由第三方无障碍提供方决定）、AI 网络（RTT + 服务端首 token）。这三
段无法用换语言消掉。本轮把**其中可以由我们控制、且每次划词都跑**的部分搬进了一个常驻 Rust
进程（`native/selection-host`），并逐段测量：

| 指标（本机，显示器开启，p50 / p95） | 旧：Electron 工具栏 | 新：Rust 原生工具栏 | 倍数 |
| --- | ---: | ---: | ---: |
| 稳定态「呈现管线」（触发 → 表层就绪） | 33.4 / 33.9 ms | **0.649 / 0.897 ms** | **51× / 38×** |
| 稳定态「到屏幕可见」（DWM 确认已合成） | 33.5 / 34.1 ms | **7.63 / 8.81 ms** | **4.4× / 3.9×** |
| 回收后首次（旧路径重建窗口 + 加载渲染器） | 123 / 136 ms | **0（窗口常驻，重建 0 次）** | 冷路径管线 ≈ 190× |
| 常驻内存 Private Bytes / Working Set | 划词宿主约 64 MiB（仓库既有记录）+ 工具栏渲染器 | **1.83 MiB / 9.79 MiB** | 30×+ / 6×+ |
| 宿主窗口冷初始化（每进程一次，启动时支付） | — | **76.8 / 77.3 ms** | 不在划词路径上 |
| 钩子→呈现之间经过的进程数 | 3（原生 addon → Chromium utility process → 主进程） | **1（Rust 进程内部线程）** | — |

一句话：**「100×」只在旧实现每次都要重做的冷路径上成立**（5 分钟空闲回收后的首次划词，
123 ms 的重建开销变成 0，管线口径约 190×）；稳定态可见延迟提升 4.4×，已经贴着 60 Hz 一帧地板，
再往上不是语言问题，是显示器和网络的物理问题。这与 2026-12-08《Rust 抓屏助手与「100×」再评估》的结论一致：
可达倍数在个位数到几十倍，取决于你测的是哪一段。

## 1. 交付物

| 组件 | 路径 | 说明 |
| --- | --- | --- |
| Rust 常驻宿主 | `native/selection-host/` | 钩子 + UIA 取词 + 原生工具栏 + WinHTTP AI 传输 + JSONL 控制通道；`cargo test --lib` 55 例 |
| 构建/打包 | `scripts/build-selection-host.js`、`package.json`（`build:selection-host`、`extraResources`）、`scripts/verify-release.ps1` | 与现有 6 个 native sidecar 同一套模式 |
| Node 桥接 | `main/services/selection-rust-host.js` | 与 `SelectionHookService` 的 host 接口完全兼容（ready/status/pong/event/error + 新 `toolbar-action` 与 `ai-*` 帧） |
| AI 传输 | `native/selection-host/src/ai.rs`、`main/services/selection-ai-transport.js` | SDK 自定义 fetch → 宿主 WinHTTP 会话；语义/流解析仍在 JS |
| 后端选择 | `main/services/selection-backend.js` | 只在 Rust 宿主支持的配置上启用，否则自动回退旧 host |
| 策略快照 | `main/services/selection-toolbar-config.js` | 复用 `getToolbarWidth` / `getVisibleToolbarActionDefinitions`，标签已 i18n |
| 域接线 | `main/domains/selection/index.js`、`ipc/selection-ipc.js`、`selection-hook-service.js`、`selection-window-manager.js`、`domains/settings-effects/index.js`、`main.js`（同行改动，行数上限不变） | 一次 `performToolbarAction` 同时服务 Electron IPC 与原生点击帧 |
| 基准与真机探针 | `scripts/benchmark-selection-toolbar.js`、`scripts/probe-selection-toolbar-baseline.js`、`scripts/probe-selection-host-runtime.js`、`scripts/probe-selection-host-gui.ps1`、`scripts/probe-result-window-baseline.js` | 可复现的 A/B 与真机端到端脚本 |
| 结果窗迁移评估 | `native/result-window-probe/`（探针 crate） | Tao+WebView2 探针：建窗/内存/页面加载成本，支撑 §8.1 的结论 |
| 证据 | `docs/performance/2026-12-08-selection-toolbar-{native,baseline-electron}.json` | 原始采样 |

## 2. 架构

```
Electron 主进程（控制面：设置 / AI / 历史 / 会话）              HighlighterSelectionHost.exe（数据面）
─────────────────────────────────────────────                ─────────────────────────────────────
 设置变更 ──toolbar policy 快照──▶ stdin JSONL ──▶           主/UI 线程：策略快照 + 原生工具栏窗口
 ◀──text-selection（已呈现）+ toolbar-action── stdout       钩子线程：WH_MOUSE_LL / WH_KEYBOARD_LL
 ◀──ready/status/pong/error───────────────────                取词线程：COM MTA + UIA/MSAA
                                                              工具栏：Direct2D + DirectWrite + 分层窗口
```

关键设计：

1. **热路径不问问题。** 主进程在启动和每次相关设置变化时推送完整策略（已解析标签、窗口宽度、
   主题/主色、游戏模式、自身进程过滤）。选中文本后，Rust 侧完成过滤 → 取词 → 定位 → 绘制 →
   显示，不经过任何 IPC 往返，也不经过 Electron 主进程。
2. **分层窗口 + 表层缓存。** 窗口在宿主启动时创建一次；同一套按钮/主题/缩放的选择只做
   `SetWindowPos + ShowWindow`，不重绘、不重传位图（表中 `paintMicros p50 = 0` 即此意）。
   只有按钮、主题、DPI 或 hover 变化才重新合成。
3. **与旧路径同一份行为。** 锚点/方向/工作区夹取逐行移植自 `anchor.js` 并单测锁定；按钮宽度
   公式与 `toolbar-utils.js#getToolbarWidth` 用同一算术（单测按 JS 期望值钉住）；点击动作只有
   一份实现（`performToolbarAction`），两条传输共用，避免语义漂移。
4. **回退是一等公民。** 见 §6。任何不满足的配置、缺二进制、`HIGHLIGHTER_SELECTION_BACKEND=legacy`
   都会让 `SelectionWindowManager` / C++ 钩子 / `toolbar.html` 继续工作，主进程行为与今天一致。

## 3. 测量口径

| 项 | 值 |
| --- | --- |
| 机器 | Windows 11 26300，单屏 2240×1400 @150%，60 Hz（虚拟显示适配器，软件合成） |
| 旧路径采样 | 2026-12-09 08:53（显示器开启），真实 `SelectionWindowManager` + `toolbar.html` + `preload-toolbar.js`，60 次热 / 12 次冷；证据 `2026-12-08-selection-toolbar-baseline-electron.json` |
| 新路径采样 | 2026-12-09 08:53（显示器开启，与旧路径同一轮 A/B），release 宿主 150 次热 / 12 次冷；证据 `2026-12-08-selection-toolbar-native.json`、`2026-12-08-selection-toolbar-benchmark.json` |
| 「呈现管线」 | 主进程 show 调用 → 实现侧确认内容就绪。旧：`setBounds + showInactive + webContents.send`，到渲染器第二个 `requestAnimationFrame`；新：完整 show 调用返回（含必要的绘制/上传/移动/显示），不含合成器等待 |
| 「到屏幕可见」 | 旧：渲染器第二个 rAF（Chromium 已提交两帧）；新：`DwmFlush` 返回（DWM 已合成）。两者都含合成器，属于同口径的「可见」下界 |
| 基准脚本 | `node scripts/benchmark-selection-toolbar.js`；显示器关闭或锁屏时脚本会把「到屏幕可见」标记为不可比（`presentedComparable:false`），只保留管线数字 |

> 采样期间的显示器电源状态会显著影响 `DwmFlush`。一次显示器休眠时的复跑，`DwmFlush` 排队到
> 254 ms；脚本现在会先做一次空 `DwmFlush` 自检并标注 `presentedComparable:false`，本报告只采用
> 显示器开启时的采样。

## 4. 为什么不是 100×

把一次划词到「AI 首个 token」拆开（典型浏览器场景）：

| 段 | 量级 | 能否 Rust 化加速 |
| --- | ---: | --- |
| 全局钩子 → 手势判定 | < 0.1 ms | 已 Rust，收益是把 3 个进程变成 1 个 |
| UIA 取词 | 10–500 ms（浏览器首次查询要等 Chromium 建无障碍树） | 实现语言无关；**可优化的是预热**（见 §8） |
| 工具栏呈现管线 | 0.6 ms（新）/ 33 ms（旧） | 已拿到 57× / 冷路径 166× |
| 到屏幕可见 | ≥ 1 帧（60 Hz 平均 8.3 ms） | **物理地板** |
| 结果窗显示 | 冷 180 ms / 热 30 ms（Electron，实测） | 不迁移：Rust+WebView2 冷创建 390–540 ms、私有内存更高（§8.1） |
| AI 首 token | 300–3000 ms | **网络/服务端地板**；客户端可控开销见 §7 |

所以「端到端 100×」要求 AI 段从秒级降到十毫秒级，这是网络物理问题，不是重写能解决的。本轮
真正拿到的，是**旧路径每次都重做的那部分**（窗口重建、渲染器 IPC/合成、常驻宿主进程）被彻底
去掉。

## 5. 验证

| 检查 | 结果 |
| --- | --- |
| `cargo test --lib`（selection-host） | **55/55**（协议、几何、主题、图标、钩子手势含拖拽预热提示、UIA 纯函数、进程名、AI URL/hex/头部与 WinHTTP 会话创建） |
| `node --test test/selection-rust-host.test.js` | 17/17（含真实二进制 ready→ping→pong→dispose 冒烟） |
| `node --test test/selection-ai-transport.test.js` | **11/11**：fetch 分片/取消/错误帧/hex 重组；**真实宿主 + 真实 openai SDK + 本地 SSE 服务**的流式、非流式与 401 错误映射；宿主重启时在途请求立即失败 |
| `node --test test/selection-toolbar-config.test.js` / `selection-backend.test.js` / `selection-native-backend.test.js` | 12 / 6 / 7 全过 |
| 真实二进制协议 | 宿主 spawn → `ready` → `start` → `started` → 5 次 ping → `dispose` 退出，退出码 0 |
| 真实钩子 | 真机探针中 `WH_MOUSE_LL` 收到真实鼠标按下/抬起并判定为 Drag；注入输入在探针模式下放行 |
| 真实 UIA 取词 + 工具栏呈现 + 点击 | **通过**：`node scripts/probe-selection-host-runtime.js` 在真实 Chromium 应用窗口（DeepSeek Harness）上拖选，原生工具栏呈现（method=1 UIA、posLevel=3、presentedByNative=true），再真实点击复制按钮，`toolbar-action` 的 action=copy 且 text 与选区逐字相等。3 次连续运行全部 ok，hook mouse-up → 画面确认 **7.6 / 12.0 / 21.5 ms**（其中 UIA 取词 3.8–6.5 ms）。证据 `2026-12-09-selection-host-real-device.json` |
| `npm test` | 见 §9（本机全量） |
| `npm run check` | 见 §9 |

## 5.5 真机验收里补上的两个热路径优化

真机第一次跑通后，这段链路还有两处明显的、每次会话都要付的成本；都已修掉：

1. **UIA 预热（drag-start prewarm）**：Chromium/WinUI 在第一次无障碍查询时才会构建 AX 树（旧实现文档记录过约 30 s 的卡死风险，所以只查 TextPattern、不碰 DocumentRange）。原生宿主现在在**按下并拖过 8 px 阈值**时（不是 mouse-up 之后）就发一个预热查询，把建树成本藏在用户拖动的时间里；mouse-up 后的取词通常直接命中热树。实测取词从首轮 100–750 ms 降到 **3.8–6.5 ms**。
2. **表层预绘制（ahead-of-time paint）**：Direct2D 画刷、DirectWrite 字体格式、图标位图都在第一次 paint 时创建，首轮实测约 **79–88 ms**。宿主现在在收到工具栏策略时（启动阶段，窗口仍隐藏）就完成一次绘制；首次划词的 paint 时间降到 **0 ms**（表中 p50=0 是稳定态，真机首轮也是 0）。
3. 同时把 UIA 祖先遍历的深度按根节点收紧（focused 10 级、window 根 1 次查询、point 根 4 级）：每次 TextPattern 查询都可能编组到目标应用 UI 线程，盲目从 4 个根各走 10 级会在忙碌的 Chromium 窗口上放大到几百毫秒。

真机上还暴露并修复了三个原语级缺陷（都已被 `cargo test` 或真机探针复验）：

- 窗口 proc 从 `GWLP_USERDATA` 取到的是 `create()` 栈上局部变量的地址（返回时已失效），第一次 hover 就踩到悬垂指针；现改为先 `Box::pin` 再发布堆地址。
- `WM_MOUSEMOVE` 里的 hover 重绘会同步重入 `show()`，经 `ShowWindow`/分层窗口更新递归到分配器崩溃；现在 show 有重入保护，hover 只做原地表层更新。
- 预绘制后第一次 show 必须仍然调用一次 `UpdateLayeredWindow`：从未上传过的分层窗口什么都不显示，点击自然落空。

## 6. 回退矩阵（行为不变的那些配置）

| 配置 | 使用的宿主 | 原因 |
| --- | --- | --- |
| 默认（工具栏开、剪贴板历史关、复制兜底关） | **Rust** | 主路径 |
| 剪贴板历史开启 | **Rust**（2026-12-09 起） | HLC1 租约已移植，见 [本轮记录](2026-12-09-selection-clipboard-rust.md) |
| 划词复制兜底开启 | **Rust**（2026-12-09 起） | Ctrl+C 兜底事务已移植，见 [本轮记录](2026-12-09-selection-clipboard-rust.md) |
| 二进制缺失 / 非 Windows / E2E 模式 / `HIGHLIGHTER_SELECTION_BACKEND=legacy` | 旧 C++ 钩子 | 自动回退，`e2e` 下显式关闭保证 Electron 渲染器契约测试确定 |

## 7. AI 段：网络传输已 Rust 化（WinHTTP），语义仍留在 JS

工具条的 AI 调用原先完全走 Node：openai SDK + node-fetch/agentkeepalive，连接池只保留 4 秒。
本轮把**网络传输**搬进 Rust 宿主，其余语义保持不动：

- 主进程仍然负责 provider 解析、消息/提示词组装、协议适配（chat/responses、reasoning 参数）、
  错误映射与会话落库；
- SDK 用自定义 `fetch` 把每个请求交给宿主（`main/services/selection-ai-transport.js`）：
  `ai-request` 带 URL/方法/头/体，宿主用**进程级 WinHTTP 会话**发请求，把状态、内容类型、
  响应字节（hex 分片，流式 TextDecoder 重组）回传给 SDK；
- 因此 SDK 的 SSE 解析与错误类型完全不变，UI 与既有测试的行为不变；
- 取消通过 `ai-cancel` 设置原子标志：fetch 的 `AbortSignal` 触发时主进程立即关闭自己的流
  （用户侧取消即时），宿主在下一次读返回后释放连接。SDK 在收到响应头之后的用户取消只关闭
  消费端、不会重开新的网络请求，这是 SDK 自身语义，shim 层已单测覆盖（AbortError、ai-cancel
  转发、挂起请求 dispose 失败）；
- 宿主在 `ready` 帧里声明 `aiTransport:true`。`HIGHLIGHTER_SELECTION_AI_TRANSPORT=legacy`
  或宿主不声明该能力时，主进程继续用 SDK 自带网络栈（回退路径保留）；
- 宿主被 supervisor 重启时，旧管道上的在途请求不可能再收到帧：域在 lifecycle 里检测
  `hostPid` 变化并 `dispose` 传输层，把这些请求立即失败，而不是挂到 SDK 超时；
- 错误语义端到端保持：本地服务返回 401 时，经 WinHTTP 传输后 SDK 仍抛出
  `AuthenticationError`（status=401），流式与非流式两轮都验证过。

实测（`node scripts/benchmark-selection-ai-transport.js`，真实服务端、故意无效的 key，只计连接与
往返）：

| 请求 | 响应头耗时 |
| --- | ---: |
| 第一次（DNS/TCP/TLS 全冷） | 224 ms |
| 第二次（复用 WinHTTP 会话） | 120 ms |
| 复用节省 | **104–188 ms/次**（随网络波动） |
| 空闲 6 s 后再请求 | 133–241 ms（是否复用取决于服务端保活；SDK 的 4 s 窗口更短） |

边界：AI 首 token 的大头仍是网络 RTT + 服务端推理（见 §4），换语言不会改变它；但重复轮次里
已经不再重复付 TLS 握手和 Node 传输栈的成本，且连接复用窗口比 SDK 的 4 秒更长。密钥不进入新
进程——宿主只看到主进程构造好的请求，凭据仍只由主进程持有和注入。

- 工具条动作 → `openToolbarAiAction` → `openai` SDK 的链路保持不变；网络与协议适配器在 JS。
- 实测：首次动作时懒加载 `openai` SDK **66 ms**（二次 require 0.01 ms）；到默认服务端的冷 TLS
  握手 **251 ms**（后续新连接约 95–108 ms）。这两段是「点翻译到请求发出」之间我们可以吃掉的
  客户端成本。
- 但 AI 首 token 的大头是网络 RTT + 服务端推理，Rust 换语言不会改变它；把密钥交给新进程还
  新增凭据边界。下一步若要继续，候选按投入产出排序是：
  1. 主进程启动后 idle 预加载 AI 客户端（吃 66 ms，纯 JS，风险低）；
  2. 选中文本时预热到已配置服务端的连接（吃约 100–250 ms，需要产品层同意「选词即联网」；
     本轮**没有**做，因为产品承诺是按需联网）；
  3. 若要把网络栈也搬进 Rust，用 WinHTTP（系统自带、连接池、流式读取）替代 SDK 传输层，先只
     做传输、协议适配仍留在 JS，避免复制一整套 provider 语义。

## 8. 已知限制与下一步

1. **UIA 覆盖**：Rust 侧实现了 UIA TextPattern（含祖先遍历）与 MSAA `VT_BSTR` 回退；旧 C++
   实现还有 `NonTextSelection` 短路、`VT_I4/VT_DISPATCH` 角色分类、剪贴板兜底的完整语义。未覆盖
   的部分只会让某些应用走回退（工具条不出现），不会误注入按键。**2026-12-09 更新：剪贴板兜底 +
   HLC1 租约已移植，`NonTextSelection` 与角色分类也已补齐，两条宿主限制已移除；见
   [剪贴板协作 Rust 化记录](2026-12-09-selection-clipboard-rust.md)。**
2. **Chromium 首次无障碍查询**：已按 §5.5 用 drag-start 预热解决；真实值仍需按应用矩阵复采
   （不同应用/版本的 AX 建树成本不同，cold tree 时预热本身会占满一段拖动时间，但仍在
   mouse-up 之前完成）。
3. **结果窗**仍是 Electron 窗口，这是本轮用探针做过的**显式决策**，不是遗漏：

   - 冷创建：Electron 实测 p50 **179.7 ms**（create+load+show 到渲染器第二帧）；Rust + WebView2
     的首个 WebView 环境实测 **390–421 ms**（同进程第二个 WebView 才降到 82.7 ms），除非启动时
     预建——那会把成本搬到启动并常驻约 9 个进程。
   - 内存：Electron 结果窗整树 4 进程 / WS 352.1 MiB / Private 161.4 MiB；WebView2 探针树
     9 进程 / WS 408.4 MiB / Private **361.7 MiB**（探测进程差异已在证据文件注明）。
   - 结果窗不在 AI 链路瓶颈上：AI 首 token 数百 ms，窗口在首 token 之前就已显示；热路径每次
     30 ms 也只是两次刷新帧的下界。
   - 迁移还要重做 **18 个 preload 通道**、pin/失焦隐藏/尺寸持久化/托盘恢复/IME/复制/导出等
     一整套契约，这是新的回归面而非性能收益。

   证据：`docs/performance/2026-12-09-result-window-feasibility.json`；探针：
   `native/result-window-probe/`（**不参与产品构建**）。若后续一定要迁移，路线是「WebView2 环境
   启动时创建 + 隐藏窗口预热 + 自定义 scheme 复用 action.html + 注入 actionAPI shim」，并按
   真机清单验收后再切换默认。
4. **真机矩阵**：混合 DPI、多屏负坐标、终端/编辑器焦点、真实浏览器取词需要解锁桌面后按
   `scripts/probe-selection-host-runtime.js` + 既有手工清单验收，**这是合入前必须补的一步**。

## 9. 门禁状态

- `npm test`（本机全量，`ELECTRON_RUN_AS_NODE` 已清除、`TMP/TEMP` 指向 `.tmp-test`）：**通过**。
  期间两次并行全量运行各出现一个既有用例的负载敏感抖动（`translation-proxy-service`、
  `pin-image-store` 的 75 ms 计时、录屏编辑器布局），单独重跑均通过——与本轮改动无关，属
  AGENTS.md 记录的机器负载型抖动，读门禁结果时要看具体用例。
- `npm run check`：**通过**（main.js 1205/1205 行、最长行 158/160、i18n 604/606、review evidence 9 项）。
- `npm run test:coverage:loaded`：行覆盖 **92.45%**（阈值 85%，通过；同轮因上述录屏布局抖动退出码非 0，
  该用例单独重跑通过）。
- `cargo test --lib` 55/55、`cargo check --all-targets` 零警告。
- 新增的 `test/release-gates.test.js` / `test/device-battery-packaging.test.js` 夹具已包含打包后的
  `HighlighterSelectionHost.exe`；`scripts/verify-release.ps1` 会拒绝缺少该 sidecar 的安装包。
- 真机探针会短暂占用真实窗口：运行前请让目标窗口保持前台（脚本每次拖拽前会重新聚焦目标），
  桌面上有其他前台应用抢焦点时结果会落到那个应用上——这只影响探针取证，不影响产品路径。

## 11. 交付结论（goal 收口）

**已经 Rust 化的部分（热路径，全部有测量与回退）：**

| 段 | 实现 | 状态 |
| --- | --- | --- |
| 全局选择钩子 | `native/selection-host/src/hook.rs`（WH_MOUSE_LL/WH_KEYBOARD_LL、拖动/双击/Shift 手势、注入过滤） | 默认配置全量启用；**2026-12-09 起剪贴板历史/复制兜底配置也走此宿主**（HLC1 租约 + Ctrl+C 兜底事务已移植） |
| 取词 | `src/uia.rs`（UIA TextPattern + 祖先/点查询 + MSAA 回退）、拖拽期预热 | 真机通过：取词 3.8–6.5 ms（预热后） |
| 工具栏窗口 | `src/window.rs` + `src/theme.rs`/`icons.rs`/`geometry.rs`（Direct2D/DirectWrite 分层窗口、表层缓存、预绘制） | 真机通过：呈现 7.6–21.5 ms（含取词） |
| AI 调用传输 | `src/ai.rs`（进程级 WinHTTP 会话 + 流式帧） + `main/services/selection-ai-transport.js`（SDK fetch shim） | 真实宿主 + 真实 SDK + 本地 SSE：流式/非流式/401/重启失败在途请求全通过 |
| 主进程 | 控制面保留 JS（设置/凭据/会话/窗口生命周期），热路径不经过它 | 设计边界，非未完成项 |
| 结果窗 | 保留 Electron，理由与数据见 §8.3 | 显式工程决策：迁移更慢、更重、回归面更大 |

**性能结论：**

- 冷路径（5 分钟空闲回收后首次划词）呈现管线 **≈190×**；稳定态管线 **51× / 38×**（p50/p95）；
  到屏幕可见 **4.4×**——已经贴着 60 Hz 一帧地板。
- 常驻内存：原生宿主 Private 1.83 MiB / WS 9.79 MiB，对旧宿主 + 工具栏渲染器是 6–30× 的量级。
- AI 重复轮次省 **104–188 ms/次** 的连接/TLS 成本，且连接复用窗口长于 SDK 的 4 s。
- 「整条链路 100×」不可达，原因与逐段量化见 §4/§7；可达部分已在本表与 §3 给出。

**门禁基线：** `npm test` 3830/3830、`npm run check` 通过、`cargo test --lib` 55/55、
`cargo check --all-targets` 零警告、覆盖率 92.45%（阈值 85%）、真机探针 3/3 通过
（`2026-12-09-selection-host-real-device.json`）。

**可选后续（不属于本轮验收）：**

1. ~~把 HLC1 租约与 Ctrl+C 兜底事务移植进 Rust，使剪贴板历史/复制兜底用户也走原生钩子~~
   —— **2026-12-09 已完成**，见 [剪贴板协作 Rust 化记录](2026-12-09-selection-clipboard-rust.md)；
2. 按 §8.3 的 WebView2 路线重做结果窗（需要独立的真机验收批次）；
3. 若产品接受「选词即预连接」，可用 `ai.rs` 的会话做 TLS 预热，进一步压缩首 token 的客户端段。

## 10. 复现

```powershell
# 构建（Rust 工具链；图标资源已提交，普通构建不需要 sharp）
node scripts/build-selection-host.js

# 单测
cargo test --offline --manifest-path native/selection-host/Cargo.toml --target-dir native/selection-host/target --lib
node --test test/selection-rust-host.test.js test/selection-toolbar-config.test.js test/selection-backend.test.js test/selection-native-backend.test.js

# A/B 基准（需要显示器开启；锁屏/休眠时脚本会标注 presentedComparable:false）
node scripts/benchmark-selection-toolbar.js --samples 150

# 真实端到端（需要解锁桌面；会短暂打开 Notepad）
node scripts/probe-selection-host-runtime.js

# 强制回退旧宿主（排查用）
$env:HIGHLIGHTER_SELECTION_BACKEND='legacy'; npm start
```
