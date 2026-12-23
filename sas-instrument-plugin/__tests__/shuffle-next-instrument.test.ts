/**
 * Shuffle's rule: every press changes the sound while the category holds another one. The random source is the
 * worst one: always the first sound left in the pool.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { pickNextInstrument, type InstrumentLibrary, type ResolvedInstrument } from '../src/instrument-resolver';

function flutes(...ids: string[]): InstrumentLibrary {
  const all = ids.map((id): ResolvedInstrument => ({
    categoryId: 'flute', categoryDisplay: 'Flute', instrumentId: id, displayName: id, prompt: '', zones: [],
    manifestDir: `/lib/flute/${id}`,
  }));
  return { categories: ['flute'], byCategory: new Map([['flute', all]]), all };
}

/** The sounds of `presses` presses, from `playing` and an empty history (a panel that was just reopened). */
function shuffle(library: InstrumentLibrary, playing: string | null, presses: number): string[] {
  const heard: string[] = [];
  let tried: ReadonlySet<string> = new Set();
  for (let press = 0; press < presses; press++) {
    const next = pickNextInstrument(library, 'flute', tried, playing);
    if (!next) throw new Error('Nothing to shuffle to');
    playing = next.picked.instrumentId;
    tried = next.tried;
    heard.push(playing);
  }
  return heard;
}

describe('pickNextInstrument', () => {
  beforeEach(() => { jest.spyOn(Math, 'random').mockReturnValue(0); });
  afterEach(() => { jest.restoreAllMocks(); });

  it('two sounds: each press gives the other one, also when the list starts again', () => {
    expect(shuffle(flutes('a', 'b'), 'a', 6)).toEqual(['b', 'a', 'b', 'a', 'b', 'a']);
  });

  it('gives every other sound before any repeat, and never the one playing', () => {
    expect(shuffle(flutes('a', 'b', 'c'), 'b', 6)).toEqual(['a', 'c', 'a', 'b', 'a', 'c']);
  });

  it('a sound from outside the library leaves the whole category open', () => {
    expect(pickNextInstrument(flutes('a'), 'flute', new Set(), null)?.picked.instrumentId).toBe('a');
  });

  it('a category with no other sound gives nothing, so nothing changes', () => {
    expect(pickNextInstrument(flutes('a'), 'flute', new Set(['a']), 'a')).toBeNull();
    expect(pickNextInstrument(flutes('a'), 'choir', new Set(), null)).toBeNull();
  });
});
