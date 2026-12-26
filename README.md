# 划词译 · SelectTrans

Chrome 划词翻译扩展（Manifest V3）

## 功能

**划词 → 气泡「译」按钮 → 面板**，面板内同时呈现：

| 区块 | 来源 | 说明 |
|---|---|---|
| 翻译 | 八条通道可选，支持多通道并列对照（见下） | 支持单词与句子两种模板，主通道失败自动降级 |
| 有道词典 · 英汉双解 | `dict.youdao.com/jsonapi` | 音标（英/美）、词性释义、词形变化 |
| 柯林斯高阶词典 | 有道聚合 | 带星级（★）、英文释义 + 双语例句 |
| 双语例句 | 有道聚合 | 权威对齐例句 |
| Wiktionary 英英释义 | `api.dictionaryapi.dev` | 开放 API，含真人发音音频 |
| Free Dictionary · 英英释义 | `freedictionaryapi.com` | 免密钥、Wiktionary 数据，含音标与例句 |
| 有道 · 简明释义 | `dict.youdao.com/suggest` | 中文简明释义速览 |
| 官网跳转 | Cambridge / Merriam-Webster / Collins / 有道 | 权威原文一键直达 |

展示顺序：有道 → 柯林斯 → 词形变化 → 英英释义 → Free Dictionary → 简明释义。词典区块默认全部展开，点标题可收起。

其余：结果本地缓存 7 天、右键菜单查询、触发方式可配置（气泡 / 自动 / Alt 划词）、**选中文本后单击选区显示「译」浮标、双击选区直接打开整段文字的翻译面板（双击单词也可直接查词）**、发音播放、**AI 区块标题就是通道入口，面板内可直接切换并立即重译**（旁边还有「单条 / 对照」形态开关，句子模式下再多一个「译文 / 对照 / 原文」开关）；**鼠标移到下方词典释义/例句中的英文单词上会显示可点击式样（手型光标 + 高亮下划线），单击该词即可切换成它的翻译**。

**Chrome 原生 PDF 预览页翻译（不跳转、不替换阅读器、不读剪贴板、不轮询、无快捷键）**：直接打开的 PDF 链接（`xxx.pdf` 或响应头 `application/pdf` 的地址、本地 `file://` PDF）**保留在 Chrome 原生 PDF 查看器中预览**，原生选区高亮、缩放翻页都不变。Chrome 原生 PDF 的文字渲染在内部 PDFium 插件层，不向页面脚本暴露 DOM 文本与选区事件，因此「选中即弹气泡」做不到，但有两种不依赖复制的入口：

- **macOS 常驻「译」浮标**：选中文字后点右侧常驻「译」浮标，扩展按需通过 macOS 辅助功能 API（`AXSelectedText` / `AXSelectedTextMarkerRange` / `AXBoundsForTextMarkerRange`）读取当前选区文字与位置，面板紧贴选区弹出。首次使用需安装原生桥接并授权，见下方「macOS 原生选区桥接」。
- **右键菜单（全平台兜底）**：选中文字后右键点「用「划词译」翻译选中的内容」，浏览器通过 `info.selectionText` 直接把选区交给扩展。

两者都**无需按 `⌘C` / `Ctrl+C` 复制，也不依赖剪贴板或快捷键**。**关闭面板**：点面板右上角 `×`，或直接点 PDF 页面上的空白处即可关闭（关闭后透明点击层自动撤掉，PDF 的选区、滚动与工具栏不受影响）。

#### macOS 原生选区桥接（常驻「译」浮标）

```bash
bash tools/install-macos-selection-host.sh [解压后的扩展目录 ...]
```

脚本会编译 `tools/selecttrans-selection-host.swift` 到 `~/Library/Application Support/SelectTrans/selecttrans-selection-host`，并写入 Chrome / Chrome for Testing / Chromium 的 Native Messaging host 清单（`allowed_origins` 按扩展目录路径推导，可传多个目录）。然后到 **系统设置 → 隐私与安全性 → 辅助功能** 勾选该桥接程序，并回 `chrome://extensions` 点扩展「重新加载」。桥接只在点击浮标时被调用一次，不常驻、不轮询、不读剪贴板；未安装或未授权时浮标会提示改用右键菜单。

普通 `http/https/file` 网页的跨域子 iframe、`about:blank`/`data:` 帧照常支持划词气泡（`<240×120` 的微小 iframe 除外）。`chrome://` 与 Chrome 应用商店页属浏览器禁区无法注入。本地 `file://` 网页或 PDF 若没生效，请在 `chrome://extensions` 详情页开启「允许访问文件网址」。

## 八条翻译通道

不想注册任何账号时，直接用 **Chrome 内置 AI** 或 **免费机器翻译**，两者完全不需要注册。

| 通道 | 需要认证吗 | 特点 |
|---|---|---|
| **Chrome 内置 AI**（默认） | **完全不需要** | Gemini Nano 跑在本机，零配置零密钥、离线可用、文本不出设备；需 Chrome 138+ 且硬件达标。端侧小模型，**长句质量有限** |
| **DeepL** | 免费档需邮箱注册 | **欧洲语言与长句质量最好**。Free 档 50 万字符/月，Key 以 `:fx` 结尾自动走 `api-free.deepl.com` |
| **Microsoft Translator（Azure）** | 需 Azure 订阅密钥 + 区域 | 必应翻译的官方继任者，110+ 语言、自动检测语种；F0 档每月 200 万字符 |
| **Google Cloud Translation** | 需 Google Cloud API Key | v2 Basic `?key=` 直连，前 50 万字符/月免费；多语种覆盖最广 |
| **LibreTranslate** | 自建通常不需要 | 开源后端，可 `docker run libretranslate/libretranslate` 自建，数据自己掌握；官方公共服务需注册 Key |
| **自定义模型（OpenAI 兼容）** | 取决于供应商 | 任何 `/chat/completions` 接口：DeepSeek / 智谱 / Moonshot / 通义 / 本地 Ollama。本地 Ollama 零注册 |
| **WorkBuddy（本机桥接）** | 不需要 API Key | 通过本机桥接脚本调用已登录的 codebuddy CLI（默认模型 `deepseek-v4.1-flash`）；需先在本机运行 `node tools/codebuddy-bridge.mjs`。既可作主通道，也可在第 8 节「句子翻译」的专用通道里勾选 WorkBuddy（可多选，勾 2 条以上句子并列对照）：短句与多句都支持，多句双语对照走一次批量调用（句内换行自动压成空格保证对齐） |
| **免费机器翻译** | 不需要 | MyMemory 公开接口，匿名可用，质量一般；同时作为全局降级兜底 |

**选长句通道的建议**：中→英或多语种、欧洲语言优先 **DeepL**；需要术语表/风格控制走 **自定义模型**；完全离线用 Chrome 内置 AI。

### 多通道并列对照

一个通道的译文好不好，往往没有客观答案 —— 所以面板可以直接把多个通道的结果并排放出来比。

默认开启 **本地模型 ＋ DeepL** 两列。本地模型排第一是有意的：它零配置、零密钥、离线可用，永远是手上那张保底牌，不该因为开了对照就看不见。其余远程通道（含 LibreTranslate）都能勾进并排。

**单词并列**在设置页**第 1 节「单词并列」**里勾选通道，勾几个就并排几列（至少两个才生效），只作用于单词；**句子并列**在**第 8 节「专用通道」**里勾选（0 项跟随第 1 节主通道、1 项单通道、≥2 项句子并列对照），两节互不覆盖。

实现要点：

- 面板宽度按列数算：`32 + n × 252 + (n-1) × 14`，两列 550px、三列 816px；`max-width: calc(100vw - 16px)` 兜窄屏。
- 各通道**并发请求**，各自流式回填到自己的列，一条失败不影响另一条。事件带 `provider` 名字，UI 按名字找列而不是按数组下标，避免任一侧过滤顺序不同导致错位。
- **本地模型走单独的路径**：它只能在页面上下文调用，由 `startAi` 用 `runChromeAi` 直接跑；其余通道打包成数组交给 background 的 port。所以本地那列不会被 service worker 的 `CHROME_AI_PAGE_ONLY` 卡住。
- **不做免费机器翻译兜底**。单通道模式下失败会自动降级到 MyMemory，但并列模式下那样做会让多列显示同一个结果，对照就失去意义 —— 所以宁可让那一列明确报错（"未填写 DeepL 的 Auth Key"），用户才知道该去补哪个密钥。
- 面板标题栏的「单条 / 对照」按钮可随时切换形态，写进配置，下次划词沿用。

### 关于「中文原文自动改译英语」

目标语言是中文时，选中中文会改译为英语 —— 这条规则在 `aiTranslate` 分发前统一算一次生效目标语言（background 的 `effectiveTargetLang`），DeepL / Azure / Google / LibreTranslate / MyMemory 与本机模型（content.js 的 `aiTargetLang`）都吃同一个结果。只在提示词里翻转是无效的：机器翻译通道读的是语言码，会把中文再译成中文，甚至直接报「原文与目标语言相同」。

### 提示词与 Chrome 内置 AI

句子与单词使用不同提示词模板：`aiTranslate` 里按「≤3 个词且 ≤40 字符」判定为单词，走词典式三行输出；否则走纯译文模板，并要求保留段落结构与标点风格。

Chrome 内置 AI 在**页面上下文（content script）**里调用 —— Web Worker / service worker 中不可用。检测到不支持时会自动走降级链。

硬件门槛（Chrome 官方）：Win10/11、macOS 13+、Linux 或 Chromebook Plus；GPU 显存 >4GB，或 16GB 内存 + 4 核；Chrome profile 所在磁盘 ≥22GB 可用。可在 `chrome://on-device-internals` 查看本机状态。

## 句子翻译选项

句子和单词的诉求不同：单词要释义，句子要通顺。设置页第 7 节给了四个独立选项，面板标题栏上也能当场切换显示方式。

| 选项 | 取值 | 说明 |
|---|---|---|
| 专用通道 | `follow` / 任意通道 | 句子可以走和单词不同的通道。例如单词用本地模型看释义，长句交给 DeepL |
| 显示方式 | 只显示译文 / **逐句双语对照** / 先原文后译文 | 「对照」会按句拆开、一句一句翻，再原文译文配对显示 |
| 按句拆分 | 开（默认） | 整段切成句子分别请求：对照更整齐、更容易命中缓存；关掉则整段一次请求，更快 |
| 也查词典 | 关（默认） | 词典查不到整句，默认跳过这次往返 |

切句规则按中英句末标点（`。！？；…!?;`）与换行，标点保留在原句上；超过 24 句退回整段翻译，避免一次撒出太多请求。逐句请求并发上限 4。

## 下载与安装

### 方式一：下载 ZIP 压缩包安装（推荐日常使用）

1. **获取压缩包**：
   - 从发布页 / 分发链接下载 `selecttrans-<版本号>.zip`（如 `selecttrans-2.3.0.zip`）；或在项目根目录直接取已打好的包。
   - 自己打包：在本项目目录执行 `npm install && npm run zip`，会在**项目根目录**生成 `selecttrans-<版本号>.zip`。
   - 注意：zip **不能直接拖进 Chrome 安装**，里面打包的是已构建好的扩展文件（`manifest.json` 在压缩包最外层），必须先解压。无需在解压目录里跑 `npm install`。
2. **解压到固定目录**：解压到一个不会被随手移动或删除的位置，例如 `~/Extensions/selecttrans/`。后续升级要覆盖同一个目录，路径变了 Chrome 会当成新扩展分配新 ID。
3. **在 Chrome 中加载**：
   - 地址栏打开 `chrome://extensions`，右上角开启 **「开发者模式」**。
   - 点击左上角 **「加载已解压的扩展程序」**，选中刚才解压的文件夹（选中的这一层里应直接能看到 `manifest.json`）。
   - 点工具栏拼图图标，把「划词译」固定到工具栏。词典开箱即用；AI 通道默认使用本机 Chrome 内置模型或免费机器翻译，DeepL/OpenAI 等密钥在设置页自行填写。
4. **权限与常用开关**：
   - 跨域请求词典/翻译接口、自定义模型地址需要网站访问权限（含 `http://*/*`、`https://*/*`）；扩展不申请剪贴板权限，原生 PDF 选区通过 macOS 辅助功能桥接（常驻浮标）或右键菜单传递。
   - **本地 `file://` 网页或 PDF** 若要使用，需到 `chrome://extensions` → 本扩展「详情」→ 打开 **「允许访问文件网址」**，然后刷新已打开的文件页。
   - **在设置页改完任何选项立即生效，已打开的网页和翻译面板不需要刷新**：触发方式、翻译通道、目标语言、词典来源、AI 开关等都会实时同步到所有标签页。
5. **以后升级怎么装**：
   - 下载新版 zip，解压后把里面的所有文件**覆盖到原来的解压目录**，回到 `chrome://extensions` 点扩展卡片上的「重新加载」。
   - 设置、密钥与缓存都存在原扩展 ID 下，覆盖同一路径不会丢。**不要**解压到新文件夹再加载第二份（会产生两个扩展、两套划词浮标）。
   - 如果换了路径导致扩展 ID 变了，可在旧扩展设置页第 13 节「备份与恢复」导出设置 JSON，再到新扩展里导入恢复（含密钥）。

### 方式二：从源码构建后加载（开发者）

源码是 TypeScript，构建产物在 `dist/`（浏览器加载的是 `dist/`，不是 `src/`）：

```bash
npm install
npm run build          # 产出 dist/（manifest + background/content/popup/options + icons）
```

1. 打开 `chrome://extensions` → 右上角开启「开发者模式」
2. 点「加载已解压的扩展程序」→ 选择 **`selecttrans/dist`**
3. 固定到工具栏即可使用

开发时用 `npm run watch` 可监听改动增量构建（注意 `watch` 不会重新拷贝 `manifest.json` 等静态文件，改过 `src/manifest.json` 需再跑一次 `npm run build`），改完在扩展页点「重新加载」。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `npm run build` | 一次性构建到 `dist/` |
| `npm run watch` | 监听源码增量构建 |
| `npm run typecheck` | `tsc --noEmit` 类型检查 |
| `npm test` | 构建 + 通道契约测试 + 词典解析冒烟 |
| `npm run test:e2e` | 真实 Chromium 加载 `dist/` 跑端到端（用全局 testkit） |
| `npm run zip` | 构建并在**项目根目录**生成 `selecttrans-<版本号>.zip`（根目录直接含 `manifest.json`，可解压加载或上传商店） |

## 文件结构

```
selecttrans/
├── build.mjs              # esbuild 构建脚本（4 个入口 + 静态资源拷贝 + zip）
├── tsconfig.json
├── src/
│   ├── manifest.json      # MV3 清单（路径相对 dist/ 根目录）
│   ├── background/        # service worker
│   │   ├── index.ts       # 消息路由 / 长连接 / 右键菜单 / macOS 原生选区桥接
│   │   ├── TranslationService.ts   # 目标语言判定、缓存、降级、逐句对照
│   │   ├── dictionary.ts  # 权威词典聚合
│   │   └── providers/     # 每条通道一个文件 + 注册表
│   ├── content/           # 划词交互层
│   │   ├── index.ts       # 幂等注入入口
│   │   ├── TranslationController.ts  # 编排：选区 / 气泡 / 面板 / 翻译
│   │   ├── selection/     # 划词监听与选区几何
│   │   ├── ui/            # Shadow DOM、气泡、面板、样式
│   │   └── providers/     # 本机 Gemini Nano（只能在页面上下文跑）
│   ├── shared/            # 背景与页面共用：类型 / 消息协议 / 设置 / 缓存 / 文本
│   ├── popup/             # 弹窗（index.html + index.ts）
│   ├── options/           # 设置页（index.html + index.ts）
│   └── icons/
├── tools/
│   ├── gen-icons.py       # 图标生成器
│   ├── gen-preview.py     # 面板静态预览生成器
│   ├── selecttrans-selection-host.swift  # macOS 原生选区桥接（Native Messaging host）
│   └── install-macos-selection-host.sh   # 编译桥接并写入 host 清单
│   └── codebuddy-bridge.mjs              # WorkBuddy 本机桥接
├── tests/e2e/             # 端到端冒烟（用全局 testkit 跑，无需在本项目装 playwright）
├── demo.html              # 面板效果预览（真实数据静态渲染）
├── test-smoke.js          # 词典解析冒烟测试
└── test-providers.js      # 通道契约测试（stub fetch，无需密钥）
```

## LOGO

重出图标：

```bash
python3 tools/gen-icons.py
```

需要 Pillow：`pip install Pillow`。Snell Roundhand 仅在 macOS 上可用，其他平台需自备同款字体并改脚本里的 `SN` 路径。

## 已知边界

- **Chrome 内置 AI 中文质量有限**：Gemini Nano 是端侧小模型，英→中可用于快速理解，长句和专业术语建议切到自定义模型。语言对不受支持时 `Translator.availability()` 会返回 `unavailable`，代码自动跳过。
- **自定义模型通道需要 `http://*/*` 与 `https://*/*` 主机权限**：因为接口地址由用户填写（含本地 Ollama），无法预先收敛域名。安装时 Chrome 会给出"读取和更改所有网站数据"的提示，这是该设计的必然代价。
- **免费机器翻译有匿名配额**：MyMemory 匿名约每日 5000 词，超出会失败并回退报错；仅作兜底。
- **DeepL Free 有月度配额**：免费档 50 万字符/月，超出返回 456；单次请求上限 128KiB（代码按 4000 字符切段，远低于上限）。DeepL 中文仅支持简体，繁体目标也会译成简体。
- **句子面板默认不查词典**：划选内容判定为句子（≥20 字符或 ≥5 个词）时跳过词典请求，面板只显示翻译；原文默认折叠为一行，点击展开。需要的话可在设置页第 7 节打开。
- **密钥保存在本机**：扩展是纯客户端形态，各通道的密钥都存于 `chrome.storage.local`，不会上传到任何服务器。个人使用可接受；团队分发建议自建后端中转持有密钥。
- **AI 部分需凭据才能端到端验证**：词典解析、面板 UI、缓存、降级逻辑均已冒烟测试；各通道的请求/响应严格按官方文档实现，但无密钥时无法实测，首次使用请先用设置页「连通性测试」。
- **Google 翻译走 v2 Basic**：`?key=` 直连，不需要 OAuth；代价是 API Key 会出现在请求 URL 里（本机发出，不外传）。v3 需要服务账号 JWT，不适合纯客户端扩展。
- **LibreTranslate 的源语言是启发式的**：匿名实例通常关闭了 `auto` 检测，代码按「含中日韩文字 → zh，否则 en」给源语言。混合语种长文可能误判，自建实例可自行调整。
- 有道 `jsonapi` / 有道 `suggest`、`freedictionaryapi.com`、`dictionaryapi.dev` 均为免密钥公开接口，实测可用但无 SLA；任一路失效只会少一块释义，其余来源与跳转链接照常显示。
- Cambridge 官网返回 520（Cloudflare 拦截脚本抓取），因此以官网跳转方式提供，不做页面抓取。
- **天青与亮绿亮度接近，LOGO 靠重影提供对比**：天青 `#B8E7FA`（亮度约 228）与亮绿底板 `#3DFF9E`（约 186）的亮度只差 40 左右，单靠颜色分不开。当前方案是让深墨重影（亮度约 30）承担边缘对比 —— 这也是「重影式重叠」本身的效果。若想让 S 自身更跳，把底板压暗（如 `#22C55E → #05803A`）即可，生成器里改 `PLATE_T/PLATE_B` 两个常量。

## 测试

```bash
node test-smoke.js       # 词典解析、聚合、通道分发（会真实请求有道/Wiktionary/Free Dictionary/MyMemory）
node test-providers.js   # 通道契约：stub fetch 断言 URL/头/body，无需密钥，可进 CI

# 端到端：真实 Chromium 加载未打包扩展，验证划词气泡与面板
testkit run tests/e2e/selection-bubble.spec.mjs tests/e2e/pages.spec.mjs tests/e2e/pdf-native.spec.mjs --extension=dist
```
