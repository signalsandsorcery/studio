/**
 * Per-bar audibility sets driving the playing-layer highlight — must mirror
 * the grid painter's lane semantics (exit_bar EXCLUSIVE, fades audible,
 * every blend lane audible).
 */
import { describe, expect, it } from 'vitest';
import type { ArrangementContract } from '@signalsandsorcery/arranger-contract';

import { barIndexAtQn, buildActiveBars } from '../grid/activeRows';

const contract = {
  contract_version: 'arrangement/0',
  bundle_hash: 'h',
  project_bpm: 120,
  sample_rate: 48000,
  generator: { name: 'g', version: 'v', seed: 1 },
  stem_refs: {},
  mix: { stem_gain_db: {}, master: { target_lufs_i: -14, limiter_ceiling_dbfs: -1 } },
  blocks: [
    {
      block_id: 'blk_01',
      kind: 'section',
      scene_id: 'sc_a',
      length_bars: 4,
      time_signature: '4/4',
      lanes: [
        { stem_ref: 'kick', enter_bar: 1, fade_in_beats: 0 },
        { stem_ref: 'pads', enter_bar: 2, fade_in_beats: 4, exit_bar: 4 }, // bars 2-3 only
      ],
    },
    {
      block_id: 'blk_02',
      kind: 'blend',
      from_scene: 'sc_a',
      to_scene: 'sc_b',
      length_bars: 2,
      time_signature: '4/4',
      lanes: [
        { stem_ref: 'kick', direction: 'hold' },
        { stem_ref: 'keys', direction: 'in' },
      ],
    },
  ],
} as unknown as ArrangementContract;

describe('buildActiveBars', () => {
  it('applies enter/exit (exclusive) for sections and all-lanes for blends', () => {
    const bars = buildActiveBars(contract);
    expect(bars.totalQn).toBe(24); // 6 bars of 4/4
    expect([...bars.barActiveRefs[0]]).toEqual(['kick']); // pads enter bar 2
    expect([...bars.barActiveRefs[1]].sort()).toEqual(['kick', 'pads']); // fade counts
    expect([...bars.barActiveRefs[2]].sort()).toEqual(['kick', 'pads']);
    expect([...bars.barActiveRefs[3]]).toEqual(['kick']); // exit_bar 4 EXCLUSIVE
    expect([...bars.barActiveRefs[4]].sort()).toEqual(['keys', 'kick'].sort()); // blend
  });

  it('reads desktop (literal) lanes: null/0 exits as the block end, two lanes of one stem, offsets ignored', () => {
    const literal = {
      ...contract,
      blocks: [
        {
          block_id: 'inst-1',
          kind: 'section',
          scene_id: 'sc_a',
          length_bars: 6,
          time_signature: '4/4',
          lanes: [
            // A mask "110011": one stem, two lanes in the block.
            { stem_ref: 'lead', enter_bar: 1, fade_in_beats: 0, exit_bar: 3, source_offset_beats: 0 },
            { stem_ref: 'lead', enter_bar: 5, fade_in_beats: 0, source_offset_beats: 16, gain_db: -3 },
            // A guest run carried in mid-loop; a writer that sent null / 0 for "no exit".
            { stem_ref: 'kick', enter_bar: 2, fade_in_beats: 0, exit_bar: null, source_offset_beats: 8 },
            { stem_ref: 'pad', enter_bar: 4, fade_in_beats: 0, exit_bar: 0 },
          ],
        },
      ],
    } as unknown as ArrangementContract;
    const bars = buildActiveBars(literal);
    expect(bars.barActiveRefs.map((set) => [...set].sort().join(','))).toEqual([
      'lead',
      'kick,lead',
      'kick',
      'kick,pad',
      'kick,lead,pad',
      'kick,lead,pad',
    ]);
  });

  it('barIndexAtQn clamps and lands on bar starts', () => {
    const bars = buildActiveBars(contract);
    expect(barIndexAtQn(bars, -1)).toBe(0);
    expect(barIndexAtQn(bars, 0)).toBe(0);
    expect(barIndexAtQn(bars, 3.99)).toBe(0);
    expect(barIndexAtQn(bars, 4)).toBe(1);
    expect(barIndexAtQn(bars, 23.5)).toBe(5);
    expect(barIndexAtQn(bars, 99)).toBe(5);
  });
});
