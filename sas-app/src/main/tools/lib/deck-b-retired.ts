/**
 * D-674 (Steve: "performance-stack tools and Deck B are formally retired: remove tools + code with this recorded
 * decision (supersedes D-503 'Deck B: no work')"): the one refusal every remaining deck tool gives for Deck B.
 *
 * Deck B (`loop-b`, the performance deck: a baked render in the engine's SimpleLoopPlayer) is no longer reachable from
 * an agent tool. A tool that takes a deck answers a `loop-b` call with `DECK_B_RETIRED` BEFORE anything runs (no
 * project gate, no engine call, no deck service), on the legacy engine and core projects alike. The retired tools themselves
 * are recorded in `RETIRED_TOOLS` (tool-core-classification.ts).
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';

export const DECK_B_RETIRED_CODE = 'DECK_B_RETIRED';

export const DECK_B_RETIRED_MESSAGE = 'Deck B (the performance deck) is retired (D-674); use loop-a / the scene transport.';

/** The refusal envelope for a Deck B call. */
export function deckBRetiredResult(action: string): OperationResult {
  const remediation = mkRemediation('unsupported_value', {
    reason: DECK_B_RETIRED_MESSAGE,
    fix: 'Play the scene on loop-a instead (deck_play deckId=loop-a, play_scene, or scene_activate + dsl_play).',
    retryable: false,
  });
  return {
    success: false,
    action,
    message: DECK_B_RETIRED_MESSAGE,
    error: DECK_B_RETIRED_CODE,
    remediation,
    suggestion: remediationToSuggestion(remediation),
  };
}

/** The refusal when `raw` names Deck B (`loop-b`), else null. */
export function refuseDeckB(action: string, raw: unknown): OperationResult | null {
  return raw === 'loop-b' ? deckBRetiredResult(action) : null;
}
