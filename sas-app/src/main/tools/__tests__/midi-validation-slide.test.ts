/**
 * validateAndRepairClipSpec × the 303 slide flag + the duration-cap change
 * (acid program, 2026-07-30): repair must PRESERVE `slide: true` (dropping it
 * would silently turn a glide back into a trimmed overlap downstream), must
 * not invent it, and long sustains now cap at the clip span instead of the
 * historical 4 qn.
 */

import { validateAndRepairClipSpec } from '../midi-validation';
import type { ClipSpec } from '../../../shared/types/midi-types';

function makeSpec(notes: unknown[]): unknown {
  return {
    meta: { key: 'A', mode: 'minor', bpm: 140, bars: 4, style: 'acid' },
    notes,
  };
}

describe('midi-validation — slide flag + clip-span duration cap', () => {
  it('preserves slide: true through repair', () => {
    const result = validateAndRepairClipSpec(
      makeSpec([
        { start_qn: 0, dur_qn: 1.25, pitch: 33, vel: 127, slide: true },
        { start_qn: 1, dur_qn: 0.5, pitch: 36, vel: 90 },
      ]) as ClipSpec
    );
    expect(result.repaired!.notes[0].slide).toBe(true);
    expect(result.repaired!.notes[1].slide).toBeUndefined();
  });

  it('drops non-boolean slide junk instead of propagating it', () => {
    const result = validateAndRepairClipSpec(
      makeSpec([{ start_qn: 0, dur_qn: 1, pitch: 33, vel: 100, slide: 'yes' }]) as ClipSpec
    );
    expect(result.repaired!.notes[0].slide).toBeUndefined();
  });

  it('allows multi-bar sustains up to the clip span', () => {
    const result = validateAndRepairClipSpec(
      makeSpec([{ start_qn: 0, dur_qn: 12, pitch: 45, vel: 90 }]) as ClipSpec
    );
    // 4 bars of 4/4 = 16 qn available; 12 fits whole now (was capped at 4).
    expect(result.repaired!.notes[0].dur_qn).toBe(12);
  });
});
