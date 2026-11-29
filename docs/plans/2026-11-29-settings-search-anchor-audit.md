# 设置搜索索引锚点真机审计（HEAD 929c966 + 工作树 delta 复核）

> 审计日期：2026-11-29（Asia/Hong_Kong）。关联评审：[设置搜索交付复核 P2-03](../reviews/2026-11-29-settings-search-fix-delivery-review.md)（P2-04、P3-02 仅作关联记录）。
> 审计对象：[config/routes/settings-search.js](../../config/routes/settings-search.js) 中 122 条 SETTINGS_SEARCH_INDEX 的 target / sectionId。
> 基线：HEAD 929c966 的干净快照（独立 worktree，不含并行修复）；delta：当前工作树（含并行 P2-03/P2-04 修复）。两次均使用干净数据根、真实 Electron、窗口置于副屏。
> 原始证据：审计时的 `.tmp-anchor-audit/raw/settings-search-anchors-*-summary.json` 属本地 scratch（已按 AGENTS.md 清理、不提交）；用第 2 节命令重跑探针可原样重新生成。

## 1. 结论摘要

- 基线（HEAD 929c966）：122 条索引 = 95 条显式锚点 + 27 条路由级（无 target/sectionId，按设计落整页）。95 条锚点中 87 条解析成功、8 条缺失；4 个带子页的路由 tab 激活 0 失败。
- 确认缺陷 7 条：5 条录屏锚点把 data-testid 值当 HTML id（frame-rate-select / quality-select / countdown-select / microphone-device / preflight-retry），永不解析；2 条解析成功但语义错配（#26 “录制目标”落到“最近录制”记录页签、#58 “用量·应用”落到 #usageEvery 自动刷新）。
- 条件性缺失 2 条（不计缺陷）：#56 热力图、#57 聚合快照在用量未启用时不存在，启用后解析正常；#58 默认态同样缺失，但启用后是语义错配。
- label 占位（P3-02）：基线 #56/#57 显示 “等级 {level}” 与 “{sources} · …” 模板占位；delta 已改为“活跃热力图/聚合快照”，本审计只把它作为语义判断的背景记录。
- 语义偏松观察项 6 条：#33 / #50 / #70 / #102 / #115 / #116 锚点可解析，但 label 是分区名或说明文字、落点是子控件，建议见第 5 节（非阻塞）。
- P2-04 类（非锚点问题）：基线有 16 条锚点命中后 60ms 内 .search-hit 丢失/焦点回 BODY（录屏、用量、系统页异步重绘）。delta 复核：原 P2-04 清单中 16/16 条在 1200ms 时仍持有当前连接节点上的高亮（见 7.2）。
- delta（当前工作树）：95 条锚点中 92 条手动解析成功、3 条默认态缺失（均为条件态，见 7.1）；并行修复覆盖第 3 节全部 7 条缺陷。

## 2. 审计方法与复现

探针：[scripts/probe-settings-search-anchors.js](../../scripts/probe-settings-search-anchors.js)（新增，可提交）。每条索引执行：

1. 调用 window.navigate(route)，等 #view 首个 paint；有 tab 的条目按 TAB_ATTRIBUTE_BY_ROUTE 点击页签并轮询至 aria-pressed/active（至多 2.5s）。
2. 按生产 findTarget() 的规则解析锚点：以 [ 或 # 开头走 querySelector，普通字符串走 getElementById，无 target 时用 [data-section="sectionId"]；轮询至多 2.5s。记录元素身份（tag/id/data-testid/text/aria-label/关联 label/上下文/可见性/disabled/矩形）。
3. 调用 window.settingsSearch.openSearchResult(entry)，在返回后 60ms 与 1200ms 各记录一次 document.activeElement 与 .search-hit，用于发现异步重绘替换节点（P2-04）。
4. 缺失锚点额外取证：同值 data-testid、其他属性同值、近似 id，用于区分“选择器写错”和“条件渲染缺失”。
5. 用量条目单独处理：默认干净根审计一轮（consent 态），点击 [data-usage-enable] 等 dashboard 出现后复审计；录屏页等 workbench 首读与 enumerateDevices() 二次重绘稳定后再采集。

环境（AGENTS.md 四陷阱均已处理）：

    env -u ELECTRON_RUN_AS_NODE \
      TMP='F:/workspace/Highlighter/.tmp-anchor-audit/tmp' \
      TEMP='F:/workspace/Highlighter/.tmp-anchor-audit/tmp' \
      HIGHLIGHTER_E2E_NO_SANDBOX=1 \
      HIGHLIGHTER_E2E_DATA_ROOT_BASE='F:/workspace/Highlighter/.tmp-anchor-audit' \
      HIGHLIGHTER_AUDIT_PROJECT_ROOT='<checkout>' \
      node scripts/probe-settings-search-anchors.js

实测环境：Electron 43.8.3、Playwright 1.62.1、Node v24.22.1、locale zh-CN；窗口被移到副屏（{"x":2636,"y":402,"width":1000,"height":940}，secondaryDisplayUsed=true）。

基线（HEAD 929c966）文件 SHA-256：

- config/routes/settings-search.js  6c9feed01fdd79c0bec82ced2bad0415d831b1ed4edae838afa32e0e7d382733
- config/config.html  05ddbb74f4ab19b31ba50309b4532e4742e8fde6886e94c6507ff70dd7aa8188
- config/config.css  d738030198eba8b7021096c0ae6b7d8160489c0967e37f3bbe1e156598171e8a
- config/config.js  4a20c0a60cd06cada42e94446b41dcc4c16f9bc8f755f76da51617ab4e86d5a3
- config/routes/recording.js  21b9c9e88ad6e1115d7863d147d699711115a859f4f5bf80039b3bce1fc5f130
- config/routes/usage.js  9744daca620437bc5df9bf32f0ae53f3d98bc032b0f6cec2038303ec11bbc939

基线索引条数：122。delta（当前工作树）文件 SHA-256：

- config/routes/settings-search.js  39a30ec5467d72008bd8062dfe19305acb0d8622efbd7cd123fcc59394eda7eb
- config/config.html  e4890ec80a66be6b3bcd8af5fdee5dbf142d5d4b69d3202f77605ed598e03383
- config/config.css  90c9b38cb517563953ae012e4527ddad21f1144de7a5c32f94aaba417e934d8d
- config/config.js  4a20c0a60cd06cada42e94446b41dcc4c16f9bc8f755f76da51617ab4e86d5a3
- config/routes/recording.js  ddf0f540e06c8aa49b3be552ede9a3cf933be86d341543162e4163796a744809
- config/routes/usage.js  9744daca620437bc5df9bf32f0ae53f3d98bc032b0f6cec2038303ec11bbc939

> 证据边界：本机采集源不可用，录屏“开始全屏录制”与“检查麦克风”按钮在审计时为 disabled，这是环境状态；openSearchResult 观测在“连续同路由”审计下可能先命中上一轮遗留节点，因此 60ms/1200ms 观察只用于 P2-04 类重绘线索，锚点正确性以第 2 步手动解析为准。

## 3. 缺陷清单（基线，可执行修正）

判据：能按页面实际控件身份确认“解析不到”或“落点不是该 label 所指功能”，且不受“用量未启用/预检未展开”等用户可开启条件影响。

| 编号 | route · tab | entry key（label） | 当前 target | 实测落点 | 推荐修正 | 改动文件 |
|---|---|---|---|---|---|---|
| #26 | recording | recording.workbench.target-section（录制目标） | [data-recording-tab="recent"] | “最近录制”记录页签（records-tab-recent） | 新增 id="recordingTargetSection" 到“录制目标”分区，索引 target 改为该 id | config/routes/recording.js 的 recordingTargetSectionMarkup 两个 <section class="section">；settings-search.js 索引 |
| #27 | recording | recording.workbench.frame-rate（帧率） | frame-rate-select | 缺失；页面是 <select data-testid="frame-rate-select">（无 id） | target 改为 [data-recording-frame-rate]（select 自带属性） | 仅 settings-search.js 索引 |
| #28 | recording | recording.workbench.quality（画质） | quality-select | 缺失；<select data-testid="quality-select"> | target 改为 [data-recording-quality] | 仅索引 |
| #29 | recording | recording.workbench.countdown（倒计时） | countdown-select | 缺失；<select data-testid="countdown-select"> | target 改为 [data-recording-countdown] | 仅索引 |
| #30 | recording | recording.workbench.audio-section（声音） | microphone-device | 缺失；<select data-recording-device data-testid="microphone-device"> | target 改为 [data-recording-device] | 仅索引 |
| #31 | recording | recording.preflight.check-microphone（检查麦克风） | preflight-retry | 缺失；预检面板默认收起，重试按钮也只有 data-testid | target 改为 [data-recording-preflight]（默认可见的检查入口，需先开麦克风才可点）；面板展开后仍可用 | 仅索引 |
| #58 | usage | config.usage.range.apply（应用） | usageEvery（仅启用用量后存在） | 启用后落点 #usageEvery“自动刷新”下拉 | target 改为 [data-usage-range-apply]，preactivate 加 [data-usage-tab="custom"] 先切自定义页签，fallbackTarget 加 [data-usage-enable] 覆盖未启用态 | 仅索引（相关元素已在 config/routes/usage.js L409/L530/L595） |

补充：#27–#30 在缺失取证中 [data-testid="<原 target>"] 精确命中，证明是“把 data-testid 值当 id 用”，不是元素不存在；#31 同类并叠加条件渲染。

## 4. 条件性缺失分类（默认态缺失，但可由用户操作出现）

| 编号 | entry key / label | 默认态表现 | 出现条件 | 复审计后 | 判定 |
|---|---|---|---|---|---|
| #56 | config.usage.heatmap.level / “等级 {level}”（占位符） | 缺失（consent 界面无 #usageHeatmap） | 点击 [data-usage-enable] 启用用量后 dashboard 渲染 | 解析成功 <section id="usageHeatmap">（“用量热力图”） | 非缺陷；保留 id 并加 fallbackTarget [data-usage-enable]，未启用时落到启用入口 |
| #57 | config.usage.dashboard.snapshot-row / “{sources} · …”（占位符） | 缺失（consent 界面无 #usageSnapshots） | 同上 | 解析成功 <section id="usageSnapshots">（“聚合快照”） | 非缺陷；建议同上 fallback |
| #58 | config.usage.range.apply / “应用” | 缺失（consent 界面无 #usageEvery） | 启用用量后 | 解析到 #usageEvery（自动刷新）→ 语义错配 | 按第 3 节修正为自定义范围“应用”按钮 |
| #31 | recording.preflight.check-microphone / “检查麦克风” | 缺失（预检面板未展开；检查按钮 disabled，麦克风默认关） | 打开麦克风并点“检查麦克风”后出现预检面板 | 面板内元素只有 data-testid，getElementById(preflight-retry) 仍不命中 | 选择器缺陷为主（第 3 节），条件性为辅 |
| #16–#18/#20/#21 | history 的导出/删除/全选/加载更多 | 解析成功，但无选中记录时按钮 disabled | 先在列表选中记录 | 锚点正确；disabled 状态下 focus() 不生效（activeElement=BODY） | 非缺陷（当前数据状态） |
| #25 | recording.workbench.start-display / “开始全屏录制” | 解析成功，按钮 disabled | 本机有可用采集源时启用 | 锚点正确 | 非缺陷（环境限制） |

## 5. 语义偏松观察项（锚点解析成功，但 label 与落点控件不完全对应）

不属于 P2-03 已确认的“错配”（不会把用户带到别的功能），但 label 是分区名/说明文字、落点是分区内子控件，点击后落点不完整。建议优先复用页面已有 data-section，其次新增最小 id 或改 label key，优先级低于第 3 节。

| 编号 | route · tab | entry key（label） | 当前 target | 实测落点 | 建议修正 |
|---|---|---|---|---|---|
| #33 | device-battery | config.route.device-battery（设备电量，与路由级 #32 重名） | deviceBatteryRefresh | 刷新按钮（文案“刷新”） | 两条同名结果易混淆：删除该重复条目，或把 label 换成“刷新设备电量”动作文案（复用 device-battery 文案表的 refresh 键） |
| #50 | clipboard-history | config.clipboard.privacy（整段隐私说明） | clipboard-excluded | 排除应用 textarea（“排除应用”） | label 换成控件标题 clipboard.excluded，或给隐私说明加 id/data-section 后按 section 定位；说明文字不适合当结果标题 |
| #70 | settings-general | config.general.modules-section（功能模块） | [data-switch="ocr"] | OCR 模块开关（“文本识别”） | 改用已有 sectionId: modules（config/routes/settings.js L150 data-section="modules"），落到模块卡片 |
| #102 | models · features | config.models.features-section（功能模型） | saveFeatureAssignments | “保存功能模型”按钮 | 给 <div class="card feature-model-card"> 加 id="modelsFeatureSection"（config/routes/models-render.js L108）后 target 指向它；或保留按钮但换 label 为保存文案 |
| #115 | settings-system | config.settings-system.proxy-section（翻译服务代理） | proxyPort | 代理端口输入框 | 改用已有 sectionId: proxy（config/routes/settings.js L795 data-section="proxy"） |
| #116 | settings-system | config.settings-system.diagnostics-section（本地诊断） | exportDiagnostics | 导出 ZIP 按钮 | 改用已有 sectionId: diagnostics（config/routes/settings.js L791 data-section="diagnostics"） |

## 6. P2-04 类观察（基线）

基线：下列 16 条锚点手动解析正确，openSearchResult() 也返回 true，但返回后 60ms 时页面里已没有其 .search-hit（高亮节点被替换、焦点回 BODY），1200ms 亦未恢复：25、26、54、55、107、108、109、110、111、112、113、114、115、116、117、118。集中在异步重建的录屏 workbench、用量 dashboard、系统与数据页，与评审 P2-04 一致，不是锚点错配。

另有 7 条（history 未选中记录时的导出/删除按钮、clipboard 未启用时的打开/清空按钮）高亮仍在，但 disabled 控件无法接收焦点，activeElement 为 BODY：16、17、18、20、21、49、51。

## 7. delta 复审计（当前工作树，含并行修复）

复核对象（工作树）：config/routes/settings-search.js（新增 preactivate / fallbackTarget / waitForSelector / MutationObserver tracker）、config/routes/recording.js（recordingTargetSection id）、config/config.html、config/config.css。工作树 SHA-256 见第 2 节。

### 7.1 原 8 条缺失锚点（+ #26 语义错配）的实际落点

| # | entry key | delta 手动解析落点（元素身份） | openSearchResult | 命中/焦点（60ms；1200ms） |
|---|---|---|---|---|
| 26 | recording.workbench.target-section | section#recordingTargetSection “录制目标请选择要录制的显示器。开始录制前会明确标出当前目标，不会自动换成另一块屏幕。Mi M…” | true（3ms） | 60ms section#recordingTargetSection；1200ms section#recordingTargetSection；active1200=section#recordingTargetSection |
| 27 | recording.workbench.frame-rate | select[data-testid=frame-rate-select] “30 FPS60 FPS5 FPS16 FPS24 FPS” | true（3ms） | 60ms select[data-testid=frame-rate-select]；1200ms select[data-testid=frame-rate-select]；active1200=select |
| 28 | recording.workbench.quality | select[data-testid=quality-select] “标准高清极清” | true（3ms） | 60ms select[data-testid=quality-select]；1200ms select[data-testid=quality-select]；active1200=select |
| 29 | recording.workbench.countdown | select[data-testid=countdown-select] “关闭3 秒5 秒” | true（3ms） | 60ms select[data-testid=countdown-select]；1200ms select[data-testid=countdown-select]；active1200=select |
| 30 | recording.workbench.audio-section | select[data-testid=microphone-device] “系统默认设备麦克风 (Realtek(R) Audio)麦克风 (MCHOSE K20 GT…” | true（3ms） | 60ms select[data-testid=microphone-device]；1200ms select[data-testid=microphone-device]；active1200=select |
| 31 | recording.preflight.check-microphone | button[data-testid=preflight-check] “检查麦克风” | true（3ms） | 60ms button[data-testid=preflight-check]；1200ms button[data-testid=preflight-check]；active1200=body |
| 56 | config.usage.heatmap.level | 手动解析仍缺失 | true（1218ms） | 60ms button；1200ms button；active1200=button |
| 57 | config.usage.dashboard.snapshot-row | 手动解析仍缺失 | true（1218ms） | 60ms button；1200ms button；active1200=button |
| 58 | config.usage.range.apply | 手动解析仍缺失 | true（1217ms） | 60ms button；1200ms button；active1200=button |

判定：手动解析成功 = 索引 target 已指向真实控件；手动解析缺失但 openSearchResult 返回 true、60ms 落点是可见入口 = “走 fallback/前置（条件态）”，按条件缺失处理；仍 false = 残留缺陷。

启用用量后的复审计补充：#56 手动解析到 section#usageHeatmap（label 已为“活跃热力图”）、#57 到 section#usageSnapshots（label 已为“聚合快照”），openSearchResult=true，60ms/1200ms 高亮均在 section 上；#58 手动解析仍缺（探针按基线规则不执行 preactivate，属预期），openSearchResult=true@42ms，preactivate 先切“自定义”页签后落点 button“应用”（[data-usage-range-apply]），高亮保持。即默认态三条经 fallback 落到“启用”入口，启用态解析到真实控件，无残留缺陷。

### 7.2 原 P2-04 清单（#25/#26/#54/#55/#107–#118）tracker 复核

| # | entry key | 基线落点 | delta 60ms .search-hit | delta 1200ms .search-hit | active（60ms / 1200ms） | 判定 |
|---|---|---|---|---|---|---|
| 25 | recording.workbench.start-display | 基线落点 button#recordingStartButton[data-testid=start-recording] “开始全屏录制” | button#recordingStartButton[data-testid=start-recording] | button#recordingStartButton[data-testid=start-recording] | body / body | 1200ms 高亮在当前节点 |
| 26 | recording.workbench.target-section | 基线落点 button[data-testid=records-tab-recent] “最近录制” | section#recordingTargetSection | section#recordingTargetSection | section#recordingTargetSection / section#recordingTargetSection | 1200ms 高亮在当前节点 |
| 54 | config.usage.refresh | 基线落点 button#refreshUsage “刷新” | button#refreshUsage | button#refreshUsage | button#refreshUsage / button#refreshUsage | 1200ms 高亮在当前节点 |
| 55 | config.usage.coverage.title | 基线落点 div#usageCoverage “覆盖状态 已检测 0/3 Codex 尚未开启统计 DeepSeek Harness 尚未开…” | div#usageCoverage | div#usageCoverage | div#usageCoverage / div#usageCoverage | 1200ms 高亮在当前节点 |
| 107 | config.settings-system.data-root | 基线落点 input#dataRoot “软件数据目录存放应用配置、运行日志、缓存及默认截图历史；更改时迁移配置、日志和目录内的截图历…” | input#dataRoot | input#dataRoot | input#dataRoot / input#dataRoot | 1200ms 高亮在当前节点 |
| 108 | config.settings-system.backup-section | 基线落点 input#backupTargetDirectory “备份保存位置每个备份会写入独立的 highlighter-backup-版本-时间 目录；大…” | input#backupTargetDirectory | input#backupTargetDirectory | input#backupTargetDirectory / input#backupTargetDirectory | 1200ms 高亮在当前节点 |
| 109 | config.settings-system.backup-create | 基线落点 button#createBackup “创建备份” | button#createBackup | button#createBackup | button#createBackup / button#createBackup | 1200ms 高亮在当前节点 |
| 110 | config.settings-system.backup-restore | 基线落点 button#restoreBackup “恢复到此目录” | button#restoreBackup | button#restoreBackup | button#restoreBackup / button#restoreBackup | 1200ms 高亮在当前节点 |
| 111 | config.settings-system.backup-archive-section | 基线落点 div “单文件加密备份把上方勾选的模块打包为一个 .hlbackup.zip 文件；设置密码后使用 …” | div | div | div / div | 1200ms 高亮在当前节点 |
| 112 | config.settings-system.backup-archive-export | 基线落点 button#exportBackupArchive “导出 .hlbackup.zip” | button#exportBackupArchive | button#exportBackupArchive | button#exportBackupArchive / button#exportBackupArchive | 1200ms 高亮在当前节点 |
| 113 | config.settings-system.backup-archive-import | 基线落点 button#importBackupArchive “导入 .hlbackup.zip” | button#importBackupArchive | button#importBackupArchive | button#importBackupArchive / button#importBackupArchive | 1200ms 高亮在当前节点 |
| 114 | config.settings-system.backup-archive-password | 基线落点 input#backupArchivePassword “备份主密码（可选）留空则导出未加密的单文件包；密码不会保存到磁盘，导入时需重新输入。显示” | input#backupArchivePassword | input#backupArchivePassword | input#backupArchivePassword / input#backupArchivePassword | 1200ms 高亮在当前节点 |
| 115 | config.settings-system.proxy-section | 基线落点 input#proxyPort “端口改动后需同步修改沉浸式翻译的接口地址（http://127.0.0.1:端口/v1）” | input#proxyPort | input#proxyPort | input#proxyPort / input#proxyPort | 1200ms 高亮在当前节点 |
| 116 | config.settings-system.diagnostics-section | 基线落点 button#exportDiagnostics “导出 ZIP” | button#exportDiagnostics | button#exportDiagnostics | button#exportDiagnostics / button#exportDiagnostics | 1200ms 高亮在当前节点 |
| 117 | config.settings-system.clear-history | 基线落点 button#clearData “清除” | button#clearData | button#clearData | button#clearData / button#clearData | 1200ms 高亮在当前节点 |
| 118 | config.settings-system.reset | 基线落点 button#resetSettings “恢复默认设置” | button#resetSettings | button#resetSettings | button#resetSettings / button#resetSettings | 1200ms 高亮在当前节点 |

说明：delta 的 openSearchResult 观测仍沿用“先手动解析再调用”的顺序，连续同路由时可能先命中上一轮遗留节点，60ms 快照可能短暂为空；以 1200ms 是否持有“当前连接节点”上的 .search-hit 作为 tracker 生效判据。焦点方面：#25 的 active 仍为 body，是因为“开始全屏录制”按钮在当前环境 disabled、无法接收焦点，.search-hit 本身在 60ms/1200ms 均保持；其余条目焦点跟随重绘后的当前节点。

### 7.3 语义偏松条目的 delta 身份与建议

| # | route · tab | entry key | label | 当前 target | delta 实测元素身份 |
|---|---|---|---|---|---|
| 33 | device-battery | config.route.device-battery | 设备电量 | deviceBatteryRefresh | button#deviceBatteryRefresh “刷新” |
| 50 | clipboard-history | clipboard.privacy | 历史内容保存在本机普通数据文件中。复制的文件只记录路径，不读取文件内容。敏感内容请先暂停… | clipboard-excluded | textarea#clipboard-excluded “排除应用每行填写小写 .exe 文件名，例如 keepass.exe。同名程序一起排除；来源…” |
| 70 | settings-general | config.general.modules-section | 功能模块 | [data-switch="ocr"] | button “文本识别” |
| 102 | models / features | config.models.features-section | 功能模型 | saveFeatureAssignments | button#saveFeatureAssignments “保存功能模型” |
| 115 | settings-system | config.settings-system.proxy-section | 翻译服务（Index-Translate 代理） | proxyPort | input#proxyPort “端口改动后需同步修改沉浸式翻译的接口地址（http://127.0.0.1:端口/v1）” |
| 116 | settings-system | config.settings-system.diagnostics-section | 本地诊断 | exportDiagnostics | button#exportDiagnostics “导出 ZIP” |

修正建议维持第 5 节：优先复用已有 data-section（#70/#115/#116），其次新增最小 id（#102 的 modelsFeatureSection），或修正 entry 的 label key（#33/#50）；不改页面结构之外的行为。

### 7.4 delta 汇总与残留

- 锚点总数 95：手动解析成功 92 条，默认态手动缺失 3 条。
- #56 config.usage.heatmap.level：手动解析缺失，openSearchResult 返回 true（走 fallback/前置，条件态）
- #57 config.usage.dashboard.snapshot-row：手动解析缺失，openSearchResult 返回 true（走 fallback/前置，条件态）
- #58 config.usage.range.apply：手动解析缺失，openSearchResult 返回 true（走 fallback/前置，条件态）
- 语义错配复核：#26 手动解析到 section#recordingTargetSection “录制目标请选择要录制的显示器。开始录制前会明确标出当前目标，不会自动换成另一块屏幕。Mi M…”；#58 openSearchResult=true，手动解析结果见 7.1。
- 原 P2-04 清单 16 条中，1200ms 仍持有当前连接节点高亮的 16 条；其余条目见 7.2 表。

### 7.5 后续 sectionId 复核（#70/#102/#115/#116，工作树 2026-11-29T10:30 版本）

第 7 节 delta 抓取（10:24:51 启动）早于根代理对 6 条语义偏松项的最终改动，因此 7.3 的 target 仍是改动前的值。收尾时用同一真实窗口（副屏）对 4 条改为 sectionId 的条目做了快速手动解析复核（不重跑 122 条）：

| # | route · tab | entry key | sectionId | 手动解析落点 | openSearchResult | 60ms / 1200ms 高亮 | 判定 |
|---|---|---|---|---|---|---|---|
| #70 | settings-general | config.general.modules-section | modules | div[data-section="modules"]“功能模块”卡片 | true | 同节点、isConnected=true | 通过 |
| #102 | models · features | config.models.features-section | model-features | div[data-section="model-features"]“功能模型”卡片（先切 features 页签） | true | 同节点、isConnected=true | 通过 |
| #115 | settings-system | config.settings-system.proxy-section | proxy | div[data-section="proxy"]“翻译服务（Index-Translate 代理）”卡片 | true | 同节点、isConnected=true | 通过 |
| #116 | settings-system | config.settings-system.diagnostics-section | diagnostics | div[data-section="diagnostics"]“本地诊断”卡片 | true | 同节点、isConnected=true | 通过 |

#33 / #50 的最终改动（#33 删除重复条目并把 refresh 关键词并入路由级；#50 label key 改为 clipboard.excluded、保留 clipboard.privacy 关键词与原 #clipboard-excluded target）以根代理最终工作树为准，本轮未再做真机复跑，不阻塞提交。

## 8. 全量 122 条审计表

列说明：基线状态来自 HEAD 929c966 快照；delta 复核来自当前工作树。路由级条目（27 条）没有 target/sectionId，导航到整页即预期行为，不计缺失。

| # | route · tab | 索引标题（label） | target / sectionId | 基线判定 | 基线落点 | delta 复核 |
|---|---|---|---|---|---|---|
| 0 | home | 快捷功能 | （路由级） | 路由级 | 页面：快捷功能 | — |
| 1 | home / screenshot | 截图 | （路由级） | 路由级 | 页面：快捷功能 | — |
| 2 | home / ai | AI 对话 | （路由级） | 路由级 | 页面：快捷功能 | — |
| 3 | home / translation | 翻译 | （路由级） | 路由级 | 页面：快捷功能 | — |
| 4 | home / video | 视频录制 | （路由级） | 路由级 | 页面：快捷功能 | — |
| 5 | home / other | 其它 | （路由级） | 路由级 | 页面：快捷功能 | — |
| 6 | home / shortcuts | 快捷键 | （路由级） | 路由级 | 页面：快捷功能 | — |
| 7 | translation | 翻译 | （路由级） | 路由级 | 页面：翻译 | — |
| 8 | translation | 目标语言 | targetLanguage | 正常 | select#targetLanguage “中文英文日文韩文繁体中文” | 命中：select#targetLanguage “中文英文日文韩文繁体中文” |
| 9 | translation | 复制结果 | copyTranslation | 正常 | button#copyTranslation “复制结果” | 命中：button#copyTranslation “复制结果” |
| 10 | translation | 清空 | clearSource | 正常 | button#clearSource “清空” | 命中：button#clearSource “清空” |
| 11 | translation | 翻译 | translateNow | 正常 | button#translateNow “翻译” | 命中：button#translateNow “翻译” |
| 12 | chat | AI 对话 | （路由级） | 路由级 | 页面：AI 对话 | — |
| 13 | chat | 发送 | sendChat | 正常 | button#sendChat “发送” | 命中：button#sendChat “发送” |
| 14 | history | 截图历史 | （路由级） | 路由级 | 页面：截图历史 | — |
| 15 | history | 搜索来源、操作、文件名、图中文字或标签 | historySearch | 正常 | input#historySearch “全部来源全部标签0 项” | 命中：input#historySearch “全部来源全部标签0 项” |
| 16 | history | 导出选中项 | exportSelectedHistory | 正常 | button#exportSelectedHistory “导出选中项” | 命中：button#exportSelectedHistory “导出选中项” |
| 17 | history | 导出 PDF | exportSelectedHistoryPdf | 正常 | button#exportSelectedHistoryPdf “导出 PDF” | 命中：button#exportSelectedHistoryPdf “导出 PDF” |
| 18 | history | 删除选中项 | deleteSelectedHistory | 正常 | button#deleteSelectedHistory “删除选中项” | 命中：button#deleteSelectedHistory “删除选中项” |
| 19 | history | 清空全部 | clearHistory | 正常 | button#clearHistory “清空全部” | 命中：button#clearHistory “清空全部” |
| 20 | history | 全选已加载项 | selectAllHistory | 正常 | input#selectAllHistory “全选已加载项” | 命中：input#selectAllHistory “全选已加载项” |
| 21 | history | 加载更多 | loadMoreHistory | 正常 | button#loadMoreHistory “加载更多” | 命中：button#loadMoreHistory “加载更多” |
| 22 | recording | 录屏工作台 | （路由级） | 路由级 | 页面：录屏 | — |
| 23 | recording / recent | 最近录制 | （路由级） | 路由级 | 页面：录屏 | — |
| 24 | recording / all | 全部记录 | （路由级） | 路由级 | 页面：录屏 | — |
| 25 | recording | 开始全屏录制 | recordingStartButton | 命中·焦点丢失 | button#recordingStartButton[data-testid=start-recording] “开始全屏录制” | 命中：button#recordingStartButton[data-testid=start-recording] “开始全屏录制” |
| 26 | recording | 录制目标 | [data-recording-tab="recent"] | 缺陷·语义错配 | button[data-testid=records-tab-recent] “最近录制” | 命中：section#recordingTargetSection “录制目标请选择要录制的显示器。开始录制前会明确标出当前目标，不会自动换成另一块屏幕。Mi M…” |
| 27 | recording | 帧率 | frame-rate-select | 缺陷·选择器无效 | 页面：录屏 | 命中：select[data-testid=frame-rate-select] “30 FPS60 FPS5 FPS16 FPS24 FPS” |
| 28 | recording | 画质 | quality-select | 缺陷·选择器无效 | 页面：录屏 | 命中：select[data-testid=quality-select] “标准高清极清” |
| 29 | recording | 倒计时 | countdown-select | 缺陷·选择器无效 | 页面：录屏 | 命中：select[data-testid=countdown-select] “关闭3 秒5 秒” |
| 30 | recording | 声音 | microphone-device | 缺陷·选择器无效 | 页面：录屏 | 命中：select[data-testid=microphone-device] “系统默认设备麦克风 (Realtek(R) Audio)麦克风 (MCHOSE K20 GT…” |
| 31 | recording | 检查麦克风 | preflight-retry | 缺陷·选择器无效+条件 | 页面：录屏 | 命中：button[data-testid=preflight-check] “检查麦克风” |
| 32 | device-battery | 设备电量 | （路由级） | 路由级 | 页面：设备电量 | — |
| 33 | device-battery | 设备电量 | deviceBatteryRefresh | 偏松 | button#deviceBatteryRefresh “刷新” | 命中：button#deviceBatteryRefresh “刷新” |
| 34 | selection-toolbar | 划词工具 | （路由级） | 路由级 | 页面：划词工具 | — |
| 35 | selection-toolbar | 工具栏 | [data-switch="enabled"] | 正常 | button “启用划词工具栏” | 命中：button “启用划词工具栏” |
| 36 | selection-toolbar | 翻译提示词 | translatePrompt | 正常 | textarea#translatePrompt “你是一个专业的翻译助手。请按照设置的语言方向翻译用户输入的文本，只输出翻译结果，不要添加任何…” | 命中：textarea#translatePrompt “你是一个专业的翻译助手。请按照设置的语言方向翻译用户输入的文本，只输出翻译结果，不要添加任何…” |
| 37 | selection-toolbar | 解释提示词 | explainPrompt | 正常 | textarea#explainPrompt “你是一个知识渊博的解说专家。请对用户提供的文本进行深入分析和解读： ### 核心要点 先用一…” | 命中：textarea#explainPrompt “你是一个知识渊博的解说专家。请对用户提供的文本进行深入分析和解读： ### 核心要点 先用一…” |
| 38 | selection-toolbar | 搜索引擎 | searchEngine | 正常 | select#searchEngine “Bing百度Google” | 命中：select#searchEngine “Bing百度Google” |
| 39 | selection-toolbar | 自定义 AI 功能 | addCustomToolbar | 正常 | button#addCustomToolbar “＋ 添加功能” | 命中：button#addCustomToolbar “＋ 添加功能” |
| 40 | selection-toolbar | 功能与顺序 | toolbarOrderList | 正常 | div#toolbarOrderList “⋮⋮复制复制划词内容到系统剪贴板↑↓⋮⋮搜索使用默认浏览器搜索划词内容↑↓⋮⋮翻译使用下方自…” | 命中：div#toolbarOrderList “⋮⋮复制复制划词内容到系统剪贴板↑↓⋮⋮搜索使用默认浏览器搜索划词内容↑↓⋮⋮翻译使用下方自…” |
| 41 | selection-toolbar | 划词追问 | conversationEnabled | 正常 | button#conversationEnabled “追问开关” | 命中：button#conversationEnabled “追问开关” |
| 42 | local-search | 本地搜索 | （路由级） | 路由级 | 页面：本地搜索 | — |
| 43 | local-search | 打开搜索窗口 | openSearchWindow | 正常 | button#openSearchWindow “打开” | 命中：button#openSearchWindow “打开” |
| 44 | local-search | 单次结果上限 | searchMaxResults | 正常 | input#searchMaxResults “单次结果上限每次查询最多返回的结果数量（100 - 2000）” | 命中：input#searchMaxResults “单次结果上限每次查询最多返回的结果数量（100 - 2000）” |
| 45 | local-search | 匹配路径 | [data-switch="matchPath"] | 正常 | button “匹配路径” | 命中：button “匹配路径” |
| 46 | local-search | 自动启动内置 Everything | [data-switch="useBundledEverything"] | 正常 | button “自动启动内置 Everything” | 命中：button “自动启动内置 Everything” |
| 47 | local-search | 搜索分类 | searchCategoriesTitle | 正常 | h2#searchCategoriesTitle “搜索分类” | 命中：h2#searchCategoriesTitle “搜索分类” |
| 48 | clipboard-history | 剪贴板历史 | （路由级） | 路由级 | 页面：剪贴板历史 | — |
| 49 | clipboard-history | 打开历史面板 | clipboard-open | 正常 | button#clipboard-open “打开历史面板” | 命中：button#clipboard-open “打开历史面板” |
| 50 | clipboard-history | 历史内容保存在本机普通数据文件中。复制的文件只记录路径，不读取文件内容。敏感内容… | clipboard-excluded | 偏松 | textarea#clipboard-excluded “排除应用每行填写小写 .exe 文件名，例如 keepass.exe。同名程序一起排除；来源…” | 命中：textarea#clipboard-excluded “排除应用每行填写小写 .exe 文件名，例如 keepass.exe。同名程序一起排除；来源…” |
| 51 | clipboard-history | 清空全部记录（含置顶） | clipboard-clear-all | 正常 | button#clipboard-clear-all “清空全部记录（含置顶）” | 命中：button#clipboard-clear-all “清空全部记录（含置顶）” |
| 52 | clipboard-history | 容量与保留 | clipboard-capacity-card | 正常 | div#clipboard-capacity-card “容量与保留 · 数字来自本机历史库的聚合统计；标有「估算」的值不是精确字节数。 启用剪贴板历…” | 命中：div#clipboard-capacity-card “容量与保留 · 数字来自本机历史库的聚合统计；标有「估算」的值不是精确字节数。 启用剪贴板历…” |
| 53 | usage | 用量 | （路由级） | 路由级 | 页面：用量 | — |
| 54 | usage | 刷新 | refreshUsage | 命中·焦点丢失 | button#refreshUsage “刷新” | 命中：button#refreshUsage “刷新” |
| 55 | usage | 覆盖状态 | usageCoverage | 命中·焦点丢失 | div#usageCoverage “覆盖状态 已检测 0/3 Codex 尚未开启统计 DeepSeek Harness 尚未开…” | 命中：div#usageCoverage “覆盖状态 已检测 0/3 Codex 尚未开启统计 DeepSeek Harness 尚未开…” |
| 56 | usage | 等级 {level} | usageHeatmap | 条件缺失 | 页面：用量 | 走 fallback/前置（条件态） |
| 57 | usage | {sources} · {from} – {to} · {rows} 天 · {… | usageSnapshots | 条件缺失 | 页面：用量 | 走 fallback/前置（条件态） |
| 58 | usage | 应用 | usageEvery | 条件缺失→语义错配 | 页面：用量 | 走 fallback/前置（条件态） |
| 59 | settings-general | 通用 | （路由级） | 路由级 | 页面：通用 | — |
| 60 | settings-general | 主题 | theme | 正常 | select#theme “跟随系统浅色深色” | 命中：select#theme “跟随系统浅色深色” |
| 61 | settings-general | 主色 | mainColor | 正常 | input#mainColor “主色按钮、选中状态和截图框颜色” | 命中：input#mainColor “主色按钮、选中状态和截图框颜色” |
| 62 | settings-general | 圆角 | borderRadius | 正常 | input#borderRadius “圆角” | 命中：input#borderRadius “圆角” |
| 63 | settings-general | 皮肤图片路径 | skinPath | 正常 | input#skinPath “皮肤图片路径支持 PNG、JPG、WebP 等本地图片” | 命中：input#skinPath “皮肤图片路径支持 PNG、JPG、WebP 等本地图片” |
| 64 | settings-general | 自定义 CSS | customCss | 正常 | textarea#customCss “自定义 CSS覆盖主界面样式” | 命中：textarea#customCss “自定义 CSS覆盖主界面样式” |
| 65 | settings-general | 界面语言 | interfaceLanguage | 正常 | select#interfaceLanguage “简体中文English繁體中文” | 命中：select#interfaceLanguage “简体中文English繁體中文” |
| 66 | settings-general | 开机自动启动 | [data-switch="autoStart"] | 正常 | button “开机自动启动” | 命中：button “开机自动启动” |
| 67 | settings-general | 启用系统托盘 | [data-switch="enableTray"] | 正常 | button “启用系统托盘” | 命中：button “启用系统托盘” |
| 68 | settings-general | 游戏模式 | [data-switch="gameMode"] | 正常 | button “游戏模式” | 命中：button “游戏模式” |
| 69 | settings-general | 运行日志 | [data-switch="runLog"] | 正常 | button “运行日志” | 命中：button “运行日志” |
| 70 | settings-general | 功能模块 | [data-switch="ocr"] | 偏松 | button “文本识别” | 命中：button “文本识别” |
| 71 | settings-general | 更新通道 | updateChannel | 正常 | select#updateChannel “稳定版测试版” | 命中：select#updateChannel “稳定版测试版” |
| 72 | settings-general | 软件更新 | updateCard | 正常 | div#updateCard “软件更新尚未检查更新更新通道稳定版测试版自动检查更新默认关闭，不会联网；可随时手动检查一次，…” | 命中：div#updateCard “软件更新尚未检查更新更新通道稳定版测试版自动检查更新默认关闭，不会联网；可随时手动检查一次，…” |
| 73 | settings-function / capture | 截图与输出 | （路由级） | 路由级 | 页面：截图与录制 | — |
| 74 | settings-function / ocr | 文本识别 | （路由级） | 路由级 | 页面：截图与录制 | — |
| 75 | settings-function / record | 录制与贴图 | （路由级） | 路由级 | 页面：截图与录制 | — |
| 76 | settings-function / capture | 复制后自动保存 | [data-switch="autoSaveOnCopy"] | 正常 | button “复制后自动保存” | 命中：button “复制后自动保存” |
| 77 | settings-function / capture | 截图快门音 | [data-switch="shutterSound"] | 正常 | button “截图快门音” | 命中：button “截图快门音” |
| 78 | settings-function / capture | 截图带光标 | [data-switch="captureCursor"] | 正常 | button “截图带光标” | 命中：button “截图带光标” |
| 79 | settings-function / capture | 长截图默认方向 | longCaptureDirection | 正常 | select#longCaptureDirection “纵向横向” | 命中：select#longCaptureDirection “纵向横向” |
| 80 | settings-function / capture | 保存目录 | saveDirectory | 正常 | input#saveDirectory “保存目录选择” | 命中：input#saveDirectory “保存目录选择” |
| 81 | settings-function / capture | 文件命名模板 | nameTemplate | 正常 | input#nameTemplate “文件命名模板留空沿用 Highlighter_<date>_<time>.png 旧格式；可…” | 命中：input#nameTemplate “文件命名模板留空沿用 Highlighter_<date>_<time>.png 旧格式；可…” |
| 82 | settings-function / capture | 历史数量上限 | historyLimit | 正常 | input#historyLimit “历史数量上限” | 命中：input#historyLimit “历史数量上限” |
| 83 | settings-function / capture | 截图历史存储目录 | historyDirectory | 正常 | input#historyDirectory “截图历史存储目录用于保存截图历史中的图片，不能为空选择” | 命中：input#historyDirectory “截图历史存储目录用于保存截图历史中的图片，不能为空选择” |
| 84 | settings-function / capture | 水印文字 | watermarkContent | 正常 | input#watermarkContent “水印文字截图时叠加到图片上的默认水印文字，留空表示不加。” | 命中：input#watermarkContent “水印文字截图时叠加到图片上的默认水印文字，留空表示不加。” |
| 85 | settings-function / capture | 水印不透明度 | watermarkOpacity | 正常 | input#watermarkOpacity “水印不透明度” | 命中：input#watermarkOpacity “水印不透明度” |
| 86 | settings-function / capture | 水印附加日期 | watermarkDateSuffix | 正常 | button#watermarkDateSuffix “水印附加日期” | 命中：button#watermarkDateSuffix “水印附加日期” |
| 87 | settings-function / ocr | 启动时预热 OCR | [data-switch="hotStart"] | 正常 | button “启动时预热 OCR” | 命中：button “启动时预热 OCR” |
| 88 | settings-function / ocr | 最低置信度 | ocrMinConfidence | 正常 | input#ocrMinConfidence “最低置信度低于该分值的文本块不显示” | 命中：input#ocrMinConfidence “最低置信度低于该分值的文本块不显示” |
| 89 | settings-function / ocr | 识别后操作 | ocrAfterAction | 正常 | select#ocrAfterAction “显示识别结果复制全部文本复制文本并关闭截图” | 命中：select#ocrAfterAction “显示识别结果复制全部文本复制文本并关闭截图” |
| 90 | settings-function / record | 帧率 | frameRate | 正常 | select#frameRate “5 FPS16 FPS24 FPS30 FPS60 FPS” | 命中：select#frameRate “5 FPS16 FPS24 FPS30 FPS60 FPS” |
| 91 | settings-function / record | 默认画质 | recordQuality | 正常 | select#recordQuality “标准高清极清” | 命中：select#recordQuality “标准高清极清” |
| 92 | settings-function / record | 麦克风 | [data-switch="audioMicrophone"] | 正常 | button “麦克风” | 命中：button “麦克风” |
| 93 | settings-function / record | 视频保存目录 | recordDirectory | 正常 | input#recordDirectory “视频保存目录导出成片默认保存到这里；原始素材保存在数据目录的 recordings 文件夹选…” | 命中：input#recordDirectory “视频保存目录导出成片默认保存到这里；原始素材保存在数据目录的 recordings 文件夹选…” |
| 94 | settings-function / record | 新贴图默认进入点击穿透 | [data-switch="clickThrough"] | 正常 | button “新贴图默认进入点击穿透” | 命中：button “新贴图默认进入点击穿透” |
| 95 | settings-function / record | 贴图滚轮缩放步进 | pinZoomStep | 正常 | select#pinZoomStep “5%10%15%20%25%50%” | 命中：select#pinZoomStep “5%10%15%20%25%50%” |
| 96 | models / providers | 供应商 | （路由级） | 路由级 | 页面：AI 与模型 | — |
| 97 | models / features | 功能模型 | （路由级） | 路由级 | 页面：AI 与模型 | — |
| 98 | models / defaults | 默认参数 | （路由级） | 路由级 | 页面：AI 与模型 | — |
| 99 | models / providers | ＋ 添加供应商 | addModelProvider | 正常 | button#addModelProvider “＋ 添加供应商” | 命中：button#addModelProvider “＋ 添加供应商” |
| 100 | models / providers | 保存供应商配置 | saveProviderSettings | 正常 | button#saveProviderSettings “保存供应商配置” | 命中：button#saveProviderSettings “保存供应商配置” |
| 101 | models / providers | 打开配置文件 | openModelConfigFile | 正常 | button#openModelConfigFile “打开配置文件” | 命中：button#openModelConfigFile “打开配置文件” |
| 102 | models / features | 功能模型 | saveFeatureAssignments | 偏松 | button#saveFeatureAssignments “保存功能模型” | 命中：button#saveFeatureAssignments “保存功能模型” |
| 103 | models / defaults | 最大 Token | aiMaxTokens | 正常 | input#aiMaxTokens “最大 Token” | 命中：input#aiMaxTokens “最大 Token” |
| 104 | models / defaults | 默认翻译目标语言 | aiTargetLanguage | 正常 | select#aiTargetLanguage “中文英文日文韩文繁体中文” | 命中：select#aiTargetLanguage “中文英文日文韩文繁体中文” |
| 105 | models / defaults | 划词翻译/解释的提示词与思考强度在「工具设置 · 划词工具」中调整。 | openPromptSettings | 正常 | button#openPromptSettings “划词工具” | 命中：button#openPromptSettings “划词工具” |
| 106 | settings-system | 系统与数据 | （路由级） | 路由级 | 页面：系统与数据 | — |
| 107 | settings-system | 软件数据目录 | dataRoot | 命中·60ms丢失 | input#dataRoot “软件数据目录存放应用配置、运行日志、缓存及默认截图历史；更改时迁移配置、日志和目录内的截图历…” | 命中：input#dataRoot “软件数据目录存放应用配置、运行日志、缓存及默认截图历史；更改时迁移配置、日志和目录内的截图历…” |
| 108 | settings-system | 本地备份 | backupTargetDirectory | 命中·60ms丢失 | input#backupTargetDirectory “备份保存位置每个备份会写入独立的 highlighter-backup-版本-时间 目录；大…” | 命中：input#backupTargetDirectory “备份保存位置每个备份会写入独立的 highlighter-backup-版本-时间 目录；大…” |
| 109 | settings-system | 创建备份 | createBackup | 命中·60ms丢失 | button#createBackup “创建备份” | 命中：button#createBackup “创建备份” |
| 110 | settings-system | 恢复到此目录 | restoreBackup | 命中·60ms丢失 | button#restoreBackup “恢复到此目录” | 命中：button#restoreBackup “恢复到此目录” |
| 111 | settings-system | 单文件加密备份 | sectionId=backup-archive | 命中·60ms丢失 | div “单文件加密备份把上方勾选的模块打包为一个 .hlbackup.zip 文件；设置密码后使用 …” | 命中：div “单文件加密备份把上方勾选的模块打包为一个 .hlbackup.zip 文件；设置密码后使用 …” |
| 112 | settings-system | 导出 .hlbackup.zip | exportBackupArchive | 命中·60ms丢失 | button#exportBackupArchive “导出 .hlbackup.zip” | 命中：button#exportBackupArchive “导出 .hlbackup.zip” |
| 113 | settings-system | 导入 .hlbackup.zip | importBackupArchive | 命中·60ms丢失 | button#importBackupArchive “导入 .hlbackup.zip” | 命中：button#importBackupArchive “导入 .hlbackup.zip” |
| 114 | settings-system | 备份主密码（可选） | backupArchivePassword | 命中·60ms丢失 | input#backupArchivePassword “备份主密码（可选）留空则导出未加密的单文件包；密码不会保存到磁盘，导入时需重新输入。显示” | 命中：input#backupArchivePassword “备份主密码（可选）留空则导出未加密的单文件包；密码不会保存到磁盘，导入时需重新输入。显示” |
| 115 | settings-system | 翻译服务（Index-Translate 代理） | proxyPort | 偏松 | input#proxyPort “端口改动后需同步修改沉浸式翻译的接口地址（http://127.0.0.1:端口/v1）” | 命中：input#proxyPort “端口改动后需同步修改沉浸式翻译的接口地址（http://127.0.0.1:端口/v1）” |
| 116 | settings-system | 本地诊断 | exportDiagnostics | 偏松 | button#exportDiagnostics “导出 ZIP” | 命中：button#exportDiagnostics “导出 ZIP” |
| 117 | settings-system | 清除截图历史 | clearData | 命中·60ms丢失 | button#clearData “清除” | 命中：button#clearData “清除” |
| 118 | settings-system | 恢复默认设置 | resetSettings | 命中·60ms丢失 | button#resetSettings “恢复默认设置” | 命中：button#resetSettings “恢复默认设置” |
| 119 | about | 关于 | （路由级） | 路由级 | 页面：关于 | — |
| 120 | about | 软件更新 | openUpdateSettings | 正常 | button#openUpdateSettings “软件更新” | 命中：button#openUpdateSettings “软件更新” |
| 121 | about | 项目主页 | openProjectHome | 正常 | button#openProjectHome “项目主页 →” | 命中：button#openProjectHome “项目主页 →” |

## 9. 证据与边界

- 原始证据：探针每次运行会把完整 JSON 与 -summary.json 写到 checkout 的 .tmp-anchor-audit/raw/（该目录已 gitignore，不随提交），并在 stdout 打印路径；表内每条结论都可由第 2 节命令在任意 checkout 重建，不依赖本地残留文件。基线轮与 delta 轮各有一份独立 JSON。
- 基线轮为 HEAD 929c966 干净快照（独立 worktree，收尾时已删除）；delta 轮为工作树 live checkout。两轮使用不同数据根，互不影响。
- 复现：按第 2 节命令，设置 HIGHLIGHTER_AUDIT_PROJECT_ROOT 指向基线快照或当前 checkout；探针会打印证据文件路径，并把窗口移到副屏。
- 本审计不修改生产文件；scripts/probe-settings-search-anchors.js 与本文档是仅有的新增文件。
- 已知边界：本机没有可用的录屏采集源（开始按钮 disabled）、麦克风默认关闭（检查按钮 disabled）；这些是环境状态，不影响锚点身份判断。openSearchResult 的 60ms/1200ms 观测在连续同路由审计下有旧节点复用噪声，P2-04 结论以 1200ms 当前连接节点为准。

## 10. 与并行修复的对照（审计时工作树）

并行修复（当前工作树，不在基线内）已实现：录屏四项 target 改用 data 属性选择器；录制目标新增 id recordingTargetSection（config/routes/recording.js 两个分支）；预检 target 改为 [data-recording-preflight]；用量 apply 改 [data-usage-range-apply] + preactivate + fallback；热力图/快照保留 id 并加 fallback；settings-search 增加 P2-04 的 1.8s 重绘跟踪。delta 复核见第 7 节。

后续改动（delta 抓取之后，以根代理最终工作树为准）：#70/#115/#116 复用已有 data-section；#102 在 config/routes/models-render.js 的 feature-model-card 上加 data-section="model-features" 并改 sectionId；#33 删除重复条目、refresh 关键词并入路由级；#50 label key 改为 clipboard.excluded。其中 4 条 sectionId 已在 §7.5 真机复核通过。

