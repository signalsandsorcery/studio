import { describe, expect, it } from 'vitest';

import type { BundleManifest } from '../manifest';
import { buildContract } from '../generate';
import { remixContract } from '../remix';
import { keyRelationship, parseKey } from '../theory';
import { makeRng } from '../rng';
import { profileScene } from '../profile';

function manifest(): BundleManifest {
  const stem = (name: string, role: string, family: 'neutral' | 'harmonic', lufs: number) => ({
    content_hash: `${'0'.repeat(54)}${name.padEnd(10, 'x').slice(0, 10)}`,
    track_id: `t_${name}`,
    name,
    role,
    family,
    volume: 0.8,
    pan: 0,
    lufs_i: lufs,
  });
  return {
    manifest_version: 'bundle/0',
    project: { title: 'T', bpm: 120, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_full',
        name: 'Full',
        position: 0,
        bars: 8,
        time_signature: '4/4',
        key: 'A minor',
        genre: 'melodic techno',
        stems: [
          stem('kick', 'kicks', 'neutral', -12),
          stem('snare', 'snares', 'neutral', -15),
          stem('hats', 'hats', 'neutral', -19),
          stem('bass', 'bass', 'harmonic', -13),
          stem('pads', 'pads', 'harmonic', -20),
          stem('lead', 'lead', 'harmonic', -16),
        ],
      },
      {
        scene_id: 'sc_sparse',
        name: 'Sparse',
        position: 1,
        bars: 8,
        time_signature: '4/4',
        key: 'C major',
        genre: 'melodic techno',
        stems: [stem('pad2', 'pads', 'harmonic', -21), stem('keys', 'keys', 'harmonic', -18)],
      },
    ],
    performance_stack: [
      { position: 0, scene_id: 'sc_full', repeat_count: 1 },
      { position: 1, scene_id: 'sc_sparse', repeat_count: 1 },
    ],
  };
}

describe('rng', () => {
  it('is deterministic and honors pick-exclude', () => {
    const a = makeRng(7);
    const b = makeRng(7);
    expect(a.float('x', 1)).toBe(b.float('x', 1));
    expect(a.float('x', 1)).not.toBe(a.float('x', 2));
    for (let i = 0; i < 20; i++) {
      expect(a.pick(['p', 'q', 'r'], 'q', 'path', i)).not.toBe('q');
    }
  });
});

describe('theory', () => {
  it('parses tolerant key spellings', () => {
    expect(parseKey('A minor')).toEqual({ pitchClass: 9, mode: 'minor' });
    expect(parseKey('F# min')).toEqual({ pitchClass: 6, mode: 'minor' });
    expect(parseKey('Cmaj')).toEqual({ pitchClass: 0, mode: 'major' });
    expect(parseKey('Bb')).toEqual({ pitchClass: 10, mode: 'major' });
    expect(parseKey('garbage!!')).toBeNull();
  });

  it('classifies key relationships on the circle of fifths', () => {
    expect(keyRelationship('C major', 'C major')).toBe('same');
    expect(keyRelationship('A minor', 'C major')).toBe('relative');
    expect(keyRelationship('C major', 'G major')).toBe('near');
    expect(keyRelationship('C major', 'F# major')).toBe('distant');
    expect(keyRelationship('C major', null)).toBe('unknown');
  });
});

describe('profiling', () => {
  it('ranks a full-kit scene hotter than a sparse pad scene', () => {
    const m = manifest();
    const full = profileScene(m.scenes[0]);
    const sparse = profileScene(m.scenes[1]);
    expect(full.energy).toBeGreaterThan(sparse.energy);
    expect(full.hasKick).toBe(true);
    expect(sparse.hasKick).toBe(false);
  });
});

describe('buildContract', () => {
  const contract = buildContract(manifest(), 'ab'.repeat(32), 7) as any;

  it('is deterministic', () => {
    const again = buildContract(manifest(), 'ab'.repeat(32), 7);
    expect(JSON.stringify(again)).toBe(JSON.stringify(contract));
  });

  it('produces a form with sections, blends between differing scenes, and provenance', () => {
    expect(contract.generator.name).toBe('sas-arranger-brain');
    expect(contract.plan.template_id).toBeDefined();
    const kinds = contract.blocks.map((b: any) => b.kind);
    expect(kinds).toContain('section');
    expect(kinds).toContain('blend');
    // Block ids are sequential in timeline order.
    contract.blocks.forEach((b: any, i: number) => {
      expect(b.block_id).toBe(`blk_${String(i + 1).padStart(2, '0')}`);
    });
  });

  it('drop/peak sections use the hottest scene with the full roster', () => {
    const drops = contract.blocks.filter(
      (b: any) => b.kind === 'section' && (b.form_role === 'drop' || b.form_role === 'chorus' || b.form_role === 'swell')
    );
    expect(drops.length).toBeGreaterThan(0);
    for (const drop of drops) {
      expect(drop.scene_id).toBe('sc_full');
      expect(drop.variation).toBe('all_in');
      expect(drop.lanes).toHaveLength(6);
      expect(drop.lanes.every((l: any) => l.enter_bar === 1)).toBe(true);
    }
  });

  it('intro/low sections exclude the groove foundation', () => {
    const intro = contract.blocks.find((b: any) => b.form_role === 'intro');
    expect(intro).toBeDefined();
    const roles = intro.lanes.map((l: any) => contract.stem_refs[l.stem_ref].role);
    expect(roles).not.toContain('kicks');
    expect(roles).not.toContain('bass');
  });

  it('blends carry key relationship and only bar-1 incoming lanes', () => {
    const blend = contract.blocks.find((b: any) => b.kind === 'blend');
    expect(blend).toBeDefined();
    expect(['same', 'relative', 'near', 'distant', 'unknown']).toContain(blend.key_relationship);
    const blendIndex = contract.blocks.indexOf(blend);
    const next = contract.blocks[blendIndex + 1];
    const nextBarOne = new Set(
      next.lanes.filter((l: any) => l.enter_bar === 1).map((l: any) => l.stem_ref)
    );
    for (const lane of blend.lanes.filter((l: any) => l.direction === 'in')) {
      expect(nextBarOne.has(lane.stem_ref)).toBe(true);
    }
  });

  it('auto-mix trims derive from role targets and measured LUFS', () => {
    // kick: target -13, measured -12 → -1 dB trim.
    const kickRef = Object.entries(contract.stem_refs).find(
      ([, r]: any) => r.role === 'kicks'
    )?.[0] as string;
    expect(contract.mix.stem_gain_db[kickRef]).toBe(-1);
  });
});

describe('remixContract', () => {
  const parent = buildContract(manifest(), 'ab'.repeat(32), 7) as any;

  it('copies locked/kept blocks verbatim and rerolls bad ones differently', () => {
    const target = parent.blocks.find((b: any) => b.kind === 'section');
    const child = remixContract(parent, 'parent-1', { [target.block_id]: 'reroll' }) as any;
    const rerolled = child.blocks.find((b: any) => b.block_id === target.block_id);
    expect(rerolled.variation).not.toBe(target.variation);
    for (const block of child.blocks) {
      if (block.block_id === target.block_id) continue;
      const original = parent.blocks.find((b: any) => b.block_id === block.block_id);
      expect(JSON.stringify(block)).toBe(JSON.stringify(original));
    }
    expect(child.remix.epoch).toBe(1);
  });

  it('rerolls audibly at repeats=1 — the flat generator degenerate case', () => {
    // A flat-gen-shaped parent: single 8-bar section over an 8-bar scene,
    // every lane at bar 1, no form_role/variation fields.
    const flatParent = {
      contract_version: 'arrangement/0',
      bundle_hash: 'cd'.repeat(32),
      project_bpm: 94,
      sample_rate: 48000,
      generator: { name: 'sas-arranger-flat', version: 'flat-0.1.0', seed: 7 },
      stem_refs: {
        r_kick: { content_hash: 'h1', scene_id: 'sc', track_id: 't1', role: 'kicks', family: 'neutral', bars: 8 },
        r_bass: { content_hash: 'h2', scene_id: 'sc', track_id: 't2', role: 'bass', family: 'harmonic', bars: 8 },
        r_pads: { content_hash: 'h3', scene_id: 'sc', track_id: 't3', role: 'pads', family: 'harmonic', bars: 8 },
        r_lead: { content_hash: 'h4', scene_id: 'sc', track_id: 't4', role: 'lead', family: 'harmonic', bars: 8 },
      },
      blocks: [
        {
          block_id: 'blk_01', kind: 'section', scene_id: 'sc', length_bars: 8,
          time_signature: '4/4',
          lanes: ['r_kick', 'r_bass', 'r_pads', 'r_lead'].map((ref) => ({
            stem_ref: ref, enter_bar: 1, fade_in_beats: 0,
          })),
        },
      ],
      mix: { stem_gain_db: {}, master: { target_lufs_i: -14, limiter_ceiling_dbfs: -1 } },
    };
    const child = remixContract(flatParent, 'p', { blk_01: 'reroll' }) as any;
    const block = child.blocks[0];
    // The reroll must CHANGE the render: different entries or a thinner roster.
    const parentPlan = JSON.stringify(flatParent.blocks[0].lanes);
    expect(JSON.stringify(block.lanes)).not.toBe(parentPlan);
    const changedEntries = block.lanes.some((l: any) => l.enter_bar !== 1);
    const thinned = block.lanes.length < 4;
    expect(changedEntries || thinned).toBe(true);
  });

  it('is deterministic and epoch-chains successive rerolls', () => {
    const target = parent.blocks.find((b: any) => b.kind === 'section');
    const a = remixContract(parent, 'p', { [target.block_id]: 'reroll' });
    const b = remixContract(parent, 'p', { [target.block_id]: 'reroll' });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const grandchild = remixContract(a, 'c', { [target.block_id]: 'reroll' }) as any;
    expect(grandchild.remix.epoch).toBe(2);
  });
});
