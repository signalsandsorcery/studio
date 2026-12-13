/**
 * S-255 (Steve, D-104) — the play tools' typed refusal while a freeze operation runs.
 *
 * Every agent Play (dsl_play, deck_play, play_scene)
 * checks this first: a freeze blocks Play from its first track to its last, so an agent gets
 * FREEZE_IN_PROGRESS with `retryable: true` (the system is busy, not broken) instead of a deck
 * that starts between two tracks and is stopped again by the next one. `runDeckPlay` refuses with
 * the same code behind it.
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { freezePlayRefusal } from '../../services/freeze-operation-state';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';

/** Null = Play may start; otherwise the tool's failure, as is. */
export function freezePlayGate(action: string): OperationResult | null {
  const refusal = freezePlayRefusal();
  if (!refusal) return null;
  const remediation = mkRemediation('freeze_in_progress', { retryable: true });
  return {
    success: false,
    action,
    message: refusal.message,
    error: refusal.code,
    remediation,
    suggestion: remediationToSuggestion(remediation),
  };
}
