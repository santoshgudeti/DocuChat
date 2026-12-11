export type GenAiErrorCategory =
  | 'ABORTED'
  | 'TIMEOUT'
  | 'MISSING_API_KEY'
  | 'RATE_LIMITED'
  | 'AUTH_FAILED'
  | 'INVALID_CONFIG'
  | 'TRANSIENT_FAILURE'
  | 'UNKNOWN';

const TRANSIENT_NETWORK_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
]);

function readHttpStatus(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const candidate = err as { status?: unknown; statusCode?: unknown };
  if (typeof candidate.status === 'number') return candidate.status;
  if (typeof candidate.statusCode === 'number') return candidate.statusCode;
  return null;
}

function readErrorCodes(err: unknown): string[] {
  const codes: string[] = [];
  let cursor: unknown = err;
  let depth = 0;
  while (cursor && typeof cursor === 'object' && depth < 4) {
    const obj = cursor as { code?: unknown; cause?: unknown };
    if (typeof obj.code === 'string') {
      codes.push(obj.code.toUpperCase());
    }
    cursor = obj.cause;
    depth += 1;
  }
  return codes;
}

/**
 * Classifies @google/genai SDK, HTTP, and network transport errors without leaking secrets.
 */
export function categorizeGenAiError(
  err: unknown,
  options: { timedOut?: boolean; aborted?: boolean } = {},
): GenAiErrorCategory {
  if (options.aborted) {
    return 'ABORTED';
  }
  if (options.timedOut) {
    return 'TIMEOUT';
  }

  const rawMessage = err instanceof Error ? err.message : String(err ?? '');
  const upperMsg = rawMessage.toUpperCase();

  if (upperMsg.includes('GEMINI_API_KEY IS NOT CONFIGURED')) {
    return 'MISSING_API_KEY';
  }

  const status = readHttpStatus(err);
  if (status === 429 || upperMsg.includes('RESOURCE_EXHAUSTED') || upperMsg.includes('RATE LIMIT')) {
    return 'RATE_LIMITED';
  }

  if (
    status === 401 ||
    status === 403 ||
    upperMsg.includes('UNAUTHENTICATED') ||
    upperMsg.includes('PERMISSION_DENIED') ||
    upperMsg.includes('API_KEY_INVALID') ||
    upperMsg.includes('API KEY NOT VALID')
  ) {
    return 'AUTH_FAILED';
  }

  if (
    status === 400 ||
    status === 404 ||
    upperMsg.includes('INVALID_ARGUMENT') ||
    upperMsg.includes('NOT_FOUND')
  ) {
    return 'INVALID_CONFIG';
  }

  if (
    (status !== null && status >= 500 && status <= 599) ||
    upperMsg.includes('UNAVAILABLE') ||
    upperMsg.includes('DEADLINE_EXCEEDED') ||
    upperMsg.includes('INTERNAL')
  ) {
    return 'TRANSIENT_FAILURE';
  }

  const errorCodes = readErrorCodes(err);
  if (
    errorCodes.some((code) => TRANSIENT_NETWORK_CODES.has(code)) ||
    upperMsg.includes('FETCH FAILED') ||
    upperMsg.includes('NETWORK') ||
    upperMsg.includes('SOCKET HANG UP')
  ) {
    return 'TRANSIENT_FAILURE';
  }

  return 'UNKNOWN';
}

/**
 * Awaits a promise with AbortSignal + timeout cancellation, guaranteeing timer and listener cleanup.
 */
export async function runWithAbortAndTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<{ value: T; timedOut: boolean; aborted: boolean }> {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      return Promise.reject(Object.assign(new Error('Aborted'), { _aborted: true }));
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timeoutHandle.unref?.();

  try {
    const apiPromise = operation(controller.signal);
    const value = await new Promise<T>((resolve, reject) => {
      if (controller.signal.aborted) {
        reject(new Error('Aborted'));
        return;
      }
      const onAbort = () => reject(new Error('Aborted'));
      controller.signal.addEventListener('abort', onAbort, { once: true });
      apiPromise.then(
        (res) => {
          controller.signal.removeEventListener('abort', onAbort);
          resolve(res);
        },
        (err) => {
          controller.signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
    return { value, timedOut, aborted: Boolean(externalSignal?.aborted) };
  } catch (err) {
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
      _genAiTimedOut: timedOut,
      _genAiAborted: Boolean(externalSignal?.aborted),
    });
  } finally {
    clearTimeout(timeoutHandle);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}
