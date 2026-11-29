# 主窗口设置搜索（Ctrl+K）失效修复 · 交接与评审记录

> **问题来源**：2026-11-28 真机验证 —— 主窗口侧边栏已有“搜索设置…”入口，但 Ctrl+K 与输入关键词均无反应。
> **关联工单**：N06（[2026-11-26 全量代码评审与优化建议报告](../reviews/2026-11-26-code-review-and-optimization-report.md) §五.6；[交付证据登记表](../evidence/2026-11-26-review-optimization-evidence.md) N06 行）
> **修复提交**：`929c966`（`master`，与 `origin/master` 一致）
> **候选包**：`dist/Highlighter-Setup-5.1.1.exe`（5.1.1，本地产线未签名）
> **日期**：2026-11-29（Asia/Hong_Kong）
> **状态**：代码、自动化门禁、候选包与安装目录一致性已验证；**安装后的人工 Ctrl+K 点击未记入本记录**（见 §7.1）

---

## 1. 结论摘要

设置搜索从未完成初始化：`config/config.js` 启动时调用了两个**不存在的裸全局函数**，`typeof` 守卫把错误吞掉，事件监听器一个都没挂。本修复只证明初始化根因（UMD 生产者/消费者契约）；索引、匹配算法与 HTML/CSS 的交互层缺陷（锚点语义、异步重绘丢焦点、层叠遮挡、组合框键盘模型等）由 2026-11-29 交付复核另行复现，见[交付复核](../reviews/2026-11-29-settings-search-fix-delivery-review.md) P2-01…P3-02 与[修复记录](2026-11-29-settings-search-review-fix-record.md)。

修复改为通过搜索模块实际发布的 `window.settingsSearch` 命名空间调用，并用“按浏览器方式加载模块”的单测与真实 Electron E2E 同时钉住生产方/消费方契约。

| 指标 | 结果 |
|---|---|
| 提交 | `929c966`，3 文件，+76 / −8 |
| 生产代码改动 | [config/config.js](../../config/config.js) 2 处调用（[L230](../../config/config.js#L230)、[L249](../../config/config.js#L249)） |
| 新增回归 | N06 单测 +1（classic-script 全局契约）；真实 Electron E2E +1（Ctrl+K → 过滤 → 跳转） |
| 定向测试 | `node --test test/n06-config-search-backup.test.js`：**25/25**（2026-11-29 复跑） |
| 全量单测 | 2026-11-28 **3466/3466**；2026-11-29 复跑 **3465/3466**，唯一失败为尚未定位的时序敏感用例（§5.2、§7.5） |
| 静态门禁 | `npm run check` 全绿（语法 635 文件 / 架构 / i18n / 评审证据） |
| 候选包 | Setup **202,657,579 B**，SHA256 `2C534AF0…4D8DFD88`；`npm run verify:package` 全绿 |
| 安装一致性 | 安装目录 `app.asar` 与构建产物 `app.asar` SHA256 完全相同（`e9eb89f7…17b522896`） |

---

## 2. 问题、影响与复现

### 2.1 现象

- 在侧边栏“搜索设置…”输入关键词：无结果面板、无高亮、无任何提示。
- 在任意路由按 **Ctrl+K**：焦点不进入搜索框。
- 无渲染层报错、无主进程日志，表现为“静态装饰”。
- 真机验证对象为 2026-11-28 21:09 构建的 5.1.1 候选包（`master@9e6b864`）。

### 2.2 影响范围

- 仅设置窗口的全局搜索入口（[config/config.html](../../config/config.html) 侧边栏）。
- 索引（122 条、覆盖 15 个路由）与纯匹配函数 `searchSettings()` 正常，损坏的只是启动接线。
- 同一根因还导致**语言切换后搜索结果标签不重新解析**；本次一并修复。
- 不涉及设置数据、备份、凭据、IPC 或安全边界。

### 2.3 修复前实测（真实 Electron，未修复代码）

```json
{
  "activeElementAfterCtrlK": "BUTTON",
  "window.initSettingsSearch": "undefined",
  "window.settingsSearch.initSettingsSearch": "function",
  "resultsPanelHiddenAfterTyping": true,
  "renderedResultCount": 0,
  "unexpectedErrors": []
}
```

对当时安装的 5.1.1 候选包解包 `app.asar` 后，`config/config.js` 中同样是坏调用：

```js
if (typeof initSettingsSearch === 'function') initSettingsSearch()
```

---

## 3. 根因

### 3.1 生产方与消费方接口不一致

搜索模块 [config/routes/settings-search.js](../../config/routes/settings-search.js) 是 UMD 模块（`node:test` 需要 `require()` 它），浏览器分支只发布命名空间：

```js
if (typeof module === 'object' && module.exports) module.exports = api
else root.settingsSearch = api
```

`initSettingsSearch` / `refreshSettingsSearchLanguage` 是 factory 内部的函数，**没有**成为全局变量。而 shell [config/config.js](../../config/config.js) 修复前按裸全局调用：

```js
if (typeof initSettingsSearch === 'function') initSettingsSearch()
if (typeof refreshSettingsSearchLanguage === 'function') refreshSettingsSearchLanguage()
```

对未声明标识符使用 `typeof` 返回 `'undefined'` 且不抛错，于是两个守卫永远为 false：

1. `initSettingsSearch()` 从未执行 → `input` / `keydown` 监听器从未挂载；
2. `refreshSettingsSearchLanguage()` 从未执行 → 语言切换时索引不重译。

Ctrl+K 与输入都依赖 `initSettingsSearch()` 内部挂载的监听器，因此整体静默失效。

### 3.2 为什么自动化测试没拦住

- [test/n06-config-search-backup.test.js](../../test/n06-config-search-backup.test.js) 的 DOM 用例是 `require()` 模块后直接调用 `search.initSettingsSearch()`，绕过了窗口的真实加载路径；
- 针对 shell 的断言只是正则匹配源码中的坏调用（`typeof initSettingsSearch === 'function'`），等于把 bug 固定成了“预期”。

### 3.3 修复策略

```js
// 修复后
window.settingsSearch?.refreshSettingsSearchLanguage?.()
window.settingsSearch?.initSettingsSearch?.()
```

选择命名空间调用而不是给模块补 `window.initSettingsSearch` 裸全局别名，理由：

- 与设置窗口既有模块消费方式一致（`window.usageFormat`、`window.shortcutKeys`、`window.modelHelpers`）；
- 不额外污染全局作用域；
- 可选链保留原有“模块缺失时静默降级”的容错语义（但不再把“名字写错”伪装成“模块缺失”）。

---

## 4. 变更清单

提交：`929c966 fix(config): boot Ctrl+K settings search via the published namespace`（2026-11-28 22:54:56 +0800）

| 文件 | 变更 | 关键位置 |
|---|---|---|
| [config/config.js](../../config/config.js) | 两处启动/语言切换调用改为 `window.settingsSearch?.…?.()`，注释说明 UMD 边界与旧实现的静默失败 | [L230](../../config/config.js#L230)、[L249](../../config/config.js#L249) |
| [test/n06-config-search-backup.test.js](../../test/n06-config-search-backup.test.js) | 更新 shell 源码断言；新增 `vm` 按 classic-script + 无 `module` 方式加载模块，解析 shell 中每一个 `window.settingsSearch?.<name>()` 调用并要求 API 存在；禁止旧裸全局写法回归 | [L321](../../test/n06-config-search-backup.test.js#L321) |
| [e2e/highlighter.spec.js](../../e2e/highlighter.spec.js) | 新增真实 Electron 用例：从“关于”页 Ctrl+K → 聚焦 → 输入“备份” → 面板出现结果 → 点击 → 跳到“系统与数据”、面板关闭、输入清空、无渲染异常 | [L194](../../e2e/highlighter.spec.js#L194) |

未改动：`config/routes/settings-search.js`、`config.html`、`config.css`、locale 表、preload、IPC、主进程。无新增运行时依赖。

---

## 5. 验证证据

### 5.1 修复后真实窗口行为（2026-11-29 复跑）

以仓库当前 HEAD 启动真实 Electron（独立数据根，窗口移到副屏），从“关于”页执行：

```json
{
  "focused": "settingsSearchInput",
  "panelVisible": true,
  "resultCount": 5,
  "firstResult": "备份主密码（可选） / 系统与数据",
  "title": "系统与数据",
  "panelHiddenAfterClick": true,
  "inputAfterClick": "",
  "highlights": 1,
  "unexpectedErrors": []
}
```

### 5.2 自动化门禁

| 命令 | 结果 | 备注 |
|---|---|---|
| `node --test test/n06-config-search-backup.test.js` | **25/25** | 含新增命名空间契约用例；2026-11-29 |
| `npx playwright test e2e/highlighter.spec.js -g "Ctrl\+K settings search"` | **1 passed（6.3s）** | 2026-11-28，真实 Electron |
| `node --test test/*.test.js` | 2026-11-28 **3466/3466**；2026-11-29 复跑 **3465/3466** | 复跑唯一失败见下 |
| `npm run check` | **全绿** | 语法 635 文件；架构 `main.js` 1204/1205 行、最长行 158/160、domains 11；i18n 2531×3、CJK 602/606；评审证据 2 登记表 / 50 工单 / 9 必需 P0 |

**关于 2026-11-29 全量复跑的唯一失败**：`test/capture-skip-history.test.js:379` 的 “a canvas save keeps its record and shows no path box (regression)”（`0 !== 1`）。该用例在断言前只等待固定 5 ms；单独运行 **38/38 连续两次通过**只能说明它可能存在时序敏感，不能据此确定全量并发失败的根因，本记录不把它归因为与本改动无关。仓库说明中已经定位的是另一个 clipboard lease 用例。

### 5.3 E2E 用例的敏感性（证明它真能抓住此 bug）

- 修复后：用例通过；
- 临时把 `config/config.js` 还原为修复前版本并重跑：用例失败于

  ```
  expect(locator).toBeFocused() failed
  Locator: locator('#settingsSearchInput')
  Expected: focused
  Received: inactive
  ```

- 随后恢复修复版并核对 SHA256，确认工作树已还原。CI 的 `windows-ci.yml` 会执行 `npm run test:e2e`，该用例将在后续推送中生效；本提交带 `[skip ci]`，未触发 CI。

### 5.4 候选包构建与产物验证

构建命令（`electron-builder 26.15.3`，未签名本地产线）：

```powershell
npx electron-builder --config electron-builder.local-fuses.cjs `
  --win nsis portable --x64 --publish never `
  "--config.electronDist=node_modules/electron/dist"
```

> 首次构建时 electron-builder 尝试联网下载 Electron，遇到 TLS 中断；显式指向仓库内 `node_modules/electron/dist` 后一次通过。

| 产物 | 大小 | SHA256 |
|---|---:|---|
| `dist/Highlighter-Setup-5.1.1.exe` | 202,657,579 B | `2C534AF02543E1FE7302E00E01919CB5EB5512C33D31202D224060B34D8DFD88` |
| `dist/Highlighter-5.1.1-portable.exe` | 202,276,317 B | `21DCF03BB8E62C928BA07115DD973B4559C181F5D4D93D76DD2F3727D77891C2` |

- `latest.yml` 的 `sha512` / `size` 与 Setup 实测一致；blockmap、`SHA256SUMS.txt`、`sbom.cdx.json`（CycloneDX 1.5，370 组件）齐全；
- `npm run verify:package` **exit 0**：
  - Electron fuses 8/8（`RunAsNode=off`、asar 完整性校验=on 等）；
  - 设备电量 sidecar `--version` / `--smoke` 通过；
  - `win-unpacked/Highlighter.exe` 与 portable 的打包启动探针均 exit 0；
  - 更新清单识别成功，返回 `{"version":"5.1.1","signed":false,...}`；
- 包内内容断言（`dist/win-unpacked` 即 Setup/portable 的打包源）：
  - `config/config.js` 与工作树**逐字节一致**，包含两处命名空间调用，旧的裸全局守卫不存在；
  - `config/routes/settings-search.js` 与工作树逐字节一致；
  - 21 个 `config/routes/*.js` 全部在包内；`e2e/`、`test/` 未被打包；应用版本 5.1.1；
- 安装一致性：`D:\Program Files\Highlighter\resources\app.asar`（20,087,782 B，SHA256 `e9eb89f70…17b522896`）与 `dist/win-unpacked/resources/app.asar` **完全相同**，且包含修复；当前运行进程路径为 `D:\Program Files\Highlighter\Highlighter.exe`，观察到启动时间为 2026-11-29 09:05。

### 5.5 本机执行环境

按 [AGENTS.md](../../AGENTS.md) 的受限会话约定执行：清除 `ELECTRON_RUN_AS_NODE`；E2E 加 `HIGHLIGHTER_E2E_NO_SANDBOX=1`；`TMP`/`TEMP` 与 E2E 数据根放在仓库内 `.tmp*/`；Electron 运行时用例通过临时 `NODE_OPTIONS=--require <外部 hook>` 给 `spawnSync` 注入 `--no-sandbox`（hook 未提交）。验证窗口在副屏执行，结束后已清理临时目录与进程。

---

## 6. 评审关注点与待决事项

1. **调用方式**：认可 shell 通过 `window.settingsSearch` 命名空间调用（与 `window.usageFormat` 等一致），而不是给 UMD 模块补裸全局别名？
2. **可选链语义**：`window.settingsSearch?.initSettingsSearch?.()` 在模块缺失时仍静默降级；是否需要在模块缺失时向控制台告警（当前实现不告警）？
3. **E2E 成本**：新增用例使 `highlighter.spec.js` 增加约 6 秒；是否接受进入常规 `test:e2e` 套件？
4. **版本策略**：候选包仍为 **5.1.1**，与已安装版本相同，应用内更新不会提示，只能手动运行安装包。若用于正式发布/更新通道，是否改为 5.1.2 重新出包？
5. **证据登记表**：N06 行目前只列 `test/n06-config-search-backup.test.js`、`test/data-root-backup.test.js`。建议合并时把 `e2e/highlighter.spec.js` 加入回归列，并在真机门槛列更新 Ctrl+K 状态；本次未改登记表（避免把评审文档与证据登记混在同一变更）。
6. **`[skip ci]`**：提交信息带 `[skip ci]`，CI 未运行；本地门禁结果为 2026-11-28 全量 3466/3466、2026-11-29 复跑 3465/3466（失败项见 §5.2/§7.5）。若要求 CI 证据，可在合并后补一次不带 skip 的推送或手动触发。
7. **提交信息排版**：`929c966` 正文中 “typeof” 被 shell 展开破坏为“制表符 + ypeof”，反引号也丢失；纯文本瑕疵，不影响代码。已推送的历史不建议为此改写。

---

## 7. 风险与未验证项

### 7.1 安装后人工交互未记录

候选包已安装且安装目录 `app.asar` 与构建产物逐字节一致，但**本记录没有“在安装后的应用里人工按 Ctrl+K 并点击结果”的截图或日志**。修复行为由真实 Electron E2E 与修复后探针覆盖，安装包内容由 asar 比对与 `verify:package` 覆盖；安装器的交互式/静默安装、卸载往返也未纳入本记录。建议在验收时补一条人工记录（打开设置窗口 → Ctrl+K → 输入“备份” → 点击首条 → 到达“系统与数据”）。

### 7.2 同版本覆盖安装

5.1.1 → 5.1.1 的覆盖安装需要手动运行 Setup（或先卸载）；应用内更新按版本号比较，不会提供该包。若需要更新通道可见，必须提升版本号并重新构建。

### 7.3 未签名

本地产物线 `forceCodeSigning:false`，Setup/portable 均为 `NotSigned`，SmartScreen 会提示；这不是发布签名包，不能作为对外分发依据。

### 7.4 CI 未触发

`[skip ci]` 导致本次提交没有 CI 结果；E2E 用例尚未在 CI 环境跑过。CI 的 Windows runner 无 GPU，渲染/时序路径与真机不同，首次 CI 运行需关注该用例（尤其是中文默认语言与结果排序断言）。

### 7.5 全量复跑中尚未定位的时序敏感用例

`test/capture-skip-history.test.js:379` 在 2026-11-29 全量复跑中失败一次，单独运行 38/38×2 通过。该用例与本改动无代码交集，但单独通过只支持“可能时序敏感”的假设，不能确定全量并发失败的原因；提交前 2026-11-28 的全量运行是 3466/3466。

### 7.6 回滚影响

回滚后设置搜索会恢复为完全不可用；安装目录中的修复版不会自动回退，需重新安装旧包（旧 Setup 已被本次构建覆盖，可用 `9e6b864` 重新构建）。

---

## 8. 复现、验证与回滚

### 8.1 复现原 bug

```powershell
git checkout 9e6b864 -- config/config.js
node --test test/n06-config-search-backup.test.js   # 新增的单测会失败
npx playwright test e2e/highlighter.spec.js -g "Ctrl\+K settings search"  # Ctrl+K 聚焦断言失败
git checkout 929c966 -- config/config.js
```

### 8.2 回归验证

```powershell
# 定向单测
node --test test/n06-config-search-backup.test.js

# 真实 Electron（受限会话需按 AGENTS.md 处理 sandbox/TMP）
$env:ELECTRON_RUN_AS_NODE = $null
$env:HIGHLIGHTER_E2E_NO_SANDBOX = '1'
$env:HIGHLIGHTER_E2E_DATA_ROOT_BASE = '<repo>\.tmp-e2e'
npx playwright test e2e/highlighter.spec.js -g "Ctrl\+K settings search"
```

### 8.3 重新出包

```powershell
npx electron-builder --config electron-builder.local-fuses.cjs `
  --win nsis portable --x64 --publish never `
  "--config.electronDist=node_modules/electron/dist"
npm sbom --sbom-format cyclonedx | Out-File -FilePath dist\sbom.cdx.json -Encoding utf8
npm run verify:package
```

### 8.4 查看完整 diff

```powershell
git show 929c966 --stat
git show 929c966 -- config/config.js test/n06-config-search-backup.test.js e2e/highlighter.spec.js
```

### 8.5 回滚

```powershell
git revert 929c966
# 然后按 §8.3 重建候选包；安装目录需重新安装旧包才会回退
```

---

## 9. 文件与证据索引

| 文档/文件 | 用途 |
|---|---|
| [config/config.js](../../config/config.js) | 修复点：搜索接线与语言切换重解析 |
| [config/routes/settings-search.js](../../config/routes/settings-search.js) | 搜索索引、匹配算法、DOM 接线与 `window.settingsSearch` 发布 |
| [test/n06-config-search-backup.test.js](../../test/n06-config-search-backup.test.js) | N06 单测：索引/匹配/归档 + 本次新增的命名空间契约 |
| [e2e/highlighter.spec.js](../../e2e/highlighter.spec.js) | 真实 Electron 回归：Ctrl+K → 过滤 → 跳转 |
| [交付证据登记表](../evidence/2026-11-26-review-optimization-evidence.md) | N06 工单的回归测试与真机门槛 |
| `dist/Highlighter-Setup-5.1.1.exe` | 本次候选安装包（同版本、未签名） |
| `dist/SHA256SUMS.txt` / `dist/sbom.cdx.json` / `dist/latest.yml` | 产物校验与更新元数据 |
| [AGENTS.md](../../AGENTS.md) | 受限会话下运行 Electron 门禁的环境处理 |
