'use strict'

// Domain locale table: main-process, user-visible copy (S13 / P0-1-T6).
//
// Layout decision (2026-10-11, Lead; plan §10.3): one file per domain, each file
// registering all three languages for that domain, so wave-9 streams never share
// a write target. This file owns `main.*` alone.
//
// Scope (plan §10.4-T6 + decision D6 / §10.5-2):
//   * tray menu labels
//   * update-service status/error copy that the settings window renders
//   * Everything sidecar status copy that the local-search window renders
//   * AI connection-error copy returned to the settings window
//   * the image-picker filter display name
// Deliberately NOT translated here:
//   * `throw new Error('中文…')` inside main/** — D6 defers those to a later
//     release (test/*.test.js asserts on ~430 lines of that text);
//   * log and diagnostic strings — plan §10.5-5 keeps those in English/verbatim.
//
// Checker contract (scripts/check-i18n.js): every file in shared/locales/ is
// loaded, every language must be registered here, and every key must match
// /^[a-z][a-z0-9]*(\.[a-z][a-z0-9-]*)+$/ — camelCase segments must use a hyphen
// instead, hence `main.tray.screenshot-full-screen` and `main.ai.api-key`.
//
// Loaded by main/services/i18n-bootstrap.js for the CommonJS main process and by
// `<script src="../shared/locales/main.js">` in a window that needs these keys.
;(function () {
  const tables = (globalThis.__LOCALES = globalThis.__LOCALES || {})
  const add = (language, entries) => Object.assign((tables[language] = tables[language] || {}), entries)

  add('zh-CN', {
    // --- tray menu (main/services/tray-menu.js) ---
    'main.tray.screenshot': '截图',
    'main.tray.screenshot-full-screen': '截取全屏',
    'main.tray.screenshot-focused-window': '截取焦点窗口',
    'main.tray.pin-image': '固定图片到屏幕',
    'main.tray.video-record': '视频录制',
    // R2 (docs/plans/2026-11-03-recording-r1-r3-contracts.md §4.1/§4.2): the recording workbench is
    // the regular entry; the live entries only exist while a capture is running.
    'main.tray.recording-workbench': '录屏工作台',
    'main.tray.recording-pause': '暂停录制',
    'main.tray.recording-resume': '继续录制',
    'main.tray.recording-finish': '完成录制',
    // A01: the tray tooltip mirrors a live capture (main.js createTrayIcon).
    'main.tray.tooltip-recording': '录制中',
    'main.tray.tooltip-recording-paused': '已暂停录制',
    'main.tray.local-search': '本地搜索',
    'main.tray.translation-proxy': '翻译代理（Index-Translate）',
    'main.tray.game-mode': '游戏模式',
    'main.tray.exit-all-click-through': '取消全部穿透',
    'main.tray.show-selection-chat': '显示划词对话',
    // Feature A (plan §4.1): the newest exported file, when one is still live.
    'main.tray.recent-export': '最近导出：{fileName}',
    // A06 (docs/reviews/2026-11-24-windows-product-architecture-review.md): the tray's
    // second level, plus the disabled-clipboard signpost. The tooltip key is the copy
    // main.js still hard-codes; the tray table owns it so the follow-up is a pure t() swap.
    'main.tray.more-screenshot-modes': '更多截图方式',
    'main.tray.screenshot-long': '长截图',
    'main.tray.screenshot-delay': '延迟截图',
    'main.tray.tools': '工具',
    'main.tray.clipboard-disabled': '剪贴板历史（在设置中启用）',
    'main.tray.open-clipboard-settings': '打开剪贴板设置',
    'main.tray.tooltip-game-mode': 'Highlighter（游戏模式）',
    'main.tray.capture-history': '截图历史',
    'main.tray.show-main-window': '显示主界面',
    'main.tray.hide-main-window-on-capture': '截图时隐藏主界面',
    'main.tray.quit': '退出',
    // A07: the per-display pin finder. The group label is built by
    // main/services/pin-geometry.js displayLabel(), the rest by main/services/tray-menu.js.
    'main.tray.pinned-displays': '贴图（{count}）',
    'main.tray.recoverable-pins': '待恢复贴图（{count}）',
    'main.tray.recoverable-pin': '贴图 #{index}（窗口异常退出）',
    'main.tray.recoverable-pin-exhausted': '贴图 #{index}（已多次恢复失败）',
    'main.tray.recoverable-pin-restore': '恢复贴图',
    'main.tray.recoverable-pin-save': '另存为…',
    'main.tray.recoverable-pin-discard': '丢弃',
    'main.tray.pin-display-label': '显示器 {index} · {width}×{height} · {scale}% · {role} · ({x}, {y})',
    'main.tray.pin-display-primary': '主屏',
    'main.tray.pin-display-secondary': '副屏',
    'main.tray.pin-item': '贴图 {index} · {width}×{height}',
    'main.tray.pin-item-click-through': '贴图 {index} · {width}×{height} · 已穿透',
    'main.tray.pin-focus': '定位',
    'main.tray.pin-always-on-top-off': '取消置顶',
    'main.tray.pin-always-on-top-on': '恢复置顶',
    'main.tray.pin-exit-click-through': '退出穿透',

    // --- shortcut rebinding (main.js prepareShortcutPatch, A03) ---
    'main.shortcut.rebind-failed': '{accelerator} 不可用（{reason}），原键 {previous} 仍然有效',
    'main.shortcut.rebind-failed-empty': '{accelerator} 不可用（{reason}），快捷键未更改',
    'main.shortcut.unavailable': '已被系统或其他应用占用',
    'main.shortcut.invalid': '格式无效',

    // --- translation proxy bridge (main/services/translation-proxy-service.js) ---
    'main.proxy.toggle-failed': '翻译代理启动或停止失败',
    'main.proxy.tooltip-running': '翻译代理运行中',
    'main.proxy.unavailable': '翻译代理当前不可用',
    'main.proxy.port-in-use': '该端口已被其它程序占用，请改用其它端口并同步修改沉浸式翻译的接口地址',
    'main.proxy.listen-failed': '无法在本机监听该端口，请检查端口与监听地址后重试',
    'main.proxy.upstream-invalid': '上游 API 地址无效，请在设置中填写以 http:// 或 https:// 开头的完整地址',

    // --- update service (main/services/update-service.js) ---
    'main.update.signature-invalid.message': '更新包签名或完整性校验失败。',
    'main.update.signature-invalid.action': '请从项目发布页下载安装包，并确认发布者为 Highlighter。',
    'main.update.disk-full.message': '磁盘空间不足，无法保存更新包。',
    'main.update.disk-full.action': '请释放系统盘空间后重试。',
    'main.update.metadata-invalid.message': '更新服务返回了无效的版本信息。',
    'main.update.metadata-invalid.action': '当前版本不会被修改，请稍后重试或从项目发布页确认版本状态。',
    'main.update.network.message': '无法连接更新服务。',
    'main.update.network.action': '请检查网络连接后重试，或从项目发布页手动下载。',
    'main.update.timeout.message': '检查或下载更新超时。',
    'main.update.download-failed.message': '更新包下载失败。',
    'main.update.download-failed.action': '请重新下载；若问题持续，请从项目发布页手动下载。',
    'main.update.failed.message': '更新操作失败。',
    'main.update.failed.action': '请稍后重试；若问题持续，请从项目发布页手动下载。',
    'main.update.unsupported.message': '当前运行方式不支持应用内更新。',
    'main.update.unsupported.action': '请安装正式安装版，或从项目发布页手动下载。',
    'main.update.cancelled': '下载已取消。',
    'main.update.install-blocked': '当前有任务正在运行，请结束后重试。',

    // --- Everything sidecar status (main/services/everything-service.js) ---
    'main.everything.ready': 'Everything 已就绪',
    'main.everything.index-pending': 'Everything 正在运行，索引尚未就绪',
    'main.everything.checking': '正在检测 Everything...',
    'main.everything.rechecking': '正在重新检测 Everything...',
    'main.everything.unavailable': 'Everything 组件不可用',
    'main.everything.ipc-mismatch': '检测到 Everything，但无法与之通信（可能正在加载索引或权限不一致），请尝试以相同权限运行 Highlighter 与 Everything',
    'main.everything.waiting': '检测到 Everything 正在运行，正在等待索引服务就绪...',
    'main.everything.starting': '未检测到 Everything，正在启动内置 Everything...',
    'main.everything.not-installed': '未检测到 Everything，请安装并启动 Everything 后重试',
    'main.everything.timeout-index': 'Everything 初始化超时，索引尚未就绪',
    'main.everything.timeout-start': 'Everything 初始化超时，请确认 Everything 可正常启动（NTFS 索引需要管理员权限或 Everything 服务）',

    // --- AI connection errors (main/services/ai/client.js) ---
    'main.ai.model-missing': '连接失败：模型不存在或不可用（HTTP {status}），请检查模型目录',
    'main.ai.unauthorized': '连接失败：API 密钥无效或没有访问权限（HTTP {status}）',
    'main.ai.endpoint-missing': '连接失败：接口地址不存在（HTTP 404/405）。请检查 API 地址是否以 /v1 结尾，以及 API 协议是否与供应商兼容',
    'main.ai.bad-request': '连接失败：请求被供应商拒绝（HTTP 400）',
    'main.ai.http-status': '连接失败：供应商返回 HTTP {status}',
    'main.ai.network': '连接失败：{detail}',
    'main.ai.fallback': '网络请求失败，请检查 API 地址',
    // --- image -> document conversion (main/services/ai-document.js) ---
    'main.ai-document.settings-unavailable': '设置尚未就绪',
    'main.ai-document.no-vision-model': '没有可用的图像理解模型：请先在「模型」设置中为对话模型勾选“支持图像”',
    'main.ai-document.empty-image': '没有可转换的图片数据',
    'main.ai-document.empty-result': '模型没有返回可保存的内容',
    'main.ai-document.save-title': '保存转换结果',
    'main.ai-document.converted': '已保存到 {path}',
    'main.ai-document.failed': '图像转换失败：{detail}',
    'main.ai-document.markdown': '图片转 Markdown',
    'main.ai-document.html': '图片转 HTML',

    // --- dialogs (main/services/function-router.js) ---
    'main.dialog.image-filter': '图片',

    // --- diagnostics export dialog (main/ipc/diagnostics-ipc.js) ---
    'main.diagnostics.export-title': '导出 Highlighter 诊断包',
    'main.diagnostics.export-filter': 'ZIP 诊断包'
  })

  add('en-US', {
    // --- tray menu ---
    'main.tray.screenshot': 'Screenshot',
    'main.tray.screenshot-full-screen': 'Capture Full Screen',
    'main.tray.screenshot-focused-window': 'Capture Focused Window',
    'main.tray.pin-image': 'Pin Image to Screen',
    'main.tray.video-record': 'Record Video',
    'main.tray.recording-workbench': 'Recording Workbench',
    'main.tray.recording-pause': 'Pause Recording',
    'main.tray.recording-resume': 'Resume Recording',
    'main.tray.recording-finish': 'Finish Recording',
    'main.tray.tooltip-recording': 'Recording',
    'main.tray.tooltip-recording-paused': 'Recording paused',
    'main.tray.local-search': 'Local Search',
    'main.tray.translation-proxy': 'Translation Proxy (Index-Translate)',
    'main.tray.game-mode': 'Game Mode',
    'main.tray.exit-all-click-through': 'Exit All Click-Through',
    'main.tray.show-selection-chat': 'Show Selection Chat',
    'main.tray.recent-export': 'Recent export: {fileName}',
    // A06: the tray's second level, plus the disabled-clipboard signpost.
    'main.tray.more-screenshot-modes': 'More Capture Modes',
    'main.tray.screenshot-long': 'Scrolling Capture',
    'main.tray.screenshot-delay': 'Delayed Capture',
    'main.tray.tools': 'Tools',
    'main.tray.clipboard-disabled': 'Clipboard History (enable in Settings)',
    'main.tray.open-clipboard-settings': 'Open Clipboard Settings',
    'main.tray.tooltip-game-mode': 'Highlighter (Game Mode)',
    'main.tray.capture-history': 'Capture History',
    'main.tray.show-main-window': 'Show Main Window',
    'main.tray.hide-main-window-on-capture': 'Hide main window while capturing',
    'main.tray.quit': 'Quit',
    // A07: the per-display pin finder (see the zh-CN table for the split of ownership).
    'main.tray.pinned-displays': 'Pinned Images ({count})',
    'main.tray.recoverable-pins': 'Pins to recover ({count})',
    'main.tray.recoverable-pin': 'Pin #{index} (its window exited abnormally)',
    'main.tray.recoverable-pin-exhausted': 'Pin #{index} (recovery failed repeatedly)',
    'main.tray.recoverable-pin-restore': 'Restore pin',
    'main.tray.recoverable-pin-save': 'Save as…',
    'main.tray.recoverable-pin-discard': 'Discard',
    'main.tray.pin-display-label': 'Display {index} · {width}×{height} · {scale}% · {role} · ({x}, {y})',
    'main.tray.pin-display-primary': 'primary',
    'main.tray.pin-display-secondary': 'secondary',
    'main.tray.pin-item': 'Pin {index} · {width}×{height}',
    'main.tray.pin-item-click-through': 'Pin {index} · {width}×{height} · click-through',
    'main.tray.pin-focus': 'Locate',
    'main.tray.pin-always-on-top-off': 'Stop Always on Top',
    'main.tray.pin-always-on-top-on': 'Always on Top Again',
    'main.tray.pin-exit-click-through': 'Exit Click-Through',

    // --- shortcut rebinding (main.js prepareShortcutPatch, A03) ---
    'main.shortcut.rebind-failed': '{accelerator} is unavailable ({reason}); {previous} is still active',
    'main.shortcut.rebind-failed-empty': '{accelerator} is unavailable ({reason}); the shortcut was not changed',
    'main.shortcut.unavailable': 'taken by the system or another application',
    'main.shortcut.invalid': 'invalid format',

    // --- translation proxy bridge ---
    'main.proxy.toggle-failed': 'The translation proxy could not be started or stopped',
    'main.proxy.tooltip-running': 'Translation proxy running',
    'main.proxy.unavailable': 'The translation proxy is currently unavailable',
    'main.proxy.port-in-use': 'The port is already used by another program. Pick another port and update the Immersive Translate endpoint to match',
    'main.proxy.listen-failed': 'The bridge could not listen on that address. Check the port and listen address, then try again',
    'main.proxy.upstream-invalid': 'The upstream API address is invalid. Enter a complete http:// or https:// URL in Settings',

    // --- update service ---
    'main.update.signature-invalid.message': 'The update package failed its signature or integrity check.',
    'main.update.signature-invalid.action': 'Download the installer from the project releases page and confirm the publisher is Highlighter.',
    'main.update.disk-full.message': 'Not enough disk space to save the update package.',
    'main.update.disk-full.action': 'Free up space on the system drive and try again.',
    'main.update.metadata-invalid.message': 'The update service returned invalid version information.',
    'main.update.metadata-invalid.action': 'Your current version is untouched. Try again later, or confirm the release status on the project releases page.',
    'main.update.network.message': 'Cannot reach the update service.',
    'main.update.network.action': 'Check your network connection and try again, or download manually from the project releases page.',
    'main.update.timeout.message': 'Checking for or downloading the update timed out.',
    'main.update.download-failed.message': 'The update package failed to download.',
    'main.update.download-failed.action': 'Try downloading again; if the problem persists, download manually from the project releases page.',
    'main.update.failed.message': 'The update operation failed.',
    'main.update.failed.action': 'Try again later; if the problem persists, download manually from the project releases page.',
    'main.update.unsupported.message': 'This way of running the app does not support in-app updates.',
    'main.update.unsupported.action': 'Install the regular installer version, or download manually from the project releases page.',
    'main.update.cancelled': 'Download cancelled.',
    'main.update.install-blocked': 'A task is currently running. Try again once it finishes.',

    // --- Everything sidecar status ---
    'main.everything.ready': 'Everything is ready',
    'main.everything.index-pending': 'Everything is running but its index is not ready yet',
    'main.everything.checking': 'Checking Everything...',
    'main.everything.rechecking': 'Re-checking Everything...',
    'main.everything.unavailable': 'The Everything component is unavailable',
    'main.everything.ipc-mismatch': 'Everything was detected but cannot be reached (its index may still be loading, or the privilege level differs). Try running Highlighter and Everything with the same privilege level',
    'main.everything.waiting': 'Everything is running; waiting for its index service to become ready...',
    'main.everything.starting': 'Everything was not detected; starting the bundled Everything...',
    'main.everything.not-installed': 'Everything was not detected. Install and start Everything, then try again',
    'main.everything.timeout-index': 'Everything initialization timed out; the index is not ready yet',
    'main.everything.timeout-start': 'Everything initialization timed out. Make sure Everything can start normally (NTFS indexing needs administrator rights or the Everything service)',

    // --- AI connection errors ---
    'main.ai.model-missing': 'Connection failed: the model is missing or unavailable (HTTP {status}). Check the model catalog',
    'main.ai.unauthorized': 'Connection failed: the API key is invalid or lacks access (HTTP {status})',
    'main.ai.endpoint-missing': 'Connection failed: the endpoint does not exist (HTTP 404/405). Check that the API address ends with /v1 and that the API protocol matches the provider',
    'main.ai.bad-request': 'Connection failed: the provider rejected the request (HTTP 400)',
    'main.ai.http-status': 'Connection failed: the provider returned HTTP {status}',
    'main.ai.network': 'Connection failed: {detail}',
    'main.ai.fallback': 'the network request failed. Check the API address',
    // --- image -> document conversion (main/services/ai-document.js) ---
    'main.ai-document.settings-unavailable': 'Settings are not ready yet',
    'main.ai-document.no-vision-model': 'No vision-capable model: enable “Supports images” for your chat model in the Model settings first',
    'main.ai-document.empty-image': 'There is no image data to convert',
    'main.ai-document.empty-result': 'The model returned nothing to save',
    'main.ai-document.save-title': 'Save the converted document',
    'main.ai-document.converted': 'Saved to {path}',
    'main.ai-document.failed': 'Image conversion failed: {detail}',
    'main.ai-document.markdown': 'Image to Markdown',
    'main.ai-document.html': 'Image to HTML',

    // --- dialogs ---
    'main.dialog.image-filter': 'Images',

    // --- diagnostics export dialog (main/ipc/diagnostics-ipc.js) ---
    'main.diagnostics.export-title': 'Export a Highlighter diagnostics bundle',
    'main.diagnostics.export-filter': 'ZIP diagnostics bundle'
  })

  add('zh-TW', {
    // --- tray menu ---
    'main.tray.screenshot': '截圖',
    'main.tray.screenshot-full-screen': '截取全螢幕',
    'main.tray.screenshot-focused-window': '截取焦點視窗',
    'main.tray.pin-image': '將圖片釘選到螢幕',
    'main.tray.video-record': '螢幕錄影',
    'main.tray.recording-workbench': '螢幕錄影工作台',
    'main.tray.recording-pause': '暫停錄影',
    'main.tray.recording-resume': '繼續錄影',
    'main.tray.recording-finish': '完成錄影',
    'main.tray.tooltip-recording': '錄影中',
    'main.tray.tooltip-recording-paused': '錄影已暫停',
    'main.tray.local-search': '本機搜尋',
    'main.tray.translation-proxy': '翻譯代理（Index-Translate）',
    'main.tray.game-mode': '遊戲模式',
    'main.tray.exit-all-click-through': '取消全部穿透',
    'main.tray.show-selection-chat': '顯示劃詞對話',
    'main.tray.recent-export': '最近匯出：{fileName}',
    // A06: the tray's second level, plus the disabled-clipboard signpost.
    'main.tray.more-screenshot-modes': '更多截圖方式',
    'main.tray.screenshot-long': '長截圖',
    'main.tray.screenshot-delay': '延遲截圖',
    'main.tray.tools': '工具',
    'main.tray.clipboard-disabled': '剪貼簿歷史（在設定中啟用）',
    'main.tray.open-clipboard-settings': '開啟剪貼簿設定',
    'main.tray.tooltip-game-mode': 'Highlighter（遊戲模式）',
    'main.tray.capture-history': '截圖歷史',
    'main.tray.show-main-window': '顯示主介面',
    'main.tray.hide-main-window-on-capture': '截圖時隱藏主介面',
    'main.tray.quit': '結束',
    // A07: the per-display pin finder (see the zh-CN table for the split of ownership).
    'main.tray.pinned-displays': '貼圖（{count}）',
    'main.tray.recoverable-pins': '待恢復貼圖（{count}）',
    'main.tray.recoverable-pin': '貼圖 #{index}（視窗異常結束）',
    'main.tray.recoverable-pin-exhausted': '貼圖 #{index}（已多次恢復失敗）',
    'main.tray.recoverable-pin-restore': '恢復貼圖',
    'main.tray.recoverable-pin-save': '另存為…',
    'main.tray.recoverable-pin-discard': '丟棄',
    'main.tray.pin-display-label': '顯示器 {index} · {width}×{height} · {scale}% · {role} · ({x}, {y})',
    'main.tray.pin-display-primary': '主螢幕',
    'main.tray.pin-display-secondary': '副螢幕',
    'main.tray.pin-item': '貼圖 {index} · {width}×{height}',
    'main.tray.pin-item-click-through': '貼圖 {index} · {width}×{height} · 已穿透',
    'main.tray.pin-focus': '定位',
    'main.tray.pin-always-on-top-off': '取消置頂',
    'main.tray.pin-always-on-top-on': '恢復置頂',
    'main.tray.pin-exit-click-through': '退出穿透',

    // --- shortcut rebinding (main.js prepareShortcutPatch, A03) ---
    'main.shortcut.rebind-failed': '{accelerator} 無法使用（{reason}），原鍵 {previous} 仍然有效',
    'main.shortcut.rebind-failed-empty': '{accelerator} 無法使用（{reason}），快速鍵未變更',
    'main.shortcut.unavailable': '已被系統或其他應用程式占用',
    'main.shortcut.invalid': '格式無效',

    // --- translation proxy bridge ---
    'main.proxy.toggle-failed': '翻譯代理啟動或停止失敗',
    'main.proxy.tooltip-running': '翻譯代理執行中',
    'main.proxy.unavailable': '翻譯代理目前無法使用',
    'main.proxy.port-in-use': '該連接埠已被其他程式占用，請改用其他連接埠並同步修改沉浸式翻譯的介面位址',
    'main.proxy.listen-failed': '無法在本機監聽該連接埠，請檢查連接埠與監聽位址後重試',
    'main.proxy.upstream-invalid': '上游 API 位址無效，請在設定中填寫以 http:// 或 https:// 開頭的完整位址',

    // --- update service ---
    'main.update.signature-invalid.message': '更新套件簽章或完整性驗證失敗。',
    'main.update.signature-invalid.action': '請從專案發佈頁下載安裝檔，並確認發佈者為 Highlighter。',
    'main.update.disk-full.message': '磁碟空間不足，無法儲存更新套件。',
    'main.update.disk-full.action': '請釋放系統碟空間後重試。',
    'main.update.metadata-invalid.message': '更新服務傳回了無效的版本資訊。',
    'main.update.metadata-invalid.action': '目前版本不會被修改，請稍後重試或從專案發佈頁確認版本狀態。',
    'main.update.network.message': '無法連線更新服務。',
    'main.update.network.action': '請檢查網路連線後重試，或從專案發佈頁手動下載。',
    'main.update.timeout.message': '檢查或下載更新逾時。',
    'main.update.download-failed.message': '更新套件下載失敗。',
    'main.update.download-failed.action': '請重新下載；若問題持續，請從專案發佈頁手動下載。',
    'main.update.failed.message': '更新操作失敗。',
    'main.update.failed.action': '請稍後重試；若問題持續，請從專案發佈頁手動下載。',
    'main.update.unsupported.message': '目前執行方式不支援應用程式內更新。',
    'main.update.unsupported.action': '請安裝正式安裝版，或從專案發佈頁手動下載。',
    'main.update.cancelled': '下載已取消。',
    'main.update.install-blocked': '目前有工作正在執行，請結束後重試。',

    // --- Everything sidecar status ---
    'main.everything.ready': 'Everything 已就緒',
    'main.everything.index-pending': 'Everything 正在執行，索引尚未就緒',
    'main.everything.checking': '正在偵測 Everything...',
    'main.everything.rechecking': '正在重新偵測 Everything...',
    'main.everything.unavailable': 'Everything 元件無法使用',
    'main.everything.ipc-mismatch': '偵測到 Everything，但無法與之通訊（可能正在載入索引或權限不一致），請嘗試以相同權限執行 Highlighter 與 Everything',
    'main.everything.waiting': '偵測到 Everything 正在執行，正在等待索引服務就緒...',
    'main.everything.starting': '未偵測到 Everything，正在啟動內建 Everything...',
    'main.everything.not-installed': '未偵測到 Everything，請安裝並啟動 Everything 後重試',
    'main.everything.timeout-index': 'Everything 初始化逾時，索引尚未就緒',
    'main.everything.timeout-start': 'Everything 初始化逾時，請確認 Everything 可正常啟動（NTFS 索引需要管理員權限或 Everything 服務）',

    // --- AI connection errors ---
    'main.ai.model-missing': '連線失敗：模型不存在或無法使用（HTTP {status}），請檢查模型目錄',
    'main.ai.unauthorized': '連線失敗：API 金鑰無效或沒有存取權限（HTTP {status}）',
    'main.ai.endpoint-missing': '連線失敗：介面位址不存在（HTTP 404/405）。請檢查 API 位址是否以 /v1 結尾，以及 API 協定是否與供應商相容',
    'main.ai.bad-request': '連線失敗：請求被供應商拒絕（HTTP 400）',
    'main.ai.http-status': '連線失敗：供應商傳回 HTTP {status}',
    'main.ai.network': '連線失敗：{detail}',
    'main.ai.fallback': '網路請求失敗，請檢查 API 位址',
    // --- image -> document conversion (main/services/ai-document.js) ---
    'main.ai-document.settings-unavailable': '設定尚未就緒',
    'main.ai-document.no-vision-model': '沒有可用的圖像理解模型：請先在「模型」設定中為對話模型勾選「支援圖像」',
    'main.ai-document.empty-image': '沒有可轉換的圖片資料',
    'main.ai-document.empty-result': '模型沒有傳回可儲存的內容',
    'main.ai-document.save-title': '儲存轉換結果',
    'main.ai-document.converted': '已儲存到 {path}',
    'main.ai-document.failed': '圖像轉換失敗：{detail}',
    'main.ai-document.markdown': '圖片轉 Markdown',
    'main.ai-document.html': '圖片轉 HTML',

    // --- dialogs ---
    'main.dialog.image-filter': '圖片',

    // --- diagnostics export dialog (main/ipc/diagnostics-ipc.js) ---
    'main.diagnostics.export-title': '匯出 Highlighter 診斷包',
    'main.diagnostics.export-filter': 'ZIP 診斷包'
  })
})()
