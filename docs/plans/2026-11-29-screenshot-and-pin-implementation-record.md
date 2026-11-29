# 截图识别、贴图与拆图功能 · 实施与验证记录

> 需求：`docs/plans/2026-11-29-screenshot-and-pin-feature-spec.md`（下文 §N 指该文档章节）
> 实施计划与模块契约：`docs/plans/2026-11-29-screenshot-and-pin-feature-implementation-plan.md`
> 基线：Highlighter 5.1.1 / Electron 43.8.3，master `2f99ad4`
> 参考：snow-apps @ `815dd5516`（只借鉴数据模型与交互，按 Highlighter 架构重写）
> 日期：2026-11-29（Asia/Hong_Kong）
> 状态：**代码完成，本地门禁全绿**；真实模型样本与 Windows 真机项未验（见 §7）。

## 1. 交付总览

| 需求 | 交付 | 状态 |
|---|---|---|
| §1 段落翻译（P0） | 段落几何归并 + 阅读顺序 + 句界预算拆分；双入口段落编排；贴图原位段落浮层 + 双语对照面板；段级失败隔离与重试；旧逐行字段兼容降级 | 完整 |
| §2 实时贴图（P1） | 渲染层 getDisplayMedia（WGC 窗口帧）+ 主进程源窗识别/display-media handler/1 Hz 生命周期轮询；5 fps/1 fps 节流、暂停/转静态/关闭、冻结帧写回；截图工具栏与贴图右键入口 | 2026-11-29 真机反馈后**入口已开放**（见 §8） |
| §3 文档识别（P1） | 版面 JSON 解析、页坐标→源图半开区间映射、本地 sharp 裁图、公式 LaTeX/线性文本 + MathML 预览、插图重框/补框/插入、Markdown + 相对资源目录原子导出 | 确定性部分完整 |
| §4 文字标注（P1） | 字素区间模型、样式命令与 100 步撤销、原/译双层、快捷栏与多行装饰渲染、摘要 sidecar + 工作区快照持久化、视图导出合成 | 完整 |
| §5 智能拆图（P1） | 均等/精确/智能三模式几何、标尺交互、逐块 PNG 原子导出（冲突/取消/部分失败重试）、长图"打开 PNG" | 完整 |

**规模**：新增 39 个文件（源码 28、测试 11、文档 6），修改 33 个现有文件；`git diff --stat` 约 +2.3k/-95 行（不含新增文件），新增源码约 9.5k 行、新增测试约 4.2k 行。

## 2. 架构落点（为什么这样接）

- **共享纯逻辑**（UMD，node 可 require、窗口可 classic script 加载）：`shared/ocr-paragraphs.js`、`shared/text-annotation.js`、`shared/image-split.js`、`shared/document-recognition.js`、`shared/latex-mathml.js`、`shared/live-pin.js`。窗口只做投影，几何/命令/序列化全部可单测。
- **主进程服务/控制器**（注入依赖、Electron-free 可测）：`main/services/paragraph-translation.js`、`main/services/text-annotation-store.js`、`main/services/image-split-service.js`、`main/services/document-recognition.js`、`main/services/live-pin-session.js`、`main/ipc/image-split-ipc.js`。
- **窗口侧模块**（自建 DOM，避免 pin.js/capture.js 继续膨胀）：`pin/pin-paragraphs.js`、`pin/pin-text-annotation.js`、`pin/pin-live.js`、`recognition/recognition-document.js`、`image-split/`（新窗口）。
- **热文件只由 Lead 接线**：`pin/pin.html|js`、`capture/capture.html|js`、`main/domains/pin/index.js`、`main/domains/recognition/index.js`、`main/ipc/index.js`、`main/services/ipc-security.js`、`preload-*.js`、`main.js`。
- `main.js` 仍保持组装职责：只新增 1 行 `image-split` 角色所有权判定（1203→1205 行，上限 1205），其余注册全部落在 `main/ipc/index.js` 与域模块。
- IPC：新增通道全部先登记 `main/services/ipc-security.js` 的 page/role 策略，再在 `main/ipc/*` 注册；渲染层→主进程的贴图命令（工作区、视图导出、文字标注、实时贴图）继续复用 `pin:context-menu` 的授权第二参数信封，不扩大发送面。

## 3. 需求→实现→证据（摘要）

### §1 段落翻译
- `buildParagraphs`：方向分组、列聚类（栏间空带断段）、行间净空/左缘/首行缩进归并、标题/列表/表格/跨列保守断段、横排左→右与竖排右→左阅读顺序；CJK 直拼/拉丁补空格/显式连字符保留。
- `createParagraphTranslation`：索引→段 ID 表，按段回填 done/failed/cancelled，整体失败不抛错；`retry` 只重发失败段且不覆盖手改；`capture:translate-retry` / `pin:translate-retry`。
- 贴图：原位段落译文浮层（15px/1.45、内边距 4、下限 13、“查看完整译文”）+ 双语对照面板（320–400px、译文 16/1.6、原文 14/1.5、段距 12、段号、2px 焦点框）、复制原文/译文/按段双语、编辑译文（Ctrl+Enter/Esc、已编辑标记、可恢复手改版）、段级重试、隐藏译文、Esc 层级。
- 证据：`test/ocr-paragraphs.test.js`（21）、`test/paragraph-translation.test.js`（16）、`test/ocr-ipc.test.js`（17）；三行合一段、13 行两段、双栏 7 段、句界拆分、竖排均有断言。

### §2 实时贴图
- `shared/live-pin.js`：窗口身份=句柄+创建代次（禁止同名窗口接管）、屏幕 DIP 选区→客户区物理像素重映射（窗口移动/DPI 变化可重算）、5fps/1fps 节拍、单帧在途、指纹去重、帧字节/尺寸预算、1/2/4s 重试→手动、状态/原因 key、能力门禁、命令白名单。
- `main/services/live-pin-session.js`：会话生命周期、暂停/继续/隐藏/最小化/源关闭保留最后帧、冻结、按 pin 关闭、两张上限；provider/clock/scheduler 注入，逐拍可测。
- 贴图状态条：图标+12px 文案、五种要求状态、过期原因+最后更新时间、悬停/聚焦展开暂停/转静态/关闭、帧校验与显示回调。
- **门禁**：仓库尚无窗口级 WGC 采帧适配器，`capability.available=false`（`hasWindowCapture=false`、`deviceAccepted=false`），右键不出现入口、命令直接拒绝，绝不桌面采样兜底；通过真机验收后只需注入 provider 与能力探测。
- 证据：`test/live-pin.test.js`（11）、`test/live-pin-session.test.js`（12）、`test/live-pin-ui.test.js`（3）。

### §3 文档识别
- 版面：`normalizeLayoutResponse` 支持 `md_results+layout_details+page_size`、围栏 JSON、纯 Markdown 兜底；`mapPageBoxToSelection` 区分 page-pixels/normalized，左上 floor/右下 ceil、半开区间，拒绝越界/零面积/单位不明。
- 公式：LaTeX 校验 + 等价线性文本 + 最小子集 LaTeX→MathML 预览（不引入 KaTeX 依赖，禁 `\\href/\\class/\\style` 等）。
- 插图：从已应用遮挡的本次识别图本地 sharp 裁取；稳定 ID、来源选区、像素框；重框/补框/仅返回文字时"替换为原图插图"/手动插入；相对引用 `报告_images/figure-001.png`，先写齐图片再原子发布 Markdown；单区域失败隔离与重试。
- 窗口：45%/55% 分栏、窄窗页签、2px 编号框线联动、插图原尺寸查看、公式 14px 等宽源码 + 实时预览、复制 LaTeX/线性文本、导出 Markdown。
- 证据：`test/document-recognition.test.js`（21）、`test/latex-mathml.test.js`（16）、`test/document-recognition-service.test.js`（15，真实 sharp 假 vision：800×400→[100,50,500,250) 逐像素一致、右边界收 10→390）；`test/recognition-ui-contract.test.js` 扩展。

### §4 文字标注
- 模型：字素偏移（Intl.Segmenter，emoji 整簇）、起含止不含、原/译双层、高亮+一种线型叠加、局部重叠拆分/相邻合并、100 步命令历史、序列化/重挂/remap、装饰投影（0/90/180/270、DPR、长图裁剪）。
- 交互：拖选/双击词/三击行/Shift 扩选/Ctrl+A 当前层/Ctrl+C 纯文本/Ctrl+Z/Shift+Z/Y；快捷栏 8px、优先上方、越界翻转与 compact、按钮 ≥28×28、焦点环 2px、三色（黄/蓝/绿，默认 35%，可调 20–55%）三线型（1/2/3px；下划线基线+2px、删除线字身中部）；Esc 三级；输入框不拦截；标注明暗层与 OCR 芯片半透明。
- 持久化：按图像摘要的 sidecar store（版本化 schema、原子写、512KiB/条、200 条 LRU、损坏清理）+ 工作区快照 per-pin `textAnnotations`；`_skipHistory` 私密截图只留内存；视图导出按"图片→高亮→OCR 文字→线"顺序合成，选区/快捷栏/焦点环不入像素。
- 证据：`test/text-annotation.test.js`（32）、`test/text-annotation-store.test.js`（12）、`test/u02-pin-view-export.test.js` 追加 3 例。

### §5 智能拆图
- 几何：三模式/三轴、半开区块；均等余数依序分给前块（同轴差≤1）；精确模式像素/百分比（逐条换算、正半像素向上、保留尾块、尾块完整）；智能模式 ±20% 名义位置搜索、段间空白优先行间、2px OCR 保护边、无安全切线返回 unsafe+warning；100 块上限与零面积/越界/重复/零步长就地报错。
- 导出：主进程逐块 sharp.extract 原尺寸、临时文件→原子发布、同名自动编号、部分导出保留原编号、取消/失败列已写+待补并清残片、同时编码 1 块、≤100 块。
- 编辑器：新窗口（绘制区 + 240px 参数栏，窄窗收底）、源像素标尺、切线 1/3（选中 1/2px）px、≥10 CSS px 命中、序号+尺寸、橙虚线待确认+采用、加线/拖动/Delete/撤销重做/重置/恢复等分、块勾选与进度、适应窗口/100%；"打开 PNG" 走限额条带解码（200×70000 可打开，导出 7×200×10000 不建整图 RGBA）。
- 证据：`test/image-split.test.js`（27）、`test/image-split-service.test.js`（14，真实 sharp + 临时目录：1001×601 六块逐像素重拼 equals、冲突/磁盘满/取消/残片为零）。

## 4. 变更文件清单

### 4.1 新增（39）
- 共享：`shared/ocr-paragraphs.js`、`shared/text-annotation.js`、`shared/image-split.js`、`shared/document-recognition.js`、`shared/latex-mathml.js`、`shared/live-pin.js`
- 主进程：`main/services/paragraph-translation.js`、`text-annotation-store.js`、`image-split-service.js`、`document-recognition.js`、`live-pin-session.js`、`main/ipc/image-split-ipc.js`
- 渲染层：`pin/pin-paragraphs.js|css`、`pin/pin-text-annotation.js|css`、`pin/pin-live.js|css`、`recognition/recognition-document.js|css`、`image-split/image-split.html|css|js`、`preload-image-split.js`
- 文案：`shared/locales/ocr-paragraphs.js`、`pin-text-annotation.js`、`live-pin.js`、`image-split.js`、`document-recognition.js`
- 测试：`test/ocr-paragraphs.test.js`、`paragraph-translation.test.js`、`text-annotation.test.js`、`text-annotation-store.test.js`、`image-split.test.js`、`image-split-service.test.js`、`document-recognition.test.js`、`latex-mathml.test.js`、`document-recognition-service.test.js`、`live-pin.test.js`、`live-pin-session.test.js`、`live-pin-ui.test.js`
- 文档：本文件、实施计划、5 份单功能交付记录

### 4.2 修改（33）
- 集成：`main.js`(+1)、`main/ipc/index.js`、`main/ipc/capture-ipc.js`、`main/ipc/ocr-ipc.js`、`main/services/ai/client.js`、`main/services/ipc-security.js`、`main/domains/pin/index.js`、`main/domains/capture/index.js`、`main/domains/recognition/index.js`、`main/domains/long-capture/index.js`、`pin/pin.html|js|view-export`、`capture/capture.html|js`、`preload-capture|pin|recognition`、`recognition/recognition.html|js`、`package.json`（打包清单）、`scripts/check-js.js`（新窗口目录）
- 测试契约同步（只改被需求改变的行为）：`capture-i18n`、`capture-ocr-pin-ui`、`capture-output-style-ui`、`capture-pin-copy`、`ipc-module-contracts`、`n05-pin-onion-snapshot`、`ocr-ipc`、`recognition-ui-contract`、`u02-pin-view-export`、`window-backdrop`
- 未改动 `package-lock.json`、未引入任何新依赖。

## 5. 验证记录（本机，Windows + Node v24.22.1）

```bash
# 全量单测（含 Electron runtime / e2e contract 等 3695 项）
env -u ELECTRON_RUN_AS_NODE TMP=... TEMP=... HIGHLIGHTER_E2E_DATA_ROOT_BASE=... node --test test/*.test.js
# → EXIT 0，tests 3695 / pass 3695 / fail 0

npm run check
# → EXIT 0：scripts/check-js.js 671 个文件语法通过；architecture-check ok
#   (main.js 1205 lines / ceiling 1205，最长行 158/160)；check-i18n ok
#   (locale 21 文件、三语各 2786 key、对称差空、405 个 data-i18n key 全命中、
#    un-migrated CJK 605 ≤ 606)；check-review-evidence ok

npm run test:coverage
# → EXIT 0：loaded lines 93.01%（阈值 85）、native per-file ≥60（96.49）、
#   critical per-file ≥90（93.76）
```

分功能门禁与更细的验收映射见 `docs/plans/2026-11-29-feature-{1..5}-delivery.md`。

## 6. 明确假设与实现取舍

1. **实时贴图**：首批交付按需求门槛保持关闭；2026-11-29 真机反馈后改为渲染层 MediaStream（WGC 窗口帧）方案并开放入口（见 §8）。禁止桌面采样兜底、禁止同名窗口自动接管的约束不变；固定真机资源预算与 §2 指标仍为待验项。
2. **文档识别服务形态**：向已配置视觉模型请求结构化 JSON 版面；模型只返回 Markdown 时走手动插图/公式录入。公式预览用仓库内最小 LaTeX→MathML 子集（Chromium 内建渲染），不新增 KaTeX 依赖。capture 首版入口为单选区；service/窗口已支持 ≤12 选区，多框选入口留待捕获端后续接入。
3. **拆图编辑器宿主**：新窗口由 long-capture 域承载（`main.js` 行数上限），入口为截图贴图按钮二级菜单与贴图右键；"长图只可保存"分支通过编辑器"打开 PNG"进入同一套流程。
4. **文字标注持久化**：按图像内容摘要 sidecar + 工作区快照内联；历史重开按摘要恢复，删除/清理与 200 条 LRU 为 best-effort；旧记录缺字段按零标注打开；私密截图只保留会话数据。摘要匹配的是保存的 PNG 字节；若历史走"重新编码的可编辑快照"，摘要会不同，按零标注降级（已在交付文档记录）。
5. **段落翻译预算**：默认单条 1200 字符（模型真实预算未知），超限只在句界拆；失败隔离粒度为 4 段/批（模型批量请求边界）。
6. **i18n 预算**：新增文案全部走 locale 文件（三语对称），`main/`、`pin/` 新代码不新增未迁移 CJK，CJK 预算维持 605/606；后续新增扫描目录中文需同步或改为英文。

## 7. 未验项（必须如实交接）

> 2026-11-29 真机反馈后的修复与开放范围见 §8；本节保留首次交付时的未验项，其中“实时贴图入口关闭”已由 §8 更新为开放。

- **真实模型/样本**：§1 的 20 张人工标注截图配对 F1 ≥0.90、§3 的 30 公式 + 20 流程图盲测、真实翻译语义，本环境无网络与样本，只做了确定性回放。
- **Windows 真机**：§2 全部验收（5fps p95≤500ms、1fps≤1.5s、遮挡/自身回显为零、滚动跟随、暂停/最小化/关闭/同名窗口、两图独立关闭、CPU/Private Bytes、2 秒回收、混合 DPI≤2px）、长图拆图与 150% DPI 的像素级比对、拆图编辑器真实窗口交互。
- **Electron GUI 手验**：段落浮层/面板停靠与 Esc 层级、标注真实选区/Range 测量/快捷栏定位/旋转贴合/导出 PNG 像素比对、文档窗口 45/55 分栏与公式预览、拆图窗口标尺拖动。
- 固定机器 Release 构建的资源基线与副屏矩阵未采集（`npm run collect:hardware`/`verify:hardware` 需真机）。

## 8. 2026-11-29 真机验收问题修复（实时贴图开放 + 五个 UX/功能缺陷）

用户在安装 5.1.2 后反馈 6 个问题，本批全部修复并重新出包（5.1.3）。逐项根因/修复/验证见
`docs/plans/2026-11-29-live-pin-and-ux-fixes-record.md`，摘要：

1. **实时贴图不可用 → 已实现并开放入口**：native focused-window helper 新增 `--geometry`（HWND + DWM 扩展框/客户区物理像素）；
   区域截图记录外部前台窗口；pin 域通过 `session.setDisplayMediaRequestHandler` 把源窗口交给 pin.html 的 `getDisplayMedia()`；
   渲染层 5 fps/1 fps 节流裁剪并自绘状态条；暂停/继续/转静态/关闭；“转静态”把 canvas PNG 写回 pin 图像存储，
   之后复制/保存/视图导出使用最后有效帧。截图工具栏新增独立“实时贴图”按钮，带来源的静态贴图右键也可开启。
   验证：真实 pin.html + 真实源窗口探针（画布 300×200 有内容、状态 live、冻结回传 12.6 KB PNG）；`track ended` 实测；
   live-pin 相关 30 个 node 用例。
2. **识别并翻译不显示结果**：`pin-paragraphs.readQuad` 丢失二次归一化的 `{x0,y0,x1,y1}`，译文浮层渲染 0 chip。
   已修复并新增 `test/pin-paragraphs.test.js` 回归；真实 pin.html 探针出现译文 chip。
3. **拆图页面空白**：`image-split/image-split.js` 顶层 `const api` 与 `shared/i18n.js` 顶层 `const api` 在同一经典脚本全局词法
   作用域重复声明 → SyntaxError。渲染脚本改名 `splitApi`；探针确认编辑器加载 800×600 图后状态正常、导出可用。
4. **文字标注需先手动识别**：入口改为由 pin 域主动 OCR，结果到达自动 enable；截图工具栏新增独立“文字标注”按钮
   （`annotate` 动作：pin → OCR → 标注）；实时贴图先冻结当前帧再 OCR/标注。
5. **文档识别无独立按钮 + 公式问题**：文档识别移出下拉菜单成为独立工具栏按钮；公式修复包括
   `\[...\]`/`$...$`/`equation` 等定界符解析、text-as-latex 兜底、线性化/MathML 大运算符上下标修复、
   预览即时渲染、复制现算；recognition 文档窗真实 Chromium 探针预览为 `<math><mfrac>`（详见功能 3 交付记录）。
6. **三个功能按钮与样式**：截图工具栏新增“文档识别 / 文字标注 / 实时贴图”独立图标按钮（16×16 currentColor 蒙版规范），
   `shared/editor-layout.js` 的 `ROW_MIN_CONTENT`/`TOOLBAR_SPACE` 按新实测宽度上调（1163 / 1190）并同步契约测试与三语文案。

本批门禁（2026-11-29，Windows）：`node --test test/*.test.js` 3715/3716，唯一失败为 AGENTS.md 已记录的 clipboard 租约计时
flake（单独重跑 2 次均 4/4 通过）；`npm run check` exit 0（architecture/i18n/review-evidence，i18n 未迁移 CJK 606 ≤ 606）。
关键修复均带确定性回归用例或真实 Electron 探针证据。发布：5.1.1 → 5.1.2（首批）→ 5.1.3（本批），NSIS setup 构建并静默安装验证。
