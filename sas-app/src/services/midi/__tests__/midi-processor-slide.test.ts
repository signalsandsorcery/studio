/**
 * removeOverlaps × the 303 slide flag (acid program, 2026-07-30).
 *
 * A note with `slide: true` deliberately rings into the NEXT note so a
 * mono/portamento synth glides between the pitches — the overlap IS the
 * expression, and removeOverlaps must preserve it. Everything else keeps the
 * historical trim behavior, and a same-pitch "slide" (which can only
 * double-trigger, never glide) is still trimmed.
 */

import { MidiProcessor } from '../post-processing/midi-processor';
import { ClipSpec } from '../schemas/clip-spec.schema';

function specWith(notes: ClipSpec['notes']): ClipSpec {
  return {
    meta: {
      role: 'bass',
      key: 'A',
      mode: 'minor',
      bars: 2,
      time_signature: 'from_project',
      swing: 0,
    },
    constraints: {
      register: [24, 60],
      density: 3,
      allow_nondiatonic: true,
      quantize_grid: '1/16',
      humanize: 0,
    },
    notes,
  };
}

describe('MidiProcessor.removeOverlaps — slide exemption', () => {
  it('preserves a slide overlap onto a different pitch', () => {
    const spec = specWith([
      { start_qn: 0, dur_qn: 1.25, pitch: 33, vel: 127, chan: 0, slide: true },
      { start_qn: 1, dur_qn: 0.5, pitch: 36, vel: 90, chan: 0 },
    ]);
    const out = MidiProcessor.removeOverlaps(spec);
    expect(out.notes[0].dur_qn).toBe(1.25); // overlap kept — the glide
    expect(out.notes[1].dur_qn).toBe(0.5);
  });

  it('preserves different-pitch overlaps for polyphonic chords (SAS-041)', () => {
    const spec = specWith([
      { start_qn: 0, dur_qn: 1.25, pitch: 33, vel: 127, chan: 0 },
      { start_qn: 1, dur_qn: 0.5, pitch: 36, vel: 90, chan: 0 },
    ]);
    const out = MidiProcessor.removeOverlaps(spec);
    expect(out.notes[0].dur_qn).toBe(1.25);
  });

  it('trims a same-pitch slide (double-trigger, not a glide)', () => {
    const spec = specWith([
      { start_qn: 0, dur_qn: 1.25, pitch: 33, vel: 127, chan: 0, slide: true },
      { start_qn: 1, dur_qn: 0.5, pitch: 33, vel: 90, chan: 0 },
    ]);
    const out = MidiProcessor.removeOverlaps(spec);
    expect(out.notes[0].dur_qn).toBe(1);
  });

  it('a slide chain survives end to end', () => {
    const spec = specWith([
      { start_qn: 0, dur_qn: 0.6, pitch: 33, vel: 127, chan: 0, slide: true },
      { start_qn: 0.5, dur_qn: 0.6, pitch: 36, vel: 80, chan: 0, slide: true },
      { start_qn: 1, dur_qn: 0.5, pitch: 40, vel: 110, chan: 0 },
      { start_qn: 1.5, dur_qn: 1.0, pitch: 38, vel: 90, chan: 0 }, // un-flagged: trimmed by nothing (last)
    ]);
    const out = MidiProcessor.removeOverlaps(spec);
    expect(out.notes.map((n) => n.dur_qn)).toEqual([0.6, 0.6, 0.5, 1.0]);
  });
});
