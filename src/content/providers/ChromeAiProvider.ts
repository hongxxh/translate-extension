/* Chrome 内置 AI（Gemini Nano）：零配置、零密钥、离线、数据不出本机。
   必须在页面上下文（content script）里调用，service worker / Worker 里没有
   这两个全局对象。返回 false 表示「本机不可用」，调用方再走降级链。 */
import { TRANSLATION_TIMEOUT_MS, isStopError, throwIfStopped, withTimeout } from '../../shared/async';
import { cleanOutput, effectiveTargetLang, textLooksZh } from '../../shared/text';
import type { SentencePair } from '../../shared/types';

const AI_LANG: Record<string, string> = {
  'zh-CN': 'zh',
  'zh-TW': 'zh-Hant',
  en: 'en',
  ja: 'ja',
  ko: 'ko',
  fr: 'fr',
  de: 'de',
  es: 'es',
  ru: 'ru',
};

interface TranslatorLike {
  ready?: Promise<void>;
  translate(text: string): Promise<string>;
  destroy?(): void;
}

interface TranslatorFactory {
  availability(opts: { sourceLanguage: string; targetLanguage: string }): Promise<string>;
  create(opts: {
    sourceLanguage: string;
    targetLanguage: string;
    monitor?: (m: EventTarget) => void;
  }): Promise<TranslatorLike>;
}

interface DetectorLike {
  detect(text: string): Promise<{ detectedLanguage?: string }[]>;
  destroy?(): void;
}

interface DetectorFactory {
  create(): Promise<DetectorLike>;
}

function globals(): { Translator?: TranslatorFactory; LanguageDetector?: DetectorFactory } {
  return globalThis as unknown as {
    Translator?: TranslatorFactory;
    LanguageDetector?: DetectorFactory;
  };
}

/** 「原文已是中文 → 自动改译英语」，必须与 background 的 effectiveTargetLang 同一套判定 */
export function aiTargetLang(text: string, targetLang?: string): string {
  return effectiveTargetLang(text, targetLang);
}

export function chromeAiAvailable(): boolean {
  return Boolean(globals().Translator);
}

export interface ChromeAiOptions {
  /** 逐句双语对照：复用同一个 Translator 实例按句翻译，避免重复建模型 */
  sentences?: string[] | null;
  /** 完成时回传最终文本与对照对，让面板渲染「逐句双语 / 先原文后译文」 */
  onDone?: ((r: { text: string; pairs?: SentencePair[] | null }) => void) | null;
}

export async function runChromeAi(
  text: string,
  targetLang: string,
  onPartial?: ((t: string) => void) | null,
  opts?: ChromeAiOptions | null,
): Promise<boolean> {
  return withTimeout(async (signal) => {
    const { Translator, LanguageDetector } = globals();
    if (!Translator) return false;

    let source = textLooksZh(text) ? 'zh' : 'en';
    if (LanguageDetector) {
      let detector: DetectorLike | null = null;
      const destroyDetector = (): void => {
        if (detector && detector.destroy) detector.destroy();
      };
      signal.addEventListener('abort', destroyDetector, { once: true });
      try {
        detector = await LanguageDetector.create();
        throwIfStopped(signal);
        const res = await detector.detect(text);
        throwIfStopped(signal);
        if (res && res[0] && res[0].detectedLanguage) source = res[0].detectedLanguage;
      } catch (err) {
        if (isStopError(err) || signal.aborted) throw err;
        // 普通检测失败保持启发式判断；取消/超时绝不能转入其他通道重试
      } finally {
        signal.removeEventListener('abort', destroyDetector);
        destroyDetector();
      }
    }

    const target = AI_LANG[aiTargetLang(text, targetLang)] || targetLang;
    if (source === target) return false;

    let translator: TranslatorLike | null = null;
    const destroy = (): void => {
      if (translator && translator.destroy) translator.destroy();
    };
    signal.addEventListener('abort', destroy, { once: true });
    try {
      const availability = await Translator.availability({ sourceLanguage: source, targetLanguage: target });
      throwIfStopped(signal);
      if (availability === 'unavailable') return false;

      translator = await Translator.create({
        sourceLanguage: source,
        targetLanguage: target,
        monitor(m: EventTarget) {
          m.addEventListener('downloadprogress', (e) => {
            if (signal.aborted) return;
            const ev = e as { loaded?: number };
            const pct = Math.round((ev.loaded || 0) * 100);
            if (onPartial) onPartial('正在下载本地翻译模型… ' + pct + '%（仅首次，之后完全离线）');
          });
        },
      });
      throwIfStopped(signal);
      if (translator.ready) await translator.ready;
      throwIfStopped(signal);
      const sentences = opts && opts.sentences && opts.sentences.length >= 2 ? opts.sentences : null;
      if (sentences) {
        const dsts: string[] = [];
        for (const one of sentences) {
          const out = await translator.translate(one);
          throwIfStopped(signal);
          if (!out) return false;
          dsts.push(cleanOutput(out));
          if (onPartial) onPartial(dsts.join('\n'));
        }
        const joined = dsts.join('\n');
        const pairs: SentencePair[] = sentences.map((s, i) => ({ src: s, dst: dsts[i] }));
        if (opts && opts.onDone) opts.onDone({ text: joined, pairs });
        return true;
      }
      const out = await translator.translate(text);
      throwIfStopped(signal);
      if (!out) return false;
      if (onPartial) onPartial(out);
      if (opts && opts.onDone) opts.onDone({ text: out, pairs: null });
      return true;
    } catch (err) {
      if (isStopError(err) || signal.aborted) throw err;
      return false;
    } finally {
      signal.removeEventListener('abort', destroy);
      destroy();
    }
  }, TRANSLATION_TIMEOUT_MS);
}
