import type { AiRefusal } from '../../../shared/types/ai-refusal.types';
import type { LoopBars } from '../../../shared/types/deck.types';
import { isBrowserShimActive } from '../../services/browserModeAuth';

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
