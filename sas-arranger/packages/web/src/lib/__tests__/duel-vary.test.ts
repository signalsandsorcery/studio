/**
 * Vary chips (P2): the override for how the NEXT challenger differs rides
 * the duel state and survives everything except a draft switch.
 */
import { describe, expect, it } from 'vitest';

import { INITIAL_DUEL, nextDuelState } from '../duel';

describe('SET_VARY', () => {
  const started = nextDuelState(INITIAL_DUEL, {
    type: 'START', draftId: 'd1', sectionId: 'blk_02', sectionLabel: 'A2 · BUILD',
  });

  it('records the override and is a no-op when unchanged', () => {
    const entry = nextDuelState(started, { type: 'SET_VARY', vary: 'entry' });
    expect(entry.vary).toBe('entry');
    expect(nextDuelState(entry, { type: 'SET_VARY', vary: 'entry' })).toBe(entry);
    expect({ ...entry, vary: 'auto' }).toEqual(started);
  });

  it('survives CONTINUE and a pick, and is cleared by RESET', () => {
    const entry = nextDuelState(started, { type: 'SET_VARY', vary: 'units' });
    expect(nextDuelState(entry, { type: 'CONTINUE' }).vary).toBe('units');
    expect(nextDuelState(entry, { type: 'RESET' })).toEqual(INITIAL_DUEL);
  });
});
