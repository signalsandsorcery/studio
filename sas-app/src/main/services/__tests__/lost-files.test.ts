/** @jest-environment node */
import { describe, expect, it } from '@jest/globals';
import { plainError } from '../../../shared/plain-error';
import { copyMadeOfOpenSong, lostFilesMessage, lostFilesOf, lostPlaces, saveWithoutQuestion } from '../lost-files';

/** As the engine names them: a clip, a sampler or plugin, a bus effect, a value of the app's, a rendered layer. */
const CLIP = { file: 'audio/a.wav', scene: 'Verse', track: 'Keys', trackId: 't1', clip: 'c1' };
const LOST = [CLIP, { ...CLIP, clip: 'c2' }, { file: 'state/b.bin', scene: 'Verse', track: 'Bass', trackId: 't2' },
  { file: 'state/c.bin', scene: 'Hook', bus: 'drums' }, { file: 'data/d.json', data: 'notes', of: 'track' }, { file: 'stems/e.wav' }];

describe('the files a song has lost', () => {
  it('are read from the answer; what is no entry is left', () => {
    expect(lostFilesOf(LOST)).toEqual(LOST);
    expect(lostFilesOf([{ track: 'x' }, null, 'a', { file: 'f', scene: 3, clip: '' }])).toEqual([{ file: 'f' }]);
    expect(lostFilesOf(undefined)).toEqual([]);
  });

  it('are named by where they are used, not by their file, and a long list ends', () => {
    expect(lostPlaces(LOST)).toBe('an audio clip on "Keys" in "Verse" (2), a sampler sound or plugin setting on "Bass" in "Verse", '
      + 'an effect setting on the "drums" bus in "Hook", a panel\'s saved data ("notes"), a rendered layer of the arrangement');
    expect(lostPlaces(Array.from({ length: 9 }, (_, i) => ({ ...CLIP, track: `T${i}` })))).toMatch(/on "T5" in "Verse", and 3 more$/);
  });

  it('count files, not their uses', () => {
    expect(lostFilesMessage([CLIP, { ...CLIP, clip: 'c2' }])).toMatch(/^Nothing was saved: 1 file that this song needs is missing or damaged .*"Keys"/);
    expect(saveWithoutQuestion(LOST)).toMatchObject({ message: '5 files that this song needs are missing or damaged. Save without them?', buttons: ['Save without them', 'Cancel'], defaultId: 1, cancelId: 1 });
    expect(lostFilesMessage([])).toMatch(/^Nothing was saved: .*missing or damaged/);
  });

  it('a copy of the open song says what it is, what it lacks and how far Undo goes; an ordinary one says nothing', () => {
    expect(copyMadeOfOpenSong({})).toBeNull();
    expect(copyMadeOfOpenSong({ fromSession: true })).toMatch(/made of the song as it is open here\. The old project stays as it is\.$/);
    expect(copyMadeOfOpenSong({ fromSession: true, leftOut: [CLIP], undoMissing: ['a', 'b'] }))
      .toMatch(/Left out, because the files are gone: an audio clip on "Keys" in "Verse"\. 2 files that only older steps need are gone: Undo goes back to the first step that needs one, and no further\.$/);
  });

  it('an Undo that needs a lost file is refused in words', () => {
    expect(plainError('BLOB_MISSING: the document names audio/a.wav')).toBe("A file it needs is missing from the project's folder, so nothing was changed. Put the file back, then try again.");
  });
});
