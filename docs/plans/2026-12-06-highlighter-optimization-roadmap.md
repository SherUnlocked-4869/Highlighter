# Highlighter 优化路线图与首批开发范围

本方案供 ProjectLeader 排期、Electron/Windows 开发人员实施、QA 验收，基线为 2026-12-06 本地 Highlighter 5.2.0。
首批建议交付录制结束后隐藏主窗的回收补排，以及混合 DPI 下划词工具栏的首显修复。两个候选独立构建和验收。
最值得投入的三条机会是 OCR 批末回收的前台长尾、首次 F1 的抓屏长尾、隐藏主窗错过回收。OCR 与 F1 先做隔离对照，按各自门槛决定是否进入产品。
本次交付为开发方案和源码、夹具检查记录。整机、安装包和真实设备验收由实施批次执行。

## 1. 快照、关键假设与验收总则

- **快照。** `F:\workspace\Highlighter`，本地 `master` 的 `1969d9ec6c8ef584f86e8237ff532104d350a193`，读入时工作区干净。`package.json` 为 5.2.0，Electron 43.8.3，Sharp 0.35.5。README 首段仍称 5.1.1，设备电量章节已有 Octans 内容。版本判定以清单和本地源码为准。远端、发布包和日常安装版本未纳入判定。[仓库指南](../../AGENTS.md) · [项目说明](../../README.md#L5) · [版本和依赖](../../package.json)
- **高频假设。** 按「托盘启动或唤醒 → F1 框选、复制、OCR 或贴图 → 划词 → 找回截图或复用剪贴板」评估，排序来自产品入口与交接，缺少实际使用分布。低功耗笔记本、混合 DPI 外接屏、中文输入法和偶发慢 I/O 是验收目标。工期为含定向验证的工程人日区间，设备排队另计。Windows、Electron、托盘常驻、本地优先和显式联网开关是产品约束。交付范围限方案文件。
- **证据与通过条件。** 当前源码按可追到的生产入口确认。历史值注明环境、样本和局限。新收益均为待测，文中的门槛用于后续验收。候选须通过各自夹具和 Windows 门槛后才能独立交付。记录同包型基线与候选 SHA、包哈希、系统构建、CPU/驱动、屏幕物理尺寸及 DPI、电源模式、夹具规模和开关。每次只改变一个变量，按 AB/BA 交替。除另列样本的生命周期试验外，每配置至少 20 对有效时序样本，报告 P50、P95、最大值、失败数与剔除理由。启动每次新进程，首装单列。可见窗口默认走副屏，单屏遵守仓库指南。安装和登录项测试用隔离账户或测试机、合成图和隔离数据根。[已有整机口径](2026-12-01-repository-performance-development-plan.md#L102)
- **长时与重负载。** 涉及常驻策略时每版 5 轮 × 30 分钟，记录前 5 分钟、回收前后与末 5 分钟。托盘可响应、手动主窗首帧、首次和第二次 F1 的 P95 回退均 ≤10%。末 5 分钟应用进程树 Private Bytes 中位数增长 ≤10%，空闲 CPU 中位数 ≤0.5%（整机容量口径）。峰值按同测点汇总进程树，另报各角色、私有工作集、CPU 时间、应用 GPU 专用/共享显存、助手 PID 和释放时刻。DWM 单列，普通工作集求和会重复计算共享页。锁屏/睡眠、拔插外屏和应用退出分别验收，以唤醒或首次有效操作为起点。数据缺测须记录。[性能判定](../../main/services/performance-budget.js#L16) · [采样器](../../scripts/memory-snapshot.js#L62)

## 2. 当前生产入口与覆盖范围

| 场景 | 当前源码证据与本轮覆盖 |
| --- | --- |
| 登录、托盘、手动启动、唤醒 | `startApplication()` 先调用 `persistStartupSettings()`，手动启动创建主窗，Windows 登录参数走托盘。预建划词窗口和 OCR 热启动各受设置控制。划词监听电源与拓扑，电量在可见页采集并处理睡眠恢复。主窗回收要求安全路由、干净状态、无租约且无任务。首批补录制结束后的回收，低核心数待机和唤醒另取基线。[启动](../../main.js#L1044) · [托盘参数](../../main/services/tray-only-launch.js#L256) · [划词电源事件](../../main/domains/selection/index.js#L482) · [电量生命周期](../../main/services/device-battery-feature.js#L81) |
| F1、截图输出、长图 | 默认 F1 经快捷键与功能路由建截图窗口。Windows 普通截图先原生抓屏，显示器或画面检查失败走 Electron 后备。抓屏和 SmartSelect 会话并行启动，建窗仍等会话。截图后可复制、贴图、保存及按次跳过历史。分测首张、第二张和热拖选，同时验自动框首击、Esc、显示器与选区像素、私密发布和长图产物。[F1 默认](../../main/services/settings-defaults.js#L197) · [路由](../../main/services/function-router.js#L42) · [抓屏与后备](../../main/domains/capture/index.js#L771) · [窗口创建](../../main/domains/capture/index.js#L1069) · [私密截图入口](../../capture/capture.js#L1392) |
| OCR、静态与实时贴图 | OCR IPC 使用共享服务。历史索引串行、异步读图和条件缩放，批末回收按能力协商。剪贴板图像动作优先使用共享实例，另有独立实例兜底。普通贴图创建及换图涉及摘要和标注恢复。已有贴图工作区、WGC 与 DWM 实时贴图、原行与段落翻译。验主动 OCR 与回收碰撞、静态首显、动态像素、关窗释放和翻译失败保留原文位置。[OCR IPC](../../main/ipc/ocr-ipc.js#L73) · [预处理](../../main/services/history-ocr-indexer.js#L44) · [剪贴板 OCR](../../main/domains/clipboard/index.js#L567) · [贴图创建](../../main/domains/pin/index.js#L3110) · [实时贴图](../../main/services/live-window-pin.js#L133) |
| 划词 | 选区经过宿主和领域过滤、屏幕定位与窗口管理器展示。`showInactive()` 和输入门控保护焦点与常驻开销，电源、拓扑及渲染失败有恢复路径。当前先设尺寸再移动，同轮读回尺寸。首批聚焦真实首显、最新选区、命中边缘按钮、恢复与焦点。[选区领域](../../main/domains/selection/index.js#L574) · [宿主恢复](../../main/services/selection-hook-service.js#L353) · [窗口首显](../../main/services/selection-window-manager.js#L440) |
| 截图历史、剪贴板 | 历史先绘卡片，统计独立刷新。可见缩略图批次最多 12 项，主进程每批最多并发读 4 个文件，结果核对修订和资产身份。已有原图预览、标签、OCR 搜索及补索引。剪贴板已有分页、修订失效提示、粘贴回执、图片 OCR、转表格和转贴。取证重点为缩略图可用性、真实目标粘贴和首次打开。[历史路由](../../config/routes/history.js#L343) · [缩略图服务](../../main/services/history-service.js#L400) · [历史 IPC](../../main/ipc/history-ipc.js#L180) · [剪贴板刷新与游标](../../clipboard/clipboard.js#L572) · [轮询节奏](../../main/services/clipboard-poll-policy.js#L7) |

## 3. 历次建议在 5.2.0 的处理结论

| 来源与项目 | 当前处理与剩余门槛 |
| --- | --- |
| 11 月 24 日产品与架构评审 | 默认更新受显式开关控制，凭据有会话态兜底，托盘有进行中录制的直接操作，录制有写盘背压及原片抢救路径，截图已有按次跳过历史。快捷键冲突、Enter 行为、备份恢复、贴图保全与用量显示沿用修复台账，当前重现时再立项。慢盘/盘满、真实录制抢救和旧包恢复按原设备清单补采。[产品评审](../reviews/2026-11-24-windows-product-architecture-review.md) · [修复计划](2026-11-25-windows-architecture-review-fix-plan.md) · [更新入口](../../main/domains/update/index.js#L77) · [凭据服务](../../main/services/credential-store.js) · [录制抢救](../../main/domains/record/index.js#L1168) |
| 11 月 26 日 H01–H05、F01–F07、U01–U05 | 台账记录了历史文档清理、马赛克缓存账本、流式 Markdown、增量解码与回执、架构门禁，以及设置/日志、划词门控、录制写入和编码回退、Everything、剪贴板、截图和用量优化的交付。预热、句柄和个别子项按跟进证据取舍：截图隐藏窗口常驻与 SmartSelect 跨截图复用未采用，后者实测返回陈旧窗口框。慢盘、硬件编码、混合 DPI、真实终端及跨应用粘贴需按原门槛验收。[旧优化评审](../reviews/2026-11-26-code-review-and-optimization-report.md) · [提交台账](2026-11-26-review-optimization-development-plan.md) · [DEV 执行与试验](2026-11-28-follow-up-execution-status.md) · [设备验收](2026-11-28-follow-up-acceptance-status.md) |
| 11 月 26 日 N01–N06 与 11 月 28–29 日增量 | 自动打码、历史 OCR/标签、剪贴板图片动作、录屏胶囊/静音段、搜索预览/拖拽、贴图差分/工作区、Ctrl+K 与加密备份均已有交付入口。凭据策略沿用 DEV-09，OCR 保留二进制及旧图片路径，Everything 沉默实例重选、贴图重标注及当前视图导出有追加修复。截图文字/拆图/文档识别/段落翻译与实时贴图已合入，历史上通过部分 Windows 和固定译文验证。带字长图、真实翻译服务、混合 DPI/RDP、DWM 资源配对仍按各自验收缺口补测。[跟进验收](2026-11-28-follow-up-acceptance-status.md) · [设置搜索修复](2026-11-29-settings-search-review-fix-record.md) · [截图与贴图真机边界](2026-11-29-screenshot-and-pin-redevelopment-acceptance.md) · [当前历史预览](../../config/routes/history.js#L733) · [贴图工作区恢复](../../main/domains/pin/index.js#L2663) |
| 12 月 1 日 01–03 及第二轮 | `1feb6df` 历史首屏、`6f0925e` 编辑会话及文档队列回收、`2812423` 异步模型校验、`5bf48b5` 历史 OCR 准备及主动准入、`4cdb490` 成熟设置免重写、`cf046b0` 报表修正均已合入。旧副屏 200×5 可渲染夹具首批卡片 P95 140.10→39.00 ms。异步校验首次真识别 P95 274.46→279.45 ms。4K 连存后主动 OCR P95 701.9→56.2 ms（各 20 轮，未采整树峰值）。成熟设置 6 读 1 写→1 读 0 写（真实 Conf，各档各 20）。5.2.0 安装版登录、手开和重负载峰值仍待测。[第一轮](../performance/2026-12-01-repository-performance-delivery.md) · [第二轮](../performance/2026-12-01-performance-optimization-round-2.md) · [设置服务](../../main/services/settings-service.js#L168) |
| 12 月 1 日 04–06 与安装体积 | 延后 OCR 预热初测各 6 个新进程，早到请求 P95 66.02→263.46 ms，主窗首帧无改善。按需划词建窗两种策略各一次注入都遇尺寸重建，均保留当前策略。抓屏标准输出、取色缓冲只有局部试验。DWM 保持流畅默认。原 .NET 电量助手由 `1969d9e` 换成 C11 Octans，395,776 B 为构建结果，Setup 少约 48.8 MiB 为估计值。实际包减量、BLE/HID/睡眠矩阵要补，FFmpeg 精简须等录制/恢复/离线导出矩阵齐备。[性能再评估](../performance/2026-12-01-performance-opportunity-reassessment.md) · [Octans 迁移](2026-12-03-device-battery-octans-migration.md) · [打包映射](../../package.json#L100) |
| 12 月 2 日 OCR 批末回收 | `41bf5c9` 已接入 JS 和锁定 Rust 依赖。Windows 11 26300、Ryzen 7 9850X3D（16 逻辑核）、Electron 43.8.3 隐藏窗口，真实模型，8 场景各版 20 轮。1080p 单助手 +1 s Private Bytes 中位数 592.06→63.06 MiB。全部候选场景 +30 s 最高 96.30 MiB。恰逢回收的主动小图 P95 39.77→55.65 ms（+39.93%），32×32 复测 39.05→56.58 ms（+44.87%），均超 10%。历史写回使用内存替身，5.2.0 完整安装版整树对照待补。[原始矩阵](../performance/2026-12-02-ocr-batch-reclaim-validation.md) · [回收准入](../../main/services/ocr-service.js#L545) · [原生协议](../../native/ocr/src/main.rs#L375) |
| 12 月 2 日历史缩略图 | `a5bd969` 已生效。Windows 11 26300、Node 24.22.1，200 条夹具每档 24 对，12 图读取一次 Conf（原 12 次），约 1.26 MB 档服务 P95 46.53→4.74 ms。副屏真实 Electron 每档 10 对，IPC 10→2，同档首图 P50 均 73.4 ms、P95 79.1→85.0 ms。该 P95 为最大值。已证服务减少重复读盘，首图收益及低核心数、长期滚动体验仍待证。[缩略图对照](../performance/2026-12-02-history-thumbnail-batching-validation.md) · [批读 IPC](../../main/ipc/history-ipc.js#L203) |
| 12 月 2 日 Sharp | 两线程补丁随 `0319812` 保存。对本树的 `git apply --check` 成功，当前生产源码仍用既有 Sharp 调用。相同 Windows/Electron 环境各档 6 个进程各连存 6 次，16→2 线程使纹理 RGBA 4K 整树峰值中位数少 48.05 MiB，纯文字 RGB 少 16.20 MiB，1 线程也未达 RGB 的 30 MiB。两线程 4K 录屏素材 P50 曾增加 24.33%，该探针截止到 FFmpeg 之前。先定位真实瓶颈再评估统一 2/4 线程或保存峰值专项。[Sharp 验证](../performance/2026-12-02-sharp-concurrency-validation.md) · [独立补丁](../performance/2026-12-02-sharp-two-threads.patch) |

## 4. 首批开发与独立验收

两项各从 `1969d9e` 开始，分别构建、验收和回退，无原生重编或数据格式变更。4.1 有当前源码夹具复现。4.2 以当前 Windows 包复现尺寸过渡为实施前提。其他候选的暂缓条件见 §5–§6。

### 4.1 录制完成后补排隐藏主窗回收（首选，1–2 人日）

**场景、当前入口与已有证据。** 用户用托盘或热键录制，同时关闭干净主窗。`window:close` 隐藏并排定 5 分钟回收，主进程通过 `recordDomain.isTaskActive()` 等判断忙碌，忙时一次性检查跳过。录制变闲后缺少通知接线，用户可能一直保留 renderer，直到再次打开并关闭主窗。当前生产回收器配虚拟时钟已复现：300,000 ms 时跳过，录制标志变闲后推进到 1,800,000 ms，`armed=false`、销毁数 0。定向回归涵盖脏状态、受保护路由、租约和路由恢复。本轮相关 124 项通过。12 月 2 日旧安装版三个隐藏主窗有七个采样，renderer Private Bytes 为 45.2–52.3 MiB，旧安装日志未捕获该跳过。候选的进程树净收益须另测。[主窗忙碌接线](../../main.js#L489) · [关闭入口](../../main.js#L1036) · [一次性计时](../../main/services/idle-reclaimer.js#L46) · [历史资源调查](../performance/2026-12-02-runtime-resource-investigation.md#L113)

**夹具验收。** 跨过 300 秒仍在录制须保留窗口。录制收尾完成后排定一次新 5 分钟，条件持续满足才销毁一次。同录制代次重复通知应合并。覆盖正常结束、取消、控制窗意外关闭、快速开下一次录制、长截图或迁移同时进行、脏草稿、受保护页、租约、旧通知晚到、重开/替换主窗和退出。恢复默认入口时只消费一次已保存路由，显式路由照旧。无定时循环。

**Windows 步骤。** 同包型基线和候选分别打开干净的「截图历史」或「关于」，录制合成窗口后关闭主窗，录制跨过 5 分钟，从控制条停止，保持主窗隐藏。确认录制项目和原片可打开，记录主窗 renderer PID。候选在新 5 分钟到期后 2 秒内退出。通过托盘重开确认恢复路由，另跑取消、异常关闭、临界时主动重开和有草稿的对照。至少 3 对完整轨迹，记录回收前、回收后 1 s/30 s 整树 Private Bytes、PID、实际回收时刻和失败。标准回收后重开每版 20 次，候选 P95 相对同配置正常回收基线回退 ≤10%。再按 §1 长时矩阵检查空闲和启动。

**推荐实现、文件与回退。** 录制域结束事件在实际清理完成后通知主窗回收器，仅当当前窗口曾因 `main-busy` 错过回收且综合条件允许时补排。检查 `closeRecordFlow()`、控制窗 `closed` 与启动失败清理，避免在 `recordWindow = null` 后、资源还没清完时通知。每个窗口和录制代次须有归属，保留原白名单、租约和默认 5 分钟。全局轮询会增加常驻唤醒，统一重试会触及脏草稿等保护。首批只给录制接线，其他忙源仍参与阻止回收。变更集中于 `main/services/main-window-reclaimer.js`、`main/domains/record/index.js`、`main.js` 现有装配和相应测试。`main.js` 满 1205 行，新增逻辑放服务层。回退单一候选提交即可撤下通知与补排策略。[保护条件](../../main/services/main-window-reclaimer.js#L118) · [录制结束](../../main/domains/record/index.js#L1525) · [控制条关闭](../../main/domains/record/index.js#L2567)

```powershell
node --test test/main-window-reclaimer.test.js test/idle-reclaimer.test.js test/record-domain.test.js test/tray-only-launch.test.js
npm run check
```

### 4.2 混合 DPI 下划词工具栏首显（独立候选，1–3 人日）

**场景、当前入口与已有证据。** 首次选词、从另一缩放屏切来或唤醒后，`selectionDomain` 计算位置和宽度，`showToolbarSelection()` 先设大小再移动，调用 `showInactive()` 后立即检查尺寸，越过 2 DIP 容差可触发重建。12 月 1 日副屏各一次注入，预建与按需均在请求 444×40、实读 445×45 DIP 时各重建一次，两次画出 5 个按钮、保持焦点。当前窗口测试覆盖持续失配、冷却、崩溃重建、最新选区与回收。在本轮 124 项回归内。历史注入不测实际选词或边缘命中，尚无该问题在当前包的频率与延迟分布。[选区入口](../../main/domains/selection/index.js#L574) · [窗口几何与恢复](../../main/services/selection-window-manager.js#L440) · [历史对照](../performance/2026-12-01-repository-performance-delivery.md#L57) · [既有回归](../../test/selection-window-manager.test.js#L381)

**夹具验收。** 复现首次尺寸不匹配后收敛、持续失配、不可见、renderer 崩溃。短暂变化只复核一次，持续故障仍可恢复且每条选区最多重建一次。快速 A/B 两次选词只允许 B 回填，hide、关窗、换屏、禁用或退出撤销旧复核。不可见窗口保持输入转发关闭，验证可点击与无焦点抢占。

**Windows 步骤。** 先在 100/125%、100/150% 混合双屏（含负坐标）用当前包和同一编辑器合成文本重现。按目标屏、冷首开、隐藏回收后重开、锁屏/唤醒或重接外屏分别采样，每配置每状态至少 20 对。记录实际选词到按钮可点击 P50/P95、首末按钮命中、前台 HWND 是否切换、重建次数与最新选区。候选要求正常尺寸过渡误重建为 0、首末按钮均命中、焦点不变、P95 回退 ≤10%。另制造不可见/渲染故障复核恢复。RDP 单列。当前包未重现时结束该候选并记录测量，待可重复复现再开工。

**推荐实现、文件与回退。** 一次设置位置和大小，在目标屏布局就绪后只复核一次，将复核绑定最新选区和窗口代次，明显不可见或崩溃可立即恢复。放宽固定容差只能作为对照，无法证明命中。保留预建、空闲回收、钩子电源/拓扑策略及隐藏输入门控。集中改 `main/services/selection-window-manager.js` 和 `test/selection-window-manager.test.js`，回退单一提交恢复几何与健康检查。[可见性门控](../../main/services/selection-window-manager.js#L463) · [显示器事件](../../main/domains/selection/index.js#L515)

```powershell
node --test test/selection-window-manager.test.js test/idle-reclaimer.test.js test/tray-only-launch.test.js
npm run check
```

## 5. 后续投入与接单条件

### 5.1 OCR 批末回收的主动长尾（优先试验，2–4 人日）

**代价与落点。** 大图 OCR 之后的高私有提交已通过批末回收降低，连截后立刻对下一小图或贴图识别，若恰好撞上已发送的回收，则要等串行助手的应答。`scheduleArenaReclaim()` 等 200 ms 静默，主动请求能取消待发命令。已发出时 `recognizeUncached()` 等待，超时按助手代次恢复。背景历史索引也参与忙碌判定。用下述试验区分命令等待、识别时间和进程重启成本。[回收调度](../../main/services/ocr-service.js#L545) · [主动请求等待](../../main/services/ocr-service.js#L888) · [历史 OCR](../../main/services/history-ocr-indexer.js#L192)

**选项与推荐。** A 为当前 200 ms 批末，B 为候选调度延后或可区分主动来源的时间窗，C 为能缩短已发回收占用的原生改动。先用 A 与隔离禁用回收的诊断参照复测，再以 B 量真实碰撞率及批间资源，强制碰撞同样要验。C 只有在锁定运行库中确认了受支持的中断或低成本执行方式后才进入。既有 32×32 实验已经显示单纯缩小张量未达标。逐图回收曾增加峰值与等待，助手轮换历史上需 241–265 ms 再就绪，暂留备选。维持当前默认直至证据足以决策。实验变量留在隔离配置，回退独立实验提交。[回收原型与失败成本](../performance/2026-12-02-runtime-resource-investigation.md#L38) · [强制重叠复测](../performance/2026-12-02-ocr-batch-reclaim-validation.md#L65)

**门槛。** 现用 1080p、4K、历史 2048、连续三张 4K、两类后台混合、强制碰撞、取消后继续识别各做 20 对。强制场景在回收命令写入但未应答时发小图，参照端在等效时点发起。自然场景另报碰撞率、正常及碰撞样本各自 P50/P95。主动/连续/两类混合/强制碰撞 P95 各自相对无回收诊断参照回退 ≤10%，同时报告与当前版的实测差。+30 s 助手 Private Bytes ≤150 MiB，+1 s 同报，混合负载完整进程树峰值中位数回退 ≤5%。原文、框、角度、取消、超时恢复、旧助手协商及迁移/退出不得有回归。夹具验证时序、忙闲和管道错误，真实模型隔离跑完再到 Windows 包从 F1、贴图与历史进入，低核心数设备单列。任何双门槛未达，提交证据给 ProjectLeader 处理取舍。[既有服务测试](../../test/ocr-service.test.js) · [配对采样器与复算方式](../performance/2026-12-02-ocr-batch-reclaim-validation.md#L73)

### 5.2 首次 F1 的抓屏长尾（优先试验，3–5 人日）

**代价与证据。** 按键后用户要等到能框选或自动选窗。12 月 1 日副屏 1440×2560、125%、144 Hz 的开发版，20 个新进程首张 P50/P95 为 277.19/524.49 ms，第二张 204.42/218.05 ms。30 次热截图 202.46/212.48 ms。最慢首张两次分别耗在外部助手和 PNG 读回/删除。第二轮的标准输出原型在同屏各 20 次，助手、传图和清理 P95 115.93→93.29 ms，输入是变化的桌面，未证端到端和逐像素一致。生产仍从 `getDisplayCapture()` 调用截图依赖，带超时、显示器匹配、PNG 尺寸检查及后备。[首次 F1 分段](../performance/2026-12-01-repository-performance-delivery.md#L63) · [传输原型](../performance/2026-12-01-performance-optimization-round-2.md#L59) · [生产抓屏](../../main/domains/capture/index.js#L771)

**推荐与门槛。** 先匹配当前包首次长尾的阶段，再单独对照按需助手标准输出传 PNG，或将可安全异步完成的临时清理移出显示等待。固定有界输出、失败回退、无残留文件、进程按请求归属。窗口常驻及 SmartSelect 跨截图复用已观察到空闲资源与陈旧框代价，保持按需。如需试热路径，单独考察本次 SmartSelect 会话与建窗重叠。分屏幕、冷/第二张/热、刚登录及睡眠唤醒各 20 对以上。受控色块验证屏幕、负坐标、DPI 和像素，物理按键对齐首次拖选及自动框首击，快速连按/取消/超时不串帧、关窗后 500 ms 内按需助手退出。冷路径采用建议为每配置首次可框选 P95 改善 ≥50 ms 且 ≥15%，超过重复基线波动，热操作及首击 P95 回退 ≤10%。独立热路径候选仍沿用每配置 P95 同时好转 ≥30 ms/≥12% 的门槛。若只改善内部计时或后备变差，结束实验并保留现行后端。主要落点为 capture 域与抓屏适配层，先不引入 IPC 或文件格式的改变。[交互标记](../../main/domains/capture/index.js#L1352) · [夹具回归](../../test/capture-domain.test.js) · [F1 基准探针](../../scripts/measure-capture-pipeline.js)

### 5.3 现有功能改善与稳定性候选

| 场景与用户代价 | 选项、推荐和工作量 | 验收、风险与进入条件 |
| --- | --- | --- |
| **历史页缩略图偶发失败后恢复。** `historyLoadThumbnail()` 排队前置 `data-loaded`。`historyFlushThumbnailBatch()` 捕获整批 IPC 拒绝时按缺图处理，服务的有界队列存在 busy 拒绝，留在同节点的卡片缺少重新观察入口。因果可由源码定位，用户实际频率待测。[路由排队](../../config/routes/history.js#L289) · [批次失败分支](../../config/routes/history.js#L364) · [主进程队列上限](../../main/services/history-service.js#L400) | 先用故障注入与 200 条、约 253 KB/1.26 MB 夹具复现。推荐只对批级暂时失败清理在途状态，在下一次进入视口或用户手动刷新时有界重试一次。保留批量上限、缓存身份、显式缺失及过期结果。避免每张回退单 IPC 或后台定时重试。1–2 人日。 | 挂住第一批、拒绝下一批一次，再滚回应显示正确图，连续错误停在可理解提示，真缺图保持缺失，删除/修订/切根/切页的旧结果不落地。输入法组字、翻页和原图打开照常。Windows 各档 20 对首图可用、滚动新图、预览首帧与帧间隔，P95 各回退 ≤10%，并报告主进程心跳和 IPC 次数。能稳定复现或实机出现时进入维护批次。[UI 测试](../../test/history-management-ui.test.js) · [独立预览测试](../../test/history-preview-ui.test.js) |
| **剪贴板真实目标的粘贴回执及首次打开。** 已有粘贴结果与失败视觉反馈、修订游标失效后继续浏览、新记录提示，稳定隐藏轮询每 30 秒。目标焦点变更时用户需要明白已复制、已发送或遇到了什么失败。[粘贴协议接线](../../main/domains/clipboard/index.js#L380) · [渲染回执](../../clipboard/clipboard.js#L232) · [轮询策略](../../main/services/clipboard-poll-policy.js#L7) | 先验证并复用现有回执和显式刷新。只按稳定复现修回执映射或焦点回退。键盘重投可能作用于变化后的目标，保持单次操作与现有原生协调。基线调查约 1 人日，修复 1–3 人日。 | 真实普通编辑器、浏览器输入框、目标失焦及禁用目标，覆盖文本、文件、4K 图和 Ctrl+Enter，合成内容在预期目标只出现一次，失败可区分，复制仍由明示操作触发。启用剪贴板且稳定隐藏 30 分钟普通状态请求 ≤65，打开验新修订、记录 P50/P95 与隐藏释放。缺少真实应用差异前，保留启动和轮询策略。[粘贴用例](../../test/clipboard-paste.test.js) · [轮询夹具](../../test/clipboard-poll-backoff.test.js) |
| **静态贴图首显与 DWM 动态首像素。** 贴图首显有图像摘要和标注恢复。动态首显另有取帧与呈现助手间隔。12 月 1 日三次副屏 125%/144 Hz 冷样本首个有效动态像素 443–483 ms，历史目标 300 ms。单次 5 分钟配对应用整树 +3.60 MiB，DWM 的 +103.24 MiB 差值在采样起点已存在，现有样本无法归因。[静态创建](../../main/domains/pin/index.js#L3110) · [动态时序记录](../performance/2026-12-01-performance-optimization-round-2.md#L63) · [DWM 资源配对](../performance/2026-12-01-repository-performance-delivery.md#L76) | 静态在普通小图和长图确认摘要占主导后，再试先显原像素、按图代次回填标注或复用已有摘要。动态先补像素与资源配对，达不到目标再试重叠呈现准备。保留来源校验、静态预览、DWM 流畅呈现及失败降级。分别 2–4 人日。 | 静态 20 对目标首显 P95 改善 ≥15%，像素、尺寸、位置及私密语义一致，快速换图也不会回填错图。动态分测静态预览、首个有效动态像素 P95 ≤300 ms、恢复后新像素 P95 ≤500 ms。等长静止 3 对、滚动 2 对，应用 Private Bytes 增量 ≤80 MiB、平均 CPU 增量 ≤3 个百分点，DWM/显存单列，关最后一张 2 秒内宿主与助手归零。暂停、结束源窗、回退、锁屏和关窗各复测。采样不足先延期改动。[实时贴图回归](../../test/live-window-pin.test.js) |
| **其他资源机会。** 旧安装版 165 秒稳定托盘约 249.6 MiB Private Bytes、应用 CPU 约 0.008%。划词宿主约 64 MiB。4K 首次取色持有整帧 RGBA，像素缓冲理论 31.64 MiB。[角色分解](../performance/2026-12-02-runtime-resource-investigation.md#L15) · [取色缓存](../../capture/capture.js#L1846) | 短测优先重取 5.2.0 整机基线。仅在工作集/热功耗有代表性结果时考虑划词宿主独立原生化（6–10 人日）或大图分块取色（2–3 人日）。Sharp 接入需先冷、热对照，统一限制涉及多条图像路径。 | 划词宿主候选需稳定节省整树 ≥20 MiB、首显 P95 回退 ≤10%，并过真实终端、焦点、重连和剪贴板租约。取色对比 4K 颜色、坐标、跨块拖动、关闭后回收，首样 P95 回退 ≤10%。Sharp 同测 RGB/RGBA 连存各下降 ≥30 MiB 的代表性目标，长截、4K 导出、F1 拖选、主动 OCR P95 回退 ≤10%，输出像素一致。当前输入收益不一致，保持实验状态。 |

### 5.4 新功能候选：导出所选截图的已索引文字（2–4 人日，待需求确认）

**增量。** 用户可搜到一组带 OCR 的截图，再把所选截图已有的文字整理成一份离线 UTF-8 文本。当前历史页已有列表搜索、批量图片/PDF 导出及缺失补索引，从 `history:export`、`history:export-pdf` 和历史路由未见选中记录的 OCR 文本导出。剪贴板表格导出服务面向一张图的结构化结果。应复用历史多选、顺序和导出对话框，文本由主进程按授权 ID 查当前存储。推荐候选只读已索引文字，流式或分段写用户选择的文件，失败可重试，输出与索引自然解耦。比较过导出带路径和元数据的 CSV，纯文本最适合粘贴到笔记/缺陷单，也能限制默认外发字段。暂缓自动补 OCR、云同步、全量语义索引和跨图库联查。[导出接线](../../main/ipc/history-ipc.js#L215) · [现有导出项解析](../../main/services/history-service.js#L1212) · [历史批量 UI](../../config/routes/history.js#L424)

**验收。** 以当下选区中有已索引/空白/待索引/失败/删除记录的混合夹具验证结果份数、历史顺序、换行、中文和表情。操作前清楚提示导出的正文可被其他应用读取，回执区分写出与跳过，正文不附资产路径、图像、凭据或其他历史。取消选择文件、切根和写入失败无半成品或意外覆盖，文件已存在时保留系统确认。生产回归核对复制、图片和 PDF 原导出。Windows 用真实保存对话框、离线环境、200 条合成记录验证总耗时、主线程额外延迟 P95（建议 <20 ms）和有界瞬时缓冲。确认有批量复用需求后再排入，具体文件格式和单次上限由 ProjectLeader 决策，默认建议只提供 UTF-8 文本、每次最多当前列表允许的选择数量。

## 6. 待测、待决策与批次边界

| 待办 | 阻塞的范围与判定 |
| --- | --- |
| 隔离测试账户、当前源码同包型、双屏 100/125/150% | 首批 4.1/4.2 的 Windows 验收。4.1 可先做 Node 夹具和录制接线。4.2 在真实选区重现尺寸问题后再改策略。 |
| OCR 双门槛、特别是强制碰撞失败，真实 Windows 包及低核心数补样 | 阻塞 5.1 产品采用。若资源得益而强制碰撞仍超 10%，ProjectLeader 需取得明确取舍。保留失败原值及自然碰撞率。 |
| 当前安装型首次 F1 再定位、长图及 DPI 后备 | 阻塞 5.2 后端变更，旧局部加速数据用于选择实验。 |
| 大库、真实粘贴对象、多屏贴图、低核、BLE/HID、硬件编码和慢盘 | 阻塞各自的现有功能专项上线和对应硬件结论。设备电量另核同配置 Setup 净减量，剪贴板复用现有健康门槛。 |
| 批量 OCR 文本复用场景、输出约束 | 阻塞新功能。当前首批不依赖这些决策。 |

## 7. 本次实际检查

| 命令或检查 | 结果 |
| --- | --- |
| `git status --short --branch`、`git status --porcelain=v1 --untracked-files=all`、`git rev-parse HEAD`、`git log`，以及用 Node 读取 `package.json`、`package-lock.json` | 初次检查干净，确认 `1969d9e`、5.2.0 和锁定 Electron。未连接远端或读取已安装用户数据。 |
| `rg --files`、`rg -n`、`Get-Content -LiteralPath` | 核对仓库指南、README、近期提交、11 月和 12 月 评审与性能记录，逐个追踪上表生产接线、测试、符号及工具参数。 |
| `npm run check`、`npm run check:version` | 退出码 0。675 个 JS 文件语法通过。主入口 1205/1205 行，最长行 158/160。三语一致，未迁移 CJK 603/606。2 张证据表、50 项、9 项必需 P0 校验通过。版本 5.2.0 一致。 |
| 下方两组 `node --test` 和虚拟时钟脚本 | 分别 178/178、124/124，通过，部分用例重叠。额外用 `node -e` 将生产 `createMainWindowReclaimer` 接内存窗口和时钟，断言 5 分钟忙碌跳过、忙转闲后仍无排期或销毁。复现结果见 4.1。 |
| `git apply --check docs/performance/2026-12-02-sharp-two-threads.patch`、`git diff --check` | 退出码 0。读取及检查补丁可应用性。无产品文件编辑。 |

```powershell
node --test --test-reporter=spec test/selection-window-manager.test.js test/idle-reclaimer.test.js test/main-window-reclaimer.test.js test/tray-only-launch.test.js test/history-ipc.test.js test/history-management-ui.test.js test/history-preview-ui.test.js test/clipboard-poll-backoff.test.js test/clipboard-preview-batch.test.js test/capture-domain.test.js test/ocr-service.test.js
node --test --test-reporter=spec test/main-window-reclaimer.test.js test/idle-reclaimer.test.js test/record-domain.test.js test/selection-window-manager.test.js test/tray-only-launch.test.js
```

复算 4.1 的当前源码夹具可在仓库根运行下列命令。计时器在进程内模拟，无窗口或文件操作。

```powershell
node -e 'const assert=require("node:assert/strict"); const {createMainWindowReclaimer}=require("./main/services/main-window-reclaimer"); let timer,busy=true,destroys=0,now=0; const win={isDestroyed:()=>destroys>0,isVisible:()=>false,destroy:()=>{destroys++}}; const reclaimer=createMainWindowReclaimer({getWindow:()=>win,isBusy:()=>busy,now:()=>now,setTimer:fn=>{timer=fn;return 1},clearTimer:()=>{timer=null}}); reclaimer.getState().set({route:"history",dirty:false}); assert.equal(reclaimer.arm(),true); now=300000; const fire=timer;timer=null;fire(); assert.equal(reclaimer.getLastOutcome(),"skipped"); busy=false;now=1800000;assert.equal(reclaimer.isArmed(),false);assert.equal(destroys,0);console.log(JSON.stringify({timeoutMs:reclaimer.getTimeoutMs(),outcome:reclaimer.getLastOutcome(),armed:reclaimer.isArmed(),destroys}))'
```

本文件另检查 UTF-8、标题和列表留白、表格列数、代码围栏、尾部空白、相对链接及行号、命令中引用的本地路径。最终 Git 状态只有这份新方案。

采样、构建、安装、真实窗口操作和 CI 属于各实施批次的验收，本次完成源码与夹具核查。
