/* 设置页：12 节配置 + 连通性测试。DOM id 与 options/index.html 一一对应，
   改 id 必须两边同步（tests/e2e/pages.spec.mjs 会直接断言这些 id 存在）。 */
import { fetchSettings, saveSettings, testTranslate } from '../shared/messaging/client';
import { DICT_SOURCES } from '../shared/constants';
import type { ProviderId, Settings, SettingsPatch, SourceSettings } from '../shared/types';

function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error('设置页缺少控件 #' + id);
  return el as T;
}

const val = (id: string): string => $<HTMLInputElement | HTMLSelectElement>(id).value;
const checked = (id: string): boolean => $<HTMLInputElement>(id).checked;

const ERR_TEXT: Record<string, string> = {
  AI_DISABLED: 'AI 翻译已被关闭',
  TIMEOUT: '请求超时',
  EMPTY_RESULT: '未取得翻译结果',
  REFUSAL: '模型拒绝了本次请求',
  EMPTY_QUERY: '没有可查询的内容',
  OPENAI_NO_KEY: '未填写自定义模型的 API Key',
  OPENAI_NO_BASEURL: '未填写自定义模型的接口地址',
  CHROME_AI_UNAVAILABLE: '本机不支持 Chrome 内置 AI（需 Chrome 138+ 且硬件达标）',
  CHROME_AI_PAGE_ONLY: 'Chrome 内置 AI 只能在页面上下文调用，请在网页中划词测试',
  FREE_MT_SAME_LANG: '原文与目标语言相同',
  DEEPL_NO_KEY: '未填写 DeepL 的 Auth Key',
  AZURE_NO_KEY: '未填写 Microsoft Translator 的订阅密钥',
  AZURE_NO_REGION: '未填写 Microsoft Translator 的资源区域',
  GOOGLE_NO_KEY: '未填写 Google 翻译的 API Key',
  LIBRE_NO_BASEURL: '未填写 LibreTranslate 的服务地址',
  WORKBUDDY_NO_BASEURL: '未填写 WorkBuddy 桥接地址',
  WORKBUDDY_BRIDGE_DOWN: 'WorkBuddy 桥接未启动：在项目目录运行 node tools/codebuddy-bridge.mjs',
  UNKNOWN_PROVIDER: '未知的翻译通道',
};

const PROVIDER_TIP: Record<ProviderId, string> = {
  'chrome-ai': 'Chrome 内置 AI 在页面上下文运行，此处测试会走降级链。真实效果请在网页中划词验证。',
  openai: '验证自定义模型的地址、模型名与 Key。',
  deepl: '验证 DeepL Auth Key（Free 档以 :fx 结尾，走 api-free.deepl.com）。',
  azure: '验证 Azure 翻译资源的订阅密钥与区域。',
  google: '验证 Google Cloud Translation 的 API Key 与配额。',
  libre: '验证 LibreTranslate 服务地址（自建实例通常免 Key）。',
  workbuddy: '验证本机桥接是否已启动：node tools/codebuddy-bridge.mjs（CLI 冷启动约 5 秒）。',
  'free-mt': '验证免密钥机器翻译接口连通性。',
};

/** 每个通道对应的配置卡片（无凭据的 chrome-ai / free-mt 也有承接卡片） */
const CARD_OF: Record<ProviderId, string> = {
  'chrome-ai': 'chromeAiCard',
  openai: 'openaiCard',
  deepl: 'deeplCard',
  azure: 'azureCard',
  google: 'googleCard',
  libre: 'libreCard',
  workbuddy: 'workbuddyCard',
  'free-mt': 'freeMtCard',
};

/** 主通道下拉下方按所选通道给的提示 */
const PROVIDER_SELECT_HINT: Record<ProviderId, string> = {
  'chrome-ai': 'Chrome 内置 AI 需 Chrome 138+ 且硬件达标（>4GB 显存，或 16GB 内存 + 4 核，22GB 可用磁盘）。不满足时会自动降级。',
  openai: '单词/短语默认用这条主通道；密钥与接口地址就填在本卡片下方。',
  deepl: 'Key 以 :fx 结尾自动走 Free 接口（api-free.deepl.com），每月 50 万字符免费额度。',
  azure: '订阅密钥与资源区域填在本卡片下方，两者缺一不可。',
  google: 'API Key 填在本卡片下方，使用 v2 Basic 接口直连。',
  libre: '自建实例一般不用填 Key，填服务地址即可。',
  workbuddy: '需先在本机运行 node tools/codebuddy-bridge.mjs 启动桥接服务。',
  'free-mt': '完全不需要配置；免费公开接口有匿名配额限制，质量一般。',
};

function applyProvider(p: ProviderId): void {
  const key = CARD_OF[p] ? p : 'chrome-ai';
  Object.keys(CARD_OF).forEach((k) => {
    $(CARD_OF[k as ProviderId]).hidden = k !== key;
  });
  // 「主通道」下拉移入当前卡片顶部的槽位，与下方凭据输入框紧挨着
  const slot = $(CARD_OF[key]).querySelector('.provider-slot');
  if (slot) slot.appendChild($('providerField'));
  $('providerHint').textContent = PROVIDER_SELECT_HINT[key];
}

async function loadSettings(): Promise<void> {
  const s = await fetchSettings();
  if (!s) return;

  $<HTMLSelectElement>('targetLang').value = s.targetLang;
  $<HTMLSelectElement>('trigger').value = s.trigger;
  $<HTMLSelectElement>('provider').value = s.provider || 'chrome-ai';
  $<HTMLInputElement>('pdfAutoTranslate').checked = s.pdfAutoTranslate !== false;
  $<HTMLInputElement>('fallbackEnabled').checked = s.fallbackEnabled !== false;
  applyProvider(s.provider || 'chrome-ai');

  $<HTMLInputElement>('baseUrl').value = s.openai.baseUrl || '';
  $<HTMLInputElement>('model').value = s.openai.model || '';
  $<HTMLInputElement>('apiKey').value = s.openai.apiKey || '';
  $<HTMLInputElement>('deeplKey').value = s.deepl.apiKey || '';
  $<HTMLInputElement>('azKey').value = s.azure.apiKey || '';
  $<HTMLInputElement>('azRegion').value = s.azure.region || '';
  $<HTMLInputElement>('ggKey').value = s.google.apiKey || '';
  $<HTMLInputElement>('lbBase').value = s.libre.baseUrl || 'https://libretranslate.com';
  $<HTMLInputElement>('lbKey').value = s.libre.apiKey || '';
  $<HTMLInputElement>('wbBase').value = s.workbuddy.baseUrl || 'http://127.0.0.1:34578';

  const sentPicked = Array.isArray(s.sentence.providers) ? s.sentence.providers : [];
  $('sentPick').querySelectorAll<HTMLInputElement>('input[type=checkbox]').forEach((box) => {
    box.checked = sentPicked.indexOf(box.value as ProviderId) >= 0;
  });
  $<HTMLSelectElement>('sentMode').value = s.sentence.mode || 'target';
  $<HTMLInputElement>('sentPerSentence').checked = s.sentence.perSentence !== false;
  $<HTMLInputElement>('sentDict').checked = Boolean(s.sentence.dict);

  $<HTMLInputElement>('cmpEnabled').checked = s.compare.enabled !== false;
  const picked = Array.isArray(s.compare.providers) ? s.compare.providers : [];
  $('cmpPick').querySelectorAll<HTMLInputElement>('input[type=checkbox]').forEach((box) => {
    box.checked = picked.indexOf(box.value as ProviderId) >= 0;
  });

  DICT_SOURCES.forEach((k) => {
    $<HTMLInputElement>('src-' + k).checked = s.sources[k] !== false;
  });
  $<HTMLInputElement>('aiEnabled').checked = s.aiEnabled !== false;
}

function save(patch: SettingsPatch): void {
  void saveSettings(patch);
}

function bind(): void {
  $<HTMLSelectElement>('targetLang').addEventListener('change', (e) => save({
    targetLang: (e.target as HTMLSelectElement).value,
  }));
  $<HTMLSelectElement>('trigger').addEventListener('change', (e) => save({
    trigger: (e.target as HTMLSelectElement).value as Settings['trigger'],
  }));
  $<HTMLInputElement>('aiEnabled').addEventListener('change', (e) => save({
    aiEnabled: (e.target as HTMLInputElement).checked,
  }));
  $<HTMLInputElement>('pdfAutoTranslate').addEventListener('change', (e) => save({
    pdfAutoTranslate: (e.target as HTMLInputElement).checked,
  }));

  $<HTMLSelectElement>('provider').addEventListener('change', (e) => {
    const p = (e.target as HTMLSelectElement).value as ProviderId;
    save({ provider: p });
    applyProvider(p);
  });
  $<HTMLInputElement>('fallbackEnabled').addEventListener('change', (e) => save({
    fallbackEnabled: (e.target as HTMLInputElement).checked,
  }));

  const saveOpenai = (): void => save({
    openai: {
      baseUrl: val('baseUrl').trim(),
      model: val('model').trim(),
      apiKey: val('apiKey').trim(),
    },
  });
  ['baseUrl', 'model', 'apiKey'].forEach((id) => $(id).addEventListener('change', saveOpenai));

  $<HTMLInputElement>('deeplKey').addEventListener('change', () => save({
    deepl: { apiKey: val('deeplKey').trim() },
  }));

  const saveAzure = (): void => save({
    azure: { apiKey: val('azKey').trim(), region: val('azRegion').trim() },
  });
  ['azKey', 'azRegion'].forEach((id) => $(id).addEventListener('change', saveAzure));

  $<HTMLInputElement>('ggKey').addEventListener('change', () => save({
    google: { apiKey: val('ggKey').trim() },
  }));

  const saveLibre = (): void => save({
    libre: {
      baseUrl: val('lbBase').trim() || 'https://libretranslate.com',
      apiKey: val('lbKey').trim(),
    },
  });
  ['lbBase', 'lbKey'].forEach((id) => $(id).addEventListener('change', saveLibre));

  $<HTMLInputElement>('wbBase').addEventListener('change', () => save({
    workbuddy: { baseUrl: val('wbBase').trim() || 'http://127.0.0.1:34578' },
  }));

  // 句子专用通道：复选框组，勾 0/1/多条分别对应跟随主通道 / 单通道 / 并列对照
  const saveSentPick = (): void => {
    const picked: ProviderId[] = [];
    $('sentPick').querySelectorAll<HTMLInputElement>('input[type=checkbox]').forEach((box) => {
      if (box.checked) picked.push(box.value as ProviderId);
    });
    save({ sentence: { providers: picked, provider: picked.length === 1 ? picked[0] : 'follow' } });
  };
  $('sentPick').addEventListener('change', saveSentPick);
  $<HTMLSelectElement>('sentMode').addEventListener('change', (e) => save({
    sentence: { mode: (e.target as HTMLSelectElement).value as Settings['sentence']['mode'] },
  }));
  $<HTMLInputElement>('sentPerSentence').addEventListener('change', (e) => save({
    sentence: { perSentence: (e.target as HTMLInputElement).checked },
  }));
  $<HTMLInputElement>('sentDict').addEventListener('change', (e) => save({
    sentence: { dict: (e.target as HTMLInputElement).checked },
  }));

  // 并列对照：按 DOM 顺序收集勾选的通道，面板里也按这个顺序排列
  const saveCompare = (): void => {
    const providers: ProviderId[] = [];
    $('cmpPick').querySelectorAll<HTMLInputElement>('input[type=checkbox]').forEach((box) => {
      if (box.checked) providers.push(box.value as ProviderId);
    });
    save({ compare: { enabled: checked('cmpEnabled'), providers } });
  };
  $<HTMLInputElement>('cmpEnabled').addEventListener('change', saveCompare);
  $('cmpPick').addEventListener('change', saveCompare);

  DICT_SOURCES.forEach((k) => {
    $<HTMLInputElement>('src-' + k).addEventListener('change', () => {
      const sources = {} as Record<string, boolean>;
      DICT_SOURCES.forEach((n) => { sources[n] = checked('src-' + n); });
      save({ sources: sources as Partial<SourceSettings> });
    });
  });

  $('runTest').addEventListener('click', async () => {
    const text = $<HTMLTextAreaElement>('testInput').value.trim();
    const out = $('testOut');
    out.className = 'out';
    if (!text) {
      out.textContent = '请先输入测试文本。';
      return;
    }
    const settings = await fetchSettings();
    const provider = (settings && settings.provider) || 'chrome-ai';
    out.className = 'out';
    out.textContent = '请求中…' + (PROVIDER_TIP[provider] ? '\n' + PROVIDER_TIP[provider] : '');

    const btn = $<HTMLButtonElement>('runTest');
    btn.disabled = true;
    const t0 = Date.now();
    try {
      const res = await testTranslate(text);
      const cost = ((Date.now() - t0) / 1000).toFixed(1);
      if (res.ok && res.data) {
        out.className = 'out';
        out.textContent = res.data.text + '\n\n—— ' + cost + 's' + (res.data.cached ? ' · 来自缓存' : '');
      } else {
        out.className = 'out err';
        out.textContent = (ERR_TEXT[res.error || ''] || res.error)
          + '\n\n原始错误：' + res.error;
      }
    } finally {
      btn.disabled = false;
    }
  });

  bindBackup();
}

/** 备份与恢复：导出整份设置（含凭据）为 JSON；导入时经 mergeSettings 校验并深合并落盘。
    覆盖安装换扩展 ID 会清空 chrome.storage.local，靠这份备份把 DeepL Key / Libre 地址等带回来。 */
function bindBackup(): void {
  const out = $<HTMLDivElement>('backupOut');
  const show = (text: string, isErr: boolean): void => {
    out.hidden = false;
    out.className = 'out' + (isErr ? ' err' : '');
    out.textContent = text;
  };

  $<HTMLButtonElement>('exportSettings').addEventListener('click', async () => {
    try {
      const s = await fetchSettings();
      if (!s) throw new Error('读取设置失败');
      const payload = {
        app: 'selecttrans',
        kind: 'settings-backup',
        version: 1,
        exportedAt: new Date().toISOString(),
        settings: s,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'selecttrans-settings-' + new Date().toISOString().slice(0, 10) + '.json';
      a.click();
      URL.revokeObjectURL(url);
      show('已导出全部设置（含各通道凭据），请妥善保管备份文件。', false);
    } catch (err) {
      show('导出失败：' + (err instanceof Error ? err.message : String(err)), true);
    }
  });

  const file = $<HTMLInputElement>('importFile');
  $<HTMLButtonElement>('importSettings').addEventListener('click', () => {
    out.hidden = true;
    file.value = '';
    file.click();
  });
  file.addEventListener('change', async () => {
    const f = file.files && file.files[0];
    if (!f) return;
    try {
      const raw = JSON.parse(await f.text());
      const imported = raw && typeof raw === 'object' && raw.kind === 'settings-backup' && raw.settings
        ? raw.settings
        : raw;
      if (!imported || typeof imported !== 'object'
        || !(imported.provider || imported.sources || imported.deepl)) {
        throw new Error('不是本扩展导出的设置文件（缺少 provider / sources / deepl 字段）');
      }
      await saveSettings(imported as SettingsPatch);
      await loadSettings();
      show('已导入并合并设置，凭据与配置已恢复。', false);
    } catch (err) {
      show('导入失败：' + (err instanceof Error ? err.message : String(err)), true);
    }
  });
}

bind();
void loadSettings();
