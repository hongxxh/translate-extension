/* 编排层：把选区、气泡、面板、翻译请求串起来。
   - 选区/视口事件 → SelectionManager
   - 气泡 → FloatingButton
   - 结果渲染 → TranslationPanel
   - 远程通道 → background 的长连接；本机通道 → 页面上下文直调 */
import { SelectionManager } from './selection/SelectionManager';
import { FloatingButton } from './ui/FloatingButton';
import { HOST_ID, h, mountHost } from './ui/shadow-root';
import { TranslationPanel, compareList } from './ui/TranslationPanel';
import { apply, rangeRect, TIP_BOX } from './selection/selection-utils';
import { runChromeAi } from './providers/ChromeAiProvider';
import { fetchSettings, getPdfSelection, lookup, saveSettings } from '../shared/messaging/client';
import { AI_PORT } from '../shared/messaging/protocol';
import type { AiPortEvent } from '../shared/messaging/protocol';
import { applyPatch, mergeSettings } from '../shared/storage/settings';
import { PROVIDER_LABELS } from '../shared/constants';
import { isSentenceText, isWordText } from '../shared/text';
import type {
  ProviderId,
  SentenceMode,
  Settings,
  SettingsPatch,
} from '../shared/types';

const OPEN_DEDUPE_MS = 800;
/** 后台连接失败后的退避时长：期间不再发起新的长连接 */
const BG_BACKOFF_MS = 15000;

export class TranslationController {
  private settings: Settings = mergeSettings(null);
  private panel: TranslationPanel | null = null;
  private readonly tip: FloatingButton;
  private readonly selection: SelectionManager;
  private port: chrome.runtime.Port | null = null;
  private text = '';
  private rect: DOMRect | null = null;
  private prefer: 'above' | 'below' = 'above';
  /* Chrome 原生 PDF 预览（PDFium 插件层）不暴露 DOM 选区/选区事件。
     两条事件驱动入口：① 常驻「译」浮标 → background 按需调 macOS 原生桥接（AXSelectedText /
     AXBoundsForTextMarkerRange）读当前选区文字与位置；② 右键菜单 selectionText → st:open。
     不读剪贴板、不轮询、不设快捷键。 */
  private readonly isPdfShell: boolean = window === window.top && document.contentType === 'application/pdf';
  private pdfHintHost: HTMLElement | null = null;
  private pdfHintTimer = 0;
  private pdfBtnHost: HTMLElement | null = null;
  private pdfBackdrop: HTMLElement | null = null;
  private lastOpen: { text: string; at: number } | null = null;
  private generation = 0;
  private started = false;
  /* 后台连接失败后的退避窗口：窗口内不再反复 connect（熔断），
     避免扩展重载/后台未就绪时每次划词都撞一次墙 */
  private bgBrokenUntil = 0;
  private settingsRefreshTimer = 0;

  constructor() {
    this.tip = new FloatingButton((text, rect) => this.openPanel(text, rect));
    this.selection = new SelectionManager({
      settings: () => this.settings,
      onTip: (text, rect) => this.maybeShowTip(text, rect),
      onOpen: (text, rect) => this.openOnce(text, rect),
      onEmpty: () => this.tip.hideSoon(),
      onHideTip: () => this.tip.hide(),
      onOutsideDown: () => {
        if (this.panel) this.closePanel();
        this.tip.hide();
      },
      onEscape: () => {
        if (this.panel) this.closePanel();
        this.tip.hide();
      },
      onViewportChange: () => {
        if (this.panel) this.closePanel();
        this.tip.hide();
      },
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    const settings = await fetchSettings();
    if (settings) this.settings = settings;

    this.selection.start();
    chrome.runtime.onMessage.addListener(this.onRuntimeMessage);

    // 标记注入完成：DOM 是共享的，页面与自动化测试都能读到这个属性
    document.documentElement.setAttribute('data-st-ready', '1');
    if (this.isPdfShell) this.startPdfMode();
  }

  destroy(): void {
    this.selection.destroy();
    this.tip.destroy();
    this.closePanel();
    window.clearTimeout(this.settingsRefreshTimer);
    this.settingsRefreshTimer = 0;
    window.clearTimeout(this.pdfHintTimer);
    if (this.pdfHintHost) this.pdfHintHost.remove();
    this.pdfHintHost = null;
    window.removeEventListener('resize', this.positionPdfButton);
    if (this.pdfBtnHost) this.pdfBtnHost.remove();
    this.pdfBtnHost = null;
    this.hidePdfBackdrop();
    try {
      chrome.runtime.onMessage.removeListener(this.onRuntimeMessage);
    } catch { /* 上下文已失效 */ }
    document.documentElement.removeAttribute('data-st-ready');
    document.documentElement.removeAttribute('data-st-pdf');
    this.started = false;
  }

  /* --------------------- 原生 PDF 预览：AX 选区 / 右键菜单 --------------------- */

  private startPdfMode(): void {
    document.documentElement.setAttribute('data-st-pdf', '1');
    this.showPdfHint();
    this.showPdfButton();
    window.addEventListener('resize', this.positionPdfButton);
  }

  /* 常驻「译」浮标：点击时按需通过 macOS 辅助功能桥接读一次当前选区文字与位置；
     不读剪贴板、不轮询，桥接不可用时给出右键菜单兜底提示。 */
  private showPdfButton(): void {
    if (this.pdfBtnHost) return;
    const mount = mountHost(HOST_ID + '-pdf-btn');
    const wrap = h('div', 'st-tip-wrap');
    const btn = h('button', 'st-tip', '译');
    btn.title = '翻译当前选中的 PDF 文字（macOS 辅助功能读取选区，无需复制）';
    btn.setAttribute('aria-label', '划词译');
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      void this.openPdfSelection();
    });
    wrap.appendChild(btn);
    mount.shadow.appendChild(wrap);
    this.pdfBtnHost = mount.host;
    this.positionPdfButton();
  }

  private positionPdfButton = (): void => {
    if (!this.pdfBtnHost) return;
    apply(this.pdfBtnHost, window.innerWidth - TIP_BOX - 8,
      Math.round(window.innerHeight / 2 - TIP_BOX / 2), TIP_BOX, TIP_BOX);
  };

  /** 无 AX 选区矩形时的兜底位置：PDF 工具栏下方居中 */
  private pdfAnchorRect(): DOMRect {
    const w = Math.min(320, Math.max(120, window.innerWidth - 32));
    return new DOMRect(Math.round(window.innerWidth / 2 - w / 2), 58, w, 4);
  }

  private async openPdfSelection(): Promise<void> {
    const res = await getPdfSelection();
    if (!res.ok || !res.data || !res.data.text) {
      const code = res.error || 'NO_SELECTION';
      const hint = code === 'NO_SELECTION'
        ? '没有读到选中文字：请先在 PDF 里拖选一段文字，再点右侧「译」浮标。'
        : code === 'AX_NOT_TRUSTED'
          ? 'macOS 辅助功能尚未授权：运行 bash tools/install-macos-selection-host.sh 后在「系统设置 → 隐私与安全性 → 辅助功能」勾选桥接程序；也可选中文字后右键翻译。'
          : '原生选区桥接未就绪：请选中文字后右键点「用「划词译」翻译选中的内容」。';
      this.showPdfHint(hint);
      return;
    }
    const r = res.data.rect;
    if (r && r.width > 0 && r.height > 0 && Number.isFinite(r.x) && Number.isFinite(r.y)) {
      this.openPanel(res.data.text, new DOMRect(r.x, r.y, r.width, r.height), 'above');
    } else {
      this.openPanel(res.data.text, this.pdfAnchorRect(), 'below');
    }
  }

  private showPdfHint(custom?: string): void {
    if (this.pdfHintHost) this.pdfHintHost.remove();
    window.clearTimeout(this.pdfHintTimer);

    const host = document.createElement('div');
    host.id = HOST_ID + '-hint';
    host.style.cssText = 'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;display:block;';
    const shadow = host.attachShadow({ mode: 'open' });
    const body = custom || 'PDF 划词：选中文字后点右侧「译」浮标，或右键点「用「划词译」翻译选中的内容」。';

    const style = document.createElement('style');
    style.textContent = '.pill{position:fixed;top:64px;right:14px;max-width:360px;box-sizing:border-box;'
      + 'background:#1f2937;color:#f9fafb;border-radius:10px;padding:10px 12px;'
      + 'font:12px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;'
      + 'box-shadow:0 6px 24px rgba(0,0,0,.24);display:flex;gap:10px;align-items:flex-start}'
      + 'button{flex:none;border:0;background:transparent;color:#cbd5e1;font-size:15px;line-height:1;'
      + 'cursor:pointer;padding:0 2px}button:hover{color:#fff}';
    const pill = document.createElement('div');
    pill.className = 'pill';
    const span = document.createElement('span');
    span.textContent = body;
    const close = document.createElement('button');
    close.type = 'button';
    close.setAttribute('aria-label', '关闭提示');
    close.textContent = '×';
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      window.clearTimeout(this.pdfHintTimer);
      host.remove();
      if (this.pdfHintHost === host) this.pdfHintHost = null;
    });
    pill.appendChild(span);
    pill.appendChild(close);
    shadow.appendChild(style);
    shadow.appendChild(pill);
    (document.body || document.documentElement).appendChild(host);
    this.pdfHintHost = host;
    this.pdfHintTimer = window.setTimeout(() => {
      host.remove();
      if (this.pdfHintHost === host) this.pdfHintHost = null;
    }, custom ? 7000 : 12000);
  }

  /* 原生 PDF 插件会吞掉它区域内的 mousedown，普通网页那套「点页面空白处关面板」失效。
     面板打开时铺一层比面板低、比 PDF 高的透明遮罩：点面板外任意处即关闭面板；
     关闭后立刻撤掉，PDF 的选区/滚动/工具栏完全不受影响。顶部留 52px 不挡 PDF 工具栏。 */
  private showPdfBackdrop(): void {
    this.hidePdfBackdrop();
    const host = document.createElement('div');
    host.id = HOST_ID + '-backdrop';
    host.setAttribute('data-st-pdf-backdrop', '1');
    host.style.cssText = 'all:initial;position:fixed;left:0;right:0;top:52px;bottom:0;'
      + 'z-index:2147483646;display:block;background:transparent;';
    host.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      if (this.pdfBackdrop === host) this.closePanel();
    });
    (document.body || document.documentElement).appendChild(host);
    this.pdfBackdrop = host;
  }

  private hidePdfBackdrop(): void {
    if (this.pdfBackdrop) this.pdfBackdrop.remove();
    this.pdfBackdrop = null;
  }

  /* --------------------------- 气泡 --------------------------- */

  private maybeShowTip(text: string, rect: DOMRect): void {
    // 同一种选区不要反复重建气泡，否则位置会跳
    if (this.tip.visible && this.tip.currentText === text) {
      this.tip.keepAlive();
      return;
    }
    this.tip.show(text, rect);
  }

  /* mouseup 与 selectionchange 可能都命中同一段选区，这里做一次去重，
     避免面板被连续开两次、翻译请求也发两遍。 */
  private openOnce(text: string, rect: DOMRect): void {
    // 面板已经开着同一个词：不重建面板、不重发翻译/词典请求。
    // 要重试先关面板（点别处或 Esc），否则就是反复 connect + 重复请求。
    if (this.panel && this.text === text) return;
    const now = Date.now();
    if (this.lastOpen && this.lastOpen.text === text && now - this.lastOpen.at < OPEN_DEDUPE_MS) return;
    this.lastOpen = { text, at: now };
    this.openPanel(text, rect);
  }

  /* --------------------------- 面板 --------------------------- */

  private closePanel(): void {
    this.generation++;
    if (this.port) {
      try { this.port.disconnect(); } catch { /* 已断开 */ }
      this.port = null;
    }
    if (this.panel) {
      this.panel.close();
      this.panel = null;
    }
    this.hidePdfBackdrop();
    this.text = '';
  }

  private targetLang(): string {
    return this.settings.targetLang || 'zh-CN';
  }

  private async persist(patch: SettingsPatch): Promise<void> {
    const res = await saveSettings(patch);
    if (res.ok && res.data) this.settings = res.data;
  }

  private openPanel(text: string, rect: DOMRect, prefer: 'above' | 'below' = 'above'): void {
    this.closePanel();
    this.tip.hide();
    this.text = text;
    this.rect = rect;
    this.prefer = prefer;

    const panel = new TranslationPanel(() => this.settings, text, {
      onProviderChange: (p) => void this.handleProviderChange(p),
      onCompareToggle: (next) => void this.handleCompareToggle(next),
      onSentenceModeChange: (mode) => void this.handleSentenceModeChange(mode),
      onLookupWord: (word, rect) => this.openPanel(word, rect, this.prefer),
      onClose: () => this.closePanel(),
    });
    this.panel = panel;
    if (this.isPdfShell) this.showPdfBackdrop();
    panel.open(rect, prefer);

    if (this.settings.aiEnabled !== false) {
      void this.startAi(text, this.targetLang());
    } else if (panel.columns) {
      panel.columns.forEach((c) => panel.showError('AI_DISABLED', c.body));
    } else {
      panel.showError('AI_DISABLED');
    }

    this.loadDictionary(panel, text.trim());
  }

  private async handleProviderChange(provider: ProviderId): Promise<void> {
    this.settings = { ...this.settings, provider };
    // 当前是句子且已勾专用通道时，同步改写为这一条，否则面板下拉看起来没生效
    const patch: SettingsPatch = { provider };
    const sentPicked = this.settings.sentence && Array.isArray(this.settings.sentence.providers)
      ? this.settings.sentence.providers : [];
    if (this.text && isSentenceText(this.text) && sentPicked.length) {
      patch.sentence = { providers: [provider], provider };
    }
    await this.persist(patch);
    if (this.text) void this.startAi(this.text, this.targetLang());
  }

  private async handleCompareToggle(next: { enabled: boolean; providers: ProviderId[] }): Promise<void> {
    // 第 1 节 compare 只管单词，第 8 节 sentence.providers 只管句子，互不串写
    if (this.text && isSentenceText(this.text)) {
      const providers = next.enabled ? next.providers : [];
      const patch: SettingsPatch = { sentence: { providers, provider: providers.length === 1 ? providers[0] : 'follow' } };
      this.settings = applyPatch(this.settings, patch);
      await this.persist(patch);
    } else {
      this.settings = { ...this.settings, compare: { ...this.settings.compare, ...next } };
      await this.persist({ compare: next });
    }
    if (this.text && this.rect) this.openPanel(this.text, this.rect, this.prefer);
  }

  private async handleSentenceModeChange(mode: SentenceMode): Promise<void> {
    this.settings = {
      ...this.settings,
      sentence: { ...this.settings.sentence, mode },
    };
    await this.persist({ sentence: { mode } });
    if (this.text) void this.startAi(this.text, this.targetLang());
  }

  /* 句子默认不查词典（词典查不到整句），但设置里可以打开 */
  private loadDictionary(panel: TranslationPanel, trimmed: string): void {
    const sc = this.settings.sentence || {};
    if (isSentenceText(trimmed) && !sc.dict) {
      panel.showEmptyDict('已按句子翻译。划选单词或短语可查词典、看例句。');
      return;
    }

    void lookup(trimmed).then((res) => {
      if (!this.panel || this.panel !== panel) return;
      if (res.ok && res.data) {
        panel.showDictionary(res.data, trimmed);
        panel.showLinks(res.data.links || []);
        return;
      }
      panel.showEmptyDict('词典查询失败：' + (res.error || '未知错误'));
      panel.showLinks([
        {
          name: 'Cambridge',
          url: 'https://dictionary.cambridge.org/dictionary/english-chinese-simplified/' + encodeURIComponent(trimmed),
        },
        {
          name: 'Merriam-Webster',
          url: 'https://www.merriam-webster.com/dictionary/' + encodeURIComponent(trimmed),
        },
      ]);
    });
  }

  /* --------------------------- 翻译 --------------------------- */

  /** 实际使用的通道：句子若只勾了一条专用通道，就不跟随主通道 */
  private effectiveProvider(text: string): ProviderId {
    const sc = this.settings.sentence || {};
    const picked = Array.isArray(sc.providers) ? sc.providers : [];
    if (text && isSentenceText(text) && picked.length === 1) {
      return PROVIDER_LABELS[picked[0] as ProviderId] ? (picked[0] as ProviderId) : this.settings.provider;
    }
    return this.settings.provider;
  }

  /** 单通道：provider 为字符串；并列：providers 为数组，逐列回填 */
  private startViaBackground(
    text: string,
    targetLang: string,
    provider: ProviderId | null,
    providers?: ProviderId[] | null,
  ): void {
    if (this.port) {
      try { this.port.disconnect(); } catch { /* 已断开 */ }
    }

    const panel = this.panel;
    // 熔断：后台刚连不上，退避窗口内不再尝试，直接亮错误
    if (Date.now() < this.bgBrokenUntil) {
      const cols = panel && panel.columns;
      if (cols) cols.forEach((c) => panel.showError('BG_DISCONNECTED', c.body));
      else if (panel) panel.showError('BG_DISCONNECTED');
      return;
    }

    const port = chrome.runtime.connect({ name: AI_PORT });
    this.port = port;
    const isWord = isWordText(text);
    let gotEvent = false; // 收到过任何回推事件才算这条连接真正可用

    // 连接失败（后台未就绪 / 扩展重载后旧页面残留）必须读掉 runtime.lastError，
    // 否则 Chrome 会在页面 console 记一条 "Unchecked runtime.lastError"，划词频繁时刷屏
    port.onDisconnect.addListener(() => {
      const err = chrome.runtime.lastError;
      if (this.port !== port) return;
      this.port = null;
      try { port.disconnect(); } catch { /* 已断开 */ }
      // 一条消息都没收到就断 = 后台根本不可达，进入退避窗口，别让下一次划词再撞
      if (!gotEvent) this.bgBrokenUntil = Date.now() + BG_BACKOFF_MS;
      if (this.panel) this.panel.showError('BG_DISCONNECTED');
      void err;
    });

    port.onMessage.addListener((m: AiPortEvent) => {
      // 旧 port 的尾部事件不得写入新请求/新面板
      if (!panel || this.port !== port || this.panel !== panel) return;
      gotEvent = true;
      this.bgBrokenUntil = 0;
      if (!m) return;

      if (m.type === 'chan') {
        const cols = panel.columns || [];
        // 优先按通道名匹配，避免任一侧过滤顺序不同导致错位
        const col = cols.filter((c) => c.provider === m.provider)[0] || cols[m.index];
        if (!col) return;
        if (m.phase === 'partial') {
          panel.showText(m.text, { isWord }, col.body);
        } else if (m.phase === 'done') {
          panel.showText(m.text, { isWord }, col.body);
          col.tag.textContent = m.cached ? '缓存' : '';
        } else if (m.phase === 'error') {
          panel.showError(m.code, col.body);
          col.tag.textContent = '失败';
        }
        return;
      }

      if (m.type === 'partial') {
        // 逐句对照是一句句回来的，partial 阶段只做局部呈现，等 done 一起铺开
        panel.showText(m.text, { isWord });
      } else if (m.type === 'done') {
        panel.showText(m.text, { isWord, pairs: m.pairs });
        panel.setModeTag(m.cached ? '缓存' : '');
      } else if (m.type === 'error') {
        panel.showError(m.code);
      }
    });

    try {
      port.postMessage({ type: 'start', payload: { text, targetLang, provider, providers } });
    } catch {
      // port 已死时 postMessage 会同步抛异常
      if (this.port === port) {
        try { port.disconnect(); } catch { /* 已断开 */ }
        this.port = null;
      }
      if (this.panel) this.panel.showError('BG_DISCONNECTED');
    }
  }

  private async startAi(text: string, targetLang: string): Promise<void> {
    const panel = this.panel;
    if (!panel) return;
    const generation = ++this.generation;
    const isCurrent = (): boolean => this.panel === panel && this.generation === generation;

    // 句子可能单独指定了通道，这里要与 background 的判定保持一致
    const provider = this.effectiveProvider(text);
    const cmp = compareList(this.settings, text);
    const cols = panel.columns;

    // 并列对照：每列一个通道，各写各的，互不覆盖
    if (cmp && cols) {
      const isWord = isWordText(text);

      cols.forEach((c) => {
        c.tag.textContent = '';
        panel.showLoading(c.body);
      });
      if (this.settings.aiEnabled === false) {
        cols.forEach((c) => panel.showError('AI_DISABLED', c.body));
        return;
      }

      const remote: ProviderId[] = [];
      cmp.forEach((p) => {
        const col = cols.filter((c) => c.provider === p)[0];
        if (!col) return;
        if (p === 'chrome-ai') {
          // 本机模型只能在页面上下文跑，单独起一路，不和 port 通道混在一起
          void runChromeAi(text, targetLang, (t) => {
            if (!isCurrent()) return;
            panel.showText(t, { isWord }, col.body);
          }).then((ok) => {
            if (!isCurrent()) return;
            if (ok) {
              col.tag.textContent = '本机';
            } else {
              panel.showError('CHROME_AI_UNAVAILABLE', col.body);
              col.tag.textContent = '不可用';
            }
          }).catch((err: unknown) => {
            if (!isCurrent()) return;
            panel.showError(err instanceof Error ? err.message : 'CHROME_AI_UNAVAILABLE', col.body);
            col.tag.textContent = '失败';
          });
        } else {
          remote.push(p);
        }
      });

      if (remote.length) this.startViaBackground(text, targetLang, null, remote);
      return;
    }

    panel.syncProviderSelect(provider);
    panel.showLoading();

    if (provider === 'chrome-ai') {
      let ok = false;
      try {
        ok = await runChromeAi(text, targetLang, (t) => {
          if (!isCurrent()) return;
          panel.showText(t, { isWord: isWordText(text) });
        });
      } catch (err) {
        // 本机通道超时/取消就结束，不再自动触发另一轮后台翻译
        if (isCurrent()) panel.showError(err instanceof Error ? err.message : 'CHROME_AI_UNAVAILABLE');
        return;
      }
      if (!isCurrent()) return;
      if (ok) {
        panel.setModeTag('本机');
        return;
      }
      // 仅「本机不可用」才交给 background 按降级链处理
      panel.showLoading();
      this.startViaBackground(text, targetLang, provider);
      return;
    }

    this.startViaBackground(text, targetLang, provider);
  }

  /* --------------------------- background 消息 --------------------------- */

  private onRuntimeMessage = (msg: { type?: string; text?: string }): void => {
    if (!msg) return;

    if (msg.type === 'st:open' && msg.text) {
      const text = msg.text.trim();
      if (!text) return;
      if (this.isPdfShell) {
        // 原生 PDF 的选区来自右键菜单 selectionText，没有 DOM Range，定位在工具栏下方
        this.openPanel(text, this.pdfAnchorRect(), 'below');
        return;
      }
      const sel = window.getSelection();
      let rect: DOMRect | null = null;
      try {
        rect = sel && sel.rangeCount ? rangeRect(sel.getRangeAt(0)) : null;
      } catch {
        rect = null;
      }
      if (!rect) {
        rect = new DOMRect(window.innerWidth / 2 - 100, 120, 200, 20);
      }
      this.openPanel(text, rect);
    }

    if (msg.type === 'st:settings-changed') {
      this.applySettings();
    }
  };

  /* 只在后台 settings:set 完成后按需通知时读一次设置并刷新已开面板；
     不在每个标签页常驻 chrome.storage.onChanged（缓存写入等频繁操作都会触发，太耗性能）。 */
  private applySettings(): void {
    void fetchSettings().then((s) => {
      if (!s) return;
      this.settings = s;
      if (!this.panel || !this.text || !this.rect) return;
      const text = this.text;
      const rect = this.rect;
      const prefer = this.prefer;
      window.clearTimeout(this.settingsRefreshTimer);
      this.settingsRefreshTimer = window.setTimeout(() => {
        this.settingsRefreshTimer = 0;
        if (this.panel && this.text === text) this.openPanel(text, rect, prefer);
      }, 180);
    });
  }
}
