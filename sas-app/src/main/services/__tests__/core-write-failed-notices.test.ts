/** A project whose folder stopped taking writes: the words name the cause and the one step that keeps every change. */
import { isDriveGoneText } from '../../../shared/drive-gone';
import { noticeBanner, saveReadOnlyMessage } from '../core-project-notices';

const banner = (why: string, unsaved: number) =>
  noticeBanner({ kind: 'writeFailed', op: 'commit', why, unsaved: Array.from({ length: unsaved }, (_, i) => ({ seq: i + 1, command: 'scene.create' })) } as never);

describe('changes that cannot be saved', () => {
  it.each(['append intents.jsonl: There is not enough space on the disk. (os error 112)', 'write project.json: No space left on device (os error 28)'])(
    'a full disk is named: %s',
    (why) => {
      expect(banner(why, 2)).toMatchObject({
        severity: 'error',
        sticky: true,
        message:
          'The disk is full. Your last 2 changes are still here, but not saved. Before you close this project, use Save As… and choose a place with free space: the copy gets every change and you can go on working in it. Until then nothing more can be changed here.',
      });
    }
  );
  it('another failure is not called a full disk, and nothing tells the user to reopen the project', () => {
    const m = banner('rename manifest.json: Access is denied. (os error 5)', 1)!.message;
    expect(m).toMatch(/^The project's folder can't be written\. Your last change is still here/);
    expect(m).not.toMatch(/reopen|disk is full/);
  });
  it('a stick that was pulled out is named, in the banner and when Save is pressed', () => {
    const why = `append ${process.platform === 'win32' ? String.raw`E:\Song.sasproject\intents.jsonl: Das Gerät ist nicht angeschlossen. (os error 1167)` : '/media/stick/Song.sasproject/intents.jsonl: No such device (os error 19)'}`;
    expect(banner(why, 1)!.message).toMatch(/^The drive or folder with this project was not there when a change was to be written\. Your last change is still here, but not saved\. Before you close this project, use Save As…/);
    expect(saveReadOnlyMessage(`a write failed: ${why}`, true)).toBe('The drive or folder with this project was not there when a change was to be written, and this project takes no more changes. Use Save As… to write a copy: it gets everything you see here.');
  });
  it('a number means a drive that is gone only on its own system', () => {
    for (const n of [3, 21, 53, 55, 59, 64, 67, 121, 433, 1006, 1167, 1617]) expect(isDriveGoneText(`write: x (os error ${n})`, 'win32')).toBe(true);
    expect(isDriveGoneText('write: write protected (os error 19)', 'win32')).toBe(false);
    expect(isDriveGoneText('write: No such device (os error 19)', 'linux')).toBe(true);
    expect(isDriveGoneText('write: No such process (os error 3)', 'darwin')).toBe(false);
  });
  it('with every change already in the log, none is called unsaved', () => {
    expect(banner('ENOSPC', 0)!.message).toMatch(/^The disk is full\. Before you close/);
  });
});
