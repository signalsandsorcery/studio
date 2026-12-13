/**
 * The `hold` vary chip (brain-0.19.0): an explicit override like the others —
 * recorded, sticky across picks, cleared by RESET.
 */
import { describe, expect, it } from 'vitest';

import { INITIAL_DUEL, nextDuelState } from '../duel';

describe('SET_VARY hold', () => {
  const started = nextDuelState(INITIAL_DUEL, {
    type: 'START', draftId: 'd1', sectionId: 'blk_04', sectionLabel: 'A2 · BUILD',
  });

  it('records hold, survives CONTINUE, and switches back to auto', () => {
    const hold = nextDuelState(started, { type: 'SET_VARY', vary: 'hold' });
    expect(hold.vary).toBe('hold');
    expect(nextDuelState(hold, { type: 'CONTINUE' }).vary).toBe('hold');
    expect(nextDuelState(hold, { type: 'SET_VARY', vary: 'auto' }).vary).toBe('auto');
    expect(nextDuelState(hold, { type: 'RESET' })).toEqual(INITIAL_DUEL);
  });
});
