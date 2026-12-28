interface RetryOptions {
  sleep?: (delayMs: number) => Promise<void>;
  onRetry?: (code: number, retry: number, delayMs: number) => void;
  rateLimit?: boolean;
}

export function isTelegramServerError(error: unknown): boolean {
  const code = (error as { response?: { error_code?: unknown } } | null)?.response?.error_code;
  return typeof code === 'number' && Number.isInteger(code) && code >= 500 && code < 600;
}

/** Retry explicit Telegram 5xx responses only; ambiguous network failures are not retried.
 * The callback must build a fresh upload payload for every attempt.
 * A server error can still follow acceptance, so retries cannot guarantee exactly-once delivery.
 */
export async function withTelegramRetry<T>(send: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const sleep = options.sleep ?? (delayMs => new Promise(resolve => setTimeout(resolve, delayMs)));
  for (let retry = 0; ; retry++) {
    try {
      return await send();
    } catch (error) {
      const response = (error as { response?: { error_code?: unknown; parameters?: { retry_after?: unknown } } } | null)?.response;
      const seconds = response?.parameters?.retry_after;
      const rateLimited = options.rateLimit && response?.error_code === 429 && typeof seconds === 'number'
        && Number.isInteger(seconds) && seconds >= 1 && seconds <= 30;
      if ((!rateLimited && !isTelegramServerError(error)) || retry >= 3) throw error;
      const delayMs = rateLimited ? seconds! * 1000 : 1000 * 2 ** retry;
      options.onRetry?.(response!.error_code as number, retry + 1, delayMs);
      await sleep(delayMs);
    }
  }
}
