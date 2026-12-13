/**
 * Quantized loop-audition start.
 *
 * When the user auditions a loop (the 🔊 button in the Loops panel) WHILE a
 * composition deck is playing, the preview should "drop in on the beat" rather
 * than sounding instantly mid-bar. The audition runs on a dedicated one-shot
 * preview player that is independent of the playback decks and has no musical
 * clock of its own, so quantization is done host-side: read the playing deck's
 * loop phase, compute how long until the next musical boundary, and defer the
 * `preview.play` call by that amount.
 *
 * The composition deck (loop-a) is driven by the legacy-engine transport; its clock
 * (`DeckState.phase` / `loopLengthSeconds` / `loopBars`) is updated at 100 Hz
 * from the transport position while it plays (see DeckManager::updateClocks in
 * sas-audio-engine). When no deck is playing there is no clock to sync to and
 * the preview plays immediately (the prior behaviour).
 *
 * The boundary math is a pure function; the scheduler owns a single in-flight
 * timer so a new audition — or a stop — cancels a still-armed previous start.
 *
 * NOTE: this is host-side timing (`setTimeout`), so it carries the usual
 * event-loop jitter (~tens of ms). That is fine for a headphone audition; a
 * sample-accurate version would queue the start in the C++ preview player.
 */

import type { DeckState } from '../../shared/types/deck.types';

/**
 * Which musical boundary the audition aligns to.
 * - `'bar'`  — the next bar line (responsive; ≤ one bar of wait). Default.
 * - `'loop'` — the next loop top (the scene downbeat / start of the loop).
 */
export type PreviewQuantizeGranularity = 'bar' | 'loop';

/** Default boundary the audition preview aligns to. */
export const DEFAULT_PREVIEW_GRANULARITY: PreviewQuantizeGranularity = 'bar';

/**
 * If the deck is within this many seconds of a boundary, treat it as "on the
 * grid" and start immediately. This covers both the just-crossed-the-downbeat
 * case (don't wait an almost-full unit) and the about-to-cross case (don't
 * fire a pointless few-ms timer).
 */
export const BOUNDARY_EPSILON_SECONDS = 0.04;

/** The subset of deck state the boundary math needs. */
export type DeckClockSnapshot = Pick<
  DeckState,
  'isPlaying' | 'phase' | 'loopLengthSeconds' | 'loopBars'
>;

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

/**
 * Seconds until the next quantize boundary for a *playing* deck, derived from
 * its loop phase (0..1) and loop length.
 *
 * Returns 0 — meaning "play now" — when there is no sensible boundary to wait
 * for: the deck is stopped, the loop length is non-positive, or the deck is
 * effectively sitting on a boundary already.
 */
export function secondsUntilNextBoundary(
  state: DeckClockSnapshot | null | undefined,
  granularity: PreviewQuantizeGranularity = DEFAULT_PREVIEW_GRANULARITY,
): number {
  if (!state || !state.isPlaying) return 0;

  const loopLen = state.loopLengthSeconds;
  if (!Number.isFinite(loopLen) || loopLen <= 0) return 0;

  const elapsed = clamp01(state.phase) * loopLen;

  // The grid unit we align to.
  let unit: number;
  if (granularity === 'loop') {
    unit = loopLen;
  } else {
    const bars = state.loopBars && state.loopBars > 0 ? Math.floor(state.loopBars) : 1;
    unit = loopLen / bars;
  }
  if (!Number.isFinite(unit) || unit <= 0) return 0;

  // Position within the current grid unit (guard against any fp negatives).
  const intoUnit = ((elapsed % unit) + unit) % unit;
  const remaining = unit - intoUnit;

  // Round to "now" when we're effectively on a boundary so the preview neither
  // waits a near-full unit (just crossed) nor fires a trivially-short timer.
  if (remaining >= unit - BOUNDARY_EPSILON_SECONDS) return 0;
  if (remaining <= BOUNDARY_EPSILON_SECONDS) return 0;
  return remaining;
}

// ---------------------------------------------------------------------------
// Deferred-start scheduler (single in-flight timer)
// ---------------------------------------------------------------------------

let pendingTimer: ReturnType<typeof setTimeout> | null = null;

/** Cancel any armed (deferred) preview start. */
export function cancelPendingPreviewStart(): void {
  if (pendingTimer !== null) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
}

/** Whether a deferred preview start is currently armed (testing/diagnostics). */
export function hasPendingPreviewStart(): boolean {
  return pendingTimer !== null;
}

/**
 * Run `play` after `delaySeconds`, replacing any previously-armed start (a new
 * audition supersedes the old one). The deferred play runs detached — the
 * original caller has already returned — so failures are routed to `onError`
 * rather than thrown.
 */
export function deferPreviewStart(
  delaySeconds: number,
  play: () => Promise<void> | void,
  onError?: (err: unknown) => void,
): void {
  cancelPendingPreviewStart();
  const ms = Math.max(0, Math.round(delaySeconds * 1000));
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    try {
      const result = play();
      if (result && typeof (result as Promise<void>).catch === 'function') {
        (result as Promise<void>).catch((err) => onError?.(err));
      }
    } catch (err) {
      onError?.(err);
    }
  }, ms);
  // Don't keep the Electron main process (or a Jest worker) alive solely to
  // fire an audition.
  (pendingTimer as { unref?: () => void }).unref?.();
}
