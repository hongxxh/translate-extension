/* 翻译业务层：决定「用什么通道、什么目标语言、要不要逐句」，
   并负责缓存 → 调用 → 兜底 → 清洗 → 回写缓存。 */
import { isStopError, throwIfStopped } from '../shared/async';
import { cacheGet, cacheSet, cacheKey } from '../shared/storage/cache';
import { getSettings } from '../shared/storage/settings';
import {
  buildPrompt,
  cleanOutput,
  effectiveTargetLang,
  isWordText,
  mapLimit,
  splitSentences,
} from '../shared/text';
import type {
  ProviderId,
  SentencePair,
  Settings,
  TranslateContext,
  TranslateKind,
  TranslateRequest,
  TranslateResult,
} from '../shared/types';
import { PROVIDERS, isParallelAllowed, runProvider } from './providers/index';
import type { PartialFn } from './providers/types';

export interface AiOptions {
  /** false = 不做 free-mt 兜底（并列对照用） */
  fallback?: boolean;
  /** true = 不产生对照对（调用方显式关闭时使用） */
  noPairs?: boolean;
  /** 面板关闭、重新发起或总超时都会中止整个调用链 */
  signal?: AbortSignal;
}

export type ChannelEvent =
  | { index: number; provider: ProviderId; phase: 'partial'; text: string }
  | { index: number; provider: ProviderId; phase: 'done'; text: string; cached?: boolean; pairs?: SentencePair[] | null }
  | { index: number; provider: ProviderId; phase: 'error'; code: string };

/** 单词 / 句子判定：与 content 的 isSentenceText 保持一致 */
function kindOf(src: string): TranslateKind {
  return isWordText(src) ? 'word' : 'sentence';
}

function ctxOf(text: string, targetLang: string, kind: TranslateKind): TranslateContext {
  return { text, targetLang, prompt: buildPrompt(text, targetLang, kind), kind };
}

/** 一次通道调用：缓存 → 调用 → 兜底 → 清洗 → 回写缓存 */
export async function runOnce(
  provider: string,
  ctx: TranslateContext,
  onPartial: PartialFn,
  settings: Settings,
  allowFallback: boolean,
  signal?: AbortSignal,
): Promise<TranslateResult> {
  throwIfStopped(signal);
  const key = cacheKey(provider, ctx.targetLang, ctx.kind, ctx.text);
  const hit = await cacheGet(key);
  throwIfStopped(signal);
  if (hit) {
    if (onPartial) onPartial(hit);
    return { text: hit, cached: true };
  }

  let raw: string;
  try {
    raw = await runProvider(provider, ctx, onPartial, settings, signal);
  } catch (err) {
    // 超时/取消是终止条件，绝不能再启动免费通道形成第二轮请求
    if (isStopError(err) || (signal && signal.aborted)) {
      throwIfStopped(signal);
      throw err;
    }
    if (allowFallback && provider !== 'free-mt') {
      raw = await runProvider('free-mt', ctx, null, settings, signal);
    } else {
      throw err;
    }
  }

  throwIfStopped(signal);
  const out = cleanOutput(raw);
  if (!out) throw new Error('EMPTY_RESULT');
  await cacheSet(key, out, settings.cacheDays);
  return { text: out, cached: false };
}

export async function aiTranslate(
  req: TranslateRequest,
  onPartial?: PartialFn | null,
  opts?: AiOptions,
): Promise<TranslateResult> {
  const settings = await getSettings();
  if (!settings.aiEnabled) throw new Error('AI_DISABLED');
  const signal = opts && opts.signal;
  throwIfStopped(signal);

  const src = String(req.text || '').trim();
  if (!src) throw new Error('EMPTY_QUERY');

  const kind = kindOf(src);
  const lang = effectiveTargetLang(src, req.targetLang || settings.targetLang);
  const sOpt = settings.sentence;

  // 句子可以单独指定通道：比如单词用本地模型、长句走 DeepL。
  // 只在「调用方没有明确指定通道」时生效——并列对照每列有自己的通道，
  // 不能被句子专用通道整体覆盖，否则所有列都会变成同一个通道的结果。
  let useProvider = req.provider || settings.provider || 'chrome-ai';
  const sentPicked = Array.isArray(sOpt.providers) ? sOpt.providers : [];
  const sentSingle = sentPicked.length === 1 ? sentPicked[0]
    : (sentPicked.length === 0 && sOpt.provider && sOpt.provider !== 'follow' ? sOpt.provider : null);
  if (!req.provider && kind === 'sentence' && sentSingle) {
    useProvider = sentSingle;
  }

  const ctx = ctxOf(src, lang, kind);
  // opts.fallback === false 时不做免费机器翻译兜底（并列对照用）
  const allowFallback = !(opts && opts.fallback === false) && settings.fallbackEnabled;

  // 句子显示方式对所有通道生效：逐句双语 + 按句拆分时切句逐句翻，
  // 单句 / 关闭按句拆分 / 先原文后译文时退化为整块「原文 + 译文」一对
  const wantPairs = kind === 'sentence'
    && sOpt.mode === 'bilingual'
    && !(opts && opts.noPairs);

  if (wantPairs && sOpt.perSentence !== false) {
    const sentences = splitSentences(src).slice(0, 24);
    if (sentences.length >= 2) {
      // 通道若支持批量（如 workbuddy 一次 CLI 调用整段逐行翻），优先批量；
      // 批量失败或行数不齐（返回 null）则回落逐句请求。
      const impl = PROVIDERS[useProvider];
      if (impl && impl.translateMany) {
        try {
          const outs = await impl.translateMany(sentences, lang, settings, signal);
          if (outs && outs.length === sentences.length) {
            const pairs: SentencePair[] = sentences.map((s, i) => ({ src: s, dst: cleanOutput(outs[i] || '') }));
            const joined = pairs.map((p) => p.dst).filter(Boolean).join('\n');
            if (onPartial) onPartial(joined);
            return { text: joined, pairs, cached: false };
          }
        } catch (err) {
          // 普通批量失败可逐句重试；超时/取消必须立即停止，不能再放大成 N 次请求
          if (isStopError(err) || (signal && signal.aborted)) {
            throwIfStopped(signal);
            throw err;
          }
        }
      }
      const done = await mapLimit(sentences, 4, (one) => runOnce(
        useProvider,
        ctxOf(one, lang, 'sentence'),
        null,
        settings,
        allowFallback,
        signal,
      ));
      const pairs: SentencePair[] = sentences.map((s, i) => ({ src: s, dst: (done[i] && done[i].text) || '' }));
      const joined = pairs.map((p) => p.dst).filter(Boolean).join('\n');
      if (onPartial) onPartial(joined);
      return { text: joined, pairs, cached: false };
    }
  }

  const res = await runOnce(useProvider, ctx, onPartial ?? null, settings, allowFallback, signal);
  if (kind === 'sentence' && (sOpt.mode === 'source' || wantPairs) && !(opts && opts.noPairs)) {
    res.pairs = [{ src, dst: res.text }];
  }
  return res;
}

/* 并列对照：多个通道各跑一遍，逐通道把结果推回对应的列。
   与单通道的关键差别是 **不做 free-mt 降级** —— 否则失败的那列会变成和
   另一列一样的免费机器翻译结果，对照就失去意义。 */
export async function aiTranslateParallel(
  req: TranslateRequest,
  onChannel: (ev: ChannelEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const settings = await getSettings();
  if (!settings.aiEnabled) throw new Error('AI_DISABLED');
  throwIfStopped(signal);

  const src = String(req.text || '').trim();
  if (!src) throw new Error('EMPTY_QUERY');

  // 不截断列数：面板按勾选数画列，这里截断会出现永远转圈的列
  const list = (Array.isArray(req.providers) ? req.providers : [])
    .filter((p) => isParallelAllowed(p));

  await Promise.all(list.map(async (p, i) => {
    try {
      const res = await aiTranslate(
        { text: src, targetLang: req.targetLang, provider: p },
        (t) => onChannel({ index: i, provider: p, phase: 'partial', text: t }),
        { fallback: false, signal },
      );
      onChannel({ index: i, provider: p, phase: 'done', text: res.text, cached: res.cached, pairs: res.pairs || null });
    } catch (e) {
      onChannel({ index: i, provider: p, phase: 'error', code: e instanceof Error ? e.message : 'ERROR' });
    }
  }));
}
