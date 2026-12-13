/**
 * Remix-path hardening (brain-0.18.0 review, 2026-09-04). Pins:
 *  - enforceLocks carries the parent's mix trims (gains) and the fades of
 *    shape-stable sections into a redesign that returned none — with or
 *    without locked sections — and locked sections still restore exactly;
 *  - unchangedSections names the BAD sections a redesign returned identical;
 *  - set_layer ON for an alternative switches its rivals OFF in the same
 *    sections (so the exclusivity pass cannot silence the requested member);
 *  - a crash_wash / additive treatment on the outgoing final bar does NOT
 *    suppress the automatic seam fill (only drum tricks / sweeps / gaps do);
 *  - the layer-treatment cap skips, never breaks (later entries still parsed).
 */
import { describe, expect, it } from 'vitest';

import type { BundleManifest } from '../manifest';
import {
  applyMatrixOps,
  enforceLocks,
  lowerMatrix,
  unchangedSections,
  type ArrangementMatrix,
  type MatrixTreatment,
} from '../matrix';

const stem = (name: string, role: string, extra: Record<string, unknown> = {}) => ({
  content_hash: `${'0'.repeat(54)}${name.padEnd(10, 'x').slice(0, 10)}`,
  track_id: `t_${name}`,
  name,
  role,
  family: null,
  volume: 0.8,
  pan: 0,
  lufs_i: -14,
  ...extra,
});

/** Two scenes; scene A carries two ALTERNATIVE basses (L02/L03). */
function manifest(): BundleManifest {
  return {
    manifest_version: 'bundle/0',
    project: { title: 'H', bpm: 126, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_a', name: 'a', position: 0, bars: 8, time_signature: '4/4',
        key: 'C minor', genre: 'techno',
        stems: [
          stem('kick', 'kick'),
          stem('bass1', 'bass', { alt_group_id: 'grp_bass', alt_group_order: 0 }),
          stem('bass2', 'bass', { alt_group_id: 'grp_bass', alt_group_order: 1 }),
          stem('pads', 'pads'),
        ],
      },
      {
        scene_id: 'sc_b', name: 'b', position: 1, bars: 8, time_signature: '4/4',
        key: 'C minor', genre: 'techno',
        stems: [stem('kick2', 'kick'), stem('keys', 'keys')],
      },
    ],
    performance_stack: [
      { position: 0, scene_id: 'sc_a', repeat_count: 1 },
      { position: 1, scene_id: 'sc_b', repeat_count: 1 },
    ],
  };
}

const base = (treatments?: MatrixTreatment[]): ArrangementMatrix => ({
  sections: [
    { label: 'groove', scene: 'S1', bars: 8 },
    { label: 'drop', scene: 'S2', bars: 8 },
  ],
  grid: {
    L01: '1111111100000000',
    L02: '1111111100000000',
    L03: '0000000000000000',
    L04: '0000111100000000',
    L05: '0000000011111111',
    L06: '0000000011111111',
  },
  ...(treatments ? { treatments } : {}),
});

describe('enforceLocks carries mix state a redesign cannot see', () => {
  it('carries gains and shape-stable fades with NO locked sections', () => {
    const baseline = base();
    baseline.gains = { L04: -3 };
    baseline.fades = [
      { layer: 'L04', section: 1, fade: 'in', beats: 8 },
      { layer: 'L06', section: 2, fade: 'in', beats: 4 },
    ];
    const response = base(); // LLM output: sections + grid only
    response.grid.L04 = '1111111100000000'; // redesigned the groove a bit
    response.sections[1] = { label: 'peak', scene: 'S2', bars: 16 }; // resized the drop
    response.grid = Object.fromEntries(
      Object.entries(response.grid).map(([k, v]) => [k, v.padEnd(24, k === 'L05' || k === 'L06' ? '1' : '0')])
    );
    const result = enforceLocks(baseline, response, []);
    expect(result.rejected).toBe(false);
    expect(result.matrix.gains).toEqual({ L04: -3 });
    // Section 1 kept its shape → its fade carries; section 2 changed shape → dropped.
    expect(result.matrix.fades).toEqual([{ layer: 'L04', section: 1, fade: 'in', beats: 8 }]);
    expect(result.notes.join(' ')).toContain('mix trims carried');
    expect(result.notes.join(' ')).toContain('fades carried');
  });

  it('prefers the response’s own gains/fades when it has them', () => {
    const baseline = base();
    baseline.gains = { L04: -3 };
    baseline.fades = [{ layer: 'L04', section: 1, fade: 'in', beats: 8 }];
    const response = base();
    response.gains = { L01: 2 };
    response.fades = [{ layer: 'L02', section: 1, fade: 'out', beats: 2 }];
    const result = enforceLocks(baseline, response, []);
    expect(result.matrix.gains).toEqual({ L01: 2 });
    expect(result.matrix.fades).toEqual([{ layer: 'L02', section: 1, fade: 'out', beats: 2 }]);
  });

  it('still restores a locked section exactly on top of the carry', () => {
    const baseline = base([{ layer: 'L01', section: 1, bar: 8, type: 'fill_roll8' }]);
    baseline.gains = { L04: -3 };
    baseline.fades = [{ layer: 'L04', section: 1, fade: 'in', beats: 8 }];
    const response = base();
    response.grid.L01 = '0000000000000000';
    const result = enforceLocks(baseline, response, [1]);
    expect(result.rejected).toBe(false);
    expect(result.matrix.grid.L01).toBe('1111111100000000');
    expect(result.matrix.gains).toEqual({ L04: -3 });
    expect(result.matrix.fades).toEqual([{ layer: 'L04', section: 1, fade: 'in', beats: 8 }]);
    expect(result.matrix.treatments).toEqual([{ layer: 'L01', section: 1, bar: 8, type: 'fill_roll8', params: {} }]);
  });
});

describe('unchangedSections', () => {
  it('names BAD sections that came back identical and ignores the ones that changed', () => {
    const baseline = base([{ layer: 'L05', section: 2, bar: 8, type: 'fill_roll16' }]);
    const response = base([{ layer: 'L05', section: 2, bar: 8, type: 'fill_roll16' }]);
    expect(unchangedSections(baseline, response, [1, 2])).toEqual([1, 2]);
    response.grid.L04 = '1111111100000000'; // groove changed
    expect(unchangedSections(baseline, response, [1, 2])).toEqual([2]);
    response.treatments = []; // drop lost its fill → changed too
    expect(unchangedSections(baseline, response, [1, 2])).toEqual([]);
  });

  it('treats a reshaped or missing section as changed', () => {
    const baseline = base();
    const response = base();
    response.sections[1].bars = 16;
    response.grid = Object.fromEntries(Object.entries(response.grid).map(([k, v]) => [k, v.padEnd(24, '0')]));
    expect(unchangedSections(baseline, response, [2, 3])).toEqual([]);
  });
});

describe('set_layer ON for an alternative', () => {
  it('switches the rival member off in the same sections, with a note', () => {
    const { matrix, notes, applied } = applyMatrixOps(manifest(), base(), [
      { op: 'set_layer', layer: 'bass2', sections: [1], state: 'on' },
    ]);
    expect(applied).toBe(1);
    expect(matrix.grid.L03.slice(0, 8)).toBe('11111111');
    expect(matrix.grid.L02.slice(0, 8)).toBe('00000000');
    expect(notes.join(' ')).toContain('L02 switched off in section 1 — it is an alternative to L03');
    // Lowering then keeps bass2 (no exclusivity repair can silence it).
    const lowered = lowerMatrix(manifest(), 'ab'.repeat(32), 1, matrix);
    expect(lowered.repairs.some((r) => r.startsWith('alt-group exclusivity'))).toBe(false);
    const groove = (lowered.contract.blocks as any[])[0];
    expect(groove.lanes.map((l: any) => l.stem_ref)).toContain('s_sc_a_2');
    expect(groove.lanes.map((l: any) => l.stem_ref)).not.toContain('s_sc_a_1');
  });

  it('leaves ungrouped layers and OFF ops alone', () => {
    const { matrix, notes } = applyMatrixOps(manifest(), base(), [
      { op: 'set_layer', layer: 'pad1', sections: [1], state: 'on' },
      { op: 'set_layer', layer: 'bass1', sections: [1], state: 'off' },
    ]);
    expect(matrix.grid.L04.slice(0, 8)).toBe('11111111');
    expect(matrix.grid.L02.slice(0, 8)).toBe('00000000');
    expect(matrix.grid.L03.slice(0, 8)).toBe('00000000');
    expect(notes.some((n) => n.includes('alternative'))).toBe(false);
  });
});

describe('seam fill suppression', () => {
  const outgoingTreatments = (m: ArrangementMatrix) => {
    const lowered = lowerMatrix(manifest(), 'ab'.repeat(32), 5, m);
    const groove = (lowered.contract.blocks as any[])[0];
    return (groove.treatments ?? []).map((t: any) => `${t.type}@${t.bar}`);
  };

  it('yields to an authored drum trick on the final bar (unchanged behavior)', () => {
    const out = outgoingTreatments(base([{ layer: 'kick1', section: 1, bar: 8, type: 'stutter' }]));
    expect(out).toContain('stutter@8');
    expect(out).not.toContain('fill_roll16@8');
  });

  it('does NOT yield to an additive wash on the final bar', () => {
    const out = outgoingTreatments(base([{ layer: 'kick1', section: 1, bar: 8, type: 'crash_wash' }]));
    expect(out).toContain('crash_wash@8');
    expect(out).toContain('fill_roll16@8');
    expect(out).toContain('fill_roll8@7');
  });
});

describe('treatment cap', () => {
  it('drops the overflow but keeps parsing (one cap note, later entries still considered)', () => {
    const many: MatrixTreatment[] = [];
    for (let bar = 1; bar <= 8; bar++) {
      for (const layer of ['kick1', 'bass1', 'pad1', 'kick2']) {
        many.push({ layer, section: layer === 'kick2' ? 2 : 1, bar, type: 'stutter' });
      }
    }
    // 32 entries on audible cells (pads only audible bars 5-8 → 4 of its 8 are dropped as silent)
    const lowered = lowerMatrix(manifest(), 'ab'.repeat(32), 5, base(many));
    const capNotes = lowered.repairs.filter((r) => r.includes('treatment cap'));
    expect(capNotes).toHaveLength(1);
    const authored = (lowered.contract.plan as any).matrix.treatments as unknown[];
    expect(authored.length).toBe(24);
  });
});
