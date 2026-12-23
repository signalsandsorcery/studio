/**
 * S-182: after an unasked-for engine restart the bound project reopens — calmly (one toast, then one
 * when it's back), with no auto-save of the fresh EMPTY Edit before the reload, through the user's
 * own open path. (S-591C: the legacy arrangement runtime's arrange-mode restore is gone with it.) Pure over its deps.
 */
import { recoverAfterEngineRestart, type EngineRecoveryDeps, type EngineRecoveryToast } from '../engine-recovery';

let order: string[];
let toasts: EngineRecoveryToast[];
let switchResult: { success: boolean; error?: string };

function deps(over: Partial<EngineRecoveryDeps> = {}): EngineRecoveryDeps {
  return {
    currentProject: () => ({ id: 'p1', name: 'yapyap' }),
    resetLoadToEngineState: () => order.push('reset-load-state'),
    switchToProject: async (id: string) => {
      order.push(`switch:${id}`);
      return switchResult;
    },
    suppressSaves: (id: string) => order.push(`suppress-saves:${id}`),
    arrangeAgain: () => { order.push('ask-arrange'); return async () => { order.push('arrange-again'); }; },
    toast: (t: EngineRecoveryToast) => {
      toasts.push(t);
      order.push(`toast:${t.type}`);
    },
    ...over,
  };
}

beforeEach(() => {
  order = [];
  toasts = [];
  switchResult = { success: true };
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('S-182: recoverAfterEngineRestart', () => {
  it('reopens the bound project: toast → saves held → the open path → toast', async () => {
    expect(await recoverAfterEngineRestart(deps())).toBe('reopened');
    expect(order).toEqual(['toast:info', 'suppress-saves:p1', 'ask-arrange', 'reset-load-state', 'switch:p1', 'arrange-again', 'toast:success']);
    expect(toasts[0]).toMatchObject({ title: 'Audio engine restarted', message: expect.stringContaining('Reopening "yapyap"') });
    expect(toasts[1].message).toBe('Press Play to continue.');
  });

  it('a failed reopen: one calm error toast, saves stay held', async () => {
    switchResult = { success: false, error: 'engine not reachable' };
    expect(await recoverAfterEngineRestart(deps())).toBe('failed');
    expect(order).toEqual(['toast:info', 'suppress-saves:p1', 'ask-arrange', 'reset-load-state', 'switch:p1', 'toast:error']);
    expect(toasts[1]).toMatchObject({ type: 'error', message: expect.stringContaining('nothing on disk was changed') });
  });

  it('a switch that throws is a failed reopen, not a crash', async () => {
    expect(await recoverAfterEngineRestart(deps({ switchToProject: async () => { throw new Error('boom'); } }))).toBe('failed');
  });

  it('an arrangement that cannot be cued again does not take the project back', async () => {
    expect(await recoverAfterEngineRestart(deps({ arrangeAgain: () => async () => { throw new Error('refused'); } }))).toBe('reopened');
    expect(toasts[1].type).toBe('success');
  });

  it('no project bound: nothing to do, no toast', async () => {
    expect(await recoverAfterEngineRestart(deps({ currentProject: () => null }))).toBe('no-project');
    expect(order).toEqual([]);
  });
});
