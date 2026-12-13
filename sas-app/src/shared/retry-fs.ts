/**
 * Bounded retry for filesystem operations that transiently fail on Windows.
 *
 * Windows refuses to unlink/rename a file that any process holds open
 * (EBUSY/EPERM), and antivirus scanning of freshly-written files is a common
 * transient EPERM/EACCES source — POSIX has neither behavior. Call sites that
 * delete or rename files the audio engine (or an AV scanner) may still hold —
 * pack installs, stem moves, installer wipes — wrap those ops here instead of
 * hand-rolling error handling.
 *
 * EBUSY retries on every platform (it is always transient-shaped). EPERM and
 * EACCES retry only on win32: on POSIX they signal a real permissions problem
 * and retrying would just delay the genuine error. Everything else propagates
 * immediately. `platform` and `sleep` are injectable for deterministic tests
 * (same pattern as toPosixPath in shared/paths.ts).
 */

const WIN32_ONLY_BUSY_CODES = new Set(['EPERM', 'EACCES']);

export interface RetryOnBusyOptions {
  /** Retry attempts AFTER the first try. Default 5. */
  retries?: number;
  /** Base delay before the first retry; doubles each attempt. Default 100ms. */
  delayMs?: number;
  platform?: NodeJS.Platform;
  sleep?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isBusyError(err: unknown, platform: NodeJS.Platform): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === 'EBUSY') return true;
  return platform === 'win32' && typeof code === 'string' && WIN32_ONLY_BUSY_CODES.has(code);
}

/**
 * Run `fn`, retrying on busy-class errors with exponential backoff
 * (default budget: 100+200+400+800+1600ms ≈ 3.1s — enough for an AV scan or
 * an engine file-handle release, short enough not to hang a user action).
 * The last error is rethrown when the budget is exhausted.
 */
export async function retryOnBusy<T>(
  fn: () => T | Promise<T>,
  options: RetryOnBusyOptions = {},
): Promise<T> {
  const retries = options.retries ?? 5;
  const delayMs = options.delayMs ?? 100;
  const platform = options.platform ?? process.platform;
  const sleep = options.sleep ?? defaultSleep;

  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err: unknown) {
      if (!isBusyError(err, platform) || attempt === retries) throw err;
      lastError = err;
      await sleep(delayMs * 2 ** attempt);
    }
  }
  // Unreachable (the loop either returns or throws), but satisfies TS.
  throw lastError;
}

/**
 * Synchronous variant for sync call sites (renameSync/rmSync in services that
 * are sync end-to-end). Blocks the calling thread between attempts, so the
 * default budget is deliberately tiny (3 × 30ms bursts ≈ 210ms total): enough
 * to ride out a handle released mid-operation, NOT an AV full scan. Prefer
 * the async variant wherever the call site can await.
 */
export function retryOnBusySync<T>(
  fn: () => T,
  options: Omit<RetryOnBusyOptions, 'sleep'> = {},
): T {
  const retries = options.retries ?? 3;
  const delayMs = options.delayMs ?? 30;
  const platform = options.platform ?? process.platform;

  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return fn();
    } catch (err: unknown) {
      if (!isBusyError(err, platform) || attempt === retries) throw err;
      lastError = err;
      const waitMs = delayMs * 2 ** attempt;
      // Blocking sleep without a busy-loop: wait on a never-notified buffer.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
    }
  }
  throw lastError;
}
