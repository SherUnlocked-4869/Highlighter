# 2026-11-29 交付报告：截图识别、贴图与拆图能力（5.1.2 → 5.1.3）

## 0. 文档信息

| 项 | 值 |
|---|---|
| 需求来源 | docs/plans/2026-11-29-screenshot-and-pin-feature-spec.md |
| 参考实现 | snow-apps @ 815dd5516（只借鉴数据模型与交互，按 Electron 架构重写） |
| 基线 | master 2f99ad4（Highlighter 5.1.1 / Electron 43.8.3） |
| 本会话产物 | 5.1.2（首轮规格功能）+ 5.1.3（真机反馈修复），均已构建 setup 并静默安装 |
| 验证环境 | Windows 10.0.26300 x64，Node v24.22.1，Electron 43.8.3 |
| 配套材料 | 实施计划；feature-1..5 分功能交付记录；首轮总记录；真机修复记录；本报告 |

## 1. 任务总览

| 轮次 | 目标 | 结果 |
|---|---|---|
| 第一轮（5.1.2） | 按需求文档实现五项能力：段落翻译、实时贴图、文档识别、文字标注、智能拆图 | 全部代码与测试落地；实时贴图按需求门槛先隐藏入口，其余功能可用 |
| 第二轮（5.1.3） | 依据真机验收反馈修复 6 个问题，正式开放实时贴图 | 6/6 修复；实时贴图改为渲染层 MediaStream（WGC 窗口帧）方案；两版均构建 setup 并验证静默安装 |

## 2. 第一轮交付（5.1.2）

### 2.1 截图翻译 · 按段翻译（P0）

- 共享段落层 shared/ocr-paragraphs.js：方向分组、列聚类、行距/左缘/首行缩进归并、标题/列表/表格保守断段、横排左→右与竖排右→左阅读顺序、句界预算拆分、CJK/拉丁/连字符拼接、段落并集几何。
- 翻译编排 main/services/paragraph-translation.js：索引→段 ID 映射、按段回填 done/failed/cancelled、失败不抛整图、重试只发失败段且不覆盖手改。
- 双入口 main/ipc/ocr-ipc.js：pinAndRecognize(translate) 与 capture:translate 均走段落编排；保留旧逐行 translationResult 兼容降级；新增 capture:translate-retry / pin:translate-retry。
- 贴图渲染 pin/pin-paragraphs.js|css：原位译文浮层（15px/1.45、下限 13px、空间不足显示“查看完整译文”）；双语面板（320–400px、译文 16px/1.6、原文 14px/1.5、段距 12px）；复制原文/译文/按段双语；编辑译文 Ctrl+Enter/Esc；单段重试；隐藏译文；Esc 层级。
- 测试：ocr-paragraphs 21 例、paragraph-translation 16 例、ocr-ipc 17 例。

### 2.2 实时贴图（P1，首轮机制）

- 共享状态/几何 shared/live-pin.js；会话状态机 main/services/live-pin-session.js；状态条 pin/pin-live.js|css；能力门禁与命令白名单。
- 首轮因缺窗口级采集适配器，按需求“未通过真机验收不开放入口”先隐藏；第二轮改为渲染层 MediaStream 方案并开放（见 §3.1）。

### 2.3 文档识别（P1）

- 版面 shared/document-recognition.js：md_results + layout_details + page_size 解析、页坐标/归一化坐标→源选区半开区间映射、公式 LaTeX/线性文本、Markdown 相对资源引用。
- 公式预览 shared/latex-mathml.js：最小 LaTeX→MathML 子集，不引入 KaTeX 依赖，显式拒绝危险命令。
- 编排 main/services/document-recognition.js：结构化版面请求→坐标映射→本地 sharp 裁图→版本化结果→先写齐图片再原子发布 Markdown；单区域失败隔离/重试/取消。
- 结果窗 recognition/recognition-document.js|css + recognition 域：45/55 分栏、窄窗页签、编号框线联动、公式源码+实时预览、插图查看原尺寸/重框/补框/替换、块类型与顺序调整、Markdown 导出。

### 2.4 文字标注（P1）

- 模型 shared/text-annotation.js：字素区间、原/译双层、高亮+线型叠加、100 步撤销、序列化/重挂/remap、装饰投影。
- 持久化 main/services/text-annotation-store.js：按图像摘要 sidecar、版本化 schema、原子写、512 KiB/条、200 条 LRU、损坏清理；工作区快照内联。
- 渲染 pin/pin-text-annotation.js|css：拖选/双击词/三击行/Ctrl+A/C/Z/Y、快捷栏 8px/上方优先/越界翻转/≥28×28、多行高亮/下划线/删除线、标注明暗层。

### 2.5 智能拆图（P1）

- 几何 shared/image-split.js：智能/均等/精确三模式、纵向/横向/网格、半开区块、余数分配、百分比正半像素向上、OCR 行框 2px 保护边、±20% 搜索、100 块与越界/重复校验。
- 服务 main/services/image-split-service.js：限额条带预览、墨迹投影、逐块原尺寸裁切、临时文件+原子发布、同名编号、部分失败/取消/残片清理。
- 窗口 image-split/：标尺、切线拖动/Delete/撤销重做/重置、块勾选、进度、适应窗口/100%、打开 PNG。

### 2.6 工程落点

- 共享纯逻辑 6 个 UMD 模块；主进程服务注入依赖、可 plain node 测试；渲染层模块自建 DOM，避免 pin.js/capture.js 继续膨胀。
- main.js 保持 1205 行上限（仅新增 1 行 image-split 角色判定）；新增 IPC 全部登记 ipc-security 白名单与 preload 限界；未引入新运行时依赖。
- 首轮门禁：npm test 3695/3695；npm run check exit 0；npm run test:coverage exit 0（loaded lines 93.01%、native per-file ≥60、critical per-file ≥90）。

## 3. 第二轮：真机反馈修复（5.1.3）

| # | 真机问题 | 根因 | 修复 |
|---|---|---|---|
| 1 | 实时贴图不可用 | 首轮仅有状态机与门禁，无采集适配器、入口关闭 | 改为渲染层 MediaStream（WGC 窗口帧）并开放入口，见 §3.1 |
| 2 | 识别并翻译不显示结果 | pin-paragraphs 的 readQuad 只接受数组/points/box_points；planOverlayLayout 二次归一化丢失 x0/y0/x1/y1 → 译文段落算不出矩形、浮层 0 chip | readQuad 接受自身归一化输出；新增 pin-paragraphs 回归用例；真实 pin.html 探针确认译文 chip 出现 |
| 3 | 拆图点击后页面空白 | image-split 渲染脚本顶层 const api 与同窗口 shared/i18n.js 顶层 const api 在同一全局词法作用域重复声明 → 渲染脚本 SyntaxError | 改名 splitApi；更新渲染契约；Electron 探针确认编辑器加载 800×600 图后状态/画布/导出正常 |
| 4 | 文字标注需先点“识别” | 入口只调 annotation.enable()，无 OCR 文本即失败 | 点击“文字标注”由 pin 域主动 OCR，结果到达自动 enable；截图工具栏新增独立“文字标注”按钮（pin→OCR→标注）；实时贴图先冻结再标注 |
| 5 | 文档识别无独立按钮 + 公式问题 | 入口藏在下拉菜单；Markdown 回放只认双美元符；只有 text 的公式无 LaTeX 兜底；线性化对大运算符上下标整体回退；预览不即时刷新/复制读旧值 | 文档识别移为独立工具栏按钮；公式定界符解析、text-as-latex 兜底、线性化/MathML 修复、预览本地即时渲染+错误源码回显、复制现算 |
| 6 | 三个功能缺工具栏按钮 | 入口分散在菜单/右键 | 截图工具栏新增“文档识别 / 文字标注 / 实时贴图”三个独立图标按钮（16×16 currentColor 蒙版规范）；ROW_MIN_CONTENT/TOOLBAR_SPACE 按实测宽度上调（1163/1190）并同步契约与三语文案 |

### 3.1 实时贴图最终实现

实现路径（借用 snow 的窗口绑定/生命周期模型，用 Electron 重写，非照搬 C++ 代码）：

   区域截图开始
     -> native/focused-window --geometry：HWND + DWM 扩展框 + 客户区物理像素（不截图）
     -> capture 域排除自身/非同屏窗口，把 sourceWindow 写入 pin meta
     -> pin 域：desktopCapturer 定位 window:<hwnd>:<n> 源；
                session.setDisplayMediaRequestHandler 只把排队源交给 pin.html
     -> pin 渲染层：getDisplayMedia() -> video -> rVFC+interval 节流 -> drawImage(crop) -> canvas#pinLiveSurface
     -> 主进程 1 Hz 轮询源窗口 -> 最小化/关闭状态推送
     -> 转为静态：canvas.toBlob -> live-pin-control(freeze) -> 写回 pin 图像存储 -> pin:update

- 入口：截图工具栏“实时贴图”按钮；带来源信息的静态贴图右键同项。
- 状态：实时 · 5 fps 上限 / 已暂停 / 源窗口已最小化 / 来源不可用 / 源窗口已关闭；悬停/聚焦展开暂停/继续、转为静态、关闭。
- 约束：最多 2 张、输出 ≤1920×1080、禁止桌面采样兜底、禁止同名窗口自动接管；转静态后复制/保存/视图导出使用最后有效帧。
- 关键文件：native/focused-window/Program.cs、main/services/focused-window-capture.js、main/domains/capture/index.js、main/domains/pin/index.js、shared/live-pin.js、pin/pin-live.js|css、preload-pin.js、preload-capture.js、main/ipc/capture-ipc.js、main/services/ipc-security.js。
- 验证：真实 pin.html + 真实源窗口探针（画布 300×200 有内容、状态“实时 · 5 fps 上限”、冻结回传 12.6 KB PNG、画布隐藏/状态 static）；getDisplayMedia/handler 实测视频尺寸 = DWM 扩展框物理像素（1016×806 @1.25 DPI）；源窗口关闭时 track ended 触发。

## 4. 版本、构建与安装

| 项 | 5.1.2（首轮） | 5.1.3（二轮） |
|---|---|---|
| 版本 | package.json/package-lock.json 5.1.1→5.1.2，check:version 通过 | 5.1.2→5.1.3，check:version 通过 |
| 安装包 | dist/Highlighter-Setup-5.1.2.exe（202,699,364 B，SHA-256 3E88AABA…BE30） | dist/Highlighter-Setup-5.1.3.exe（202,711,012 B，SHA-256 786C2279…FBD4C） |
| 安装方式 | Setup.exe /S 静默，EXIT 0 | 同左，EXIT 0 |
| 安装结果 | D:\Program Files\Highlighter，FileVersion 5.1.2，注册表/快捷方式更新 | 同目录，FileVersion 5.1.3，注册表 Highlighter 5.1.3，快捷方式更新 |
| 包内校验 | app.asar 含新增功能资源 | app.asar 含 pin/pin-live.js、image-split/*、document-recognition 等；安装后 native helper --geometry 实测正常 |

## 5. 验证证据汇总

- 全量单测（二轮修复后）：node --test test/*.test.js → 3715/3716 通过；唯一失败为 AGENTS.md 已登记的 clipboard 租约计时 flake，单独重跑 2 次均 4/4 通过，非回归。
- 仓库门禁：npm run check exit 0（JS 语法 672 文件、architecture main.js 1205/1205、i18n 三语 2795 键对称且未迁移 CJK 606≤606、review-evidence）。
- 覆盖率（首轮）：npm run test:coverage exit 0（loaded lines 93.01%、native per-file ≥60、critical per-file ≥90）。
- 真实 Electron 探针（Playwright _electron.launch，非 mock 渲染）：拆图编辑器加载/初始化、pin 段落译文 chip、实时贴图取帧/状态/冻结、文档公式 MathML 即时预览、native helper 几何输出。
- 新增测试文件 13 个；修复均带确定性回归或源码契约用例。

## 6. 主要变更文件

- 新增：shared 下 ocr-paragraphs、text-annotation、image-split、document-recognition、latex-mathml、live-pin 六个纯逻辑模块；main/services 下 paragraph-translation、text-annotation-store、image-split-service、document-recognition、live-pin-session；main/ipc/image-split-ipc.js；pin/pin-paragraphs、pin-text-annotation、pin-live 的 js/css；recognition/recognition-document.js|css；image-split/ 新窗口；preload-image-split.js；5 个 locale 文件；13 个测试文件；5 份分功能交付文档 + 2 份总记录/修复记录 + 本报告。
- 修改（集成）：main.js(+1 行)、main/ipc/{index,capture-ipc,ocr-ipc}.js、main/services/{ipc-security,ai/client}.js、main/domains/{pin,capture,recognition,long-capture}/index.js、pin/pin.html|js|view-export、capture/capture.html|js|icons、preload-{pin,capture,recognition}.js、recognition/recognition.html|js、shared/editor-layout.js、native/focused-window/Program.cs、package.json（版本与打包清单）、scripts/check-js.js、相关现有测试断言。

## 7. 已知限制与待验

1. 实时贴图来源只在区域截图开始时识别；从 Highlighter 自身窗口发起的截图无外部来源（会提示重截）。最小化检测为 1 Hz 缩略图启发式；§2 资源预算（CPU/Private Bytes/GPU、2 秒回收、50 次变更 p95、混合 DPI ≤2 px）尚未在固定真机跑基准。
2. 文档识别真实视觉服务盲测（30 公式 / 20 流程图、IoU ≥0.90）与完整 capture→识别→Markdown/资源导出链路未跑；本环境只做确定性回放与 recognition 窗真实 Chromium 渲染验证。
3. 文字标注/段落浮层/拆图编辑器/工具栏三个新按钮仍需在安装包上做人工交互复验。
4. 安装包为未签名构建；正式发布需按 verify:release 走签名流程。

## 8. 回滚与后续建议

- 回滚：本批为前端目录 + 主进程 JS + 小型 C# helper；异常可回退 5.1.1 安装包，用户数据目录向前兼容。
- 后续优先级：① 实时贴图换原生 WGC sidecar（保留渲染层接口，替换 provider，补原生裁剪/降频/帧池与 §2 基准）；② 文档识别接入真实版面服务盲测；③ 安装包人工界面回归。

## 9. 复现命令

    env -u ELECTRON_RUN_AS_NODE TMP=... TEMP=... HIGHLIGHTER_E2E_DATA_ROOT_BASE=... node --test test/*.test.js
    npm run check
    npm run check:version
    node --test test/pin-paragraphs.test.js test/live-pin.test.js test/live-pin-ui.test.js
    npx electron-builder --win nsis --x64
    dist/Highlighter-Setup-<version>.exe /S
