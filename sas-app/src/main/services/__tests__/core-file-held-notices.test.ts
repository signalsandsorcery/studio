/** @jest-environment node */
import { describe, expect, it } from '@jest/globals';
import { closeUnsavedMessage, noticeBanner, saveRefusedMessage } from '../core-project-notices';

describe('FILE_HELD (Windows): another program has the project open', () => {
  const n = { kind: 'commitRefused', op: 'commit', code: 'FILE_HELD', path: 'manifest.json', why: 'another program is using manifest.json', generation: 3, unsaved: [], unsavedCount: 1 };
  const words =
    "Another program is using this project's files, for example a virus scanner. Your changes are kept, and the next save tries again. To save now, use Save As.";

  it('says not saved yet, with nothing about undoing, missing files or the trash', () => {
    const b = noticeBanner(n);
    expect(b).toMatchObject({ severity: 'warning', title: 'Not saved yet', message: words, sticky: true });
    expect(b?.details).toContain('path: manifest.json');
    expect(saveRefusedMessage('FILE_HELD', n.why)).toBe(`Not saved yet. ${words}`);
  });

  it('a close or quit in that state says so once more, by the project name', () => {
    const closed =
      '"Night Song" closed without a last save: another program was using its files, for example a virus scanner. 1 edit is kept and will be there when you open it again.';
    expect(noticeBanner({ ...n, ended: true, projectName: 'Night Song' })).toMatchObject({ title: 'Closed without a last save', message: closed, sticky: false });
    expect(closeUnsavedMessage('Night Song', { saved: false, refused: true, code: 'FILE_HELD', unsavedCount: 1, failed: null })).toBe(closed);
  });
});
