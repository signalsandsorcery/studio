import { describe, expect, it } from '@jest/globals';
import { createSoundEdits } from '../sound-edits';

describe('which sounds changed since a load began', () => {
  it('names a change that ran, or ended, after the load began, and no other', async () => {
    const edits = createSoundEdits();
    await edits.run('before', async () => undefined);
    let finish: () => void = () => {};
    const slow = edits.run('slow', () => new Promise<void>((resolve) => { finish = resolve; }));
    const changed = edits.beginLoad();
    expect(changed('before')).toBe(false);
    expect(changed('slow')).toBe(true);
    finish();
    await slow;
    expect(changed('slow')).toBe(true);
    await expect(edits.run('failed', async () => { throw new Error('no'); })).rejects.toThrow('no');
    expect(changed('failed')).toBe(true);
    expect(edits.beginLoad()('slow')).toBe(false);
  });
});
