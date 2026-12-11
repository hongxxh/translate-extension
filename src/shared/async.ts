/* 统一的超时与取消保护。所有远程请求都必须有 deadline；取消后不得再进入降级链。 */
export const REQUEST_TIMEOUT_MS = 20000;
export const TRANSLATION_TIMEOUT_MS = 45000;
export const DICTIONARY_TIMEOUT_MS = 12000;

function stoppedError(signal?: AbortSignal): Error {
  return new Error(signal && signal.reason === 'TIMEOUT' ? 'TIMEOUT' : 'ABORTED');
}

export function throwIfStopped(signal?: AbortSignal): void {
  if (signal && signal.aborted) throw stoppedError(signal);
}

export function isStopError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; message?: unknown };
  return e.name === 'AbortError' || e.message === 'ABORTED' || e.message === 'TIMEOUT';
}

/** 限制整段异步操作；实现方收到 signal 后应同步取消底层请求/进程。 */
export async function withTimeout<T>(
  task: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('INVALID_TIMEOUT');
  throwIfStopped(parentSignal);

  const controller = new AbortController();
  const onParentAbort = (): void => controller.abort(parentSignal && parentSignal.reason);
  if (parentSignal) parentSignal.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort('TIMEOUT'), timeoutMs);
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(stoppedError(controller.signal)), { once: true });
  });

  try {
    return await Promise.race([
      Promise.resolve().then(() => task(controller.signal)),
      aborted,
    ]);
  } finally {
    clearTimeout(timer);
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
  }
}

export function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  parentSignal?: AbortSignal,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  return withTimeout(
    (signal) => fetch(input, { ...init, signal }),
    timeoutMs,
    parentSignal,
  );
}
