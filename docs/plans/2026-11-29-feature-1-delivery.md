# 功能 1 交付记录 · 截图翻译按段翻译（P0）

- 日期：2026-11-29
- 任务：task-1（feature-paragraph）
- 需求：docs/plans/2026-11-29-screenshot-and-pin-feature-spec.md §1
- 契约：docs/plans/2026-11-29-screenshot-and-pin-feature-implementation-plan.md §3.1/§3.2/§4/§6-A5
- 结论：段落层、段级翻译编排、双入口改造、段级重试通道、贴图段落浮层/双语对照面板、三语文案与测试已完成；本环境可确定性验证的部分全绿，真实模型语义与真实 Electron 交互待 Lead/真机验证。

## 1. 交付范围（对齐需求 §1）

1. 共享段落层：OCR 行 → 段落（方向/列聚类、行距+左缘+首行缩进归并、标题/列表/表格/跨列保守断段）、阅读顺序、源像素四边形、逐行索引、预算内句界拆段、CJK/拉丁拼接规则。
2. 翻译编排：批处理复用 aiClient 的索引批处理与漏项补译，新增“批失败隔离”包装；按段回填 done/failed/cancelled；只重试失败段；不因翻译失败抛错。
3. 双入口改造：普通截图贴图的 pinAndRecognize translate 路径与 capture:translate 都走段落编排；保留旧字段 textBlocks（逐行译文）兼容既有渲染，新增 paragraphs/segments/translationStatus/failedParagraphIds/requestId。
4. 段级重试通道：capture:translate-retry 与 pin:translate-retry（同一 controller 方法；通道注册在 main/ipc/ocr-ipc.js 的 registerOcrIpc）。
5. 贴图渲染层：原位译文浮层（默认 15px/1.45、内边距 4px、下限 13px、空间不足显示“查看完整译文”）、双语对照面板（320–400px、译文 16px/1.6、原文 14px/1.5、段距 12px、焦点框 2px）、段号、复制原文/译文/全部（原文|译文|按段双语）、编辑译文（Ctrl+Enter 保存/Esc 放弃/标记已编辑）、单段重试、隐藏译文、Esc 层级。
6. 文案：shared/locales/ocr-paragraphs.js 三语 33 个键（ocr.* 域）。
7. 测试：段落层验收回放、预算拆分、竖排、失败隔离、旧接口兼容、渲染层纯函数 + 源码/CSS 契约、三语键合约。

## 2. 文件清单

新增（独占）：

- shared/ocr-paragraphs.js（UMD，globalThis.ocrParagraphs；30323 B）
- main/services/paragraph-translation.js（createParagraphTranslation 工厂；11147 B）
- pin/pin-paragraphs.js（UMD，window.PinParagraphs；40302 B 量级）
- pin/pin-paragraphs.css
- shared/locales/ocr-paragraphs.js（zh-CN/en-US/zh-TW 各 33 键）
- test/ocr-paragraphs.test.js（21 个用例）
- test/paragraph-translation.test.js（16 个用例）
- docs/plans/2026-11-29-feature-1-delivery.md（本文件）

修改（任务允许范围）：

- main/ipc/ocr-ipc.js：两条翻译入口改段落编排；新增 translateRetry；注册两条 retry 通道；旧返回字段保留。
- main/services/ai/client.js：新增 translateOcrTextSegments（在 translateOcrTextBlocks 之上做“每 4 段一批、单批失败只把该批标记 null”的隔离包装）并导出。
- test/ocr-ipc.test.js：改写到新实现的行为（段落条目、新字段、旧逐行字段、partial/all-failed、retry 通道与限界）。
- test/capture-ocr-pin-ui.test.js：只改与 ocr-ipc 实现相关的断言（改后仍断言 capture 侧沿用同一 OCR/翻译交互；新增段落编排与两条 retry 通道断言）。

未改动（Lead 独占）：main.js、main/services/ipc-security.js、main/ipc/index.js、preload-*.js、pin/pin.html|pin.js|pin.css、capture/*、main/domains/pin/index.js、shared/locales/{zh-CN,en-US,zh-TW}.js。

## 3. 公开接口

shared/ocr-paragraphs.js（node require / window.ocrParagraphs）：

    LIMITS = { maxSegmentChars: 1200, maxParagraphs: 500, maxBlocks: 2000 }
    DEFAULT_OPTIONS = { maxSegmentChars, lineGapRatio: 0.8, leftToleranceRatio: 0.5,
                        headingHeightRatio: 1.25, columnGapRatio: 1.0, minConfidence: 0.3,
                        columnOverlapRatio: 0.5, indentRatio: 0.8, spanningWidthRatio: 0.55,
                        tableHeightRatio: 0.35, tableOverlapRatio: 0.5 }
    buildParagraphs(ocrResult, options) -> { paragraphs, blocks, segments, stats }
    applyParagraphTranslations(paragraphs, results) -> paragraphs
    segmentTextForBudget(paragraph, options) -> [{ index, paragraphId, segmentIndex, text, lineIndices, overBudget? }]
    composeLineText(lines) -> string
    composeSegmentText(segments, translations) -> string
    splitSentences(text) -> [{ start, end }]
    normalizeQuad / rectOfQuad / quadUnion / quadIntersects / median

段落对象：{ id: 'p1', index, readingIndex, kind: body|heading|listitem|caption, orientation: horizontal|vertical, lineIndices（原始 textBlocks 下标，升序）, lineTexts（阅读顺序）, quad: { points:[{x,y}x4] }, sourceText, translation, status: pending|done|failed|cancelled|edited, error, userEdited }。
blocks 为原 block 浅拷贝 + lineId + paragraphId + readingIndex（不可用行 paragraphId=null）。

main/services/paragraph-translation.js：

    createParagraphTranslation({ translateTexts, clock = Date.now, maxSegmentChars })
    service.translate(ocrResult, { signal, requestId, targetLanguage, sourceLanguage }) ->
      { requestId, status: ok|partial|failed|empty|cancelled, paragraphs, blocks, segments,
        stats, failedParagraphIds, error }
    service.retry(paragraphs, paragraphIds, { signal, requestId }) ->
      { requestId, status, paragraphs, failedParagraphIds, error }
    service.limits

translateTexts(texts, { signal }) 返回与 texts 对齐的数组；null/空串表示该段失败（这正是 aiClient.translateOcrTextSegments 的批隔离表达）。

main/ipc/ocr-ipc.js：

    createOcrIpcController({...原依赖, paragraphTranslation?, createParagraphService? })
    controller.translateRetry(_event, { requestId, items: [{ id, text }] }) ->
      { requestId, status, failedParagraphIds, results: [{ id, status, translation, error }] }
    registerOcrIpc 额外注册 'capture:translate-retry'、'pin:translate-retry'

main/services/ai/client.js：

    translateOcrTextSegments(provider, texts, sourceLanguage, targetLanguage, { signal, batchSize }) -> (string|null)[]

pin/pin-paragraphs.js（window.PinParagraphs）：

    create({ host, getImageSize, api, t, onRequestRetry }) -> {
      setRecognition(recognition) -> boolean,   // recognition = { action, phase, result:{ paragraphs, textBlocks, imageWidth, imageHeight, requestId, translationStatus } }
      isActive() -> boolean,
      layout(), relabel(), toggleTranslation(),
      openPanel(paragraphId), closePanel(), selectParagraph(paragraphId),
      destroy(), getState(), limits
    }
    纯函数：planOverlayLayout / planPanelPlacement / composeCopyText / applyRetryResults /
            nextEscapeLevel / formatProgress / statusTextKey / translationStatusOf /
            canCopyTranslation / copyTranslationText / estimateTextHeight / normalizeParagraph /
            normalizeRecognition / readQuad / clampNumber；常量 LIMITS / COPY_MODES。

api 约定：copyText(text)（缺省退化到 navigator.clipboard）、retry(payload)（payload = { requestId, paragraphIds, items:[{id,text}] }，返回 retry 通道的响应）；onRequestRetry 可覆盖 retry。

## 4. 测试命令与结果

已执行（均为本机 node v24.22.1，未联网、未启动 Electron、未跑 npm test）：

    node --test test/ocr-paragraphs.test.js                 -> 21 pass / 0 fail
    node --test test/paragraph-translation.test.js          -> 16 pass / 0 fail
    node --test test/ocr-ipc.test.js                        -> 17 pass / 0 fail
    node --test test/capture-ocr-pin-ui.test.js             ->  7 pass / 0 fail
    四个文件合并运行                                         -> 61 pass / 0 fail
    node --check shared/ocr-paragraphs.js
    node --check main/services/paragraph-translation.js
    node --check main/ipc/ocr-ipc.js
    node --check main/services/ai/client.js
    node --check pin/pin-paragraphs.js
    node --check shared/locales/ocr-paragraphs.js
    node --check test/{ocr-paragraphs,paragraph-translation,ocr-ipc,capture-ocr-pin-ui}.test.js
    node scripts/check-i18n.js                              -> symmetry ok / key shape ok /
                                                               data-i18n 0 missing / un-migrated CJK 605（--max 606 内）
    node --test test/i18n.test.js test/i18n-main.test.js test/i18n-contract.test.js -> 31 pass
    node --test test/ai-client-boundary.test.js test/model-config-ui-contract.test.js -> pass

覆盖的确定性验收回放：

- 三行英文合成 1 段、1 个模型条目、1 个段号；sourceText 为三行全文；切回原文仍有 3 个原位行框（translatedBlocks 每行 sourceText 保留）。
- 13 行 329 个汉字 + 两倍行高后的下一段 → 2 段；回放长度翻倍译文 → showMore=true（面板可滚动/查看完整译文），面板宽度钳制 320–400。
- 双栏 + 跨栏标题 + 2 条列表 → 7 段、columnCount=2、段落不混左右栏。
- 超预算只在句界拆（中文“。”与英文句号均验证；单句超预算整句发送并标 overBudget，不腰斩）。
- 竖排：右→左列序、列内上→下合并。
- 失败隔离：null 条目只让该段 failed；整批异常为 status failed 不抛错；Abort 为 cancelled；retry 只重发失败段且不覆盖 edited。
- 旧接口兼容：capture:translate 仍返回 { text, translation, ocrResult, translationResult }，translationResult.textBlocks 逐行可用（成功段首行携带段落并集框+全文，其余行空文本被既有行渲染器跳过；失败段逐行保留原文）。

## 5. Lead 接线清单（按顺序应用；本子代理未改这些文件）

### 5.1 pin/pin.html（必须）

1. head 中 pin.css 之后加样式表：

       <link rel="stylesheet" href="pin-paragraphs.css">

2. 语言脚本区：在 shared/locales/pin.js 之后、shared/i18n.js 之前加（i18n 运行时读取标签里已注册的表）：

       <script src="../shared/locales/ocr-paragraphs.js"></script>

3. pin.js 之前加：

       <script src="pin-paragraphs.js"></script>

说明：test/i18n-contract.test.js 要求“窗口加载 i18n 运行时就必须加载其域名表”，pin.html 一旦引用 pin-paragraphs.js（其中调用 t('ocr.paragraph.*')），就必须同时加载 shared/locales/ocr-paragraphs.js；顺序要求：zh-CN/en-US/zh-TW → capture.js → pin.js → ocr-paragraphs.js → shared/i18n.js → … → pin-paragraphs.js → pin.js。

### 5.2 pin/pin.js（必须；三处）

(a) 在 startPinRenderer() 内、activeSurface 已声明之后（例如 let toastTimer = 0 之后）加：

      // Feature 1: paragraph translation overlay/panel. A dedicated sibling host
      // keeps the legacy per-line OCR overlay untouched; the panel is appended to
      // document.body by the module (fixed, upright even when #rotor is rotated).
      const paragraphHost = document.createElement('div')
      paragraphHost.className = 'pin-paragraph-host'
      ocrOverlay.after(paragraphHost)
      const paragraphView = window.PinParagraphs ? window.PinParagraphs.create({
        host: paragraphHost,
        getImageSize: () => ({ width: activeSurface.offsetWidth, height: activeSurface.offsetHeight }),
        api: {
          copyText: (text) => navigator.clipboard.writeText(text),
          retry: (payload) => window.pinAPI.translateRetry(payload)
        },
        t
      }) : null

(b) 替换 setRecognition 为（新增段落分支，其余保持）：

      function setRecognition(next) {
        recognition = next
        recognizedText.hidden = true
        showSource = false
        if (paragraphView && next && next.result && Array.isArray(next.result.paragraphs) &&
            next.result.paragraphs.length && paragraphView.setRecognition(next)) {
          // The paragraph overlay owns the translate result: clear the legacy line
          // layer and its status/tools chrome.
          ocrOverlay.replaceChildren()
          recognitionStatus.hidden = true
          recognitionTools.hidden = true
          return
        }
        renderRecognition()
      }

(c) renderRecognition 开头（legacy 分支之前）加，使 resize / 语言广播 / 旋转都只重排段落层：

      function renderRecognition() {
        if (recognitionFrame) cancelAnimationFrame(recognitionFrame)
        recognitionFrame = 0
        if (paragraphView && paragraphView.isActive()) {
          paragraphView.relabel()
          return
        }
        ...原 legacy 代码不变...
      }

(d) pagehide 清理里（releasePendingImage() 附近）加一行：

      if (paragraphView) paragraphView.destroy()

Esc 顺序无需改 pin.js：pin-paragraphs.js 在 document 捕获阶段消费“编辑中 → Esc”“面板打开 → Esc”两级（preventDefault + stopPropagation）；两级都不在时把 Esc 留给 pin.js 现有的“关闭贴图”逻辑。语言切换已有 renderRecognition() 调用，经 (c) 转为 relabel()。

### 5.3 preload-pin.js（必须，pin 窗口 retry 用）

在 contextBridge.exposeInMainWorld('pinAPI', { ... }) 中加：

      // Feature 1: retry ONLY the failed paragraphs. The payload is paragraph ids
      // plus their source text; the main process re-validates the envelope and owns
      // provider/language/paths.
      translateRetry: (payload) => {
        if (!payload || typeof payload !== 'object') return Promise.resolve(null)
        const items = Array.isArray(payload.items)
          ? payload.items.slice(0, 500).map((item) => ({
              id: typeof item?.id === 'string' ? item.id.slice(0, 96) : '',
              text: typeof item?.text === 'string' ? item.text.slice(0, 1200) : ''
            })).filter((item) => item.id && item.text)
          : []
        if (!items.length) return Promise.resolve(null)
        const requestId = typeof payload.requestId === 'string' ? payload.requestId.slice(0, 96) : ''
        return ipcRenderer.invoke('pin:translate-retry', { requestId, items })
      },

### 5.4 main/services/ipc-security.js（必须，否则启动时 secureIpcMain.handle 直接抛“no sender policy”）

1. role capture 的 handles 里加（capture:convert-image 之后）：

       'capture:translate-retry',

2. role pin 的 handles 由 ['pin:export-pdf'] 改为：

       handles: ['pin:export-pdf', 'pin:translate-retry'],

说明：通道实际注册在 main/ipc/ocr-ipc.js 的 registerOcrIpc（接收 secureIpcMain），因此不需要再在 main/domains/pin/index.js 里注册，也不需要改 main/ipc/index.js 或 main.js；但 ipc-security 的 policy 与注册必须同批落地（secureIpcMain.assertComplete 会检查“policy 都有注册、注册都有 policy”）。test/ipc-security.test.js 由 IPC_SURFACES 自动推导，加完 policy 即通过。

### 5.5 test/ipc-module-contracts.test.js（必须同步；该文件 Lead 独占）

“OCR IPC module owns status, recognition, and translation channels”用例当前固定 old 列表，会红。改为：

      registerOcrIpc({
        ipcMain,
        controller: createController(['ocrStatus', 'ocr', 'translate', 'convertImage', 'translateRetry'])
      })

      assert.deepEqual([...ipcMain.handlers.keys()], [
        'ocr:status',
        'capture:ocr',
        'capture:translate',
        'capture:convert-image',
        'capture:translate-retry',
        'pin:translate-retry'
      ])
      ...
      assert.equal(ipcMain.handlers.get('capture:translate-retry')().method, 'translateRetry')
      assert.equal(ipcMain.handlers.get('pin:translate-retry')().method, 'translateRetry')

### 5.6 main/domains/pin/index.js 与 main.js

无需改动：runPinRecognition 已把 outcome 原样 publish 到 'pin:recognition'，新字段（result.paragraphs/translationStatus/requestId）自动到达渲染层；main.js 的 createOcrIpcController 依赖未变（段落服务在 ocr-ipc 内部按需构建）。

### 5.7 capture 侧（无改动，降级说明）

capture.js/capture.html 不需要改：capture:translate 仍返回旧形状，translationResult.textBlocks 仍可直接交给 shared/ocr-text-overlay.js 的行级渲染（成功段首行用段落并集框显示整段译文并自动缩字，失败段逐行显示原文）。这属于规格允许的降级（“旧渲染路径降级使用”）；若后续要在 capture 窗口也显示段落浮层，可在 capture 侧复用 window.PinParagraphs.create({ host: capture 的 #ocrOverlay 容器, getImageSize: 屏幕显示尺寸, api: { copyText }, t })，不传 retry 时重试按钮自动不可用。

### 5.8 其余无需接线

main/ipc/index.js、共享 locale 三语大表、preload 其他窗口、capture/capture.js 均无需改动。

## 6. 假设、风险与未验项

1. 真实模型语义未验：本环境不联网，需求 §1 验收第 4 条（20 张人工标注截图、配对 F1 ≥0.90、真实模型请求条目与语义）无法在此验证；已用固定 OCR 合成数据回放可确定性部分。
2. 真实 Electron 渲染未验：未启动 Electron。面板停靠/旋转 90°/混合 DPI/指针事件/剪贴板/Ctrl+Enter 的运行时表现未实测；渲染层以纯函数单测 + 源码/CSS 契约覆盖，纯函数覆盖布局规划、复制内容、重试合并、Esc 层级。
3. 进度文案差异：首轮翻译是单次往返，没有逐段进度；pin 现有“正在翻译…”状态照旧显示，formatProgress 用于重试进度（规格中“完成段数/总段数”只按已知总数展示）。
4. 失败隔离粒度：aiClient.translateOcrTextSegments 默认每 4 段一批；一次模型请求超时会让该批（≤4 段）一起失败，其余批不受影响。这与“一段失败不影响整图”一致，但不是严格的“单段”粒度（真实模型是批请求）。
5. 竖排策略保守：竖排按“列右→左、列内上→下”处理，每列可合并列内分块，但不做跨列合段（规格允许“歧义宁断不连”）。跨栏标题被识别为 spanning 行后单独成段并归入最左（横排）/最右（竖排）列参与阅读顺序。
6. 新通道强耦合：5.4 与 5.5 必须与本次代码同批应用，否则应用启动时 secureIpcMain 会因缺少 policy/注册而抛错；test/ipc-security.test.js 也会红。
7. i18n 预算：本次新增的 pin/、main/ 代码没有新增被扫描的 CJK 字面量（main/ipc/ocr-ipc.js 新增中文全在 throw 行，按 D6 计入 out-of-scope）；check-i18n 当前 TOTAL=605，距 --max 606 仅 1 行余量，后续改动需保持 0 增量。
8. 预算参数未实测：maxSegmentChars=1200 是假设值（plan A5），模型单条真实预算未知；超限只在句界拆，单句超预算整句发送并标记 overBudget。
9. 旧字段语义变化：translationResult.textBlocks 中成功段的非首行 text 为空串（行渲染器跳过）、首行 box_points 换成段落并集框；若 Lead 发现 capture 侧导出/纯文本依赖逐行 text，可用 result.paragraphs[].translation 或 translation 总串替代。旧字段 text/translation/ocrResult 未变。
10. 手改译文持久化：模块内保留 autoTranslation（重译前可恢复）并在 retry 中拒绝覆盖 edited；但“关闭贴图后再打开仍保留手改”需要 Lead 后续接 workspace snapshot（本功能未写入持久层，规格只要求重新翻译该段前保留可恢复版本）。
