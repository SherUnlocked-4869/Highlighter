# 设置搜索交付复核修复记录（2026-11-29）

评审对象：[2026-11-29 设置搜索交付复核](../reviews/2026-11-29-settings-search-fix-delivery-review.md)。基线 `929c966`（`master`，5.1.1 候选）。

**结论：评审复现的 4 个 P2 与 2 个 P3 已全部修复，每项都有“先失败、后通过”的真实 Electron 回归。** 修复集中在既有搜索模块 `config/routes/settings-search.js` 的 DOM 接线，另有 `config/config.css`（层叠）、`config/config.html`（组合框语义）、`config/routes/recording.js`（录制目标分区稳定 id）与 `config/routes/models-render.js`（功能模型分区标记）。提交 `929c966` 的初始化修复与调用契约（`window.settingsSearch` 命名空间、可选链）保持不变。

独立真机锚点审计见[设置搜索索引锚点真机审计](2026-11-29-settings-search-anchor-audit.md)：122 条索引（95 条显式锚点）在基线有 8 条缺失、2 条语义错配；修复后手动解析 92/95（余 3 条为用量未启用条件态，全部走可见 fallback），原 P2-04 清单 16/16 在异步重绘后仍持有当前节点高亮。

## 1. 逐条结论

| 评审项 | 级别 | 根因（一句话） | 修复位置 | 回归用例 | 残余 |
|---|---|---|---|---|---|
| P2-01 输入法提交候选会触发跳转 | P2 | 键盘处理器未判断合成态，候选 Enter 被 `preventDefault()` 并打开首项 | `config/routes/settings-search.js`（`compositionstart`/`compositionend` 状态 + `isComposing`/keyCode 229 守卫，输入框与 Ctrl+K 两处） | 单测“IME candidate Enter…”；E2E phase P2-01（CDP `Input.imeSetComposition`，探针证明 `isComposing=true`，组合态不跳转/不清空；合成结束后普通 Enter 打开首项） | Windows 实体输入法键盘矩阵在候选包补验 |
| P2-02 结果行右侧被主内容区遮挡 | P2 | `.sidebar,.workspace` 同为 `z-index:1` 兄弟层叠上下文，后出现的 workspace 压住侧栏弹层越过 224px 栏的部分 | `config/config.css`（sidebar 2 / workspace 1，toast 与 modal 在 body 仍更高） | 单测 CSS 断言；E2E phase P2-02（932px 与 OS 钳到 882px 的窗口，`elementFromPoint` 必须落在结果行，点击后到达目标并清空/关闭） | 无 |
| P2-03 索引指向的控件与页面不同 | P2 | 三处把 `data-testid` 值当 HTML id；两处语义错配；条件渲染（用量未启用、预检收起）没有前置/兜底 | `config/routes/settings-search.js` 索引 + `preactivate`/`fallbackTarget` 解析；`recording.js` 新增 `#recordingTargetSection`；`models-render.js` 新增 `data-section="model-features"` | 强化单测（id 不得匹配 `data-testid` 尾巴、属性选择器、sectionId 与前置/兜底存在）；单测前置/兜底行为；E2E phase P2-03a/P2-03b/P2-03c 断言真实控件身份+焦点+高亮 | 用量未启用、麦克风预检关闭等条件态按 fallback 定位到可见入口 |
| P2-04 录屏页异步重绘替换已聚焦控件 | P2 | 录屏工作台首次状态回调与设备枚举后整页重绘，旧节点被移除，原高亮定时器绑在已脱离 DOM 的节点 | `config/routes/settings-search.js`（1.8s 内 `MutationObserver` 跟随：节点脱离即按 entry 重新解析，焦点仍属于我们时重新聚焦；路由切换或用户移开焦点即停止） | 单测“re-rendered target keeps focus and highlight…”；E2E phase P2-04（跨 ≥1000ms 状态/枚举重绘后当前帧率控件仍焦点+高亮，约 1.9s 消退，route 保持 recording） | 无（审计 16/16 条同类锚点通过） |
| P3-01 键盘离开列表与反向选择异常 | P3 | 初值 −1 再减一取模落到倒数第二；结果行是可 Tab 聚焦的 button；Esc 只挂在输入框；输入框角色与展开状态不完整 | `config/routes/settings-search.js`（`role=option` + `tabIndex=-1` + `aria-activedescendant` 模型；首次 ArrowUp 选末项；Tab 不拦截且关闭弹层；Esc 组件级关闭；`focusout` 收起）；`config/config.html`（`role="combobox"`/`aria-autocomplete`/`aria-haspopup`） | 单测键盘模型（末项、Tab 不消费、选项非 Tab 停靠点、Esc 组件级）；E2E phase P3-01（5/2/1 条结果上下移动、Tab 离开 `.sidebar-search`、Esc 关闭） | 无 |
| P3-02 用量入口显示模板占位符 | P3 | 索引 label 用了需要运行时插值的 `config.usage.heatmap.level`（“等级 {level}”）与 `config.usage.dashboard.snapshot-row`（“{sources} · …”） | `config/routes/settings-search.js`（label 改为 `config.usage.heatmap.title`/`config.usage.dashboard.snapshots`，模板键只留作关键词） | 单测三语标签无占位符 + 功能名可检索；E2E phase P3-02（搜“热力图”→“活跃热力图”，搜“聚合快照”→同名，token 结果无花括号） | 无 |

## 2. 明细

### 2.1 P2-01 输入法组合态

- **复现**：关于页聚焦搜索框，IME 合成“备份”时真实渲染进程收到 `key=Enter, keyCode=13, isComposing=true, isTrusted=true`；旧处理器先 `preventDefault()`，再按“首项”跳转并清空输入。
- **修复**：输入框维护合成态（`compositionstart`/`compositionend`），`keydown` 在 `state.composing || event.isComposing || event.keyCode === 229` 时直接放行给 IME；Ctrl+K 的 document 处理器同样忽略合成态按键。合成结束后的普通 Enter 走 `openEntry()`。
- **回归**：单测用合成事件断言“不消费/不跳转/不清空/面板保持”，再在 `compositionend` 后断言普通 Enter 打开首项；E2E 用 CDP `Input.imeSetComposition` 建立真实组合态，window 级记录器证明收到 `isComposing=true` 的 Enter，并断言仍停留在“关于”、面板与草稿都在；合成结束后普通 Enter 到达“系统与数据”，焦点与 `.search-hit` 落在 `#backupArchivePassword`。
- **残余**：Windows 实体输入法候选键的键盘矩阵属安装候选真机补验（本轮为 Chromium 输入协议）。

### 2.2 P2-02 弹层层叠

- **复现**：932 CSS px 窗口、搜索“备份”，第一行延伸到 `x≈302`；`x=292` 的 `elementFromPoint` 命中的是“关于”页 Logo，点击关闭面板并停留在关于页。
- **修复**：侧栏与工作区不再共享同一层级：`.sidebar{position:relative;z-index:2}`、`.workspace{position:relative;z-index:1}`；弹层仍是侧栏内 `z-index:40`，toast（body，z-index 20）与 modal（body，z-index 60）仍在两者之上，不受影响。
- **回归**：单测断言层叠规则；E2E 在 932px 与 OS 实际钳到的最小内容宽（请求 880、系统给 882）取首行 `boundingBox` 右端内 6px，断言 `elementFromPoint` 命中 `data-search-result=0`，再 `mouse.click` 断言进入“系统与数据”、面板关闭、输入清空。

### 2.3 P2-03 锚点语义

修复的索引锚点（review 表 + 审计补充）：

| 搜索结果 | 旧落点 | 新落点 |
|---|---|---|
| 录屏·帧率/画质/倒计时/声音 | 把 `frame-rate-select` 等 `data-testid` 当 id，解析失败 | `[data-recording-frame-rate]`/`[data-recording-quality]`/`[data-recording-countdown]`/`[data-recording-device]` |
| 录屏·录制目标 | `[data-recording-tab="recent"]`（高亮“最近录制”） | `#recordingTargetSection`（录制目标分区） |
| 录屏·检查麦克风 | `preflight-retry`（data-testid 当 id，且预检默认收起） | `[data-recording-preflight]`（默认可见的检查入口，麦克风开启后可点） |
| 用量·应用 | `#usageEvery`（自动刷新） | `[data-usage-range-apply]`，`preactivate: [data-usage-tab="custom"]` 先切自定义页签，`fallbackTarget: [data-usage-enable]` |
| 用量·热力图/聚合快照 | 条件渲染缺失时无落点 | 保留 id，`fallbackTarget: [data-usage-enable]` |
| 功能模块/翻译服务/本地诊断/功能模型 | 分区 label 指向子控件（OCR 开关、代理端口、导出 ZIP、保存按钮） | 复用现有 `data-section`（modules/proxy/diagnostics），功能模型卡片新增 `data-section="model-features"` |
| 设备电量（重复条目）/ 隐私说明 | 与路由级条目重名；整段说明当标题 | 删除重复条目（refresh 关键词并入路由级）；label 改为 `clipboard.excluded`（“排除应用”，关键词保留 `clipboard.privacy`） |

- **解析器**：新增 `preactivate`（先点开子页/展开器，已激活则不重复点击）与 `fallbackTarget`（条件态时落到用户可见入口），并保留原有 tab 激活与轮询；普通字符串仍只走 `getElementById`，但索引里已没有把 `data-testid` 当 id 的条目。
- **测试防回归**：单测对每个 `target` 做“真实 id 属性”匹配（不再用 `id="…"` 子串，`data-testid="frame-rate-select"` 里的子串曾让错误锚点通过），校验裸属性选择器、属性值、`sectionId` 的 `data-section`、`preactivate`/`fallbackTarget` 都存在；另用 DOM stub 验证“前置不存在→fallback 可见入口”和“前置已激活→不重复点击”。
- **E2E**：P2-03a 逐条断言“pageTitle + 目标本身 isFocused + `.search-hit` 在该目标”；P2-03b 启用用量后从其他页搜索“应用”，断言落到 `[data-usage-range-apply]` 且自定义页签为激活态；P2-03c 覆盖 section 级锚点与去重。
- **审计证据**：基线 95 条显式锚点中 87 解析、8 缺失（录屏 5 + 用量 3，全部为选择器/条件缺陷）；修复后 92 解析、3 条用量条件态走 fallback，`openSearchResult` 全部返回可用落点；后续 section 级改动（#70/#102/#115/#116）经同一探针真机复核落到各自 `data-section` 卡片，高亮/焦点保持。

### 2.4 P2-04 异步重绘存活

- **复现**：`openSearchResult({route:'recording', target:'[data-recording-frame-rate]'})` 返回 `true` 时原节点已聚焦并高亮；约 354ms 后原节点脱离 DOM，当前帧率控件无高亮，焦点为 `BODY`。
- **修复**：点击跳转后启动 1.8s 追踪器。追踪器用 `MutationObserver` 观察 body；目标脱离 DOM 时按 entry（含 fallback）重新解析，若焦点仍“属于我们”（原节点或 BODY）就重新聚焦并高亮当前节点；路由已切换或用户主动移开焦点则停止；到期按原定 1.8s 移除高亮。
- **回归**：单测模拟节点替换（focus/highlight 跟随新节点、路由切换后不抢焦点、到期消退）；E2E 在录屏页跨过首次状态回调与设备枚举（≥1000ms）后断言当前连接节点仍持有焦点与 `.search-hit`，并约 1.9s 后消退。
- **审计**：基线 16 条同类锚点在 60ms 即丢失高亮；修复后 16/16 在 1200ms 仍持有当前节点高亮（15/16 焦点在目标上，唯一例外是环境导致 disabled 的“开始全屏录制”）。

### 2.5 P3-01 组合框键盘模型

- **修复**：输入框 `role="combobox"` + `aria-autocomplete="list"` + `aria-haspopup="listbox"` + `aria-controls`/`aria-expanded`/`aria-activedescendant`；结果行改为 `div role="option" tabindex="-1"`（非 Tab 停靠点，点击时 `mousedown` 阻止抢焦点）；`moveActive` 让首次 ArrowUp 选末项、ArrowDown 选首项并循环；Tab 不 `preventDefault`，只收起面板，焦点自然离开整个组件；Esc 在组件级与输入框都可关闭；`focusout` 离开组件时收起（不清空查询）。
- **回归**：单测断言末项/循环/`aria-activedescendant`/选项非 Tab 停靠点/Tab 不被消费/Esc 组件级关闭；E2E 在 5、2、1 条结果三种列表上验证 ArrowUp 选末项、ArrowDown 选首项，Tab 后焦点离开 `.sidebar-search` 且面板关闭，Esc 关闭面板。

### 2.6 P3-02 用量标签

- **修复**：`config.usage.heatmap.level`（等级 {level}）→ `config.usage.heatmap.title`（活跃热力图），`config.usage.dashboard.snapshot-row`（{sources} · …）→ `config.usage.dashboard.snapshots`（聚合快照）；原模板键保留为关键词，因此“等级/来源/快照”等词仍可检索。
- **回归**：单测对三种语言解析后的全部索引 label 断言无 `{placeholder}` 且不等同于 key，并断言“活跃热力图/Activity heatmap/活躍熱力圖”等功能名能检索到对应入口；E2E 断言搜索结果标题可读且无花括号。

## 3. 门禁与证据

| 项目 | 结果 | 备注 |
|---|---|---|
| `node --test test/n06-config-search-backup.test.js` | **32/32** | 原 25 条 + 7 条新增（IME/键盘/P2-04 追踪/前置兜底/组合框语义/三语标签/section 锚点） |
| `e2e/settings-search.spec.js`（含 `--repeat-each=2`）与既有 Ctrl+K 用例 | **1 passed（10.4s）/ 2 passed（20.3s）/ 1 passed（6.0s）** | 根代理独立复跑合并命令 2 passed（15.6s）；新增 spec 为单次 Electron 启动 + 8 个 phase（评审 §待决事项 3） |
| `npx playwright test --reporter=line`（全量 E2E） | **见 §3.1** | 含录制工作台在内的既有套件 |
| `node --test test/*.test.js`（全量单测） | **3473/3473** | 最终一轮全绿；上一轮曾出现 1 次 AGENTS.md 已记录的 clipboard lease 抖动（`Lease round 98`），单跑 `test/clipboard-coordination.test.js` 两次均 4/4 通过，与本改动无关 |
| `npm run check` | **通过** | 语法（含新增 `e2e/settings-search.spec.js` 与 `scripts/probe-settings-search-anchors.js`）/架构/i18n/评审证据登记 |
| 真实 Electron 锚点审计 | 见[审计记录](2026-11-29-settings-search-anchor-audit.md) | 基线 8 缺失/2 错配 → delta 0 残留缺陷，P2-04 16/16 |

### 3.1 全量 E2E

`npx playwright test --reporter=line` 在真实 Electron 下 **23/23 通过**（两轮：3.0m、最终树 2.8m）：既有 device-battery / highlighter / local-search / main-window-ui / recording-workbench 全部保持绿色，新增 `settings-search.spec.js` 与既有 Ctrl+K 用例一并通过。

### 3.2 先失败后通过（fail-before）

在独立的基准提交 worktree（`929c966`，未动共享工作树）里运行同一份 `e2e/settings-search.spec.js`：1 failed，各 phase 的失败点与评审复现一致：

- P2-01：组合态 Enter 后页面已跳转到“系统与数据”（期望仍为“关于”）；
- P2-02：932px 与 882px 下 `elementFromPoint` 都命中主内容区 `DIV`（rowIndex −1）；
- P2-03：帧率/画质/倒计时/录制目标 `exists=true` 但 `focused=false highlighted=false`；用量“应用”landing 全 false；
- P2-04：跳转即丢焦点/高亮；
- P3-01：首次 ArrowUp 期望 4 实得 3；Tab 后焦点仍在 `.sidebar-search` 内（button）；
- P3-02：热力图 label 为“等级 {level}”，聚合快照 0 条，token 结果含 `{sources} · …` 模板；
- P2-03c（section 级锚点收尾）：功能模块/翻译服务/本地诊断仍是子控件落点（focused/highlighted 均 false），功能模型 section 不存在，搜“排除应用”0 条结果，搜“设备电量”出现 2 条重复结果。

完整日志留存于本地 scratch（`.tmp-test/fail-before-929c966.log`，不提交）。

## 4. 文档与台账修正

- [交接记录](2026-11-29-settings-search-fix-handoff.md) 按评审意见收窄：§1 从“索引/HTML/CSS 均无问题”改为“本修复只证明初始化根因，交互层缺陷由交付复核另行复现”；§5.2/§7.5 不再把截图历史失败归因为“与本改动无关的并发抖动”，改为“尚未定位的时序敏感用例（断言前仅固定等待 5ms）”；§6 第 6 条“本地门禁全绿”改为两次带日期的结果（11-28 3466/3466、11-29 3465/3466）。
- [N06 证据登记表](../evidence/2026-11-26-review-optimization-evidence.md) 回归列补入 `e2e/highlighter.spec.js` 与 `e2e/settings-search.spec.js`，并写明“源码窗口已验证路径；安装候选上的 Ctrl+K 跳转与加密备份恢复仍是两项独立真机门槛；具体设置项定位以本次复核回归为关闭依据”。

## 5. 评审“待决事项”的处置

1. **调用契约**：保留 `window.settingsSearch` 命名空间与可选链，不改。
2. **模块缺失提示**：保留可选链的静默降级；本轮未加开发态告警（评审列为低优先级，真实启动 E2E 已能拦下初始化完全失效）。
3. **E2E 成本**：既有 Ctrl+K 用例保留；新增 `e2e/settings-search.spec.js` 用**一次 Electron 启动 + 8 个 phase** 覆盖具体控件、右缘点击、组合输入等，避免每项各起一个窗口。
4. **版本**：本轮按修复交付，不改写已推送历史；若要经更新通道发给已安装 5.1.1 用户，应另按发布计划提升版本号、重新构建并走正式签名验收（不在本轮范围）。
5. **N06 台账**：已按上述口径更新。
6. **CI**：本轮修复提交不应再带 `[skip ci]`；`e2e/settings-search.spec.js` 已加入常规 `test:e2e` 套件，首次 CI 运行需关注无 GPU runner 的渲染/时序（与 AGENTS.md 记录的既有差异一致）。
7. **提交说明**：新提交正文正确书写 `typeof` 与反引号，不再复现 `929c966` 的 shell 展开排版错误。

## 6. 残余与未验证项

- **安装候选真机**：安装器往返、签名发布、安装后人工 Ctrl+K→输入→点击结果仍属真机验收；本轮在源码窗口的真实 Electron 中验证。
- **实体输入法**：P2-01 的 E2E 使用 Chromium 输入协议；Windows 实体 IME 的候选键矩阵建议在候选包上补一条人工记录。
- **CI 证据**：本地全量门禁已跑，但远端 Windows workflow 对本次提交的结论需推送后核对 `headSha`。
- **条件态锚点**：用量未启用、麦克风预检关闭时按 fallback 定位到启用/检查入口；启用后的精确控件由 P2-03b 与审计覆盖。
