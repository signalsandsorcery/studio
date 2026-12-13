/**
 * Seam floor (brain-0.15.1): buildHandoffBlendLanes never returns an EMPTY
 * lane set. brostep 2026-08-28: the matrix exited every lane of the
 * outgoing groove at bar 15, the hybrid recipe held nothing (no drums alive
 * at the end), the gateway refused the bed (silent edge bar) and the blend
 * compiled to a mix with zero inputs → sas-audio-tool SPEC_ERROR → the whole
 * draft failed. The floor: the incoming section's bar-1 lanes fade in.
 */
import { describe, expect, it } from 'vitest';

import { buildHandoffBlendLanes, type GeneratedLane } from '../blocks';

const roleByRef = new Map<string, string | null>([
  ['r_kick', 'kicks'],
  ['r_snare', 'snares'],
  ['r_bass', 'bass'],
  ['r_pad', 'pads'],
  ['r_keys', 'keys'],
  ['r_in_kick', 'kicks'],
  ['r_in_strings', 'strings'],
  ['r_in_pad', 'pads'],
]);

const lane = (ref: string, exit_bar?: number, enter_bar = 1): GeneratedLane => ({
  stem_ref: ref,
  enter_bar,
  fade_in_beats: 0,
  ...(exit_bar !== undefined ? { exit_bar } : {}),
});

const outgoingAllExited = [
  lane('r_kick', 15),
  lane('r_snare', 15),
  lane('r_bass', 15),
  lane('r_pad', 15),
];

describe('buildHandoffBlendLanes floor', () => {
  it('hybrid seam with nothing alive at the end fades the incoming colour in (never empty)', () => {
    const lanes = buildHandoffBlendLanes(
      outgoingAllExited,
      [lane('r_in_kick'), lane('r_in_strings'), lane('r_in_pad')],
      roleByRef,
      { hybridBed: true }
    );
    expect(lanes.length).toBeGreaterThan(0);
    expect(lanes.map((l) => l.stem_ref).sort()).toEqual(['r_in_pad', 'r_in_strings']);
    expect(lanes.every((l) => l.direction === 'in')).toBe(true);
    // the incoming rhythm section still arrives AT the downbeat, not inside the blend
    expect(lanes.find((l) => l.stem_ref === 'r_in_kick')).toBeUndefined();
  });

  it('falls back to the incoming groove only when nothing else enters at bar 1', () => {
    const lanes = buildHandoffBlendLanes(
      outgoingAllExited,
      [lane('r_in_kick'), lane('r_in_strings', undefined, 5)],
      roleByRef,
      { hybridBed: true }
    );
    expect(lanes).toEqual([{ stem_ref: 'r_in_kick', direction: 'in' }]);
  });

  it('is genuinely a last resort: an incoming section with no bar-1 lanes leaves the compiler floor to act', () => {
    const lanes = buildHandoffBlendLanes(
      outgoingAllExited,
      [lane('r_in_strings', undefined, 5)],
      roleByRef,
      { hybridBed: true }
    );
    expect(lanes).toEqual([]);
  });

  it('does not touch the hybrid recipe when drums are alive at the end', () => {
    const lanes = buildHandoffBlendLanes(
      [lane('r_kick'), lane('r_bass'), lane('r_pad', 15)],
      [lane('r_in_kick'), lane('r_in_strings')],
      roleByRef,
      { hybridBed: true }
    );
    // drums hold (with the fill), bass + colour omitted — the bed owns them
    expect(lanes).toEqual([{ stem_ref: 'r_kick', direction: 'hold', fill: 'stutter_roll' }]);
  });

  it('does not touch the plain recipe when it already yields lanes', () => {
    const lanes = buildHandoffBlendLanes(
      [lane('r_bass'), lane('r_pad')],
      [lane('r_in_kick'), lane('r_in_strings')],
      roleByRef
    );
    expect(lanes.map((l) => `${l.stem_ref}:${l.direction}`).sort()).toEqual([
      'r_bass:hold',
      'r_in_strings:in',
      'r_pad:out',
    ]);
  });
});
