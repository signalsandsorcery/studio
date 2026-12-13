/**
 * S-484 (ADR 0011 D7, the 0001 amendment): the top-level request member `corr` the app sends to the engine CORE, and
 * only to it (D-418: a C++ engine request stays byte-identical).
 *
 * The id is the call's intent (the registry's execute context, else an IPC user intent), else its agent run; a value
 * outside the wire grammar (1-64 bytes of `[A-Za-z0-9._:-]`) is never sent. No intent, no run: no `corr`.
 */

import { currentIntentStamp } from '../main/services/execute-context';
import { isValidCorr } from '../main/services/diagnostics/diag-common';

/** The `corr` for a request sent now, or undefined. Pure apart from the async context it reads. */
export function currentRequestCorr(): string | undefined {
  const stamp = currentIntentStamp();
  if (!stamp) return undefined;
  if (isValidCorr(stamp.intentId)) return stamp.intentId;
  const runId = stamp.actor.kind === 'agent' ? stamp.actor.runId : undefined;
  return isValidCorr(runId) ? runId : undefined;
}
