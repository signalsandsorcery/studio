import * as fs from 'fs';
import * as path from 'path';

import { readSoundHistory, withSound } from '../sound-history';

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

  it('reads damaged data as an empty history', () => {
    for (const bad of [null, undefined, 'x', { entries: 3 }]) expect(readSoundHistory(bad)).toEqual({ entries: [], cursor: -1 });
    expect(readSoundHistory({ entries: [{ label: 'a', descriptor: 1 }], cursor: 9 }).cursor).toBe(0);
  });
});
