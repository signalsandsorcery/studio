import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';

/** The answer of a tool that is about to write notes and has none: writing no notes would change nothing, or empty the track. */
export function noNotes(action: string, reason: string, fix: string): OperationResult {
  const remediation = mkRemediation('validation_failed', { reason, fix, retryable: true });
  return { success: false, action, message: `Nothing was written: ${reason}`, error: 'no_notes', remediation, suggestion: remediationToSuggestion(remediation) };
}
export const NO_NOTES_LEFT = 'none of the notes that were made could be kept. The track is as it was.';
export const DESCRIBE_AGAIN = 'Generate again, or describe the part in other words.';
export const FILL_EMPTY = 'this fill has no notes. No track was added.';
export const FILL_AGAIN = 'Choose another fill family, density or length.';
export const NOTHING_TO_REPEAT = 'no note starts in the part that would be repeated. The track is as it was.';
export const WINDOW_AGAIN = 'Choose another windowBeats or fewer repeats.';
