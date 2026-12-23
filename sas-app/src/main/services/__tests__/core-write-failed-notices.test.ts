/** A project whose folder stopped taking writes: the words name the cause and the one step that keeps every change. */
import { noticeBanner } from '../core-project-notices';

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
  it('with every change already in the log, none is called unsaved', () => {
    expect(banner('ENOSPC', 0)!.message).toMatch(/^The disk is full\. Before you close/);
  });
});
