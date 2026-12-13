/**
 * S-550 slice A3 (note §0.3 G5, C12, R2-S3, R2-S4): the copy converter's run lock. IN MEMORY ONLY: no open path ever
 * reads a file for it (the temp root's `run.lock` is the sweep's alone), so a crash or a restart can never leave a
 * refusal behind and Steve can always open his album (D-418).
 *
 * While a run holds it, ANY legacy open is refused with {@link CONVERT_RUN_REFUSAL}, at the choke points:
 * `prepareLegacyOpen` and its caller (project-switch-service), the legacy load (engine-load's loadToEngine) and
 * `importProject`. The lock is released when the run's child exits (whatever the exit), or when the run fails before
 * spawning it; the temp delete runs AFTER the release and never holds it.
 *
 * Pure state; imports nothing.
 */

export const CONVERT_RUN_ERROR_CODE = 'CONVERT_RUN_IN_PROGRESS';
export const CONVERT_RUN_REFUSAL = 'A copy is being made. Wait for it to finish.';

export interface ConvertRunToken {
  readonly runId: string;
  readonly startedAt: number;
}

let held: ConvertRunToken | null = null;

/** Take the lock for `runId`; null when a run already holds it (one run at a time). */
export function takeConvertRunLock(runId: string, now: number = Date.now()): ConvertRunToken | null {
  if (held) return null;
  held = Object.freeze({ runId, startedAt: now });
  return held;
}

/** Release it. Only the holder's own token releases (a stale token is ignored). Returns whether it released. */
export function releaseConvertRunLock(token: ConvertRunToken): boolean {
  if (held !== token) return false;
  held = null;
  return true;
}

export function isConvertRunActive(): boolean {
  return held !== null;
}

export function activeConvertRun(): ConvertRunToken | null {
  return held;
}

/** The refusal a legacy open returns while a run is live, else null. Synchronous: a 0-await check. */
export function legacyOpenRefusal(): { ok: false; errorCode: string; error: string } | null {
  return held ? { ok: false, errorCode: CONVERT_RUN_ERROR_CODE, error: CONVERT_RUN_REFUSAL } : null;
}

/** Tests only: drop any lock. */
export function resetConvertRunLockForTests(): void {
  held = null;
}
