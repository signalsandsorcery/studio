/**
 * Changes that could not be saved (the disk is full, or the project's folder can't be written) are in the engine's memory
 * only. A tool that would leave the project refuses, unless it is told `discardUnsaved: true`; then it says what is gone.
 */
import type { UnsavedInMemory } from '../services/core-project-notices';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import { mkRemediation } from '../services/next-steps-engine';

export const DISCARD_UNSAVED = {
  type: 'boolean',
  description: "Go on although the open project's last changes could not be saved: they are gone then. Ask the user first. Without it such a call is refused (OUTGOING_UNSAVED) and nothing is closed.",
} as const;

export const DISCARD_FIX = 'Keep them with project_save_as, or pass discardUnsaved: true to go on without them (ask the user first).';

export const isUnsavedRefusal = (errorCode: string | undefined): boolean => errorCode === 'OUTGOING_UNSAVED';

export function unsavedRefusal(action: string, error: string | undefined): OperationResult {
  const reason = error ?? 'The last changes of the open project are not saved.';
  return { success: false, action, message: reason, error: 'OUTGOING_UNSAVED', remediation: mkRemediation('validation_failed', { reason, fix: DISCARD_FIX, retryable: false }) };
}

/** The same refusal from a tool that works as a job: its words are the job's error, and the whole of it is the job's result. */
export function unsavedJobRefusal(action: string, error: string | undefined): { ok: false; error: string; remediation?: OperationResult['remediation']; data: OperationResult } {
  const refusal = unsavedRefusal(action, error);
  return { ok: false, error: refusal.message, remediation: refusal.remediation, data: refusal };
}

/** For the answer: what was given up, in numbers and in words. */
export const droppedFields = (dropped: UnsavedInMemory | undefined): { dropped?: UnsavedInMemory } => (dropped ? { dropped } : {});
export const droppedWords = (dropped: UnsavedInMemory | undefined): string =>
  (dropped ? ` ${dropped.changes === 1 ? 'The last change' : `The last ${dropped.changes} changes`} to "${dropped.projectName}" could not be saved.` : '');
