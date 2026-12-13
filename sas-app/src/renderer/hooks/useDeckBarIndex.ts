import { useEffect, useRef, useState } from 'react';

export interface UseDeckBarIndexArgs {
  /** Engine deck id to poll (e.g. 'loop-a'). */
  deckId: string;
  /**
   * Number of bars in the loop / chord grid. The returned index wraps within
   * [0, barCount) so a deck `loopBars` ⁄ chord-grid mismatch can never produce
   * an out-of-range slot.
   */
  barCount: number;
  /** Poll only while true — e.g. (Contract section expanded AND deck playing). */
  enabled: boolean;
  /** Poll cadence in ms. Default 180 — well under one bar, so re-reads are cheap. */
  intervalMs?: number;
}

/**
 * Polls a deck's current bar (`deck.getPhase`) at a low rate while `enabled`,
 * returning the 0-based bar index within the loop (or `null` when disabled /
 * not yet known).
 *
 * Performance contract:
 * - Polling runs ONLY while `enabled` — a collapsed section or stopped deck
 *   tears the timer down entirely and costs nothing.
 * - The caller re-renders ONLY when the integer bar index changes (~once per
 *   bar), never on every poll tick.
 * - Reads use setTimeout backpressure (next read scheduled after the previous
 *   settles), so a briefly slow engine can't pile up requests — mirrors the
 *   meter poll in `useTrackLevels`.
 *
 * This is a broad visual cue (highlighting the playing chord), NOT a
 * sample-accurate playhead.
 */
export function useDeckBarIndex({
  deckId,
  barCount,
  enabled,
  intervalMs = 180,
}: UseDeckBarIndexArgs): number | null {
  const [barIndex, setBarIndex] = useState<number | null>(null);
  // Mirror the latest emitted index so the poll can dedupe without re-render churn.
  const lastIndexRef = useRef<number | null>(null);

  useEffect(() => {
    if (!enabled || barCount <= 0) {
      // Going idle — drop any lingering highlight.
      lastIndexRef.current = null;
      setBarIndex(null);
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const tick = async (): Promise<void> => {
      try {
        const result = await window.electronAPI.deck.getPhase(deckId);
        if (cancelled) return;
        // Runtime-guard the IPC payload rather than asserting a type across the boundary.
        if (result && result.success && result.data && typeof result.data.currentBar === 'number') {
          // currentBar is 1-based and wraps within the loop; map to a 0-based grid index.
          const next = (((result.data.currentBar - 1) % barCount) + barCount) % barCount;
          if (next !== lastIndexRef.current) {
            lastIndexRef.current = next;
            setBarIndex(next);
          }
        }
      } catch {
        // Transient engine/IPC error — keep the last index and retry next tick.
      } finally {
        if (!cancelled) {
          timer = setTimeout(() => {
            void tick();
          }, intervalMs);
        }
      }
    };

    void tick();

    return (): void => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [deckId, barCount, enabled, intervalMs]);

  return barIndex;
}
