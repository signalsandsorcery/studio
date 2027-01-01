/** @jest-environment node */
import { trackSoundSignature } from '../core-track-signature';
import type { CoreScene, CoreTrack } from '../core-document';

const track = { id: 't', name: 'Break', clipId: 'c', chain: [], audioClips: [{ id: 'a', startFrames: 0 }], levelDb: 0, pan: 0, muted: false, meta: {}, data: {} } as unknown as CoreTrack;
const scene = { lengthBars: 4, meter: { num: 4, den: 4 } } as unknown as CoreScene;
const base = trackSoundSignature(track, scene, 120, null);

it.each([
  ['its audio', { ...track, audioClips: [] }, scene, 120],
  ['its level', { ...track, levelDb: -6 }, scene, 120],
  ['mute', { ...track, muted: true }, scene, 120],
  ['the length of the scene', track, { ...scene, lengthBars: 8 }, 120],
  ['the meter', track, { ...scene, meter: { num: 3, den: 4 } }, 120],
  ['the tempo', track, scene, 121],
])('%s makes it another one', (_what, t, s, tempo) => {
  expect(trackSoundSignature(t as CoreTrack, s as CoreScene, tempo, null)).not.toBe(base);
});

it('the same sound has the same one, whatever the track is called', () => {
  expect(trackSoundSignature({ ...track, name: 'Drums' }, { ...scene }, 120, null)).toBe(base);
});
