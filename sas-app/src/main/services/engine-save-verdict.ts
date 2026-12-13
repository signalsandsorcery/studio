/**
 * S-289 — what a `project.save` reply really says. The engine reports a failed save as a RESULT
 * `{ success: false, errorCode? }`, so the bridge's `ok` stays true: checking `ok` alone treated
 * a failed write as saved (a manual Save said "saved" while nothing was written). Every caller reads
 * the verdict through this one helper.
 *
 * - `ok: false` from the bridge (no reply, a timeout, a dropped connection) → SAVE_NO_REPLY;
 * - `success: false` with a code → that code (SAVE_WRITE_FAILED, SAVE_NOTHING_TO_SAVE, or a newer one);
 * - `success: false` with NO code (engines before S-265) → SAVE_WRITE_FAILED: the safe reading.
 */
import type { BridgeResult, ProjectSaveResult } from '../../audio-engine/bridge-interface';

export const SAVE_WRITE_FAILED = 'SAVE_WRITE_FAILED';
export const SAVE_NOTHING_TO_SAVE = 'SAVE_NOTHING_TO_SAVE';
export const SAVE_NO_REPLY = 'SAVE_NO_REPLY';

export type EngineSaveVerdict =
  | { ok: true }
  | { ok: false; errorCode: string; message: string };

export function engineSaveVerdict(result: BridgeResult<ProjectSaveResult> | BridgeResult<unknown> | null | undefined): EngineSaveVerdict {
  if (!result || !result.ok) {
    const detail = result && !result.ok ? (result.error ?? result.errorCode) : undefined;
    return { ok: false, errorCode: SAVE_NO_REPLY, message: `the audio engine did not confirm the save${detail ? ` (${detail})` : ''}` };
  }
  const data = result.data as Partial<ProjectSaveResult> | null | undefined;
  if (data && typeof data === 'object' && data.success === false) {
    const errorCode = typeof data.errorCode === 'string' && data.errorCode !== '' ? data.errorCode : SAVE_WRITE_FAILED;
    const engineWords = typeof data.error === 'string' && data.error !== '' ? data.error : null;
    return { ok: false, errorCode, message: engineWords ?? defaultMessage(errorCode) };
  }
  return { ok: true };
}

function defaultMessage(errorCode: string): string {
  if (errorCode === SAVE_NOTHING_TO_SAVE) return 'the project has no file yet';
  return 'the project file could not be written (read-only folder or full disk); the previous file is intact';
}

/** One line for a log: "saved" or "FAILED (<code>): <message>". */
export function describeEngineSave(v: EngineSaveVerdict): string {
  return v.ok ? 'saved' : `FAILED (${v.errorCode}): ${v.message}`;
}

/**
 * What the user is told after a Save whose DOCUMENT was written but whose engine working file was not.
 * Plain about the consequence: reopening the project on this machine loads the engine's working file
 * (project-switch-service: loadProjectWithDormancy(boundProjectPath)), so its instrument / effect
 * settings may come back older until a working-file save succeeds; the document has the current ones.
 */
export function engineSaveDocumentWarning(errorCode: string): string {
  const why = errorCode === SAVE_NO_REPLY ? 'the audio engine did not confirm it' : 'read-only folder or full disk';
  return (
    `S&S couldn't update its working copy of the project (${why}). Until that's fixed, reopening this project here ` +
    'may bring back older instrument and effect settings — your saved document has the current ones.'
  );
}
