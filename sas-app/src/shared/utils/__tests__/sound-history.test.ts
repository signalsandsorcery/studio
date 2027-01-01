import * as fs from 'fs';
import * as path from 'path';

import { atSound, readSoundHistory, withSound } from '../sound-history';

describe('sound-history', () => {
  it('is the same file as the plugin SDK\'s', () => {
    const at = (p: string): string => fs.readFileSync(path.resolve(__dirname, p), 'utf8');
    expect(at('../sound-history.ts')).toBe(at('../../../../../sas-plugin-sdk/src/utils/sound-history.ts'));
  });

  it('adds a sound at the end, keeps the same history for the same sound, and never drops a favorite', () => {
    let history = readSoundHistory({ entries: [{ label: 'a', descriptor: 'a', favorite: true }, { label: 'b', descriptor: 'b' }], cursor: 0 });
    expect(withSound(history, 'a', 'a')).toBe(history);
    history = withSound(history, 'c', 'c', 2);
    expect(history.entries.map((e) => e.label)).toEqual(['a', 'c']);
    expect(history.cursor).toBe(1);
  });

  it('goes to the sound that the track has: the newest of two, and nowhere for one that is not listed', () => {
    const history = { entries: ['a', 'b', 'a', 'c'].map((name) => ({ label: name, descriptor: { state: name } })), cursor: 3 };
    expect(atSound(history, { state: 'a' })).toEqual({ entries: history.entries, cursor: 2 });
    expect(atSound({ ...history, cursor: 0 }, { state: 'a' }).cursor).toBe(0);
    for (const same of ['c', 'x']) expect(atSound(history, { state: same })).toBe(history);
  });

  it('knows a sound whose keys a song file gave back in another order', () => {
    const history = { entries: [{ label: 'a', descriptor: { instrumentId: 'i', state: 's' } }], cursor: 0 };
    expect(withSound(history, { state: 's', instrumentId: 'i' }, 'a')).toBe(history);
    expect(withSound(history, { state: 's', instrumentId: 'j' }, 'a').entries).toHaveLength(2);
  });

  it('reads damaged data as an empty history', () => {
    for (const bad of [null, undefined, 'x', { entries: 3 }]) expect(readSoundHistory(bad)).toEqual({ entries: [], cursor: -1 });
    expect(readSoundHistory({ entries: [{ label: 'a', descriptor: 1 }], cursor: 9 }).cursor).toBe(0);
  });
});
