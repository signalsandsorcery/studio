/**
 * Goal housekeeping follows the core. S-591C: off a core project there is no ledger to sweep or pin (the legacy music
 * DB it used to read is retired, D-672), so both answer nothing.
 */
import { getEngineCapabilities } from '../engine-capabilities';
import { isCoreProjectOpen, isCoreProjectOpening, isCoreProjectClosing } from '../core-project-state';
import { runCoreGoalOperation, sweepCoreGoalClaims } from '../../tools/core/core-goal-handlers';

function usesCore(): boolean {
  return isCoreProjectOpen() || isCoreProjectOpening() || isCoreProjectClosing() || getEngineCapabilities().kind === 'core';
}
export function currentGoalCheckpointPins(_projectId: string): readonly string[] {
  // Core checkpoints/pins have no legacy rows (the package's goal fold never pins legacy checkpoints), and off the
  // core there is no ledger.
  return [];
}
export async function sweepCurrentGoalClaims(): Promise<Array<{ projectId: string; goalId: string; headSeq: number }>> {
  if (usesCore()) {
    if (!isCoreProjectOpen() || isCoreProjectOpening() || isCoreProjectClosing()) return Promise.resolve([]);
    return runCoreGoalOperation(sweepCoreGoalClaims);
  }
  return Promise.resolve([]);
}
