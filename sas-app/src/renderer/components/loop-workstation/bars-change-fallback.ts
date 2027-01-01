import type { AiRefusal } from '../../../shared/types/ai-refusal.types';
import type { LoopBars } from '../../../shared/types/deck.types';
import { DEFAULT_TIME_SIGNATURE, tryParseTimeSignature } from '../../../shared/utils/time-signature';
import { isBrowserShimActive } from '../../services/browserModeAuth';

const beatsInBar = (meter: string | null | undefined): number => tryParseTimeSignature(meter ?? DEFAULT_TIME_SIGNATURE)?.slotsPerBar ?? 4;

/** The scene's chords with another one on some beats of a bar, or on all of it. The other beats keep theirs. */
export function withChordAt<T>(chords: readonly T[], bar: number, chord: T, meter: string | null | undefined, beats?: readonly [from: number, to: number]): T[] {
  const inBar = beatsInBar(meter), changed = [...chords], [from, to] = beats ?? [0, inBar];
  for (let beat = Math.max(0, from); beat < Math.min(inBar, to); beat += 1) changed[bar * inBar + beat] = chord;
  return changed;
}

/** Whether there is a chord for every beat of the scene in its meter, and none too many. Others are never stored. */
export const chordsFillScene = (chords: readonly unknown[], bars: number, meter: string | null | undefined): boolean =>
  chords.length === bars * beatsInBar(meter);

/** On Web, somebody who is not signed in still changes the number of bars: without new chords, which need the AI service. */
export const shouldFallbackToLocalBars = (electronAPI: unknown, refused?: AiRefusal): boolean => isBrowserShimActive(electronAPI) && refused === 'SIGNED_OUT';

export interface LocalBarsChangeDeps {
  sceneId: string;
  bars: LoopBars;
  setBars: (sceneId: string, bars: LoopBars) => Promise<{ success: boolean; chordProgressionCleared?: boolean; error?: string }>;
  updateServiceBars?: (sceneId: string, bars: number, chordsCleared: boolean) => void;
  applyStateBars: (sceneId: string, bars: number, chordsCleared: boolean) => void;
  onChordsCleared?: () => void;
  onErrorToast?: (title: string, message: string) => void;
}

/**
 * Updates local scene bars via `scene.setBars`, keeps the in-memory service
 * synced, and applies the new bar count to React state.
 */
export async function applyLocalBarsChange(deps: LocalBarsChangeDeps): Promise<boolean> {
  const result = await deps.setBars(deps.sceneId, deps.bars);
  if (!result.success) {
    deps.onErrorToast?.('Set Bars Failed', result.error || 'The number of bars was not changed. Try again.');
    return false;
  }
  const chordsCleared = result.chordProgressionCleared === true;
  deps.updateServiceBars?.(deps.sceneId, deps.bars, chordsCleared);
  deps.applyStateBars(deps.sceneId, deps.bars, chordsCleared);
  if (chordsCleared) deps.onChordsCleared?.();
  return true;
}
