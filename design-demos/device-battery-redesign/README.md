# 设备电量 · 外设列表改版设计稿（已实现）

> 状态：**设计稿已确认，并已按此实现（2026-12-02）**。确认记录见
> [`direction-approved.md`](direction-approved.md)，实现与验收结果见 §6。
> 预览入口：[`index.html`](index.html) · 设计截图：[`shots/`](shots) · 重出图：`node design-demos/device-battery-redesign/capture.js`

这是**在现有设计语言内重排「外设」区域**，不是换风格：颜色、字体、圆角、阴影、玻璃材质全部沿用
`shared/tokens.css` / `config/config.css`，窗口外壳、页面标题、刷新按钮、上次检查行、本机电池、
支持说明都不动。设计稿直接把真实 `tokens.css` + `config.css` 和真实图标装进一个静态窗口壳里渲染，
截图就是实际代码的像素效果。

---

## 1. 两个问题

### 1.1 每次进入页面都要等外设列表加载，不显示上次数据

不是渲染慢，是主进程把最后一次有效读数**主动丢掉**了：

1. 离开路由（或窗口隐藏）时 `device-battery-feature.js` 的 `synchronize()` 调
   `service.setActive(false)`；
2. `device-battery-service.js` 的 `setActive(false)` 里 `publish(empty('paused'))`，
   `devices: []` 覆盖最后一份 `ready/partial` 快照；同时 sidecar（原生采集进程，现为
   Octans C11 实现）按「只在页面可见时采集」的既定约束被 `stop` 掉；
3. 再次进入时 `setActive(true)` → `publish(empty('loading'))`，并重新 spawn sidecar；
   采集器各路来源收敛前只发 `loading`（Octans 冷 poll 实测约 12s），所以列表先空一段时间。

渲染层没有缓存也不奇怪：页面 DOM 每次导航都会重建（`view.replaceChildren()`），revision 规则
只保证「旧回复不覆盖新推送」，没有任何一层保存「最后一次有效读数」。

**修复方向（主进程内存缓存，不落盘）**：`device-battery-service.js` 记住最后一份
`ready/partial` 的 `{system, devices, updatedAt}`；`setActive(true)` 先 `publish` 一份
`status: 'loading'` + 缓存读数的快照（`publish` 支持传入真实 `updatedAt`），随后 sidecar 的
新快照自然覆盖；`setActive(false)` / 采集失败时保留缓存而不是清空。revision 仍只在 `publish`
里递增，渲染层「旧回复不覆盖新推送」不变。首访（无缓存）保持现有的「正在读取电量…」。

界面上的表现见 [`shots/after-dark-cached.png`](shots/after-dark-cached.png)：
列表首帧就有数，`上次检查：… · ● 正在更新读数…`，卡片状态行标「上次读数，可能已过期」，
新读数到达后这两处标记消失。

### 1.2 设备列表不好看：每台占太大、间距太远

旧规则 `grid-template-columns: repeat(auto-fit, minmax(7rem, 1fr))` + 84px 环 + 24% 数字：
2 台设备时每台被拉到约 **402px** 宽、上下堆叠；7 台时又缩成一行、分项信息换行破碎
（对比图：[`shots/compare-light-dense.png`](shots/compare-light-dense.png)、
[`shots/compare-dark-user.png`](shots/compare-dark-user.png)）。

---

## 2. 改版规格

参考图给的是**「图标在上 + 底部一行：电量 | 连接」**的展示方式；这里保留原有鼠标/键盘等
设备图标、保留圆环读数、保留原面板，只重排卡片。

| 项目 | 旧 | 新（本稿） |
| --- | --- | --- |
| 每台宽度 | 402px（2 台时） | **196px**（默认 1120 窗口，4 列） |
| 卡片高度 | ~164px | **147px**（耳机分项 178px） |
| 环 | 84px / 5.5px 描边 | **56px / 4.5px 描边**，图标 19px |
| 数字 | 环下 24px 竖排 | **底行 13.5px**，battery 图标 14px |
| 名称 | 13px/600 | 13px/600（单行省略，title 显示全名） |
| 来源/连接 | 12px 灰字 | **14px 图标 + 12px 文案**，右对齐、超长省略 |
| 间距 | 18/14px，随窗口拉伸 | **12px 固定**，`auto-fill + minmax(160px,1fr)` 自动换行 |
| 面板 | 固定大卡（内容被拉伸） | 保留同款玻璃卡，**高度随内容收缩** |

### 结构

```
section「外设」
└─ .card.device-battery-panel            ← 原面板，padding 12，玻璃材质不变
   └─ ul.device-battery-grid             ← repeat(auto-fill, minmax(160px,1fr)) / gap 12
      └─ li.device-battery-tile          ← --surface 凹槽 + 1px --line + radius-sm
         ├─ .device-battery-ring         ← 56px 环 + 19px 种类图标 + 充电闪电徽标
         ├─ b.device-battery-name        ← 13px/600，单行
         ├─ .device-battery-meta         ← 底行：▭ 79%           ⚡HID / 蓝牙 / 罗技
         ├─ small.device-battery-status  ← 状态行（保留 16px 行高，不跳高）
         └─ ul.device-battery-parts      ← 仅耳机：左耳 78% · 右耳 69% · 充电盒 45%
```

- 尺寸：`min-block-size:144px`、padding `12px 12px 10px`；明暗主题由 token 自动适配。
- 卡片是面板内的**凹槽**（`--surface`，比玻璃面板深一阶），不在玻璃上再叠一层玻璃；
  两套主题的 surface 阶梯都成立（亮：bench → 玻璃面板 → 米色凹槽；暗：bench → 玻璃面板 →
  更深的凹槽）。
- 环仍是既有 `conic-gradient` 实现，只是尺寸/描边缩小，低电量/偏低/充电的颜色逻辑不变。
- 状态行用现有文案：`充电中 / 电量低 / 电量偏低 / 估算 / 上次读数，可能已过期 / 未报告电量`；
  保留固定行高，一张卡出现状态不会让同排卡片跳动。
- 耳机分项从竖排大块改成细分隔线下的**一行三列**，卡片只长高约 31px。
- 连接/来源图标按数据来源族区分（新增 4 个描边图标，风格同 `mouse.svg`，mask 上色）：
  `bluetooth, gatt, apple, sony → 蓝牙`；`logitech, razer, steelseries, hyperx → 无线`
  （2.4G 接收器）；`hid, gaming → USB/直连`；`phone-link → 手机`。文案仍用现有「数据来源」
  本地化串（如 `HID`、`Windows 蓝牙`、`罗技`），图标只表示类别。
- 无障碍：环 `aria-hidden`，名称用 `<bdi>`（设备名来自系统，原样文本、不进选择器），
  来源图标 `aria-hidden` + 文本，状态为真实文本；保留 `forced-colors` 规则。

### 响应式

| 窗口 | 页面内容宽 | 列数 × 卡片宽 |
| --- | --- | --- |
| 880（最小） | 608px | 3 × 186px |
| 1120（默认） | 848px | 4 × 196px |
| 1440 | 980px（页面 max-width） | 5 × 181px |

见 [`shots/after-narrow-880.png`](shots/after-narrow-880.png)、
[`shots/after-wide-1440.png`](shots/after-wide-1440.png)。

### 状态

| 状态 | 展示 |
| --- | --- |
| 正常 | 环 + 名称 + `▭ 82%` + `蓝牙 Windows 蓝牙` |
| 充电中 | 环变绿 + 底部闪电徽标 + 绿色「充电中」 |
| 电量低 / 偏低 | 环色与数字变红/琥珀 + 「电量低」/「电量偏低」 |
| 未报告电量 | 灰色空环 + `—` + 「未报告电量」 |
| 上次读数（缓存/过期） | 正常读数 + 「上次读数，可能已过期」 |
| 耳机分项 | 细分隔线下一行：左耳 / 右耳 / 充电盒，充电盒充电时绿色 |
| 首次进入（无缓存） | 面板内 14px 转圈 +「正在读取电量…」 |

全部状态见 [`shots/after-light-states.png`](shots/after-light-states.png) 与
[`shots/detail-light-states.png`](shots/detail-light-states.png)。

---

## 3. 已确认的取舍（2026-12-02）

> 用户确认原话：「1. 布局按照你推荐的来。2. 底部右侧文案接受现状。3. 缓存标注接受这种变化。」
> 记录见 [direction-approved.md](direction-approved.md)。

1. **布局**：采用「原来的玻璃面板里放紧凑凹槽卡片」（本稿）；更接近参考图的「卡片直接浮在
   页面背景上」作为备选保留在 [`shots/after-dark-user-floating.png`](shots/after-dark-user-floating.png)，
   不实现——2 台设备时右侧留白明显。
2. **底行右侧文案**：继续显示「数据来源」（`HID` / `Windows 蓝牙` / `罗技`…），**不显示**
   「2.4G」。当前 sidecar 快照只有 `source`，没有连接方式字段，MCHOSE 这类 HID 设备无法区分
   2.4G / 有线；要显示真实连接方式需在原生采集侧补字段，另开改动。
3. **缓存标注**：进入页面先用上次读数，卡片标「上次读数，可能已过期」，页头
   「上次检查：… · ● 正在更新读数…」，新快照到达后标记消失。

---

## 4. 实现范围（已完成）

| 文件 | 改动 |
| --- | --- |
| `config/config.css` | 用本稿 `proposed.css` 的 device battery 段替换现有段（约 1256–1340 行），新增 4 个连接图标规则 |
| `config/routes/device-battery.js` | 重排 tile DOM（环/名称/底行/状态/分项）、来源→图标映射、`cached` 快照的 stale 处理、更新行「正在更新读数…」 |
| `config/icons/` | 新增 `bluetooth.svg`、`wireless.svg`、`usb.svg`、`phone.svg`（描边风格同 `mouse.svg`） |
| `shared/locales/config.js` | 仅新增缓存用 `config.device-battery.updating`（三语）；其余复用现有键 |
| `main/services/device-battery-service.js` | `lastReading` 内存缓存；`publish` 支持显式 `updatedAt`；`setActive(true/false)`、`fail()` 保留缓存并标 `cached` |
| `test/` + `e2e/` | 上述 4 个测试文件同步更新；`docs/images/device-battery.png` 已按新界面重拍 |

**验收标准**

- 同一会话内再次进入页面，**首帧**就显示上次读数（无空白、无「正在读取电量」空列表），
  1–3s 内被新读数替换，标记随消失；
- 首次进入/无缓存仍显示读取中；采集失败时保留上次读数 + 失败提示，而不是闪空；
- 1120×760 下 2 台设备只占一行（196×147），4 台一排；880 最小窗口不溢出；明暗主题与
  高对比模式正常；
- `npm test`、`npm run check`、`e2e/device-battery.spec.js` 通过；不新增颜色 token；
- 不改采集可见性策略（sidecar 仍只在电量页可见时运行，不做常驻）。

---

## 5. 预览与出图

```bash
# 交互预览（任意静态服务器打开该目录，或直接用浏览器打开）
design-demos/device-battery-redesign/index.html?theme=dark&layout=new&set=user
# 参数：theme=dark|light  layout=new|old  set=user|dense|states|loading
#       cached=1（缓存进入态）  floating=1（备选：悬浮卡片）

# 重出全部截图（Playwright + 临时静态服务器；只在设计目录写文件）
node design-demos/device-battery-redesign/capture.js
```

截图清单：`shots/compare-dark-user.png`、`compare-light-dense.png`（改版前后）、
`after-dark-user.png`、`after-dark-cached.png`、`after-light-dense.png`、`after-light-states.png`、
`after-light-loading.png`、`after-narrow-880.png`、`after-wide-1440.png`、`detail-*.png`。

> 设计稿为 dev-only：`design-demos/` 不在 electron-builder 打包文件内；`index.html` 载入的
> `proposed.css` 是待并入 `config/config.css` 的草案，连接图标的路径按「在 config.css 里」的
> 相对路径书写，预览时由 `capture.js` 的静态服务器从 `icons/` 取图，不改动 `config/icons/`。

---

## 6. 实现记录与验收（2026-12-02）

改动文件：

| 文件 | 内容 |
| --- | --- |
| `config/routes/device-battery.js` | tile DOM 重排（环 → 名称 → 底行「电量 ｜ 来源」→ 状态行 → 耳机分项）；来源→连接图标映射；`cached` 快照按 stale 渲染；页头「正在更新读数…」；加载态转圈 |
| `config/config.css` | 用本稿布局替换旧 device battery 段（面板 padding 12、`auto-fill minmax(160px,1fr)` 网格、56px 环、凹槽卡片、状态行、分项、缓存点、forced-colors），新增 `.device-battery-sr` 隐藏文本 |
| `config/icons/*.svg` | 新增 `bluetooth`、`wireless`、`usb`、`phone` 四个描边图标（mask 上色，风格同 `mouse.svg`） |
| `shared/locales/config.js` | 新增 `config.device-battery.updating`（简/繁/英），其余复用现有键 |
| `main/services/device-battery-service.js` | `lastReading` 内存缓存；`publish` 支持显式 `updatedAt`；`setActive(true/false)`、`fail()`、冷启动 loading 一律重放缓存并标 `cached` |
| `test/device-battery-service.test.js` | 新增 4 个用例：离开保留/重进重放（含冷启动 loading 不清缓存）/首访无缓存/失败保留 |
| `test/device-battery-page.test.js` | 新 DOM 断言 + 缓存进入态用例（首帧有数、标 stale、新快照清标记、非法 cached 拒绝） |
| `test/device-battery-ipc.test.js` | paused/suspend 快照保留 devices + cached + 原 updatedAt |
| `e2e/device-battery.spec.js` | 新分列行数（1120→2 行、1400→1 行、880→2 行）、卡片宽度 160–220、离开后 paused+cached+5 台、重进列表立即存在且 stale 标记最终消失 |
| `docs/images/device-battery.png` | 按新界面、真实 Electron 页面 + 演示读数重拍 |

与设计稿的差异（实现细化，不影响确认的结论）：

- 卡宽由 `minmax(160px, 1fr)` 决定：默认 1120 窗口实测 **197×147**（4 列），1400 窗口 5 列 181px，
  880 最小窗口 3 列 186px；行内卡片统一高度（耳机分项卡把同排拉高，其余卡底部留白）。
- 耳机分项的充电态用绿色数值呈现，并在文本层加 `.device-battery-sr` 隐藏文案供读屏。
- 系统「本机电池」卡结构未动（仍为单行电量 + 状态），缓存进入时同样标「上次读数」。
- 缓存只存在主进程内存：**同一会话内**有效；应用重启后首次进入仍需正常读取（按设计不落盘，
  避免显示可能过期的电量）。

验收结果：

- `npm test`：**3709/3709 通过**（含新增用例；本机 win32 x64，IPC 用例未 skip）。
- `npm run check`：通过（check-js / architecture / i18n / review-evidence；未迁移 CJK 仍为 603）。
- `npx playwright test e2e/device-battery.spec.js`：**1 passed**，含缓存与布局断言。
- 真实 Electron 页面明暗两主题人工核对：`shots/implemented-dark.png`（fixture 数据）与
  `docs/images/device-battery.png`（演示数据）；渲染无控制台/进程错误。
- 未验证：真实蓝牙/HID 设备读数（本机由 E2E fake sidecar 提供）与跨应用重启缓存（按设计不做）。
