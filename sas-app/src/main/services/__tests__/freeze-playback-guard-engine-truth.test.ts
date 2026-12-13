/**
 * @jest-environment node
 *
 * S-165: the freeze guard refused ("loop-a still playing after the stop request") when only the
 * APP's flags said playing — a Play that confirmed after a Stop had left a stale flag. Now, when the
 * flags survive the stop, the guard asks the engine (the transport / the loop player): what the
 * engine still plays is refused as before; a stale flag is cleared and the freeze goes ahead.
 */
import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';

import type { DeckId } from '../../../shared/types/deck.types';
import { configureFreezePlaybackGuard, ensurePlaybackStoppedForFreeze, resetFreezePlaybackGuardForTests } from '../freeze-playback-guard';

const notify = jest.fn();
function stopper(engine: DeckId[] | null | 'absent'): { reconcile: jest.Mock; stopAll: jest.Mock } & Record<string, unknown> {
  const s: Record<string, unknown> = {
    activeDecks: async (): Promise<DeckId[]> => ['loop-a' as DeckId], // the stale flag survives the stop
    stopAll: jest.fn(async () => undefined),
    reconcile: jest.fn(),
  };
  if (engine !== 'absent') s.engineActiveDecks = async (): Promise<DeckId[] | null> => engine;
  return s as never;
}

beforeEach(() => {
  notify.mockClear();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  resetFreezePlaybackGuardForTests();
  jest.restoreAllMocks();
});

describe('S-165: the engine decides', () => {
  it('the app says loop-a plays, the engine says stopped: the stale flag is cleared and the freeze proceeds', async () => {
    const s = stopper([]);
    configureFreezePlaybackGuard({ stopper: s as never, notify });
    const r = await ensurePlaybackStoppedForFreeze('freeze', 'Bass');
    expect(r.error).toBeUndefined();
    expect(r.stopped).toBe(true);
    expect(s.reconcile).toHaveBeenCalledWith(['loop-a']);
  });

  it('the engine really still plays loop-a: refused as before', async () => {
    const s = stopper(['loop-a' as DeckId]);
    configureFreezePlaybackGuard({ stopper: s as never, notify });
    const r = await ensurePlaybackStoppedForFreeze('freeze', 'Bass');
    expect(r).toMatchObject({ stopped: false, error: 'loop-a still playing after the stop request' });
    expect(s.reconcile).not.toHaveBeenCalled();
  });

  it('the engine cannot tell (null) or there is no engine check: refused as before (the safe direction)', async () => {
    for (const engine of [null, 'absent'] as const) {
      configureFreezePlaybackGuard({ stopper: stopper(engine) as never, notify });
      expect((await ensurePlaybackStoppedForFreeze('unfreeze', 'Bass')).error).toBe('loop-a still playing after the stop request');
      resetFreezePlaybackGuardForTests();
    }
  });
});
