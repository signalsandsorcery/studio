/**
 * One pending "ask the engine again" for a level stream. Switching a stream on can fail while the engine is busy
 * (a time-out, a reconnect): without another try the meters stay still until the next panel opens. The first retry
 * comes after a second, later ones wait twice as long each time, up to ten seconds; a success starts over.
 */
export const RETRY_FIRST_MS = 1_000;
export const RETRY_MAX_MS = 10_000;

export class StreamRetry {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private delayMs = RETRY_FIRST_MS;

  /** Run `again` after the wait; a retry already waiting stays the one. */
  later(again: () => void): void {
    if (this.timer) return;
    this.timer = setTimeout((): void => {
      this.timer = null;
      again();
    }, this.delayMs);
    this.timer.unref?.();
    this.delayMs = Math.min(RETRY_MAX_MS, this.delayMs * 2);
  }

  /** The engine took the state, or nobody wants it now. */
  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.delayMs = RETRY_FIRST_MS;
  }
}
