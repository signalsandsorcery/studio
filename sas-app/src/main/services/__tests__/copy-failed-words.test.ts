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

  it('of a project with a file that another program holds names the file, not the folders of this computer', () => {
    const held = String.raw`clone D:\Songs\Song.sasproject\clips\a1.json -> D:\Songs\.Copy.sasproject.tmp-7-43\clips\a1.json: The process cannot access the file because it is being used by another process. (os error 32)`;
    expect(copyFailedMessage(held, 'win32')).toBe("Nothing was saved: another program is using the project's file a1.json. Close the other program, a sync or backup program for example, or restart the computer. Then try again.");
    expect(copyFailedMessage('open: in use (os error 33)', 'win32')).toContain('is using a file of the project.');
    expect(copyFailedMessage('write: Broken pipe (os error 32)', 'linux')).toBe('write: Broken pipe (os error 32)');
  });

  it('a full disk and any other fault keep their own words', () => {
    expect(copyFailedMessage('write: (os error 112)', 'win32')).toContain('free disk space');
    expect(copyFailedMessage('read: Input/output error (os error 5)', 'linux')).toBe('read: Input/output error (os error 5)');
    expect(copyFailedMessage('write: (os error 55)', 'win32')).toBe('write: (os error 55)');
  });
});
