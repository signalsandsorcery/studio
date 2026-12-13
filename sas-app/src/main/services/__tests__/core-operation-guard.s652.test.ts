/** @jest-environment node */
import { beforeEach, afterEach, describe, expect, it, jest } from '@jest/globals';
import { captureCoreOperationGuard, composeCoreOperationGuards, currentCoreOperationGuard, runInCoreOperationGuard } from '../core-operation-guard';
import { captureCoreGenerationGuard, runInCoreGenerationGuard } from '../core-generation-guard';
import { makeCoreGoalsClient } from '../goals/core-goal-ledger';
import { setCurrentCoreProject } from '../core-project-state';
import { coreState } from './fixtures/core-s4-fake-core';
beforeEach(() => setCurrentCoreProject(coreState()));
afterEach(() => setCurrentCoreProject(null));
describe('the shared optional core operation constraint', () => {
  it('goals cannot send after a same-package reopen during engine acquisition', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const sent = jest.fn(async () => ({ ok: true, data: { firstSeq: 1, lastSeq: 1 } }));
    const client = makeCoreGoalsClient(async () => { await gate; return { coreAppDataCall: sent }; });
    const result = runInCoreOperationGuard(captureCoreOperationGuard('project changed'), () => client.append([{ kind: 'synthetic' }], 0, 'app'));
    setCurrentCoreProject(coreState({ openEpoch: 'reopened' })); release();
    expect(await result).toMatchObject({ ok: false, errorCode: 'PROJECT_CHANGED_WHILE_WAITING' }); expect(sent).not.toHaveBeenCalled();
  });
  it('explicit admission composition retains stale B5 constraints while exact restoration can clear them', () => {
    const old = captureCoreGenerationGuard(); setCurrentCoreProject(coreState({ openedAt: 20 }));
    runInCoreGenerationGuard(old, () => {
      const admitted = composeCoreOperationGuards(currentCoreOperationGuard(), captureCoreOperationGuard('new goals scope'));
      expect(admitted).toThrow(/project changed while generation/);
      expect(runInCoreOperationGuard(undefined, () => currentCoreOperationGuard())).toBeUndefined();
    });
  });
});
