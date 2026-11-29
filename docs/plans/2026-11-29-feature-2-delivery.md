# 功能 2 交付记录：实时贴图（需求文档 §2）

> 需求：`docs/plans/2026-11-29-screenshot-and-pin-feature-spec.md` §2
> 计划与契约：`docs/plans/2026-11-29-screenshot-and-pin-feature-implementation-plan.md`
> 日期：2026-11-29（Asia/Hong_Kong）；真机反馈后更新：**入口已开放**，采用渲染层 MediaStream 方案。

## 1. 现行实现

实时贴图跟随一个外部源窗口的选定区域：截图工具栏点“实时贴图”即创建贴图并开始收帧；贴图状态条显示
“实时 · 5 fps 上限 / 已暂停 / 源窗口已最小化 / 来源不可用 / 源窗口已关闭”，悬停/聚焦展开
“暂停／继续、转为静态、关闭”。转为静态会把最后一帧写回贴图图像存储，之后复制/保存/导出当前视图都使用该帧。

| 需求条目 | 落地 |
|---|---|
| 绑定源窗口客户区矩形，窗口移动仍跟随 | 采集时 native focused-window helper `--geometry` 记录前台窗口 + DWM 扩展框；`shared/live-pin.js relativeContentRegion` 做选区→内容像素映射；WGC 窗口流与窗口位置无关 |
| 5 fps 上限 / 1 fps 省电档 | 渲染层节拍 200 ms / 1000 ms；rVFC + 兜底 interval；静止帧不重绘 |
| 被其他窗口遮挡仍跟随、不回显贴图自身 | WGC 窗口级捕获（getDisplayMedia + session display-media handler） |
| 暂停冻结、隐藏/最小化挂起 | 状态条暂停；贴图 hide/show 发 pause/resume；主进程 1 Hz 轮询源窗口，最小化→对应状态 |
| 源关闭保留最后帧并标记“已关闭” | MediaStreamTrack ended → “源窗口已关闭”，画布保留最后帧；轮询确认来源消失 |
| 同名窗口不自动接管 | 来源以 HWND 记录，关闭后不重绑；重新截图才绑定新窗口 |
| 最多两张、输出 ≤1920×1080 | 主进程 `livePins.size` 上限 2；渲染层输出 canvas 预算 1920×1080 |
| 复制/保存导出最后有效画面 | “转为静态”把 canvas PNG 写回 pin 图像存储并 pin:update |
| 入口 | 截图工具栏独立“实时贴图”按钮；有来源信息的贴图右键“实时贴图” |

## 2. 帧路径

```
capture 窗口 --(native helper --geometry)--> meta.sourceWindow {hwnd, frame bounds, content size, scale}
   -> pin 域 livePinFromCapture：先创建显示选区截图的 pin 窗口
   -> pin:render-ready：startLivePin；desktopCapturer 找 window:<hwnd>:<n>；
      session.setDisplayMediaRequestHandler 只把排队源交给 pin.html
   -> pin renderer：getDisplayMedia -> video -> rVFC/interval 节流 -> drawImage(crop) -> canvas#pinLiveSurface
   -> 主进程 1 Hz 轮询源窗口 -> 最小化/关闭状态推送
   -> 转为静态：canvas.toBlob -> live-pin-control(freeze) -> main 写图像存储 -> pin:update
```

## 3. 文件

- `shared/live-pin.js`：状态/原因 key、HWND+代次身份、DIP→内容像素映射、输出预算、帧字节校验、命令白名单。
- `pin/pin-live.js|css`：getDisplayMedia、节流裁剪、状态条与暂停/继续/转静态/关闭、冻结帧回传。
- `shared/locales/live-pin.js`：`pin.live.*` 三语 key。
- `native/focused-window/Program.cs`：新增 `--geometry`（HWND + 窗口/扩展框/客户区物理像素，不截图）。
- `main/services/focused-window-capture.js`：classic/geometry 两种 header 解析 + `captureForegroundGeometry()`。
- `main/domains/capture/index.js`：区域截图记录外部前台窗口（排除 Highlighter 自身/非同屏），meta 携带 `sourceWindow`；`capture:start-live-pin`。
- `main/domains/pin/index.js`：live 会话表、display-media handler、来源解析、轮询、冻结写回、命令、右键入口、标注前先冻结。
- `preload-pin.js` / `preload-capture.js` / `main/ipc/capture-ipc.js` / `ipc-security.js`：live 通道与入参限界。
- `capture/capture.html|js`、`capture/icons/live-pin.svg`：截图工具栏独立按钮。
- `test/live-pin*.test.js`：共享映射/预算、渲染计划、主进程接线契约。

`main/services/live-pin-session.js` 保留为原生 WGC 适配的备选状态机与测试资产；当前方案不经过它。

## 4. 验证

```bash
node --test test/live-pin.test.js test/live-pin-ui.test.js test/live-pin-session.test.js
node --test test/pin-domain.test.js test/ipc-module-contracts.test.js test/ipc-security.test.js
npm run check
```

真机探针（.tmp-test，已 gitignore）：
- getDisplayMedia + handler 选窗成功；视频尺寸 = DWM 扩展框物理像素（实测 1016×806，content 813×620 @1.25 DPI）；
  源窗口关闭时 `track ended` 触发；
- 真实 pin.html + 真实源窗口：画布 300×200 有内容、状态“实时 · 5 fps 上限”；点“转为静态”回传 12.6 KB PNG、
  画布隐藏、状态 static。

## 5. 限制与待验

1. 来源窗口只在区域截图开始时识别；从 Highlighter 自身窗口发起的截图没有外部来源，入口提示无来源。
2. 最小化检测为 1 Hz、16×16 缩略图是否为空的经验判断；恢复后自动回到实时。
3. 源窗口 resize 时按 video/contentSize 比例缩放裁剪；跨屏混合 DPI 仍要求窗口与截图显示器相交。
4. §2 资源预算（CPU/Private Bytes/GPU/2 秒回收）与 50 次变更 p95 尚未在固定真机验收。