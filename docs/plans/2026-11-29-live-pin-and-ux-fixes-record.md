# 2026-11-29 真机验收问题修复记录（实时贴图 / 翻译 / 拆图 / 标注 / 文档识别 / 工具栏）

> 需求：`docs/plans/2026-11-29-screenshot-and-pin-feature-spec.md`
> 本文记录真机验收反馈的 6 个问题的根因、修复与验证方式。

## 1. 实时贴图不可用（需求 §2）

**根因**：此前只交付了状态机与门禁，入口按“无窗口级采集适配”关闭；用户确认要求开放。

**修复**：改为渲染层 MediaStream 方案（见 `2026-11-29-feature-2-delivery.md`）：
native 前台窗口几何 → 采集 meta 携带 `sourceWindow` → pin 域排队 display 源并用
`session.setDisplayMediaRequestHandler` 交给 pin.html → 渲染层 getDisplayMedia 取 WGC 窗口帧、
按 5 fps 节流裁剪 → 状态条/暂停/转静态/关闭；转静态写回最后帧供复制/保存。
截图工具栏新增独立“实时贴图”按钮，贴图右键对带来源的静态贴图也可开启。

**验证**：live-pin 相关 30 个 node 用例；真实 pin.html 探针（画布有内容、状态 live、冻结回传 PNG）；
本机 getDisplayMedia/handler/源窗关闭 track-ended 实测。

## 2. 识别并翻译不显示结果（需求 §1）

**根因**：`pin/pin-paragraphs.js` 的 `readQuad` 只接受数组/`{points}`/`{box_points}`；
`planOverlayLayout` 会对已归一化的段落再归一化一次，第二遍把 `{x0,y0,x1,y1}` 丢掉 →
所有译文段落算不出矩形，浮层渲染 0 个 chip（主进程翻译实际已成功）。

**修复**：`readQuad` 接受自身归一化输出；新增 `test/pin-paragraphs.test.js` 回归用例。

**验证**：真实 pin.html 探针移入三段英文段落 → `.pin-paragraph.translation` chip 出现、文本为译文；
回归用例覆盖“归一化段落二次规划”和失败段保留原文行。

## 3. 拆图页面空白（需求 §5）

**根因**：`image-split/image-split.js` 顶层 `const api = ...` 与同窗口经典脚本 `shared/i18n.js` 顶层
`const api = {...}` 在同一全局词法作用域重复声明 → 整个渲染脚本 `SyntaxError`，编辑器不初始化。

**修复**：拆分图渲染脚本内标识符改名为 `splitApi`；更新 `test/image-split.test.js` 渲染契约。

**验证**：Electron 探针加载 `image-split.html` 无 pageerror；注入 800×600 图后状态“已生成切线”、
画布 1386×965、导出按钮可用；`image-split` 41 个用例通过。

## 4. 文字标注需先手动识别（需求 §4）

**根因**：入口只调用 annotation.enable()，无 OCR 文本时直接提示“未识别到文字”。

**修复**：点击“文字标注”由 pin 域主动启动 OCR，结果到达后自动发送 enable；截图工具栏新增独立
“文字标注”按钮，走 `capture:pin-reannotate` 的 `annotate` 动作（先 pin、再 OCR、再进入标注）；
实时贴图先冻结当前帧再 OCR/标注；无文本/失败有 toast。

**验证**：`pin:text-annotation-request` → `handleTextAnnotationCommand` 单元路径与源码契约；
真实交互需在安装包上复验。

## 5. 文档识别无独立按钮 + 公式问题（需求 §3）

**无独立按钮**：截图工具栏新增独立“文档识别”按钮（从图片转文档下拉菜单移出），
复用 `openRecognition('document')` 进入文档结果窗。

**公式问题**（由公式修复子代理根因定位）：Markdown 回放只认 `$$`，`\[...\]`、`\(...\)`、`$...$`、
`\begin{equation}` 被当正文；只有 text 的公式无 LaTeX 兜底；线性化对大运算符上下标整体回退；
公式卡预览不即时刷新、复制线性文本读旧快照。修复：定界符归一化与解析、text-as-latex 兜底、
线性化/ MathML 解析修复（`\int_0^1` 等）、预览本地即时渲染与错误+源码回显、复制现算；
提示词要求拿不到 LaTeX 时把 OCR 文本放进 text。

**验证**：document-recognition 78/78 用例；真实 recognition 文档窗探针预览为 `<math><mfrac>`，
改分母即时更新；未验真实视觉服务盲测。

## 6. 三个功能按钮与工具栏样式（需求 §3/§2/§4）

**修复**：截图工具栏新增“文档识别 / 文字标注 / 实时贴图”三个独立图标按钮，位置与识别组/贴图按钮相邻；
图标沿用现有 16×16 currentColor 蒙版规范（新增 3 个归一化 SVG）；`shared/editor-layout.js` 的
`ROW_MIN_CONTENT`/`TOOLBAR_SPACE` 按新的单行实测宽度上调（1143→1163 / 1088→1190）并更新契约测试；
三语文案补齐。

**验证**：`capture-toolbar-icons`、`capture-floating-placement`、`editor-layout`、`capture-i18n` 全绿；
`npm test` 全量见交付记录。

## 7. 回归与待验

- 全量门禁结果见 `docs/plans/2026-11-29-screenshot-and-pin-implementation-record.md`；
- 真实视觉服务盲测、固定真机资源预算、完整 capture→文档识别→导出链路仍需真机/固定服务验证；
- 实时贴图来源只在区域截图开始时识别，从 Highlighter 自身窗口发起截图无外部来源。