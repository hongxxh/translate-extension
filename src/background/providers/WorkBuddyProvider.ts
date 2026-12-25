/* WorkBuddy —— 本机 codebuddy CLI 桥接通道。
   MV3 service worker 不能起子进程，由 tools/codebuddy-bridge.mjs 在本机
   127.0.0.1:34578 起 HTTP 服务，spawn `codebuddy -p … --output-format json`。
   响应是 JSON 数组，取 type==='result' 的条目的 result 字段为译文。
   逐句对照模式走 translateMany：整段句子一次 CLI 调用批量翻，行数对齐即成对返回。 */
import { fetchWithTimeout, isStopError } from '../../shared/async';
import type { Provider } from './types';

type BridgeRes = { ok?: boolean; text?: string; texts?: string[] | null; error?: string };

function bridgeBase(settings: { workbuddy?: { baseUrl?: string } }): string {
  const base = String((settings.workbuddy || {}).baseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('WORKBUDDY_NO_BASEURL');
  return base;
}

async function postBridge(base: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<BridgeRes> {
  let res: Response;
  try {
    res = await fetchWithTimeout(base + '/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, signal);
  } catch (err) {
    if (isStopError(err)) throw err;
    throw new Error('WORKBUDDY_BRIDGE_DOWN');
  }
  const json = await res.json().catch(() => ({})) as BridgeRes;
  if (!res.ok || json.ok === false) {
    throw new Error('WorkBuddy：' + (json.error || '桥接返回 HTTP ' + res.status));
  }
  return json;
}

export const workBuddyProvider: Provider = {
  id: 'workbuddy',
  async translate(ctx, settings, onPartial, signal) {
    const base = bridgeBase(settings);
    const json = await postBridge(base, { text: ctx.text, targetLang: ctx.targetLang, kind: ctx.kind }, signal);
    const text = json.text;
    if (!text) throw new Error('EMPTY_RESULT');
    if (onPartial) onPartial(text);
    return text;
  },

  async translateMany(texts, targetLang, settings, signal) {
    // 句内换行（PDF 复制或跨行选区常见）压成空格，避免桥接按行对齐时错位
    const cleaned = texts.map((t) => String(t || '').replace(/\s*\n\s*/g, ' ').trim());
    if (!cleaned.length || cleaned.some((t) => !t)) return null;
    const base = bridgeBase(settings);
    const json = await postBridge(base, { sentences: cleaned, targetLang }, signal);
    if (!Array.isArray(json.texts) || json.texts.length !== cleaned.length) return null;
    return json.texts;
  },
};
