/**
 * Duel priors (brain-0.16.0, P3): the per-project Bradley–Terry blob bends
 * the seeded draws toward what Steve keeps picking — and ONLY when present.
 *
 * Pins: byte-identical output without priors (the determinism contract the
 * byte-identity suites rely on); priors_hash stamped only when present;
 * entry modes drawn toward the winning mode for that form role; a
 * conditioned after:<prev> prior outranks the unconditioned one; a
 * favourite alt unit stops being rotated away from; remix with priors still
 * changes only the target block.
 */
import { describe, expect, it } from 'vitest';

import type { BundleManifest } from '../manifest';
import { buildContract } from '../generate';
import { remixContract } from '../remix';
import { lowerMatrix } from '../matrix';
import { makeRng } from '../rng';
import { cellFor, weightFor, type Priors } from '../priors';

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

function manifest(): BundleManifest {
  return {
    manifest_version: 'bundle/0',
    project: { title: 'P', bpm: 120, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_a', name: 'A', position: 0, bars: 4, time_signature: '4/4',
        key: 'C minor', genre: 'techno',
        stems: [
          stem('kick', 'kicks'), stem('snare', 'snares'), stem('bass', 'bass'),
          stem('pads', 'pads'), stem('keys', 'keys'),
          stem('leadA', 'lead', { alt_group_id: 'grp_lead', alt_group_order: 0 }),
          stem('leadB', 'lead', { alt_group_id: 'grp_lead', alt_group_order: 1 }),
        ],
      },
    ],
    performance_stack: [{ position: 0, scene_id: 'sc_a', repeat_count: 4 }],
  };
}

const priorsFor = (families: Partial<Priors>): Priors => ({ v: 1, hash: 'h1', n_events: 9, ...families });
const sections = (c: any) => c.blocks.filter((b: any) => b.kind === 'section');

describe('priors plumbing', () => {
  it('leaves generate and remix byte-identical when priors are absent', () => {
    const a = buildContract(manifest(), 'ab'.repeat(32), 11);
    const b = buildContract(manifest(), 'ab'.repeat(32), 11, { priors: null });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const target = sections(a)[0];
    const r1 = remixContract(a, 'p', { [target.block_id]: 'reroll' });
    const r2 = remixContract(a, 'p', { [target.block_id]: 'reroll' }, { priors: null });
    expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
    expect((a as any).generator.priors_hash).toBeUndefined();
  });

  it('stamps generator.priors_hash only when priors are present', () => {
    const p = priorsFor({ entry: { verse: { half_entry: { s: 1, n: 3 } } } });
    const c = buildContract(manifest(), 'ab'.repeat(32), 11, { priors: p }) as any;
    expect(c.generator.priors_hash).toBe('h1');
    const child = remixContract(c, 'p', { [sections(c)[0].block_id]: 'reroll' }, { priors: p }) as any;
    expect(child.generator.priors_hash).toBe('h1');
  });

  it('weightFor: conditioned after:<prev> outranks unconditioned; unknown = 1', () => {
    const p = priorsFor({
      entry: {
        drop: { all_in: { s: 2, n: 4 } },
        'drop|after:build': { all_in: { s: -2, n: 4 } },
      },
    });
    expect(cellFor(p, 'entry', 'drop', null, 'all_in')?.s).toBe(2);
    expect(cellFor(p, 'entry', 'drop', 'build', 'all_in')?.s).toBe(-2);
    expect(weightFor(p, 'entry', 'drop', 'build', 'all_in')).toBeCloseTo(Math.exp(-2));
    expect(weightFor(p, 'entry', 'drop', null, 'ladder')).toBe(1);
    expect(weightFor(p, 'entry', 'drop', null, 'all_in', 5)).toBe(1); // below minN
  });

  it('weightedPick with uniform weights lands exactly where pick lands', () => {
    const rng = makeRng(42);
    const opts = ['a', 'b', 'c', 'd'];
    for (let i = 0; i < 50; i++) {
      expect(rng.weightedPick(opts, 'b', () => 1, 'x', i)).toBe(rng.pick(opts, 'b', 'x', i));
    }
  });
});

describe('priors bend the draws', () => {
  it('draws the entry mode toward the winning mode for that form role', () => {
    // A strong opinion: half_entry wins, everything else loses, for EVERY role.
    const entry: Priors['entry'] = {};
    for (const role of ['intro', 'build', 'verse', 'chorus', 'drop', 'breakdown', 'theme', 'swell', 'outro']) {
      entry[role] = { half_entry: { s: 3, n: 6 }, all_in: { s: -3, n: 6 }, ladder: { s: -3, n: 6 }, thin: { s: -3, n: 6 } };
    }
    const p = priorsFor({ entry });
    let withPriors = 0, without = 0, total = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const a = buildContract(manifest(), 'ab'.repeat(32), seed) as any;
      const b = buildContract(manifest(), 'ab'.repeat(32), seed, { priors: p }) as any;
      for (const s of sections(b)) { total++; if (s.variation === 'half_entry') withPriors++; }
      for (const s of sections(a)) if (s.variation === 'half_entry') without++;
    }
    expect(withPriors / total).toBeGreaterThan(0.8);
    expect(withPriors).toBeGreaterThan(without);
  });

  it('a favourite alt unit (s ≥ 1, n ≥ 3) is no longer rotated away from', () => {
    const p = priorsFor({ unit: { 'sc_a/grp_lead': { '1': { s: 2, n: 4 }, '0': { s: -2, n: 4 } } } });
    const c = buildContract(manifest(), 'ab'.repeat(32), 5, { priors: p }) as any;
    const leadB = Object.entries(c.stem_refs).find(([, r]: any) => r.alt_group_order === 1)![0];
    const leadA = Object.entries(c.stem_refs).find(([, r]: any) => r.alt_group_order === 0)![0];
    const owners = sections(c)
      .map((s: any) => (s.lanes as any[]).map((l) => l.stem_ref))
      .filter((refs: string[]) => refs.includes(leadA) || refs.includes(leadB))
      .map((refs: string[]) => (refs.includes(leadB) ? 'B' : 'A'));
    expect(owners.length).toBeGreaterThan(1);
    expect(owners.every((o: string) => o === 'B')).toBe(true);
    // Without priors the units still alternate (the pre-existing contract).
    const plain = buildContract(manifest(), 'ab'.repeat(32), 5) as any;
    const plainOwners = sections(plain)
      .map((s: any) => (s.lanes as any[]).map((l) => l.stem_ref))
      .filter((refs: string[]) => refs.includes(leadA) || refs.includes(leadB))
      .map((refs: string[]) => (refs.includes(leadB) ? 'B' : 'A'));
    expect(new Set(plainOwners).size).toBeGreaterThan(1);
  });

  it('remix with priors changes only the target block', () => {
    const p = priorsFor({ entry: { verse: { half_entry: { s: 3, n: 6 } }, chorus: { ladder: { s: 3, n: 6 } } } });
    const parent = buildContract(manifest(), 'ab'.repeat(32), 3) as any;
    const target = sections(parent)[1];
    const child = remixContract(parent, 'p', { [target.block_id]: 'reroll' }, { priors: p }) as any;
    for (const block of child.blocks) {
      if (block.block_id === target.block_id) continue;
      const original = parent.blocks.find((b: any) => b.block_id === block.block_id);
      expect(JSON.stringify(block)).toBe(JSON.stringify(original));
    }
  });
});

describe('priors on the LLM-matrix path', () => {
  const grid = (n: number): Record<string, string> => ({
    L01: '1'.repeat(n), L02: '1'.repeat(n), L03: '1'.repeat(n), L04: '1'.repeat(n),
    L05: '1'.repeat(n), L06: '1'.repeat(n), L07: '1'.repeat(n),
  });
  const matrix = {
    sections: [
      { label: 'intro', scene: 'S1', bars: 4 }, { label: 'verse', scene: 'S1', bars: 4 },
      { label: 'drop', scene: 'S1', bars: 4 }, { label: 'outro', scene: 'S1', bars: 4 },
    ],
    grid: grid(16),
  };
  it('is byte-identical without priors and stamps the hash with them', () => {
    const a = lowerMatrix(manifest(), 'ab'.repeat(32), 9, matrix).contract as any;
    const b = lowerMatrix(manifest(), 'ab'.repeat(32), 9, matrix, undefined, { priors: null }).contract as any;
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const p = priorsFor({ unit: { 'sc_a/grp_lead': { '1': { s: 2, n: 4 } } } });
    const c = lowerMatrix(manifest(), 'ab'.repeat(32), 9, matrix, undefined, { priors: p }).contract as any;
    expect(c.generator.priors_hash).toBe('h1');
  });
  it('a favourite unit owns every tile instead of alternating', () => {
    const p = priorsFor({ unit: { 'sc_a/grp_lead': { '1': { s: 2, n: 4 }, '0': { s: -2, n: 4 } } } });
    const c = lowerMatrix(manifest(), 'ab'.repeat(32), 9, matrix, undefined, { priors: p }).contract as any;
    const leadB = Object.entries(c.stem_refs).find(([, r]: any) => r.alt_group_order === 1)![0];
    const owners = sections(c).map((s: any) => (s.lanes as any[]).some((l) => l.stem_ref === leadB));
    expect(owners.every(Boolean)).toBe(true);
    const plain = lowerMatrix(manifest(), 'ab'.repeat(32), 9, matrix).contract as any;
    const plainOwners = plain.blocks.filter((b: any) => b.kind === 'section')
      .map((s: any) => (s.lanes as any[]).some((l) => l.stem_ref === leadB));
    expect(new Set(plainOwners).size).toBe(2);
  });
});
