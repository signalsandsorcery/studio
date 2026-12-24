/** @jest-environment node */
/** A measurement says of a loop whether it came from the installed library, also when it was fitted to its scene. */
import { measureStructuralCore } from '../core-measurement-service';
import { libraryEntryId } from '../../loop-library-index';
import type { CoreDocument } from '../../core-document';

const track = (id: string, sample: unknown) => ({ id, name: id, chain: [], audioClips: [], clipId: `${id}-clip`, muted: false, levelDb: 0, pan: 0, busId: null, meta: { 'app.sample': sample } });

it('a library loop, plain or fitted, is of the pack; a file of the user is an import; anything else is not claimed', () => {
  const loop = libraryEntryId('sas-loop-library', '120/drum-loop.wav');
  const scene = {
    id: 's', name: 'Verse', lengthBars: 4, meter: { num: 4, den: 4 }, kind: { type: 'scene' }, chords: { locked: false, seed: null, segments: [] }, key: null, meta: {}, data: {}, buses: [],
    tracks: [track('plain', { sampleId: loop, filename: 'a.wav' }), track('fitted', { sampleId: loop, filename: 'a 4 bars.wav', fit: { bars: 4, bpm: 98 } }), track('own', { sampleId: 'core-sample:x', filename: 'b.wav' }), track('other', { sampleId: 'x' })],
  };
  const doc = { project: { tempo: 120, meta: {}, decks: [{ scenes: [scene] }] } } as unknown as CoreDocument;
  const { values } = measureStructuralCore(doc, { sceneId: 's', trackId: null, ids: ['structural-1'], render: false }, []);
  expect((values?.tracks as unknown as Array<{ sampleOrigin: string | null }>).map((t) => t.sampleOrigin)).toEqual(['pack', 'pack', 'import', null]);
});
