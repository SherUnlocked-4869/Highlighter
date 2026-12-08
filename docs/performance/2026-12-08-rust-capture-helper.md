# Rust 抓屏助手与「100×」再评估（2026-12-08）

本轮起点是「用 Rust 完全重写项目，让它快 100 倍」。先把结论说清楚：**整机 100× 不可达**，原因
不是实现不够快，而是可优化的时间在端到端里占比有限（§5 有量化）。因此本轮把 Rust 投入到当前
唯一一条**每次截图都跑、且实测最贵**的路径——Windows 原生抓屏——把随包的 C# 抓屏助手换成
Rust 助手，并保留逐级回退：

| 指标（本机，20 对交替采样，p50 / p95） | 旧（screenshot-desktop） | 新（Rust 助手） | 倍数 |
| --- | ---: | ---: | ---: |
| 显示枚举 `list` | 71.39 / 71.45 ms | 22.97 / 27.79 ms | 3.11× / 2.57× |
| 单次抓屏 `capture` | 567.84 / 587.24 ms | 67.28 / 84.75 ms | 8.44× / 6.93× |
| 首次抓屏（枚举 + 抓屏） | 658.69 ms | 112.54 ms | 5.85× |

抓屏结果与旧实现**逐通道一致**：跨后端差异只出现在同后端对照也变化的像素上（桌面时钟/托盘等
屏幕内容漂移），未解释差异为 0（§4.3）。另外并行交付了长截图匹配器的 Rust/WASM 内核（§4.4）。

## 1. 测量口径

| 项 | 值 |
| --- | --- |
| 工作树 | `perf/rust-capture-core`，基于 `ff8fdcd`（5.2.1） |
| 系统 | Windows 11 26300，13th Gen Intel Core i5-13500H（16 逻辑核），16 GiB |
| 显示 | 单屏 2240 × 1400，150%（虚拟显示适配器，软件合成） |
| 运行时 | Electron 43.8.3 / Node 24.15.0（基准脚本）；Electron 内 Node 24.22.0（运行探针） |
| 采样 | 每档先各跑一次预热，再按 AB/BA 交替各 20 对，取 p50/p95；脚本 `scripts/benchmark-capture-helper.js` |
| 像素对照 | 同一脚本：`RustA → 旧实现 → RustB` 三次连续抓屏；跨后端差异与 `RustA/RustB` 同后端对照逐通道比对 |
| 并行负载 | 本机同时有 Rust 编译与测试在跑，绝对值偏慢但两个后端同轮交替，比值可比 |

运行探针 `scripts/probe-electron-runtime.js` 在 `HIGHLIGHTER_REQUIRE_CAPTURE_RUNTIME=1` 下也会
分别计时两个后端（见 §4.2）。

## 2. 旧路径为什么贵

`screenshot-desktop@1.15.8` 的 Windows 实现是「把一段 C# 源码塞进 .bat 文件，用 `csc.exe`
现场编译再运行」：

1. 每次调用新建一个临时目录，写入 `screenCapture_1.3.3.bat` 和 `app.manifest`；
2. `execFile(cmd.exe, /c screenCapture_1.3.3.bat …)`，批处理先 `for /r` 找 `%SystemRoot%` 下的
   `csc.exe`，**在该临时目录里编译成 exe**（目录是新的，所以每次都编译）；
3. 运行编译出的 exe，用 `System.Drawing` 抓屏并把 PNG 存到临时文件；
4. Node 读回临时文件、删除目录；
5. 另外 `screenshotDesktop({ screen })` 内部还会**再跑一次 `/list`** 校验显示器 id，也就是每次
   抓屏再多一次 `cmd.exe + csc.exe` 级别的往返。

本机实测（运行探针，单次）：`legacyList ≈ 70–110 ms`、`legacyCapture ≈ 570–690 ms`。抓屏耗时
的绝大部分不是 GDI 抓屏本身，而是编译器进程、.NET 启动、PNG 临时文件往返和重复的显示器校验。

## 3. 改动

### 3.1 新组件 `native/capture-helper`（Rust）

- 单次进程：`HighlighterCaptureHelper.exe list` 输出
  `DEVICE;top;right;bottom;left;dpiScale`（与旧助手同格式，`parseDisplaysOutput` 可直接解析）；
  `capture DEVICE` 把**一张 PNG 写到 stdout**，诊断只走 stderr。
- 抓屏用 GDI：`CreateDIBSection`（top-down 32bpp）+ `BitBlt(SRCCOPY)`，直接从映射内存读像素，
  没有 `GetDIBits` 的第二次整图拷贝；PNG 用 `png 0.18` 的 `Compression::Fast`（fdeflate）+
  `Filter::Paeth` 流式编码，每批 8 行转换，不分配整帧 RGB 副本。
- 只接受本进程枚举到的显示器设备名；尺寸来自 `GetMonitorInfoW`，并在分配前做上界检查
  （单边 ≤ 32768、面积 ≤ 64 Mpx）；所有 Win32 调用都检查返回值，失败退出码 + 一行 stderr，
  不 panic 到边界外。
- 依赖只有 `png`  crate，产物 249,344 B；`node scripts/build-capture-helper.js` 构建并复制到
  `native/capture-helper/bin/`（gitignore），打包由 `extraResources` 映射到
  `resources/native/capture-helper/`。

### 3.2 Node 客户端 `main/services/native-capture.js`

- 注入 `execFile`，便于单测；`listDisplays()` / `capture(displayId)` 都以**判别结果对象**返回
  （`{ displays }` / `{ imageBuffer, width, height }` 或 `{ error: { code, message } }`），不抛异常。
- 错误码区分 `helper-missing` / `helper-timeout` / `helper-start-failed` / `helper-failed` /
  `helper-protocol` / `invalid-display`，供抓屏域决定是回退还是禁用。
- 校验：显示器 id 形状（`\\.\DISPLAYn`）、PNG 签名、IHDR 尺寸；超时 3 s（list）/ 6 s（capture）；
  `maxBuffer` 上限 96 MiB。

### 3.3 抓屏域接线与回退（`main/domains/capture/index.js`）

- 原生路径优先级：Rust 助手 → `screenshot-desktop` → Electron `desktopCapturer`（原有后备不变）。
- 显示器枚举结果仍按进程缓存；Rust 失败时回退旧 `listNativeDisplays`。
- **永久性失败**（缺文件、启动失败、协议坏）只尝试一次，之后本次会话不再 spawn；**暂时性失败**
  （超时、非零退出）本次回退旧后端，下一次抓屏仍会重试 Rust。
- `main.js` 不新增行数（架构门禁 ceiling 1205 行，改动为同行替换）；旧后端的懒加载
  `require('screenshot-desktop')` 移到唯一消费它的抓屏域。
- 打包/CI：`build:native` 增加 `build:capture-helper`；`extraResources` 增加对应目录；运行探针
  `scripts/probe-electron-runtime.js` 在严格抓屏门禁下必须证明 Rust 助手**和**旧后端都能抓到
  非空白画面，并把 `nativeRuntimeBuilt` 纳入抓屏助手。

### 3.4 测试

- `test/capture-native-helper.test.js`（11 例）：显示器记录解析与 `screenshot-desktop.parseDisplaysOutput`
  完全一致、开发/打包路径解析、list/capture 的全部错误码映射、非法显示器 id 不 spawn、抓屏域
  三条接线路径（Rust 命中、暂时失败回退并重试、永久失败禁用）、以及真实二进制冒烟（未构建时跳过）。
- `test/electron-runtime.test.js` 的严格抓屏门禁新增 `captureRuntime.backend === 'rust-helper'` 与
  旧后端 `nonBlank` 断言。

## 4. 结果

### 4.1 基准（`node scripts/benchmark-capture-helper.js --samples 20`）

原始 JSON 见 [2026-12-08-capture-helper-baseline.json](2026-12-08-capture-helper-baseline.json)。本机
2240 × 1400 / 150% 单屏，20 对 AB/BA 交替，捕获 2240 × 1400 PNG：

| 指标 | 旧（screenshot-desktop 1.15.8） | 新（Rust 助手） | 倍数 |
| --- | ---: | ---: | ---: |
| 显示枚举 `list` P50 / P95 | 71.39 / 71.45 ms | 22.97 / 27.79 ms | 3.11× / 2.57× |
| 单次抓屏 `capture` P50 / P95 | 567.84 / 587.24 ms | 67.28 / 84.75 ms | 8.44× / 6.93× |
| 首次抓屏（枚举 + 抓屏）P95 | 658.69 ms | 112.54 ms | 5.85× |
| 产物 PNG（同一画面） | 329,141 B | 446,999 B | 1.36× |

PNG 体积大于旧实现是 `Compression::Fast`（fdeflate）+ Paeth 的取舍：文字/图片较多的画面
实测 1.0 MB 对旧实现 0.65 MB（约 1.5×）；换成 `Compression::Balanced` 可压到 0.69 MB，但单次
编码从约 9 ms 涨到约 100 ms，会直接吃掉本轮抓屏收益，因此保留 Fast。若后续历史库容量成为问题，
应单独评估「抓屏快编码 + 历史落盘二次压缩」而不是把编码放回热路径。

### 4.2 真实 Electron 运行探针（`HIGHLIGHTER_REQUIRE_CAPTURE_RUNTIME=1`）

`node_modules\electron\dist\electron.exe --no-sandbox scripts\probe-electron-runtime.js`，同一进程内
先后走两条后端（本机、单次、有并行负载）：

| 阶段 | 旧后端 | Rust 助手 |
| --- | ---: | ---: |
| 显示枚举 | 109.08 ms | 36.27 ms |
| 抓屏 + PNG | 692.01 ms | 90.18 ms |

探针同时断言：`captureRuntime.backend === 'rust-helper'`、旧后端仍能抓到同尺寸**非空白** PNG、
`components.captureHelper` 存在且 `nativeRuntimeBuilt` 为真。这是打包候选上的严格门禁，缺助手会
直接失败而不是静默回退。

### 4.3 像素一致性

基准脚本连续抓三张：`RustA → 旧实现 → RustB`，逐通道比较。跨后端差异与同后端对照（`RustA` 与
`RustB`）完全一致：

| 比较 | 不同通道数 | 占比 | 最大差 |
| --- | ---: | ---: | ---: |
| 跨后端（RustA vs 旧实现） | 0 | 0 | 0 |
| 同后端对照（RustA vs RustB） | 0 | 0 | 0 |
| 跨后端且对照未变化（可归因于后端） | **0** | 0 | 0 |

即两者输出逐像素一致；同一次会话的其它轮次里，差异只出现在桌面时钟/托盘等**同后端对照也变化**
的像素上（脚本把它们计入 `controlDifferingRatio`，未解释差异始终为 0）。

### 4.4 长截图匹配器 Rust/WASM 内核

长截图匹配器在渲染进程 Web Worker 里逐帧运行（`long-capture/matcher-worker.js`），本轮并行把
`long-capture/matcher.js` 的 `findBestShift`/`detectStickyBands` 重写为 Rust
（`native/matcher-wasm`，std-only，23,912 B wasm），由 `scripts/build-matcher-wasm.js` 生成
内嵌 base64 的 `long-capture/matcher-wasm.js`（47,166 B，file:// worker 不发 fetch）；worker 优先
用 wasm，任何 http/instantiation/调用失败都退回 JS 实现，消息协议不变。CSP 仅新增
`script-src 'wasm-unsafe-eval'` 一个 token。真实 Electron 43.8.3 的 `long-capture.html` +
`matcher-worker.js` 探针里 worker 报告 `available:true, source:"embedded"`，并在 CSP 未加 token
时退回 JS（file:// worker 在 43.8.3 实测不加 token 也能编译，token 属于按规范的保守配置）。

- **决策等价**：344 对确定性语料（纵向/横向、96×600/1200/2160、3840×96、结构化/文档/照片/重复
  纹理/噪声/静止、正反位移、`maxShiftRatio` 0.3/0.5/1.0 与验收参数变体）**0 决策差异**，
  `status`/`shift`/`confidence`/`evaluatedShifts`/`sticky` 全等；940/940 个
  `score`/`stillScore`/`margin` 字段**逐位相同**；粘贴条带检测器 73/73 组选项全等；
  `toGrayscale` 对全部 16,777,216 个 RGB 组合逐字节相同。实现中还复刻了 JS 在
  `maxShiftRatio ≥ 1` 时 `amount == axisLength` 产生 `0/0 = NaN` 并参与插入排序的边角行为，
  否则 `evaluatedShifts` 会差 5。
- **性能**（本机，20 次交替，p50）：`findBestShift` 96×2160 结构化 2.43→1.65 ms（1.48×）、
  96×2560 文档 6.01→3.99 ms（1.51×）、3840×96 横向 3.60→2.23 ms（1.61×）、噪声最坏
  7.20→4.96 ms（1.45×）。`toGrayscale` 的 wasm 版本慢于 V8（0.72 vs 0.57 ms，拷贝 829 KB 进/
  207 KB 出），因此 worker **只用 wasm 加速匹配**、灰度仍用 JS。按「灰度 + 匹配」合计，
  96×2160 一帧约 2.55→1.90 ms（约 1.34×）；长截图的抓帧节奏按单帧成本自适应，所以这同样会
  换算成更高的有效采帧率。
- **边界**：没有引入 SIMD（保持逐位等价），因此 1.5× 左右就是这条纯标量实现的合理上限；
  再快需要改采样/度量并用真实录制语料重新验收，不属于本轮。

## 5. 为什么整机不是 100×

这一节是本轮的主要结论之一：把「还有多少时间可以拿」量化出来，避免下一次再从「重写一遍」开始猜。

1. **抓屏只是 F1 链路的一段。** 新助手把 Windows 原生抓屏从每次约 0.6 s 降到约 0.07 s（本机），
   但按键之后还有：Electron 主进程建窗、渲染进程加载 `capture/capture.js`（305 KB）、
   `capture:ready`、首帧绘制、以及并行的 SmartSelect 会话。12 月 1 日的同机记录里 F1 首张
   P95 524 ms、热路径 P95 212 ms，其中抓屏助手与 PNG 往返占最慢样本的大头——这部分本轮已经
   拿掉，但 window/renderer 的固定成本不是 Rust 能消除的（它们属于 Chromium 的启动与合成）。
2. **大部分代码不是计算。** 仓库 ≈ 68 万个 JS 文件行里（不含 node_modules），主体是窗口生命周期、
   IPC、设置、历史/剪贴板/录屏业务逻辑与 UI；这些路径的耗时在 I/O、Electron IPC 和渲染，
   不在 CPU 循环。把 15 万行 JS 翻译成 Rust 不会让这些路径变快，只会引入行为差异与维护成本。
   仓库现有 3 700+ 个测试、6 个已原生的 sidecar（OCR、剪贴板、Everything、窗口帧等），
   说明「该原生的已经原生」。
3. **已经被 Rust/原生吃掉的部分不再有 100× 空间。** OCR 走 Rust + ONNX，剪贴板走 Rust，
   窗口帧走 Rust + WGC，本地搜索走 Rust；剩余纯 JS 热路径只有长截图匹配器（本轮并行给了 WASM）
   和用量页聚合（已下推到 SQLite）。
4. **100× 是什么量级。** 要把一条 1 s 的链路变成 10 ms，只能去掉整段 Electron 启动/渲染，
   等于换掉 UI 框架（原生 Windows 重写全部界面）。那是数月级、需要真机矩阵与全量功能回归的
   工程，不是「用 Rust 重写」能在一轮内完成的事；而且多数功能（贴图、录屏编辑器、设置页）
   并不会因为 Rust 变快，用户的体感提升集中在 F1 和长截图这类热点。
5. **可达的倍数在 5–10× 量级。** 本轮把整条截图链路里最贵的原生抓屏段拿到约 8×；如果继续沿
   §6 的路线做（SmartSelect 原生化、持久抓屏进程、启动懒加载），端到端 F1 有望从「约 1 s」量级
   降到「约 0.2–0.3 s」量级，这已经接近 Electron 应用的上限。再往上就是换框架，而不是换语言。

## 6. Rust 迁移路线图（按投入产出排序）

| 候选 | 预期收益 | 代价/风险 | 本轮状态 |
| --- | --- | --- | --- |
| 抓屏助手（本轮） | 原生抓屏段 6–9×；首次抓屏合计约 6–8× | 已完成，逐级回退 | 交付 |
| 长截图匹配器 WASM 内核 | 单帧匹配 1.5–2.5×（详见 §4.4） | 决策等价必须逐位验证；worker 内加载失败要回退 JS | 并行交付 |
| 持久抓屏进程（serve 模式） | 再省一次 spawn（本机约 20–30 ms/次），抓屏段再约 1.4–1.8× | 生命周期/崩溃恢复/空闲回收；仓库对常驻进程有回收要求 | 未做，建议下一轮 |
| SmartSelect（C#/WPF → Rust） | 会话就绪约 55 ms → 约 10–20 ms；因与抓屏并行，端到端收益有限 | UIAutomation COM 迁移量大，真实选区验收需要多屏/混合 DPI | 未做 |
| 启动模块懒加载（JS，不是 Rust） | 历史记录 2–4×（12 月 8 日分析） | 改装配顺序，涉及全部 3 700+ 测试与真机验收 | 未做 |
| 用量页/历史聚合 | 已下推 SQLite，剩余空间小 | 低 | 不动 |
| 渲染层（canvas 标注、录屏合成） | 属 GPU/Chromium，Rust 无收益 | 高 | 不迁移 |

不建议的路线：把 Electron 主进程/渲染进程整体重写为 Rust GUI（egui/tauri），它改变的是产品
形态与发布链路，而不是「同一产品快 100×」；以本仓库的功能面（截图标注、长截图、录屏剪辑、
贴图、OCR、剪贴板、搜索、用量）估算，完整重写是 6–12 人月量级，且真机矩阵（多屏、混合 DPI、
输入法、托盘、安装/签名）必须重做。

## 7. 验证与边界

| 检查 | 结果 |
| --- | --- |
| `npm test`（本机全量，`ELECTRON_RUN_AS_NODE` 已清除、`TMP/TEMP` 指向 `.tmp-test`） | **3,778 / 3,778 通过**，48.0 s（基线 3,760 + 本轮新增 18 例） |
| `test/capture-native-helper.test.js` | 11/11（含真实助手二进制的 list/capture 冒烟；未构建时该例自动跳过） |
| `test/f10-matcher-wasm.test.js` | 7/7（灰度 1,677 万组合、344 对等价、粘滞 73 组、worker 回退、基准） |
| `test/f06-matcher-pruning.test.js`、`tests/long-capture.test.js` | 通过（JS 匹配器契约未被 WASM 路径改动） |
| `npm run check` | 通过（主入口 1205/1205 行、i18n 603/606、review evidence 9 项 P0） |
| 严格 Electron 运行探针（`REQUIRE_CAPTURE_RUNTIME=1` + `REQUIRE_NATIVE_RUNTIME=1`） | 通过；`captureRuntime.backend=rust-helper`、旧后端非空白、`nativeRuntimeBuilt=true` |
| 基准 20 对 + 像素对照 | 见 §4；跨后端未解释差异 0 |
| 真实 F1 窗口端到端 | **未做**：本机只有一块虚拟屏，按仓库指南不打开可见测试窗口；window/renderer 段需要真机副屏验收 |
| `npm run test:coverage` | `coverage:loaded` 行覆盖 **92.55%**（阈值 85%）通过；首轮命中仓库已记录的 clipboard lease 计时 flake，单独重跑 2/2 通过（见 `AGENTS.md`）；`coverage:native` / `coverage:critical` 通过（critical 93.76% ≥ 90%） |
| `test:e2e` / `verify:package` | 未在本机执行（可见窗口 / 完整安装包与静默安装矩阵）；由 CI 与发布验收覆盖 |

已知残余风险：

- WASM 匹配器的等价性来自 344 对确定性语料 + 全量灰度穷举，不是形式化证明；默认
  `maxShiftRatio=0.82` 覆盖在内，但真机滚动语料仍应在后续批次补采（仓库已有
  `--corpus` 基准入口）。
- 抓屏助手是单次进程，每次抓屏约多一次 20–30 ms 的进程启动；如果后续把「持久抓屏进程」
  做成产品组件，需要在空闲回收与崩溃恢复上单独验收（本轮的逐级回退已为它留好接口）。
- 像素一致性在虚拟显示、静态桌面上验证；混合 DPI、负坐标副屏、HDR/缩放路径需要真机复核
  （尺寸与 DPI 只由 `GetMonitorInfoW`/`GetDpiForMonitor` 提供，逻辑与其他原生 sidecar 一致）。
- 本分支未合入 master，未打安装包；版本号未改（发布批次再 bump）。

## 8. 复现

```powershell
# 构建 Rust 助手（需要 Rust 工具链；wasm 匹配器另行构建）
node scripts/build-capture-helper.js

# wasm 匹配器：需要 rustup target add wasm32-unknown-unknown，产物内嵌进 loader
node scripts/build-matcher-wasm.js

# 单元/集成测试（真实二进制用例在未构建时自动跳过）
node --test test/capture-native-helper.test.js test/capture-domain.test.js test/f06-capture-performance.test.js
node --test test/f10-matcher-wasm.test.js test/f06-matcher-pruning.test.js tests/long-capture.test.js

# 基准：20 对交替采样，输出 JSON
node scripts/benchmark-capture-helper.js --samples 20 --output docs/performance/capture-helper-baseline.json

# 真实 Electron 严格抓屏门禁
$env:HIGHLIGHTER_REQUIRE_CAPTURE_RUNTIME='1'
$env:HIGHLIGHTER_REQUIRE_NATIVE_RUNTIME='1'
node_modules\electron\dist\electron.exe --no-sandbox scripts\probe-electron-runtime.js

# 仓库门禁
npm test
npm run check
```

## 9. 本轮实际检查

| 命令或检查 | 结果 |
| --- | --- |
| `cargo build --release`（capture-helper）与 `node scripts/build-capture-helper.js` | 通过，产物 249,344 B |
| `node scripts/build-matcher-wasm.js` 两次 | 通过，loader SHA-256 不变（可复现）；crate `--locked` 可构建 |
| `node scripts/benchmark-capture-helper.js --samples 20` | 见 §4.1，原始 JSON 随本文件提交 |
| `node_modules\electron\dist\electron.exe --no-sandbox scripts\probe-electron-runtime.js`（严格模式） | 通过，输出见 §4.2 |
| `npm test`、`npm run check`、`node scripts/check-version.js` | 通过（数字见 §7） |
| `git status` / `git diff --check` | 仅本轮相关文件；未提交 `native/everything-search/bin` 的既有二进制改动与 `native/device-battery/obj/` 构建目录 |
