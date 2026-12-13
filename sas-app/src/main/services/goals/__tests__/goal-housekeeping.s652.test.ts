/** @jest-environment node */
import { beforeEach, afterEach, describe, expect, it, jest } from '@jest/globals';
jest.mock('../goal-claim-expiry', () => ({ sweepExpiredAchievedClaims: jest.fn(() => [{ projectId: 'legacy', goalId: 'g', headSeq: 3 }]) }));
jest.mock('../../../tools/core/core-goal-handlers', () => ({ runCoreGoalOperation: <T>(fn: () => T): T => fn(), sweepCoreGoalClaims: jest.fn(async () => []) }));
import { sweepCoreGoalClaims } from '../../../tools/core/core-goal-handlers';
import { currentGoalCheckpointPins, sweepCurrentGoalClaims } from '../goal-housekeeping';
import { setCurrentCoreProject, setCoreProjectOpening, setCoreProjectClosing } from '../../core-project-state';
import { coreState } from '../../__tests__/fixtures/core-s4-fake-core';
import { setEngineCapabilities, noCapabilities, resetEngineCapabilities } from '../../engine-capabilities';
beforeEach(() => { jest.clearAllMocks(); setCurrentCoreProject(null); resetEngineCapabilities(); });
afterEach(() => { setCurrentCoreProject(null); setCoreProjectOpening(false); setCoreProjectClosing(false); resetEngineCapabilities(); });
describe('backend-aware goal housekeeping', () => {
  it('S-880 P10b: before the first engine start (the capability default names the core, the only engine) the music DB is never opened', async () => {
    expect(currentGoalCheckpointPins('legacy')).toEqual([]);
    expect(await sweepCurrentGoalClaims()).toEqual([]);
 expect(sweepCoreGoalClaims).not.toHaveBeenCalled();
  });
  it.each(['open', 'opening', 'closing', 'core-without-project'])('never opens the music DB during %s', async (phase) => {
    if (phase === 'open') setCurrentCoreProject(coreState());
    if (phase === 'opening') setCoreProjectOpening(true);
    if (phase === 'closing') setCoreProjectClosing(true);
    if (phase === 'core-without-project') setEngineCapabilities(noCapabilities('core'));
    expect(currentGoalCheckpointPins('core')).toEqual([]); expect(await sweepCurrentGoalClaims()).toEqual([]);
 expect(sweepCoreGoalClaims).toHaveBeenCalledTimes(phase === 'open' ? 1 : 0);
  });
});
