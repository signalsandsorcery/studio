import { copyFailedMessage } from '../core-project-session';

const CLOSED = 'Nothing was saved: you may not write to that folder. Choose another one.';

describe('a copy (Save As, Export) that could not be written', () => {
  it.each<[NodeJS.Platform, string]>([
    ['win32', String.raw`mkdir D:\Songs\.Song.sasproject.tmp-7-43: Access is denied. (os error 5)`],
    ['win32', String.raw`mkdir D:\Songs\.Song.sasproject.tmp-7-43: Zugriff verweigert (os error 5)`],
    ['win32', 'the media is write protected. (os error 19)'],
    ['darwin', 'mkdir /Volumes/Disc/.Song.sasproject.tmp-7-43: Read-only file system (os error 30)'],
    ['linux', 'mkdir /srv/.Song.sasproject.tmp-7-43: Permission denied (os error 13)'],
  ])('to a folder that may not be written says so (%s)', (platform, engine) => {
    expect(copyFailedMessage(engine, platform)).toBe(CLOSED);
  });

  it('a full disk and any other fault keep their own words', () => {
    expect(copyFailedMessage('write: (os error 112)', 'win32')).toContain('free disk space');
    expect(copyFailedMessage('read: Input/output error (os error 5)', 'linux')).toBe('read: Input/output error (os error 5)');
    expect(copyFailedMessage('write: (os error 55)', 'win32')).toBe('write: (os error 55)');
  });
});
