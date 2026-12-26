/* =========================================================
 * 划词译 · SelectTrans — background service worker 入口
 * 职责：消息路由 / 长连接流式通道 / 右键菜单
 * 业务实现都在 TranslationService 与 providers/ 里，这里只做接线。
 * ========================================================= */
import { dictLookup } from './dictionary';
import { aiTranslate, aiTranslateParallel } from './TranslationService';
import type { ChannelEvent } from './TranslationService';
import { PARALLEL_ALLOWED, PROVIDERS, isParallelAllowed, runProvider, translateViaFreeMT } from './providers/index';
import { AI_PORT } from '../shared/messaging/protocol';
import type { AiPortEvent, AiStartMessage, Envelope, MessageResponse } from '../shared/messaging/protocol';
import { getSettings, setSettings, DEFAULT_SETTINGS } from '../shared/storage/settings';
import { cacheClear } from '../shared/storage/cache';
import type { DictResult, Settings, SettingsPatch, TranslateRequest, TranslateResult } from '../shared/types';
import { effectiveTargetLang } from '../shared/text';
import { TRANSLATION_TIMEOUT_MS, withTimeout } from '../shared/async';

/* 对外暴露的接口。test-providers.js / test-smoke.js 用 vm 加载打包产物后直接取用。 */
export {
  aiTranslate,
  aiTranslateParallel,
  PARALLEL_ALLOWED,
  PROVIDERS,
  isParallelAllowed,
  runProvider,
  translateViaFreeMT,
  dictLookup,
  getSettings,
  setSettings,
  handleMenuClick,
  DEFAULT_SETTINGS,
  effectiveTargetLang,
  withTimeout,
};
export { buildLinks, fetchYoudaoJSON, parseYoudao, fetchWiktionary, fetchFreeDictionary, fetchYoudaoSuggest } from './dictionary';
export { buildPrompt, cleanOutput, hashStr, isSentenceText, isWordText, splitChunks, splitSentences, stripTags, textLooksZh } from '../shared/text';

const MENU_ID = 'st-lookup';
const NATIVE_HOST = 'com.selecttrans.selection_host';

/** 统一把抛出的东西变成错误码字符串 */
function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string' && err) return err;
  return String(err ?? '');
}

let settingsNoticeTimer = 0;
/* 仅在 settings:set 落盘后按需通知各标签页，合并连续改动；
   避免每个标签页常驻 chrome.storage.onChanged（缓存写入等频繁操作都会触发）。 */
function notifySettingsChanged(): void {
  clearTimeout(settingsNoticeTimer);
  settingsNoticeTimer = setTimeout(() => {
    settingsNoticeTimer = 0;
    void chrome.tabs.query({}).then((tabs) => {
      for (const tab of tabs) {
        if (tab.id == null) continue;
        void chrome.tabs.sendMessage(tab.id, { type: 'st:settings-changed' }).catch(() => {});
      }
    }).catch(() => {});
  }, 120);
}

export interface NativePdfSelection {
  text: string;
  rect: { x: number; y: number; width: number; height: number } | null;
}

/** 点击 PDF 常驻「译」浮标时按需调用 macOS 原生桥接读一次 AX 选区，不常驻、不轮询、不读剪贴板。 */
export async function getNativePdfSelection(): Promise<{ ok: boolean; data?: NativePdfSelection; error?: string }> {
  if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendNativeMessage) {
    return { ok: false, error: 'NATIVE_HOST_UNAVAILABLE' };
  }
  try {
    const res = await withTimeout(() => new Promise<{
      ok?: boolean;
      text?: string;
      rect?: { x?: number; y?: number; width?: number; height?: number };
      error?: string;
    }>((resolve, reject) => {
      chrome.runtime.sendNativeMessage(NATIVE_HOST, { action: 'getSelection' }, (reply) => {
        const err = chrome.runtime.lastError;
        if (err) {
          reject(new Error(/not found/i.test(err.message || '') ? 'NATIVE_HOST_NOT_FOUND' : 'NATIVE_HOST_ERROR'));
          return;
        }
        resolve(reply || { ok: false, error: 'NO_RESPONSE' });
      });
    }), 6000);
    if (!res || res.ok !== true || !res.text) {
      return { ok: false, error: (res && res.error) || 'NO_SELECTION' };
    }
    const r = res.rect;
    const rect = r && Number.isFinite(r.x) && Number.isFinite(r.y)
      && Number.isFinite(r.width) && Number.isFinite(r.height)
      && r.width! > 0 && r.height! > 0
      ? { x: r.x!, y: r.y!, width: r.width!, height: r.height! }
      : null;
    return { ok: true, data: { text: res.text, rect } };
  } catch (err) {
    return { ok: false, error: errMsg(err) };
  }
}

function handleMessage(
  msg: Envelope,
  _sender: chrome.runtime.MessageSender,
  sendResponse: (res: MessageResponse<unknown>) => void,
): boolean {
  void (async () => {
    try {
      switch (msg && msg.type) {
        case 'dict:lookup':
          sendResponse({ ok: true, data: await dictLookup((msg.payload || {}) as { text: string }) });
          break;
        case 'settings:get':
          sendResponse({ ok: true, data: await getSettings() });
          break;
        case 'settings:set':
          sendResponse({ ok: true, data: await setSettings((msg.payload || {}) as SettingsPatch) });
          notifySettingsChanged();
          break;
        case 'ai:translate': {
          // 设置页「连通性测试」用：限制整个调用链，响应体卡住也会结束
          const data = await withTimeout(
            (signal) => aiTranslate((msg.payload || {}) as TranslateRequest, null, { signal }),
            TRANSLATION_TIMEOUT_MS,
          );
          sendResponse({ ok: true, data });
          break;
        }
        case 'st:pdf-selection':
          sendResponse(await getNativePdfSelection());
          break;
        case 'cache:clear':
          await cacheClear();
          sendResponse({ ok: true });
          break;
        case 'open:options':
          void chrome.runtime.openOptionsPage();
          sendResponse({ ok: true });
          break;
        default:
          sendResponse({ ok: false, error: 'UNKNOWN_MESSAGE' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: errMsg(err) });
    }
  })();
  return true; // 异步响应必须返回 true
}

function handleConnect(port: chrome.runtime.Port): void {
  if (port.name !== AI_PORT) return;
  let disconnected = false;
  let active: AbortController | null = null;
  const cancel = (reason: string): void => {
    const current = active;
    active = null;
    if (current) current.abort(reason);
  };

  port.onDisconnect.addListener(() => {
    disconnected = true;
    cancel('ABORTED');
  });
  port.onMessage.addListener((raw: AiStartMessage) => {
    if (!raw || raw.type !== 'start' || disconnected) return;
    // 一个端口同时只保留一个任务；新 start 先取消旧任务，禁止并发叠加
    cancel('ABORTED');
    const controller = new AbortController();
    active = controller;
    const push = (payload: AiPortEvent): void => {
      if (disconnected || active !== controller) return;
      try {
        port.postMessage(payload);
      } catch {
        disconnected = true;
        cancel('ABORTED');
      }
    };
    const req = (raw.payload || {}) as TranslateRequest;
    // 只要带的是数组就走并列（哪怕只剩一个远程通道，也要按列独立、不兜底）
    const multi = Array.isArray(req.providers) && req.providers.length > 0;

    void (async () => {
      try {
        await withTimeout(async (signal) => {
          if (multi) {
            // 并列对照不发 done —— 主容器是 grid，清它会把所有列一起抹掉
            await aiTranslateParallel(req, (ev: ChannelEvent) => push({ type: 'chan', ...ev }), signal);
          } else {
            const res: TranslateResult = await aiTranslate(
              req,
              (partial: string) => push({ type: 'partial', text: partial }),
              { signal },
            );
            push({ type: 'done', text: res.text, cached: res.cached, pairs: res.pairs || null });
          }
        }, TRANSLATION_TIMEOUT_MS, controller.signal);
      } catch (err) {
        push({ type: 'error', code: errMsg(err) });
      } finally {
        if (active === controller) active = null;
      }
    })();
  });
}

function createMenu(): void {
  try {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: '用「划词译」翻译选中的内容',
      contexts: ['selection'],
    });
  } catch {
    // 菜单已存在（重复安装）时忽略
  }
}

/** 选区统一来自浏览器右键菜单的 selectionText（普通网页与原生 PDF 选区都走这里，不读剪贴板）。 */
function handleMenuClick(info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab): void {
  if (!tab || !tab.id || !info || info.menuItemId !== MENU_ID) return;
  const text = (info.selectionText || '').trim();
  if (!text) return;
  chrome.tabs.sendMessage(tab.id, { type: 'st:open', text }).catch(() => {});
}

function handleInstalled(): void {
  createMenu();
}

/** 挂上所有监听。service worker 里自动调用；测试环境（vm）里不调用。 */
export function attach(): void {
  chrome.runtime.onMessage.addListener(handleMessage);
  chrome.runtime.onConnect.addListener(handleConnect);
  chrome.runtime.onInstalled.addListener(handleInstalled);
  chrome.contextMenus.onClicked.addListener(handleMenuClick);
}

const inServiceWorker = typeof chrome !== 'undefined'
  && Boolean(chrome.runtime && chrome.runtime.onMessage)
  // service worker 没有 DOM；vm 沙箱里也没有 runtime，两个条件一起兜住
  && typeof document === 'undefined';

if (inServiceWorker) attach();

export type { DictResult, Settings, TranslateRequest };
