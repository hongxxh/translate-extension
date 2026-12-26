# 划词译 · SelectTrans 开发规则

Chrome MV3 划词翻译扩展，**源码是 TypeScript，用 esbuild 打包到 `dist/`**。改代码前先读本文件的「代码结构」，不要重新通读源码。

## 边界约束

- 核心代码只在 `./src`；`manifest.json` 也在 `src/`（路径相对构建产物 `dist/` 根目录）。
- 浏览器实际加载的是 `dist/`，**不是 `src/`**：改完源码必须 `npm run build`。
- **默认打包位置在项目主目录（根目录）**：`npm run zip` 产出的安装包 `selecttrans-<version>.zip` 一律放在项目根目录，不要放进 `dist/` 或其他子目录。
- 测试文件（`test-*.js`、`tests/e2e/`）、`README.md`、`tools/` 可按需改动；`demo.html` / `panel-preview.html` 是静态预览（后者由 `tools/gen-preview.py` 从 `src/content/ui/styles.css` 生成）。
- 所有 API 必须符合 Manifest V3：service worker 无 DOM、无 `XMLHttpRequest`、无远程代码。
- 不要引入运行时依赖：`esbuild` / `typescript` / `@types/chrome` 都是 devDependencies，产物是自包含 IIFE。

## 探索规则（省积分，务必遵守）

- **找东西先派 `code-explorer` subagent**：「某个函数在哪」「改动会影响哪些文件」「这段链路怎么走」这类问题，用 `task(subagent_name="code-explorer")` 去做，它的搜索过程不进主上下文，只回传结论。
- 派活要自包含：问题与用途 / 已知与已排除 / 目录范围 / `thoroughness`（quick·medium·very thorough）/「只回结论与证据路径，不要贴代码」。
- 只有确实要落笔时才自己读文件；**一次读够**，不反复读同一区域。
- 小任务（一两个已知文件的定点改动）直接做，不要为省事反而多派一轮。

## 代码结构

```
src/
├── manifest.json                 # MV3 清单：background/content/popup/options 都指向 dist 内的相对路径
├── shared/                       # 所有上下文共用（无 chrome 专属 API 依赖，便于测试）
│   ├── types.ts                  # Settings / DictResult / Translate* / ProviderId 等类型
│   ├── constants.ts              # PROVIDER_LABELS、PROVIDER_IDS、SENTENCE_MODES、DICT_SOURCES、LANG_NAMES
│   ├── text.ts                   # hashStr / stripTags / textLooksZh / effectiveTargetLang /
│   │                             # buildPrompt / cleanOutput / splitSentences / splitChunks / mapLimit
│   ├── async.ts                  # withTimeout / fetchWithTimeout / 取消错误；请求 20s、翻译 45s、词典 12s
│   ├── messaging/
│   │   ├── protocol.ts           # 消息类型 Envelope、端口名 AI_PORT、AiPortEvent（唯一定义处）
│   │   └── client.ts             # send / lookup / fetchSettings / saveSettings / testTranslate / openOptions
│   └── storage/
│       ├── settings.ts           # DEFAULT_SETTINGS + mergeSettings / applyPatch / getSettings / setSettings
│       └── cache.ts              # cacheKey / cacheGet / cacheSet / cacheClear（300 条，按时间戳淘汰）
├── background/                   # service worker：唯一有权调用远程 API 的上下文
│   ├── index.ts                  # 消息路由 / onConnect 流式 / 右键菜单 / macOS 原生选区桥接 / attach()
│   ├── TranslationService.ts     # runOnce（缓存→通道→兜底→清洗→回写）、aiTranslate（逐句优先走 Provider.translateMany 批量）、aiTranslateParallel
│   ├── dictionary.ts             # buildLinks / fetchYoudaoJSON / parseYoudao / fetchWiktionary /
│   │                             # fetchFreeDictionary / fetchYoudaoSuggest / dictLookup
│   └── providers/
│       ├── types.ts              # Provider 接口（id + translate）
│       ├── index.ts              # PROVIDERS 注册表、PARALLEL_ALLOWED、runProvider、translateViaFreeMT
│       ├── OpenAIProvider.ts / DeepLProvider.ts / AzureProvider.ts /
│       ├── GoogleProvider.ts / LibreProvider.ts / WorkBuddyProvider.ts /
│       ├── FreeMTProvider.ts / ChromeAiProvider.ts
├── content/                      # 划词交互层（IIFE，页面上下文）
│   ├── index.ts                  # 幂等注入；原生 PDF 顶层壳(document.contentType==='application/pdf')正常挂载不跳转；<240×120 子 iframe 跳过
│   ├── TranslationController.ts  # 编排：选区 → 气泡 → 面板 → 翻译（并列/单条分流）；收到 st:settings-changed 按需同步设置并刷新已开面板；原生 PDF 壳常驻「译」浮标按需读 AX 选区 + 收 st:open（无轮询、无剪贴板、无快捷键）
│   ├── selection/
│   │   ├── SelectionManager.ts   # mouseup / dblclick / mousedown / keydown / selectionchange / scroll / resize
│   │   └── selection-utils.ts    # clamp / apply / place / placeTip / rectUsable / rangeRect / readSelection
│   ├── ui/
│   │   ├── shadow-root.ts        # HOST_ID / TIP_HOST_ID / mountHost / h / svgIcon / isOwnHost
│   │   ├── styles.css            # 面板与气泡样式（构建时以 text loader 内联进 content/index.js）
│   │   ├── FloatingButton.ts     # 气泡「译」按钮（46px 命中区，pointerdown 触发）
│   │   └── TranslationPanel.ts   # 面板构建与渲染、compareList、列对象
│   └── providers/
│       └── ChromeAiProvider.ts   # 本机 Gemini Nano（runChromeAi，仅页面上下文可用）
├── popup/index.html + index.ts
├── options/index.html + index.ts
└── icons/
```

### `src/manifest.json`
MV3 v2.3.0。`permissions`: `storage`、`contextMenus`、`nativeMessaging`（**不再申请 `clipboardRead`，也不声明任何 `commands` 快捷键**；`webNavigation`/`webRequest` 同样不要）。`host_permissions`: 有道 / dictionaryapi.dev / freedictionaryapi.com / MyMemory / Azure / Google / DeepL（含 api-free）/ `http://*/*` + `https://*/*`（自定义模型与本地 Ollama 需要）+ `file:///*`。`background.service_worker` = `background/index.js`；`content_scripts` 注入 `content/index.js`（`document_idle`，`matches` 为 `http://*/*`、`https://*/*`、`file://*/*`，`all_frames: true` + `match_about_blank: true` + `match_origin_as_fallback: true`，覆盖跨域子 iframe 与 `about:blank`/`data:` 帧；`content/index.ts` 对 `<240×120` 的子 iframe 不挂载）；`action.default_popup` = `popup/index.html`；`options_ui.page` = `options/index.html`（`open_in_tab`）。
原生 PDF 平台边界（已用 headed Chromium + OS 级真实输入实测，**不要改回内置阅读器/自动跳转**）：
- Chrome 原生 PDF 查看器的文字渲染在 PDFium 原生插件 C++ 层（顶层 URL 仍是 `xxx.pdf`，`document.contentType==='application/pdf'`，子 OOPIF 是内置扩展 `chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html`）。**文本 DOM、选区、mouseup/contextmenu/selectionchange/copy 事件、`execCommand('copy')` 都拿不到 PDF 选区**；MV3 service worker 也没有 `contextMenus.onShown`。`chrome://` 与 Chrome 应用商店页同样禁止注入。
- **可行的原生 PDF 预览方案（macOS 实测确认）**：两条事件驱动入口，都不读剪贴板、不轮询、不设快捷键：
  1. **常驻「译」浮标（macOS 辅助功能）**：`tools/selecttrans-selection-host.swift` 编译为 Native Messaging host（`com.selecttrans.selection_host`），点击浮标时 background 发 `st:pdf-selection` → `chrome.runtime.sendNativeMessage` 按需读一次 AX 选区。Chrome 的 PDF 正文/PDFium 选区走 **TextMarker 体系**（`AXSelectedText` / `AXSelectedTextMarkerRange` + `AXStringForTextMarkerRange` + `AXBoundsForTextMarkerRange`），**不是 `AXSelectedTextRange` / `AXBoundsForRange`**（后者在 Chrome 上返回退化矩形 `(0,900 0×0)`）。用第一个 `AXWebArea` 的 `AXPosition` 作为视口原点，把选区屏幕矩形换算成视口坐标；Chrome 在检测到持续 AX 查询后会异步构建渲染器无障碍树（轮询最多 12×250ms 即可，无需 `--force-renderer-accessibility` 或 VoiceOver）。实测返回文本与视口矩形和蓝色选区完全吻合。安装见 `tools/install-macos-selection-host.sh`（编译二进制 + 写 host 清单 + 按 Chrome 路径→ID 算法推导 `allowed_origins`），用户需在 macOS「系统设置 → 隐私与安全性 → 辅助功能」勾选桥接程序；Chrome 从 M78 起对 native messaging host 做 disclaim responsibility，权限记在 host 自己名下。
  2. **右键菜单兜底（全平台）**：`st-lookup`（`contexts:['selection']`）的 `info.selectionText` → `st:open`，顶部 `application/pdf` 壳收到后用 `openPanel(text, pdfAnchorRect(), 'below')` 展示。
- 顶层 `application/pdf` 壳文档注入 content script，`position:fixed; z-index:2147483647` 的 Shadow DOM 面板盖在 PDF 上。纯鼠标选中自动弹气泡在原生 PDF 上做不到，不要向用户承诺。
- `file://` 若没生效需在 `chrome://extensions` 开启「允许访问文件网址」。

### background 侧要点
- `TranslationService.runOnce`：缓存键 `'ai:' + hashStr(provider|targetLang|kind|text)`；主通道普通失败且 `allowFallback` 时降级 `free-mt`；`TIMEOUT` / `ABORTED` 直接终止，**禁止降级或逐句重试**；只缓存翻译结果，默认 `settings.cacheDays` 天。
- `aiTranslate`：单词/句子判定统一用 shared `isWordText` / `isSentenceText`（`isWordLike` ≤3 词 ≤40 字符，但带句末标点且 ≥2 词或 ≥4 个汉字的短句也算句子，`hello.`/`e.g.` 仍算单词）；content 的 `effectiveProvider` / `TranslationPanel` / background 的 `kindOf` 必须共用同一判定，否则短句会绕过 `sentence.providers` 并套词典提示词。目标语言统一过 `effectiveTargetLang`；句子专用通道是复选框组 `sentence.providers`（0/1/≥2 条 → 跟随第 1 节主通道 / 单通道 / 句子并列对照，**完全不回落到第 1 节 `compare` 并列**；单条通道**仅在调用方未显式传 `req.provider` 时生效**——content 长连接已把 `effectiveProvider(text)` 作为 `req.provider` 传入，并列对照每列有自己的通道不能被句子通道覆盖）；`sentence.mode === 'bilingual'` 且 `perSentence` 时优先走 `impl.translateMany` 批量、失败回落 `splitSentences` + `mapLimit(4)` 逐句翻译并回传 `pairs`。
- `aiTranslateParallel`：`PARALLEL_ALLOWED = deepl/azure/google/libre/openai/workbuddy/free-mt`，列数 = 面板勾选数（不截断，截断会出现永远转圈的列），**强制 `fallback:false, noPairs:true`**。
- 所有远程 `fetch` 走 `shared/async.ts`：单请求 20s、词典 12s；长连接和连通性测试有 45s 总 deadline，重复 `start` / 断连会取消旧任务。
- 长连接只接 `port.name === 'ai'`，`start` 后回推 `chan` / `partial` / `done` / `error`；并列模式不发 `done`（主容器是 grid，清它会把两列一起抹掉）。
- `dictLookup` 按 `settings.sources` 只请求开着的来源，任一失败置 `partial = true`；展示顺序固定：有道 → 柯林斯 → 词形 → Wiktionary → Free Dictionary → 有道简明。
- 选区右键菜单只有一个：`st-lookup`（`contexts:['selection']`，标题「用「划词译」翻译选中的内容」），`handleMenuClick` 取 `info.selectionText` 后发 `st:open`（background → content）；普通网页与原生 PDF 选区共用这一条，没有 `st-pdf-translate`、没有 `commands.pdf-translate`、没有 `st:pdf-clipboard`。
- `st:pdf-selection`（content → background）：`getNativePdfSelection()` 调 `com.selecttrans.selection_host` 的 `{action:'getSelection'}`，6s 超时，返回 `{ok, data:{text, rect}, error}`；错误码 `NATIVE_HOST_NOT_FOUND` / `NATIVE_HOST_UNAVAILABLE` / `AX_NOT_TRUSTED` / `CHROME_NOT_FRONTMOST` / `NO_SELECTION` / `AX_UNAVAILABLE` 由 content 转成右键兜底提示。
- `attach()` 只在 service worker 环境自动执行（`chrome.runtime.onMessage` 存在且无 `document`），`test-*.js` 的 vm 沙箱里不会挂监听。

### content 侧要点
- 宿主 id：`st-root-host`（面板）、`st-root-host-tip`（气泡）、`st-root-host-hint`（PDF 页操作提示条 `showPdfHint`）、`st-root-host-pdf-btn`（PDF 常驻「译」浮标）；`isOwnHost()` 判断事件是否发生在自己的浮层里（`st-root-host` 前缀都匹配）。
- **原生 PDF 预览模式（无轮询、无剪贴板、无快捷键）**：`isPdfShell = window===window.top && document.contentType==='application/pdf'`。进入时在 `<html>` 上标 `data-st-pdf="1"`，展示操作提示条与右侧常驻「译」浮标（`st-root-host-pdf-btn`，开关面板都不消失，`resize` 时重定位）。点击浮标走 `openPdfSelection()` → `getPdfSelection()`，有 AX 矩形时用 `openPanel(text, DOMRect(rect), 'above')` 贴选区展示，否则 `openPanel(text, pdfAnchorRect(), 'below')`；失败时显示提示条引导右键菜单。`onRuntimeMessage` 收到 `st:open`（来自右键菜单 `info.selectionText`）后用 `openPanel(text, pdfAnchorRect(), 'below')` 弹面板。`TranslationPanel.open(rect, prefer)` 的 `prefer` 默认 `'above'`，PDF 兜底位置传 `'below'` 避开顶部工具栏。
- **PDF 页关闭面板**：PDFium 插件吞掉其区域内的 `mousedown`，普通网页的 `onOutsideDown` 在 PDF 页失效。故 `isPdfShell` 下 `openPanel` 会挂 `showPdfBackdrop()`（`st-root-host-backdrop`，`data-st-pdf-backdrop="1"`，`z-index:2147483646` 比面板低 1、`top:52px` 不挡 PDF 工具栏），`pointerdown` 即 `closePanel()`；`closePanel()` 里 `hidePdfBackdrop()` 撤掉遮罩恢复 PDF 交互。关闭按钮 `.st-close` 用 `pointerdown` 触发（不等可能被抢走的 `click`），`styles.css` 里 `::before{inset:-11px}` 把命中区从 22px 扩大到 44px。
- 定位：`place`（面板，above 优先）/ `placeTip`（气泡，右下优先逐边翻转）；`clamp` **无条件**把浮层夹在视口内。
- 选区：`rangeRect` **倒着找第一个有面积的 rect**（跨行选区末尾常是零宽的）；`readSelection` 处理 INPUT/TEXTAREA 的 `selectionStart/End`。
- 面板 `TranslationPanel` 的构造参数是 `getSettings: () => Settings`——设置要「活读」，开关改完设置后标签才能同步刷新。
- **options 改设置无需刷新网页（按需通知，不常驻 storage 监听）**：background 在 `settings:set` 落盘后 120ms 防抖，向所有标签页发一次 `st:settings-changed`；content 侧 `TranslationController.applySettings` 收到后读一次设置并更新 `this.settings`（`SelectionManager` / `startAi` / 面板都活读），面板正开着时再 180ms 防抖后 `openPanel` 重建一次，让词典来源、通道、AI 开关等立刻生效。刻意不在每个标签页常驻 `chrome.storage.onChanged`（缓存写入等频繁操作都会触发，太耗性能）。由 `tests/e2e/settings-live.spec.mjs` 守住（options 改 trigger/aiEnabled → 已打开网页不刷新即生效）。
- 渲染一律 `textContent`，绝不把选中文本拼进 `innerHTML`；词典 block 与双语例句默认展开（`det.open = true`）。
- 本机通道 `runChromeAi` 返回 `boolean`，false 表示不可用 → 交给 background 走降级链；45s 无响应抛 `TIMEOUT`，直接停止且不进入降级链，异常/取消都销毁模型资源。
- 自动化就绪信号：`document.documentElement[data-st-ready=1]`（E2E 依赖它）。

### 设置结构 `DEFAULT_SETTINGS`（`src/shared/storage/settings.ts`）
顶层：`targetLang`、`trigger`、`aiEnabled`、`provider`、`fallbackEnabled`、`minLen`、`maxLen`、`cacheDays`（旧版 `pdfAutoTranslate` 已移除，`mergeSettings` 会清理）
分组：`openai{baseUrl,apiKey,model}`、`deepl{apiKey}`、`azure{apiKey,region}`、`google{apiKey}`、`libre{baseUrl,apiKey}`、`workbuddy{baseUrl}`（本机桥接，默认 `http://127.0.0.1:34578`）、`sentence{provider,providers,mode,perSentence,dict}`（`providers: ProviderId[]` 是第 8 节复选框组：0 项跟随主通道、1 项单通道、≥2 项句子并列对照；`mergeSettings` 会把旧版 `provider` 自动迁移为 `providers`）、`compare{enabled,providers}`（默认 `chrome-ai + deepl`）、`sources{youdao,collins,sentences,wiktionary,freedict,ydsimple}`

### `src/options/index.ts`
13 节：1 通道 / 2 自定义模型 / 3 DeepL / 4 Azure / 5 Google / 6 LibreTranslate / 7 WorkBuddy（本机桥接）/ 8 句子翻译 / 9 翻译行为 / 10 词典来源 / 11 连通性测试 / 12 使用要点 / 13 备份与恢复（导出/导入整份设置 JSON，含凭据；换扩展 ID 重装后恢复用）。
`CARD_OF`（8 个通道各对应一张卡片，含无凭据的 `chromeAiCard` / `freeMtCard`）+ `applyProvider` 按所选通道显隐卡片，**并把 `providerField`（主通道下拉）移入该卡片顶部的 `.provider-slot`**（下拉紧挨下方凭据输入框，初始落点是隐藏的 `#providerHomeSlot`），同时更新 `providerHint`；`loadSettings` 回显；`bind` 里每个控件各自 `settings:set`；`runTest` 走 `ai:translate`。
DOM 契约（改 id 必须同步两边）：`provider`、`providerField`、`providerHint`、`chromeAiCard/freeMtCard`、`openaiCard/deeplCard/azureCard/googleCard/libreCard/workbuddyCard`、`azKey/azRegion`、`ggKey`、`lbBase/lbKey`、`wbBase`、`sentPick/sentMode/sentPerSentence/sentDict`（第 8 节专用通道是复选框组 `#sentPick`，已无 `#sentProvider` 下拉）、`src-youdao/collins/sentences/wiktionary/freedict/ydsimple`、`aiEnabled`、`testInput/runTest/testOut`、`cmpEnabled/cmpPick`、`exportSettings/importSettings/importFile/backupOut`。

### `src/popup/index.ts`
`provider` 下拉 8 项、目标语言、触发方式、并列对照、词典来源（6 项）、设置、清缓存。`KEY_OF` 判断当前通道是否缺密钥 → `renderAuth` 显示状态点与提示。

## 验证与完成标准（Definition of Done）

改完必须全跑一遍（前两步等价于「构建 + 静态检查」）：

```bash
cd /Users/xhxie/Downloads/resources/selecttrans
npm run typecheck     # tsc --noEmit
npm run build         # esbuild → dist/
node test-providers.js   # 通道契约 + 超时/取消/防循环：stub fetch，无需密钥
node test-bridge.js      # 假 CLI：排队超时、断连 kill、总超时 kill，不消耗模型凭据
node test-smoke.js       # 解析冒烟：真实请求有道 / Wiktionary / MyMemory
testkit run tests/e2e/selection-bubble.spec.mjs tests/e2e/pages.spec.mjs tests/e2e/pdf-native.spec.mjs tests/e2e/compare-isolation.spec.mjs tests/e2e/dict-click.spec.mjs tests/e2e/select-click.spec.mjs tests/e2e/settings-live.spec.mjs --extension=dist
```

- 必须**贴出验证日志**，不允许凭感觉说"完成了"。
- `test-providers.js` / `test-smoke.js` 用 `vm` 加载 **`dist/background/index.js`**（IIFE，全局名 `SelectTransBackground`），用的是 `sandbox.SelectTransBackground` 这个接口对象；所以改了 background 的导出就要同步测试里的 `api.xxx`。它们是 **CJS**（`require`），项目 package.json 没有 `"type": "module"`。
- `build.mjs` 的四个入口：`background/index.ts`（`globalName: SelectTransBackground`）、`content/index.ts`、`popup/index.ts`、`options/index.ts`（均 IIFE）；另外静态拷贝 manifest、popup/options 两个 html 与 icons。`css` 走 `loader: {'.css':'text'}`。项目无 `pdfjs-dist` 依赖、无内置 PDF 阅读器、无 PDF 自动跳转（用户明确要求保留 Chrome 原生 PDF 预览）。
- 原生 PDF E2E 由 `tests/e2e/pdf-native.spec.mjs` 守着：断言 `.pdf` 直链不跳转、`data-st-pdf=1`、`chrome.commands.getAll()` 不含 `pdf-translate`、`st-pdf-translate` 菜单不存在、常驻 `st-root-host-pdf-btn` 存在、剪贴板变化不自动弹面板（无轮询）、后台发 `st:open`（模拟右键菜单 selectionText）立即弹 `.st-word` 匹配且**不等于剪贴板哨兵**的面板、点 PDF 空白处与右上角 × 都能关闭并撤掉遮罩。macOS 原生桥接本体由 `tools/selecttrans-selection-host.swift` + `tools/install-macos-selection-host.sh` 提供，用真实 Chrome + OS 级拖选实测（native messaging 帧返回选区文本与视口矩形）。
- **同步结构图**：只要改了下面这些"接口"，就在同一次改动里更新本文档的「代码结构」——地图过期比没有地图更糟：
  - `chrome.runtime` 消息类型、`onConnect` 端口名与回推事件名（`chan`/`partial`/`done`/`error`）
  - `DEFAULT_SETTINGS` 字段（含 `sentence` / `compare` / `sources` 子结构）
  - 翻译通道的增删（`PROVIDERS` 注册表、`PARALLEL_ALLOWED`）
  - Shadow DOM 宿主 id（`st-root-host` / `st-root-host-tip`）与面板 CSS 类名
- 词典区单击取词：`TranslationPanel.appendLookupText` 把 `.st-def-t` / `.st-ex-en` / `.st-sent-en` 里的英文单词拆成 `.st-lookup-word` span（`cursor:pointer` + 悬停高亮下划线，`title="单击查词"`；中文与 `n.` 等缩写不包），`TranslationPanel.handleDictClick` 优先取被点中的 `.st-lookup-word`（避免页面残留旧选区盖掉目标词）、再退回 `wordAtPoint`（Shadow DOM 下 `caretRangeFromPoint` 退回宿主外，必须用 Range 矩形命中单词），回调 `onLookupWord` → `TranslationController.openPanel`；由 `tests/e2e/dict-click.spec.mjs` 守住（含可点击光标、悬停高亮与单击切词断言）
  - options / popup 里被 `$()` 取用的 DOM id
  - testkit 相关契约（如 `data-st-ready` 就绪标记）
- `selection-bubble.spec.mjs` 守着三个历史 bug：贴顶选区气泡被顶出视口（负 top）、跨行选区末尾零宽 rect、气泡命中区太小点不中；外加句子显示方式开关。改 `content/selection/` 或 `content/ui/` 的定位逻辑后这个 spec 必须过。
- 划词单击/双击交互：`SelectionManager` 记住 `lastPick`（选区文本 + `rangeRect` 定位矩形 + 整段 `getBoundingClientRect` 命中盒）；单击已选中文本时浏览器会在 mousedown 收起选区，用 `lastPick` 恢复「译」浮标；双击选区命中盒内直接 `onOpen(lastPick.text, lastPick.rect)` 开整段选区的面板（不是被双击的单词），并用 `suppressUntil` 屏蔽双击期间的 `selectionchange`/延迟 `mouseup` 防止覆盖；无选区时双击单词直接开该词面板（`auto`/`alt` 触发模式与输入框内不启用）。由 `tests/e2e/select-click.spec.mjs` 守住。
- `pages.spec.mjs` 守着设置页与弹窗的 DOM 契约（改 id 不同步就会 JS 报错），页面路径是 `chrome-extension://<id>/options/index.html` 与 `/popup/index.html`。

## 测试环境（机器级，不要在项目中重复安装）

- 工具包在 `~/dev/playwright-testkit`，全局命令 `testkit`；**不要**给本项目加 playwright/puppeteer 依赖。
- spec 是 ESM：`export default async function (t) {}`，`t` 提供 `launch / getExtensionId / serve / captureConsole / expect / waitFor / options / log`。
- 品牌版 Google Chrome 忽略 `--load-extension`，扩展测试必须用 Playwright 自带 Chromium；带 `--extension` 时 testkit 会自动切 `channel=chromium`。
- **坑**：CLI 的 `--extension` 只写进 `t.options.extensions`，`launch()` 不会自动带上，spec 里必须显式 `launch({ extensions: options.extensions })`，否则 content script 不注入。
- **坑**：content script 与页面 JS 隔离，`page.evaluate` 读不到挂在 `window` 上的变量；用共享 DOM 做标记（`data-st-ready`）。
- 扩展 ID 由扩展目录绝对路径推导，移动目录会变。

## 打包

```bash
npm run zip   # = npm run build + 在项目根目录生成 selecttrans-<version>.zip（不在 dist/ 内）
```

- **规则：默认 zip 包就放在项目根目录**（`build.mjs` 的 `zip()` 用 `out = path.join(ROOT, name)` 输出绝对路径），方便直接取包分发；根目录的 `/*.zip` 已在 `.gitignore` 中忽略。不要改回 `dist/` 内（既不方便用户拿，也会随 `build` 清空 `dist` 被删掉）。
- `manifest.json` 必须在压缩包根目录（构建产物天然满足）。验证方式：解压到临时目录，用 `--extension=<解压目录>` 跑一遍上面的 E2E。

## 已知边界（改代码前先扫一眼）

- 八个通道：`chrome-ai`（页面上下文）/ `deepl` / `azure` / `google` / `libre` / `openai` / `workbuddy`（本机桥接）/ `free-mt`。并列对照只允许远程通道（`PARALLEL_ALLOWED` 含 `libre`），且**不做 free-mt 兜底**，否则两列会显示同一结果。
- `workbuddy` 走本机 `codebuddy` CLI：MV3 service worker 不能起子进程，由 `tools/codebuddy-bridge.mjs`（Node HTTP，`127.0.0.1:34578`，POST `/translate` `{text,targetLang}` → `{ok,text}`）spawn `codebuddy -p … --output-format json`（取数组里 `type==='result'` 的 `result` 字段）。防循环调用：CLI 以 `--tools ""`（禁用全部工具，纯文本生成）+ `--setting-sources user` 运行；桥接限制 2 个运行 / 8 个排队，排队 30s、总请求 180s（含排队与 CLI），断连或超时都会出队/kill。模型默认 `deepseek-v4.1-flash`，env `ST_BRIDGE_MODEL` 可换。桥接没起时报 `WORKBUDDY_BRIDGE_DOWN`。桥接脚本用独立空目录做 cwd，避免 CLI 加载项目记忆白花积分。
- `workbuddy` 支持句子专用通道与逐句对照（句子显示方式=逐句双语 + 按句拆分）：Provider 可选实现 `translateMany(texts, targetLang, settings, signal)`，桥接协议 `{sentences:[...]}` → `{ok,text,texts:[...]}`（句内换行在 Provider 与桥接两侧都压成空格保证按行对齐；行数不齐时 `texts` 为 null）。单句请求带 `kind`，桥接按 `kind==='word'` 出三行词典格式、其余按保留换行/段落的纯译文格式输出。`aiTranslate` 的逐句分支优先走批量（一次 CLI 调用整段逐行翻），普通批量失败/不齐自动回落逐句 `runOnce` 循环；`TIMEOUT` / `ABORTED` 不回落。
- `chrome-ai` 只能在 content 侧调用；background 侧的 `ChromeAiProvider` 直接抛 `CHROME_AI_PAGE_ONLY`。
- 「原文已是中文时自动改译英语」必须在分发前统一算目标语言（shared `effectiveTargetLang`，两侧共用同一份）；只在 prompt 里翻转会让机器翻译通道照旧译成中文、甚至报 `FREE_MT_SAME_LANG`。
- 句子默认不查词典；第 1 节 `compare` 只管单词并列，第 8 节 `sentence.providers` 只管句子（0/1/≥2 条 → 跟随第 1 节主通道单条 / 单通道 / 句子并列对照），两节互不回落、面板「单条/对照」按钮也不串写（`compareList(settings, text)`、`TranslationPanel.buildCompareToggle`、`TranslationController.startAi/handleCompareToggle` 必须一致；由 `tests/e2e/compare-isolation.spec.mjs` 守住）；并列模式下不产生逐句对照对（`noPairs`）。
- 有道 `jsonapi` / 有道 `suggest`、freedictionaryapi.com、MyMemory 均为非官方/有限额接口，失效时要能安全降级。
- 词典区块（柯林斯、词形、英英、双语例句）一律默认展开，`block.collapsed` 只表示「可折叠」，不再表示「初始收起」。

## 架构取舍（改代码时一并遵守）

| 问题 | 本项目的处理 |
| --- | --- |
| 宿主页面 CSS 污染 | Shadow DOM（`shadow-root.ts` + `styles.css` 以文本内联） |
| 选区频繁变化 | `mouseup` + `selectionchange` 兜底并各自节流（180ms / 260ms） |
| 连续划词导致旧请求覆盖新结果 | 开面板即 `closePanel()` 断掉旧 port；`openOnce` 800ms 去重 |
| 页面滚动导致浮层位置错误 | scroll / resize 后直接收起面板与气泡 |
| 选区在输入框中 | `readSelection` 额外处理 `selectionStart` / `selectionEnd` |
| Content Script 重复注入 | `index.ts` 幂等：已有实例先 `destroy()` |
| API 密钥泄漏 | 密钥只存本机 `chrome.storage.local`，代码里不放任何服务端密钥 |
| 页面安全性 | 不把选中文本直接拼接进 `innerHTML`（一律 `textContent`） |
