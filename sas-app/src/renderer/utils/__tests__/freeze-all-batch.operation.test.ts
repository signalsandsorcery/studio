/**
 * S-255 (Steve, D-104): Freeze ALL runs scene by scene, so it holds main's busy state across ALL
 * its scenes — one operation, begun before the first scene, passed to every scene, released once
 * at the end (completion, a failed scene, or an IPC that throws). Unfreeze ALL renders nothing
 * and opens none (S-164).
 */
import { runFreezeAllBatch, type FreezeSceneIpcResult } from '../freeze-all-batch';
import { resetFreezeToggleForTests } from '../freeze-toggle';

const scenes = [
  { id: 's1', name: 'Verse' },
  { id: 's2', name: 'Chorus' },
];
const states = { s1: { frozen: 0, freezable: 2 }, s2: { frozen: 0, freezable: 3 } };
const totals = { frozen: 0, freezable: 5 };

let calls: string[];
let beginOperation: jest.Mock<Promise<string | null>, [string, number]>;
let endOperation: jest.Mock<Promise<void>, [string]>;

beforeEach(() => {
  resetFreezeToggleForTests();
  calls = [];
  beginOperation = jest.fn(async (label: string, n: number) => {
    calls.push(`begin ${label} ${n}`);
    return 'op-1';
  });
  endOperation = jest.fn(async (id: string) => {
    calls.push(`end ${id}`);
  });
});

describe('S-255: Freeze ALL holds ONE busy state across its scenes', () => {
  it('begin before the first scene, every scene carries it, one end after the last', async () => {
    const freezeScene = jest.fn(async (sceneId: string, _unfreeze: boolean, operationId?: string): Promise<FreezeSceneIpcResult> => {
      calls.push(`scene ${sceneId} ${operationId ?? 'none'}`);
      return { success: true, done: ['x'] };
    });
    const outcome = await runFreezeAllBatch({ scenes, states, totals, freezeScene, beginOperation, endOperation });
    expect(outcome?.direction).toBe('freeze');
    expect(calls).toEqual(['begin Freeze all 2', 'scene s1 op-1', 'scene s2 op-1', 'end op-1']);
  });

  it('a scene that throws still releases it (once)', async () => {
    const freezeScene = jest.fn(async (sceneId: string): Promise<FreezeSceneIpcResult> => {
      calls.push(`scene ${sceneId}`);
      throw new Error('IPC gone');
    });
    await expect(runFreezeAllBatch({ scenes, states, totals, freezeScene, beginOperation, endOperation })).rejects.toThrow('IPC gone');
    expect(calls).toEqual(['begin Freeze all 2', 'scene s1', 'end op-1']);
  });

  it('a failed scene keeps it through the next scene; one end at the close', async () => {
    const freezeScene = jest.fn(async (sceneId: string, _u: boolean, operationId?: string): Promise<FreezeSceneIpcResult> => {
      calls.push(`scene ${sceneId} ${operationId ?? 'none'}`);
      return sceneId === 's1' ? { success: false, failed: ['Lead: render failed'] } : { success: true, done: ['x'] };
    });
    const outcome = await runFreezeAllBatch({ scenes, states, totals, freezeScene, beginOperation, endOperation });
    expect(outcome?.failures).toEqual(['Lead: render failed']);
    expect(calls).toEqual(['begin Freeze all 2', 'scene s1 op-1', 'scene s2 op-1', 'end op-1']);
  });

  it('Unfreeze ALL opens none', async () => {
    const freezeScene = jest.fn(async (): Promise<FreezeSceneIpcResult> => ({ success: true, done: ['x'] }));
    await runFreezeAllBatch({
      scenes,
      states: { s1: { frozen: 2, freezable: 2 }, s2: { frozen: 3, freezable: 3 } },
      totals: { frozen: 5, freezable: 5 },
      direction: 'unfreeze',
      freezeScene,
      beginOperation,
      endOperation,
    });
    expect(beginOperation).not.toHaveBeenCalled();
    expect(endOperation).not.toHaveBeenCalled();
    expect(freezeScene.mock.calls.map((c: unknown[]) => c.length)).toEqual([2, 2]);
  });

  it('main could not open it: the batch still runs (main refuses Play inside each scene anyway)', async () => {
    beginOperation.mockResolvedValueOnce(null);
    const freezeScene = jest.fn(async (): Promise<FreezeSceneIpcResult> => ({ success: true, done: ['x'] }));
    const outcome = await runFreezeAllBatch({ scenes, states, totals, freezeScene, beginOperation, endOperation });
    expect(outcome?.scenes).toBe(2);
    expect(endOperation).not.toHaveBeenCalled();
  });
});
