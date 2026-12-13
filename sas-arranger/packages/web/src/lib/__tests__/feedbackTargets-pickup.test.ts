/** S-385: a desktop draft's pickup bars are no feedback target, and seams are numbered over the sections only. */
import { computeBlockSpans, PICKUP_BLOCK_ID, type ArrangementContract } from '@signalsandsorcery/arranger-contract';
import { describe, expect, it } from 'vitest';

import { buildFeedbackTargets } from '../feedbackTargets';

const block = (id: string, handle: string | undefined, sceneId: string, bars: number) => ({
  block_id: id,
  kind: 'section',
  scene_id: sceneId,
  ...(handle ? { section_handle: handle } : {}),
  length_bars: bars,
  time_signature: '4/4',
  lanes: [],
});
const contractOf = (blocks: unknown[]): ArrangementContract =>
  ({ contract_version: 'arrangement/0', bundle_hash: 'h', project_bpm: 120, sample_rate: 48000, generator: { name: 't', version: '1', seed: 1 }, stem_refs: {}, blocks, mix: { stem_gain_db: {} } }) as unknown as ArrangementContract;

describe('feedback targets with pickup bars (S-385)', () => {
  it('the pickup is skipped: A1 is the first target, seam_01 is A1→B1, and the sections keep their audio times (after the pickup)', () => {
    const withPickup = contractOf([block(PICKUP_BLOCK_ID, undefined, 'a', 2), block('i1', 'A1', 'a', 8), block('i2', 'B1', 'b', 8)]);
    const plain = contractOf([block('i1', 'A1', 'a', 8), block('i2', 'B1', 'b', 8)]);
    const targets = buildFeedbackTargets(withPickup, computeBlockSpans(withPickup));
    expect(targets.map((t) => `${t.kind}:${t.id}`)).toEqual(['section:i1', 'seam:seam_01', 'section:i2']);
    expect(targets[1].label).toBe('A1→B1');
    // The same ids as without a pickup: adding or removing pickup bars never renumbers a seam.
    expect(targets.map((t) => t.id)).toEqual(buildFeedbackTargets(plain, computeBlockSpans(plain)).map((t) => t.id));
    expect(targets[0].startSec).toBe(4); // 2 bars of 4/4 at 120 bpm
  });
});
