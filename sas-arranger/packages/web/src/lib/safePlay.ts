/**
 * `HTMLMediaElement.play()` resolves only once playback actually STARTS —
 * i.e. after enough media has buffered, which on a phone is easily a second
 * or more for the 192 kbps M4A. A `pause()` inside that window — a second
 * tap while buffering, a lock-screen / headset button, or the element
 * leaving the document on a draft switch (Chrome treats DOM removal as a
 * pause) — rejects the pending promise with
 *
 *   AbortError: The play() request was interrupted by a call to pause().
 *
 * Playback state (`playing`, the playhead store) is driven by the element's
 * own play/pause/emptied events, never by this promise, so the abort is
 * expected and harmless. Left uncaught it surfaces as an "Uncaught (in
 * promise)" error in the console — and as a crash to any error reporter.
 *
 * Only the interruption is swallowed silently. Anything else (autoplay
 * policy `NotAllowedError`, a dead source `NotSupportedError`) is reported
 * through `warn` instead of thrown: the media `error` event already owns
 * source failures and the UI has nothing further to do with the rejection.
 */

export type SafePlayOutcome = 'started' | 'interrupted' | 'refused';

/** The one rejection that is part of normal operation. */
export function isPlayInterruption(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

export function safePlay(
  media: { play(): Promise<void> },
  warn: (message: string, err: unknown) => void = (message, err) => console.warn(message, err)
): Promise<SafePlayOutcome> {
  return media.play().then(
    (): SafePlayOutcome => 'started',
    (err: unknown): SafePlayOutcome => {
      if (isPlayInterruption(err)) return 'interrupted';
      warn('[Player] play() was refused', err);
      return 'refused';
    }
  );
}
