import { SYSTEM_WORDS, systemWordsFor } from '../system-words';

describe('what a sentence calls the machine', () => {
  it('names a Mac and the Finder only on a Mac', () => {
    expect(systemWordsFor('darwin')).toEqual({ thisComputer: 'this Mac', fileManager: 'Finder', reveal: 'Reveal in Finder' });
    for (const other of ['win32', 'linux', 'freebsd']) {
      expect(JSON.stringify(systemWordsFor(other))).not.toMatch(/Mac|Finder/);
    }
    expect(systemWordsFor('win32').reveal).toBe('Show in Explorer');
  });

  it('is the words of the system it runs on', () => {
    expect(SYSTEM_WORDS).toEqual(systemWordsFor(process.platform));
  });
});
