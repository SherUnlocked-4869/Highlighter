# 截图与贴图重新开发验收记录

2026-11-29。依据[实施计划](2026-11-29-screenshot-and-pin-feature-implementation-plan.md)和[需求规格](2026-11-29-screenshot-and-pin-feature-spec.md)。

源码以 `2f99ad4919722424cce58418bb15b6bc94d900c5`（5.1.1、Electron 43.8.3）为基线，验收使用本地未提交工作区。旧 stash 仍指向 `c77d4cb59dc9a4818b37fd4d493938701bf7876f`。日常安装为 `D:\Program Files\Highlighter\Highlighter.exe`（5.1.3），其 `resources/app.asar` 前后 SHA-256 均为 `04D06F8F4A00E0644E024EE007CB638A4ACA792AD28144AA95718E0E8B3C6CD8`。

## 批次 A · 窗口级取帧

已实现独立 Windows Graphics Capture 助手。按物理选区中心及四角查询窗口，排除当前进程，检查窗口可访问性，并取选区与来源客户区的交集。GPU 侧先裁区，再读回变化帧。探针采用 5 fps 上限、四帧上限、启动超时及取消。开发版从项目目录启动；打包版从 `process.resourcesPath/native/window-frames` 启动。截图域已提供内部选区接线，正式实时贴图动作属于批次 F。[Microsoft 窗口捕获接口](https://learn.microsoft.com/en-us/windows/win32/api/windows.graphics.capture.interop/nf-windows-graphics-capture-interop-igraphicscaptureiteminterop-createforwindow)

| 实测路径 | 输入和结果 |
|---|---|
| 开发目录 | 副屏 DISPLAY2，120 DPI（125%）。A 在前台，向适配器提交 B 客户区内的物理选区 `[3901,168,4141,298]`。取得 240×130 的四张 PNG，像素编码的计数为 2、3、4、5。首帧在 WGC 启动计时后 5 ms 输出。 |
| 隔离打包目录 | 使用候选包 `app.asar` 内的适配器和包内外置助手，重复同一副屏输入。取得同样四张 PNG，逐张哈希和开发目录相同。首帧在 WGC 启动计时后 8 ms 输出。 |
| 可重复失败用例 | 包内助手缺失返回 `helper-missing`。实验初次启动被隐藏的 B 时返回 `source-not-found`，修正夹具的首次显示后重新取帧成功。150% 缩放及负坐标通过坐标单测。 |

批次 A 的首次候选目录为 `.tmp-screenshot-redevelopment/A/local-package/win-unpacked`。窗口助手探针使用固定物理裁区。批次 F 补做了开发版主界面、截图框选、工具栏和贴图渲染的完整路径。

- 开发目录证据为 `.tmp-screenshot-redevelopment/A/dev/result.json` 及同目录下四张 PNG。
- 打包目录证据为 `.tmp-screenshot-redevelopment/A/packaged/result.json` 及同目录下四张 PNG。
- 上表的首帧毫秒值从 WGC 启动起计时。源画面变化到贴图呈现的延迟见批次 F。

## 批次 B · 原行和段落翻译

已将新截图贴图和贴图再编辑的翻译入口接到同一段落服务。段按阅读顺序携带原行 ID、原始四角、段翻译状态和段源文。模型按段或段内句界分片接收输入，结果按索引归属。允许局部翻译失败并保留原行。共用 OCR 覆盖层测量横纵轴的内容溢出和可见文字范围，使用原行回退。当前视图 PNG 使用实际可见文字层。贴图持有的普通 OCR 路径继续独立显示。

| 场景 | 已取得的证据 |
|---|---|
| 两入口、倒序原行、三行一段 | OCR 控制器通过同一叠加结构回填。输入以 148、124、100 倒序提供，输出按 100、124、148 顺序保留每行四角。测试提供固定译文，模型调用内容由注入服务记录。 |
| 双栏、列表和竖排 | 确定性用例覆盖左右栏边界、列表断段、竖排列顺序。 |
| 120×20 的七字译文和 PNG | 真实 Electron pin 页面、生产 preload、识别及导出 IPC 的固定内容回放通过。窄框保留源行，较宽框显示全文，可通过现有纯文本路径查看窄框完整译文。导出验证可见文字和像素，随后普通 OCR 替换文字层。 |
| 失败、重试和取消 | 服务用例验证失败段重试保持成功段、超限无句界文本保留原文，以及取消后丢弃迟到结果。再编辑入口关闭窗口后取消在途请求。 |

已接入独立双语对照窗、原位段号和原行焦点框。副屏截图工具栏的固定样本回放中，第一段译文先显示，贴图同时显示 `正在翻译 · 1/2 段`。随后点选第一段，在对照窗里用 Ctrl+Enter 保存手改译文。翻译请求总数为 2，分别为初次翻译和段级重试。重试后恢复手改，贴图显示随两次变化同步。两入口同段序和普通 OCR 回切另由控制器及真实贴图渲染回放覆盖。真实翻译服务、20 张人工标注样本 F1、320 CSS px 边缘贴靠及再编辑后的修订 PNG 仍待现场核对。

真实贴图页的段落回放产物为 `.tmp-screenshot-redevelopment/B/paragraph-view.png`（500×528，SHA-256 `3A64FE3AA2D10C284E47B4D91B5C4C255A50AC3ADE2B99D03DAC0C127E5D1D94`）和同目录的 `pin-renderer.json`。

## 批次 C · 文字标注

截图工具栏和贴图右键共用标注意图。贴图可以在 OCR 完成前先显示。文字范围绑定源图摘要和稳定块 ID。高亮、下划线、删除线、颜色、撤销和导出使用同一份范围。局部框选在源像素上补做 OCR，稳定 ID 保留已有标注，纯新增行时也保留撤销记录。图片摘要标注存储随数据根定位，私密图跳过本地标注存取，贴图工作区可携带标注。

副屏截图入口选中固定 OCR 源文 `Hello`，第一个黄色按钮立即绘出标记。普通 OCR 设为“复制并关闭”时，标注入口仍保留贴图。生产导出 IPC 生成的剪贴板图像副本和磁盘 PNG 均为 400×225，解码成 RGBA 后逐字节相同。剪贴板写入及保存路径由本地夹具接收。在贴图内拖出源框 `[183,76,368,172]`，补识别得到 `Recovered region`，原词标记保持。关闭原贴图后，从工作区快照及历史记录重新建图，均恢复原词标记和补识别文字。真实 Electron 贴图像素回归另使用 320×180 白底和原尺寸导出，标注内空白像素为 `#FFF1C2`，在规格一通道容差内，范围外为 `#FFFFFF`。产物见 `.tmp-screenshot-redevelopment/C/final`。跨进程重启、系统剪贴板物理粘贴、贴图右键首笔和 500 块渲染延迟仍待核对。

## 批次 D · 智能、均等和精确拆图

拆图编辑器接入截图成品、贴图当前成品和本地文件。智能模式按候选带读取原分辨率 OCR 条带，跟随轴和份数重算，OCR 不可用时显示图像投影提示。等分和精确模式在源像素标尺上调整。文件逐块发布，导出失败可只补当前布局中未写的编号。

副屏真实截图工具栏打开了 400×225 成品。选择均等模式并勾选全部，生成两张 200×225 PNG。将切线改为 X=196 后切换模式并选择保留手调，切线位置保持且确认窗收起。通过“打开 PNG”实际加载 200×70000 长图，精确模式每 10000 px 切开，生成七张 200×10000 PNG。服务回归覆盖 1001×601 含透明像素的六块重拼、文件同名保护和部分失败续写。20 张人工标注长图的安全切线占比、实时贴图冻结后的拆图及带字长图的真实 OCR 仍待核对。

## 批次 E · 文档识别

确认页显示所选区域和实际配置的服务、模型。确认前无视觉请求。可从已遮挡源图增删和排序选区，逐区域识别或重试。识别窗口持有会话，裁框接在原图坐标，导出使用当前公式和插图。未配置视觉模型时可在本地编辑并使用已启用的 OCR。Markdown 发布前先写好插图资源。失败回归验证同名旧 Markdown 和旧插图均保持原有字节。

副屏从截图动作打开确认页。固定视觉服务在打开后记录零次请求，按“确认识别”后记录一次。结果页编辑 LaTeX 为 `x^2+2` 并导出，Markdown 含修订公式及指向 348×102 原图裁片的相对链接。该回放使用本地响应夹具。真实模型公式和流程图样本、双窗口实机交错提交仍待核对。

## 批次 F · 实时贴图

副屏真实开发版通过主界面打开截图，窗口 A 保持焦点，框选 B 的 240×130 客户区后点击“实时贴图”。确认显示来源 B。读到不同计数，暂停后像素保持，继续后取到新数字，转静态保留最后一帧。采集会话按来源 HWND 和 PID 校验，过期帧回执按会话代次拒绝。每张保留一份在途和一份候补，两个会话上限。整窗原生帧池限两帧，最大面积 3840×2160，单帧输出裁区限 1920×1080。

| 档位 | 样本 | p50 | p95 | 最大 |
| --- | ---: | ---: | ---: | ---: |
| 5 fps | 50 | 26 ms | 116 ms | 118 ms |
| 1 fps | 50 | 207 ms | 819 ms | 828 ms |

延迟从副屏 WinForms 计数夹具更新到贴图 canvas 首次显示同一计数，采样间隔约 25 ms。窗口 A 用不透明画面遮挡 B。测量期间移动源窗口并保持遮挡，检查到的像素均来自 B。数据位于 `.tmp-screenshot-redevelopment/desktop/capture-live-latency.json`。

单贴图静止 60.004 s，重复发布为 0。源窗最小化时状态明确显示不可见。自观测到隐藏状态起 3.29 s，画面恢复更新，其中包含夹具的 1.4 s 最小化阶段。单独的还原时间没有独立采样。关闭 B 并新开同名窗后，贴图仍停在计数 23，状态显示源窗已关闭。数据位于 `.tmp-screenshot-redevelopment/desktop/capture-live-lifecycle.json`。

副屏同时建立两张实时贴图，依次识别 A、B 的独立颜色和计数。关闭 B 后 A 由 6 继续到 7。两次关窗到相应助手退出的采样均为 116 ms。数据位于 `.tmp-screenshot-redevelopment/desktop/capture-live-dual.json`。等待首帧时交错关闭另由服务回归覆盖。1280×720 各五分钟 CPU／Private Bytes／GPU、100%／150% 混合 DPI 跨屏校验仍待测。

## 候选包及本地门禁

隔离 Windows x64 候选目录为 `.tmp-screenshot-redevelopment/validated-candidate/win-unpacked`。打包启动探针退出码 0，8 个 Electron fuses 校验通过。实际运行最终候选 ASAR 中的窗口适配器及包内 WGC 助手，在副屏取得后台 B 四张不同的 240×130 PNG，计数 2、3、4、5，助手端首帧 2 ms。最终候选复测时 Windows 保留了原前台窗口，因此夹具只验证 B 在后台。此前批次 A 和批次 F 已分别验证指定窗口 A 保持焦点。正常工具栏端到端回放使用隔离开发版。候选目录未签名，未安装。

| 文件 | SHA-256 |
| --- | --- |
| `Highlighter.exe` | `B4CF214FCAD325CB9CDB2AB5FA30F7B1550E6176A774CC3802C88237993F831A` |
| `resources/app.asar` | `2ED1A4CE181EAB6FF6D759B327B34CC6AD4243FE0F97D758A61AA34A6C5C1887` |
| `resources/native/window-frames/HighlighterWindowFrames.exe` | `F0158B2720511FAD1333B5BA4B0C7B4D73C7E5F0DD2A543711A4812BDE70F6` |

`npm run check`、`npm run check:version`、`npm run test:long-capture`、`npm test`（3635/3635）和 `npm run test:coverage` 已通过。loaded 行覆盖率 92.46%。日志位于 `.tmp-screenshot-redevelopment/acceptance-final`。Git HEAD 和旧 stash 已复核。日常安装 `app.asar` 哈希与起始值一致。

## 运行方式

```powershell
npm.cmd run build:window-frames
node scripts/probe-window-frames.js .tmp-screenshot-redevelopment/A/dev
node scripts/probe-window-frames.js .tmp-screenshot-redevelopment/A/packaged .tmp-screenshot-redevelopment/A/local-package/win-unpacked/resources
node scripts/probe-window-frames.js .tmp-screenshot-redevelopment/validated-candidate/window-frames .tmp-screenshot-redevelopment/validated-candidate/win-unpacked/resources --allow-other-foreground
node --test test/paragraph-translation.test.js test/ocr-ipc.test.js test/window-frames-probe.test.js test/u02-pin-renderer-runtime.test.js
```

原生探针和开发版入口回放使用副屏。批次 B–E 界面回放、标注 PNG、拆图和 Markdown 原件位于 `.tmp-screenshot-redevelopment/desktop/static-39184`。真实模型、完整 Playwright 套件、安装器和远端 CI 仍待验。
