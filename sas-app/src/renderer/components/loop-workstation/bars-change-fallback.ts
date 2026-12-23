import type { LoopBars } from '../../../shared/types/deck.types';
import { isAuthRelatedError } from '../../../shared/utils/auth-error';
import { isBrowserShimActive } from '../../services/browserModeAuth';

/**
 * Returns true when a contractPrompt.generate failure in browser mode is due
 * to being signed out (`no_token` / `auth`), so bar-count changes can fall back
 * to updating local scene bars without requiring AI sign-in.
 */
export function shouldFallbackToLocalBars(
  electronAPI: unknown,
  error?: string | null,
  errorCategory?: string | null,
): boolean {
  if (!isBrowserShimActive(electronAPI)) return false;
  if (errorCategory === 'no_token' || errorCategory === 'auth') return true;
  return isAuthRelatedError(error || '');
}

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
