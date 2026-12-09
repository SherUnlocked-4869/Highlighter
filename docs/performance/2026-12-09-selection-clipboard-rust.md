# 剪贴板历史 / 复制兜底协作 Rust 原生化：HLC1 租约、Ctrl+C 兜底事务与「100×」再评估（2026-12-09）

本轮完成上一轮划词工具栏 Rust 化留下的两个「旧宿主专属」缺口：**HLC1 剪贴板租约**与**Ctrl+C
复制兜底事务**全部移植进 `native/selection-host`，并删除
`main/services/selection-backend.js` 里「剪贴板历史开启 → 旧 C++ 宿主」「复制兜底开启 → 旧
C++ 宿主」两条回退限制。结论先说清楚：

- **对这两类用户，划词链路终于和其它配置走同一条原生热路径**：上一轮实测的工具栏呈现管线
  **51×**（p50 33.4 → 0.649 ms）、冷路径 **≈190×**（5 分钟空闲回收后首次划词 123 ms → 0），
  现在同样适用于「剪贴板历史开启」「复制兜底开启」的配置。
- **协作握手本身不是 100×**：产品路径（`configureClipboardCoordinator` = 设置端点 + 一次
  HLC1 租约往返）旧 154 µs → 新 108 µs（p50，另一轮 249 → 131 µs，1.4–1.9×）；它每次开启
  历史才发生一次，不在每次划词的热路径上。
- **复制兜底事务是操作系统地板**：真实端到端（触发选词 → 原生事件）实测 **74.2 / 82.8 ms**，
  其中包含目标应用响应 Ctrl+Insert、100 ms 轮询窗口、剪贴板备份/恢复；换语言不改变这些
  Windows 剪贴板与应用消息循环的物理成本。
- 所以「100×」仍然只在旧实现每次都要重做的那部分成立：对剪贴板历史/复制兜底用户而言，**旧
  Electron 工具条 + C++ 宿主 + 3 进程链路被整体移出**，热路径与上一轮报告一致；协作与兜底
  事务本身是毫秒级/数十毫秒级，不是 100× 能落地的段。

## 1. 交付物

| 组件 | 路径 | 说明 |
| --- | --- | --- |
| HLC1 客户端 | `native/selection-host/src/transient.rs` | 固定 128 B 请求 / 32 B 回复、overlapped 命名管道、nonce/hostEpoch 认证、revision 快照、租约有效期、6 个诊断计数；含纯函数包体与解析单测 |
| 输入序列 | 同上 + `src/hook.rs` | 钩子线程对**每一次**物理 key-down 计数（在事件过滤之前），只忽略本进程带私有 tag 的注入；其它工具的注入视为用户输入 |
| 剪贴板快照 | `src/clipboard.rs` | 全格式备份/恢复（跳过合成格式、拒绝私有/GDI/owner-display 格式）、2 MiB 文本读取上限、message-only owner 窗口、剪贴板占用短重试 |
| 恢复策略 | `src/clipboard_policy.rs` | 精确序列/owner/input 比较（不做区间判断，序列回绕安全）；关闭剪贴板后合成格式可能推进序列的稳定观测 |
| 兜底事务 | `src/clipboard_transaction.rs` | 备份 → 清空 → 注入复制 → 读取 → 受保护恢复的 RAII 事务；同一 `OpenClipboard` 锁内做权威比较 |
| 注入防护 | `src/copy_guard.rs` + `src/fallback.rs` | 终端程序/终端标记/编辑器宿主规则（DEV-10）、光标启发式、焦点复核、Ctrl 中断让位、注入修饰键兼容序列 |
| 取词接线 | `src/uia.rs` | UIA → MSAA → 剪贴板兜底的顺序；`NonTextSelection` 短路；`method=99`；焦点证据采集与 MSAA role 探针 |
| 协议 | `src/protocol.rs`、`src/config.rs`、`src/main.rs` | `set-clipboard-coordinator` / `check-clipboard-coordinator` / ack；启动选项接受 `enableClipboard`、`clipboardCoordinationRequired`、`clipboardExcludedApps`；pong 带回白名单诊断；常驻租约 worker |
| 后端选择 | `main/services/selection-backend.js`、`main/domains/selection/index.js` | 只保留 `HIGHLIGHTER_SELECTION_BACKEND=legacy` 与「sidecar 缺失」两种回退 |
| 测试 | `native/selection-host` 单测 94 例；`test/selection-coordination.test.js`；`test/selection-backend.test.js`、`test/selection-native-backend.test.js` | 单测 + 真实双进程契约 + 后端选择/域接线 |
| 探针 | `scripts/probe-selection-coordination.js`、`scripts/probe-selection-fallback.js`、`native/selection-host/examples/fallback_target.rs`、`native/selection-host/examples/hover_probe.rs` | 真实进程 HLC1 握手；无无障碍窗口上的真实 Ctrl+Insert 兜底 + 剪贴板恢复 + 租约收口；受保护应用不注入；真实光标 hover 像素/光标验证 |
| 交互修复 | `native/selection-host/src/window.rs`、`src/theme.rs`、`test/selection-host-hover-contract.test.js` | 原生 hover 补齐 CSS 的边框、主按钮 brightness(1.06) 与 `cursor: pointer`（见 §3.4） |
| 基准 | `scripts/benchmark-selection-coordination.js`、`scripts/benchmark-host-coordination.js` | 客户端原始往返（Node A/B）与产品路径（Electron 内 `SelectionHookService` A/B） |
| 证据 | `docs/performance/2026-12-09-selection-{coordination-product,coordination-raw,coordination-probe,fallback-probe}.json` | 原始采样 |

## 2. 架构与语义

### 2.1 HLC1 租约（主机侧）

剪贴板历史 sidecar（`native/clipboard`）仍是服务端：随机 logon-scoped 命名管道、nonce /
hostEpoch、128 B 固定包、失败关闭。主机侧实现的是**客户端**：

- `set-clipboard-coordinator` 只接受 `pipeName`（`\\.\pipe\Highlighter.Clipboard.` + 64 位小写
  十六进制）、256-bit `nonce`/`hostEpoch`、本进程 `hostPid`、合法 `serverPid` 的五字段对象；
  非法输入拒绝且不改变已有配置，凭据不进入日志/诊断/pong。
- 应用端点后先在常驻租约 worker 上做一次 begin+end 健康往返，成功才回 `APPLIED`；剪贴板历史
  开启但尚未配置端点时 `required=true` 失败关闭（不允许兜底事务碰剪贴板）。
- 每次 `set` 递增 revision，在途租约在 `current()` 处失效；`check-clipboard-coordinator` 与
  旧 addon 的 `checkClipboardCoordinator` 同语义，用于健康探针/基准。
- 租约只走固定元数据，剪贴板正文从不经过管道；pong 只回传
  `leaseDenied/backupRejected/inputInterrupted/ambiguousInterleaving/restored/restoreFailed`
  六个计数与 `required`，Node 侧沿用原有白名单校验。

### 2.2 Ctrl+C 复制兜底事务

顺序与旧实现逐行对齐：UIA → MSAA → 剪贴板兜底；UIA/MSAA 任一返回 `NonTextSelection` 即短路，
绝不把「选中的 UI 对象」当文本复制。兜底本身：

1. 程序名/终端标记/编辑器宿主（DEV-10）与光标启发式先判；终端一律不注入 Ctrl+C（SIGINT 风险）。
2. 事务开始：记录 input serial、目标进程、清空前序列，打开 message-only owner 窗口，备份全部可
   无损复制的格式；遇到无法备份的私有/GDI 格式**在清空前**放弃。
3. 清空剪贴板，先注入 Ctrl+Insert（更少与应用快捷键冲突），20×5 ms 轮询；无变化再重新做一次
   焦点复核与 DEV-10 分类，注入 Ctrl+C，36×5 ms 轮询；读取后在同一 `OpenClipboard` 区间内做
   权威比较，只有仍是本事务留下的状态才恢复备份。
4. 结束租约并回传 5 个序列锚点与 outcome（1 restored / 2 interrupted / 3 ambiguous）。
5. 输入序列在事务期间变化（用户按键/其它注入）→ 不覆盖用户数据，outcome 3 保留现状。

### 2.3 本轮真机探针逼出来的两个正确性修复

两处都是旧实现注释里没有显式写、但真实剪贴板会踩到的细节：

1. **关闭剪贴板会推进序列**：`CloseClipboard` 可能发布 `CF_UNICODETEXT` 的合成格式
   （`CF_TEXT`/`CF_OEMTEXT`/`CF_LOCALE`），序列 +3。原先在 `OpenClipboard` 区间内取
   `anchors[4]`，服务端在收到 end 包后再读基线，必然对不上 → 每次都判 ambiguous。修复：
   关闭剪贴板之后再取最终锚点；读取后也接受「同一 owner/input、仅序列因合成格式前进」的稳定
   观测，恢复比较才不会误拒。
2. **剪贴板会被别的程序短暂占用**：`OpenClipboard` 偶发失败会让整次兜底静默放弃。修复：
   只在后台取词线程做 20×1 ms 的有界重试（不阻塞 UI），失败仍然安全放弃。真实探针从
   5 次跑 2 次成功变为 5/5 成功。

## 3. 测量

### 3.1 协作握手（产品路径，Electron 内 A/B）

测量对象就是产品里的 `SelectionHookService.configureClipboardCoordinator()`：设置端点 + 一次
认证租约往返，旧宿主走「主进程 → utility process → C++ addon → 管道」，新宿主走「主进程 →
JSONL → 常驻租约 worker → 管道」。同一台机器、同一个真实剪贴板 sidecar：

| 路径 | p50 | p95 | 均值 |
| --- | ---: | ---: | ---: |
| 旧：utility process + C++ addon | 154.0 µs | 271.7 µs | 172.3 µs |
| 新：JSONL + Rust 租约 worker | **108.5 µs** | **214.4 µs** | **124.4 µs** |
| 倍数 | **1.42×** | **1.27×** | **1.39×** |

（同脚本另一轮：249 → 131 µs p50、429 → 218 µs p95，1.9×/2.0×；差异来自机器负载。原始采样见
`2026-12-09-selection-coordination-product.json`。）

作为对照，纯客户端原始往返（Node 内直接调 addon 的 async worker，属于旧路径的**下界**）p50
52 µs，而新路径含 JSONL 帧与 UI 线程唤醒 p50 98 µs；所以「协作 RPC」本身没有 100×，也不需要：
它在开启历史时执行一次，复制兜底事务里也只是毫秒级附加成本。

### 3.2 复制兜底端到端（真实窗口、真实注入）

`scripts/probe-selection-fallback.js` 用一个**没有无障碍提供方**的 Win32 窗口（`WM_GETOBJECT`
返回 0，UIA/MSAA 都取不到词）验证整条兜底：

| 场景 | 结果 |
| --- | --- |
| 无协调器 | 触发选词 → 原生事件 **82.5 ms**；`method=99`；文本逐字一致；剪贴板文本与私有格式全部恢复；临时复制标记不存在 |
| 剪贴板历史开启（真实 HLC1 租约） | 同上 **82.8 ms**；sidecar `lastCompletion.outcome=restored`、`anchors[4]==baseline`、generation>0 |
| 受保护应用（自身在排除列表） | 不注入任何复制快捷键、无选词事件；剪贴板文本与私有格式保持原样 |

这 70–90 ms 的构成：目标窗口注入拖拽 ~24 ms + UIA/MSAA 先跑一遍 ~30 ms + 剪贴板事务
（备份/清空/Ctrl+Insert 轮询/读取/恢复）~20 ms。其中轮询窗口（100/180 ms 预算）与应用响应
是 Windows 消息循环成本，换语言不改变。

### 3.3 划词呈现管线（对这两类用户重新可用）

沿用上一轮同一台机器的 A/B（`2026-12-08-selection-toolbar-rust.md` §3/§11），本轮不改工具条
实现，只解除配置限制：

| 指标（p50 / p95） | 旧：Electron 工具条 | 新：Rust 原生工具条 | 倍数 |
| --- | ---: | ---: | ---: |
| 呈现管线 | 33.4 / 33.9 ms | **0.649 / 0.897 ms** | **51× / 38×** |
| 到屏幕可见 | 33.5 / 34.1 ms | 7.63 / 8.81 ms | 4.4× / 3.9× |
| 回收后首次（冷路径） | 123 / 136 ms | **0**（窗口常驻） | 管线口径 ≈190× |

### 3.4 真机交互回归：划词工具栏 hover 反馈（第二轮安装包）

首个安装包在真机上暴露一个原生移植遗漏：工具条出现后，鼠标悬浮到按钮上**几乎看不到变化**。
实测与代码对照后确认不是消息没到，而是原生绘制只移植了 CSS hover 的一部分：

| CSS（`toolbar.html`） | 原生移植（修复前） | 实际效果 |
| --- | --- | --- |
| `.btn:hover { background: var(--btn-face-hover); border-color: var(--glass-line); }` | 只有背景填充变化，没有 1px 边框 | 浅色玻璃上白底 0.42 → 0.66 几乎同色；实测按钮内像素差仅 **26/1020**（肉眼不可辨） |
| `.btn.pri:hover { filter: brightness(1.06); }` | 完全没有 | 复制（主按钮）hover 像素差 **0** |
| `.btn { cursor: pointer; }` | 窗口类光标固定为箭头 | 指针形状不变，进一步弱化「可点击」反馈 |

修复（`native/selection-host/src/window.rs`、`src/theme.rs`）：

1. 非主按钮 hover 时按 CSS 画 1px `glass_line` 圆角边框，并保留 `button_face_hover` 填充；
2. 主按钮 hover 用新增的 `Rgba::brighten(1.06)` 实现 CSS `brightness(1.06)`（填充与边框一起提亮）；
3. 处理 `WM_SETCURSOR`：命中按钮时 `SetCursor(IDC_HAND)`，否则恢复箭头——与 CSS `cursor: pointer` 一致；
4. `Rgba::brighten` 增加单测（含通道钳制与 alpha 不变），并新增
   `test/selection-host-hover-contract.test.js` 把 CSS 三条 hover 契约与原生实现钉在一起。

验证（`native/selection-host/examples/hover_probe.rs`，真实光标、读回分层表面像素）：

| 检查 | 修复前 | 修复后 |
| --- | ---: | ---: |
| 非主按钮 hover 边框像素差 | 0（无边框） | **69** |
| 非主按钮 hover 填充像素差 | 26 | 26（保留） |
| 主按钮 hover 像素差 | **0** | **29**（brightness 1.06） |
| hover 时系统光标 | 箭头 | **手型** |
| 移出后 hover 复位 / 光标复位 | — | 均通过 |

真实宿主（真实划词 → 原生工具条）复验：宿主 trace 收到 `WM_MOUSEMOVE` 且 `hover=Some(1)`，
悬浮前后截图差异 **188 个采样像素**；`GetCursorInfo` 在按钮上返回手型、移出后不再返回手型。

## 4. 为什么不是 100×

| 段 | 量级 | 能否靠 Rust 再快 100× |
| --- | ---: | --- |
| 协作握手 | 0.1 ms | 不能：命名管道 + 一次跨进程消息；当前 1.4–1.9× 已是传输层收益 |
| 复制兜底事务 | 20–40 ms | 不能：Ctrl+Insert/Ctrl+C 轮询窗口、目标应用消息循环、剪贴板备份恢复 |
| 端到端兜底 | 70–90 ms | 不能：上面两段 + UIA/MSAA 先尝试（保留兼容顺序） |
| 工具栏呈现管线 | 0.65 ms | 上一轮已拿到 51×，贴着 60 Hz 一帧地板 |
| 冷路径（回收后首次） | 0（窗口常驻） | 上一轮 190×，已归零 |

结论与上一轮一致：可达倍数取决于测的是哪一段；「100×」只在旧实现每次都要重建/跨进程的那部分
成立，本轮把它扩展到了此前被回退限制挡住的配置。

## 5. 回退矩阵（本轮之后）

| 配置 | 使用的宿主 | 原因 |
| --- | --- | --- |
| 默认 | **Rust** | 主路径 |
| 剪贴板历史开启 | **Rust** | HLC1 租约已原生实现 |
| 复制兜底开启 | **Rust** | Ctrl+C 兜底事务已原生实现 |
| `HIGHLIGHTER_SELECTION_BACKEND=legacy` | 旧 C++ 宿主 | 排查回归的显式逃生门 |
| 二进制缺失 / 非 Windows / E2E 模式 | 旧 C++ 宿主 | 自动回退，行为与今天一致 |

## 6. 已知限制（与旧实现对齐的部分）

1. **严格协调模式的多发布**：剪贴板历史开启时（`strict=true`），若应用在一次复制里连续发布多个
   剪贴板版本，首次观测之后的发布会被判 ambiguous 并保留当前数据。这是旧 `transient.cc` 的既有
   语义（T03 文档 §5.3 已记录），本轮未放宽。
2. **延迟读取/光标豁免列表**：旧 addon 有 `includeClipboardDelayRead`/`excludeClipboardCursorDetect`
   两个 fine-tuned 列表，产品从未调用 `setFineTunedList`（默认空），因此原生实现只保留默认行为。
3. **真机应用矩阵**：VS Code/Cursor 集成终端、JetBrains、Office/PDF 延迟渲染、多屏负坐标等
   仍需按既有手工清单验收；本轮探针只覆盖「无无障碍窗口 + 真实剪贴板恢复 + 受保护应用」。
4. **探针环境敏感**：探针需要解锁桌面，且桌面上运行的已安装版 Highlighter（旧 selection host）
   会抢同一个全局手势；运行前用 `npm run stop:app` 停掉已安装实例。本轮取证时已这样做。

## 7. 验证

| 检查 | 结果 |
| --- | --- |
| `cargo test --lib`（selection-host） | **94/94**（新增 HLC1 包体/回复解析/端点校验/租约 revision、恢复策略交错、注入分类、配置接受与清洗、输入序列） |
| `cargo clippy --all-targets -- -D warnings` | 零警告（含新代码与升级工具链暴露的既有 lint） |
| `node --test test/selection-coordination.test.js` | 通过（真实 Rust 宿主 + 真实剪贴板 sidecar：APPLIED、health、非法端点拒绝、sidecar 停止后失败关闭、凭据不外泄） |
| `node scripts/probe-selection-coordination.js` | 通过（ack 436.9 µs；sidecar `idle`、outcome interrupted、anchors 全零） |
| `node scripts/probe-selection-fallback.js` | **3/3 场景通过**；修复剪贴板占用竞争后连续 5 轮全过 |
| `cargo run --example hover_probe` | **通过**：非主按钮边框像素差 69、主按钮亮度差 29、按钮上系统光标为手型、移出后 hover 与光标均复位 |
| 真实宿主 hover 复验 | 通过：trace `hover=Some(1)`、截图差异 188 采样像素、`GetCursorInfo` 手型/箭头切换正确 |
| `node --test test/selection-host-hover-contract.test.js` | 通过（CSS 三条 hover 契约 ↔ 原生实现） |
| 后端选择 / 域接线测试 | `selection-backend`、`selection-native-backend`、`selection-domain`、`selection-toolbar-settings`、`settings-effects` 全过 |
| `npm test` | 见 §8 |
| `npm run check` | 见 §8 |

## 8. 门禁状态

- `npm test`（本机全量，`ELECTRON_RUN_AS_NODE` 已清除、`TMP/TEMP` 指向 `.tmp-test`）：**3851/3851
  通过**（0 fail / 0 skip，含本轮新增的 3 个场景与真实双进程契约；旧基线 3830）。
- `npm run test:coverage:loaded`：行覆盖 **92.45%**（阈值 85%，通过）。
- `npm run check`：**通过**（行数/i18n/架构/审查证据阈值未放宽）。
- `cargo test --lib` 95/95（新增 `Rgba::brighten` 单测）、`cargo clippy --all-targets -- -D warnings`
  零警告。
- 新增 `test/selection-coordination.test.js` 在未构建原生二进制的 CI JS 任务里跳过（与
  `test/clipboard-coordination.test.js` 相同模式）；原生构建任务会实际执行。
- 真机探针只在本机执行并留证，不作为 CI 步骤（与上一轮一致）。

## 9. 复现

```powershell
# 构建（Rust 工具链；release 宿主 + 探针目标窗口）
node scripts/build-selection-host.js
cargo build --manifest-path native/selection-host/Cargo.toml --example fallback_target

# 单测 / 静态检查
cargo test --offline --manifest-path native/selection-host/Cargo.toml --lib
cargo clippy --offline --manifest-path native/selection-host/Cargo.toml --all-targets -- -D warnings
node --test test/selection-coordination.test.js test/selection-host-hover-contract.test.js test/selection-backend.test.js test/selection-native-backend.test.js

# 工具条 hover 真机探针（真实光标，读回分层表面像素；窗口可见数秒）
cargo run --offline --manifest-path native/selection-host/Cargo.toml --example hover_probe

# 真实进程探针（需要解锁桌面；先停掉已安装版 Highlighter）
npm run stop:app
node scripts/probe-selection-coordination.js
node scripts/probe-selection-fallback.js

# A/B：客户端原始往返 / 产品路径（Electron 内）
node scripts/benchmark-selection-coordination.js --samples 200
Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
& node_modules\electron\dist\electron.exe --no-sandbox scripts\benchmark-host-coordination.js --samples 200

# 强制回退旧宿主（排查用）
$env:HIGHLIGHTER_SELECTION_BACKEND='legacy'; npm start
```
