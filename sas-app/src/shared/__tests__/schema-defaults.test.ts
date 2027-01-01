/** What the schemas fill in, and how they say what is wrong. zod 3 and zod 4 differ in each of these when a schema is not written for both. */
import { ArrangementItemSchema, LoopSchema } from '../../music-engine/song-schema';
import { getValidationErrors, validateClipSpec } from '../../services/midi/schemas/clip-spec.schema';

const clip = { meta: { role: 'drums', key: 'C', mode: 'major', bars: 4 }, program_change: { prog: 1 } };

it('a clip without constraints gets all the usual ones', () => {
  expect(validateClipSpec(clip).data?.constraints).toEqual({ density: 3, allow_nondiatonic: false, quantize_grid: '1/16', humanize: 10 });
  expect(validateClipSpec({ ...clip, constraints: {} }).data?.constraints).toEqual(validateClipSpec(clip).data?.constraints);
});

it('a clip that does not fit says where', () => {
  const { errors } = validateClipSpec({ ...clip, meta: { ...clip.meta, bars: 'x' }, notes: [{ start_qn: 0, dur_qn: 1, pitch: 300 }] });
  expect(errors && getValidationErrors(errors).map((line) => line.split(':')[0])).toEqual(['meta.bars', 'notes.0.pitch']);
});

it('an arrangement item gets nothing that was not in it, and a loop keeps its metadata', () => {
  expect(ArrangementItemSchema.parse({ sectionId: 's' })).toEqual({ sectionId: 's' });
  const loop = { id: 'l', name: 'L', bars: 4, key: { tonic: 'C', mode: 'major' }, style: 'rock', chordsPerBeat: ['C:maj'], metadata: { from: 'a file', year: 2026 } };
  expect(LoopSchema.parse(loop).metadata).toEqual(loop.metadata);
});
