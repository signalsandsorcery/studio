import { describe, expect, it } from 'vitest';

import type { ArrangementContract } from '../types';
import {
  blockAt,
  blockFrames,
  computeBlockSpans,
  formatTime,
  jsRound,
  qnPerBar,
  totalDurationSeconds,
} from '../time';

function contract(): ArrangementContract {
  // Mirrors the gateway compiler test scenario: 120 bpm, 48k, 4/4 —
  // 24000 frames/qn, 96000 frames/bar; blocks 16 + 4 + 8 bars.
  return {
    contract_version: 'arrangement/0',
    bundle_hash: 'x'.repeat(64),
    project_bpm: 120,
    sample_rate: 48000,
    generator: { name: 'flat', version: '0', seed: 0 },
    stem_refs: {},
    blocks: [
      {
        block_id: 'blk_01', kind: 'section', scene_id: 'sc_a',
        length_bars: 16, time_signature: '4/4', lanes: [],
      },
      {
        block_id: 'blk_02', kind: 'blend', from_scene: 'sc_a', to_scene: 'sc_b',
        length_bars: 4, time_signature: '4/4', lanes: [],
      },
      {
        block_id: 'blk_03', kind: 'section', scene_id: 'sc_b',
        length_bars: 8, time_signature: '4/4', lanes: [],
      },
    ],
    mix: { stem_gain_db: {}, master: { target_lufs_i: -14, limiter_ceiling_dbfs: -1 } },
  };
}

describe('time math (worker-compiler mirror)', () => {
  it('jsRound matches JS Math.round-at-half semantics incl. negatives', () => {
    expect(jsRound(2.5)).toBe(3);
    expect(jsRound(-2.5)).toBe(-2);
    expect(jsRound(95999.5)).toBe(96000);
  });

  it('qnPerBar handles common and odd meters with a 4/4 fallback', () => {
    expect(qnPerBar('4/4')).toBe(4);
    expect(qnPerBar('3/4')).toBe(3);
    expect(qnPerBar('6/8')).toBe(3);
    expect(qnPerBar('garbage')).toBe(4);
  });

  it('block frames match the compiler exactly at 120bpm/48k', () => {
    const c = contract();
    expect(blockFrames(c.blocks[0], 120, 48000)).toBe(16 * 96000);
    expect(blockFrames(c.blocks[1], 120, 48000)).toBe(4 * 96000);
  });

  it('spans tile the timeline with frame-accurate boundaries', () => {
    const spans = computeBlockSpans(contract());
    expect(spans.map((s) => s.blockId)).toEqual(['blk_01', 'blk_02', 'blk_03']);
    expect(spans[0].startSec).toBe(0);
    expect(spans[0].endSec).toBe(32); // 16 bars @ 120bpm 4/4 = 32s
    expect(spans[1].endSec).toBe(40);
    expect(spans[2].endSec).toBe(56);
    expect(spans[1].label).toBe('sc_a → sc_b');
    expect(totalDurationSeconds(contract())).toBe(56);
  });

  it('blockAt finds the containing block and clamps past the end', () => {
    const spans = computeBlockSpans(contract());
    expect(blockAt(spans, 0)?.blockId).toBe('blk_01');
    expect(blockAt(spans, 33.2)?.blockId).toBe('blk_02');
    expect(blockAt(spans, 999)?.blockId).toBe('blk_03');
  });

  it('formatTime renders m:ss', () => {
    expect(formatTime(0)).toBe('0:00');
    expect(formatTime(75.4)).toBe('1:15');
    expect(formatTime(-3)).toBe('0:00');
  });
});
