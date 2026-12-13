/**
 * Vocals stack (brain-0.22.0, S-313, Steve's D-125): a lead and two harmony
 * vocal lanes from ONE panel — every lane role "vocals", as the vocal-synth
 * plugin tags them — sing TOGETHER in a cloud draft. Before 0.22.0 implicit
 * alternatives grouped them (vocals were a slot family) and exactly one
 * voice played per bar. An explicit alternative tag still rules, and the
 * remix / duel of an older draft drops its implicit vocal groups too.
 */
import { describe, expect, it } from 'vitest';

import { implicitAlternatives, implicitAlternativesOnContract, slotFamilyOf } from '../alternatives';
import { BRAIN_VERSION, buildContract } from '../generate';
import type { BundleManifest } from '../manifest';
import { lowerMatrix } from '../matrix';
import { remixContract } from '../remix';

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

/** One scene: a kit, a bass, and one vocal panel's lanes — a lead and two harmonies, all role "vocals". */
function manifest(vocalExtra: Record<string, Record<string, unknown>> = {}): BundleManifest {
  return {
    manifest_version: 'bundle/0',
    project: { title: 'V', bpm: 100, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_a', name: 'A', position: 0, bars: 8, time_signature: '4/4', key: 'A minor', genre: 'pop',
        stems: [
          stem('kick', 'kick'),
          stem('snare', 'snare'),
          stem('bass', 'bass'),
          stem('voxlead', 'vocals', vocalExtra.voxlead),
          stem('voxharm1', 'vocals', vocalExtra.voxharm1),
          stem('voxharm2', 'vocals', vocalExtra.voxharm2),
        ],
      },
    ],
    performance_stack: [{ position: 0, scene_id: 'sc_a', repeat_count: 4 }],
  };
}

const VOCALS = ['voxlead', 'voxharm1', 'voxharm2'];

/** Per section bar, which vocal lanes sound (by manifest name). */
function vocalsByBar(contract: any): string[][] {
  const refs = contract.stem_refs as Record<string, any>;
  const out: string[][] = [];
  for (const block of contract.blocks.filter((b: any) => b.kind === 'section')) {
    // stem_refs rename stems ("vocal1") and keep the manifest name as source_name.
    const lanes = block.lanes.filter((l: any) => VOCALS.includes(refs[l.stem_ref]?.source_name));
    for (let bar = 1; bar <= block.length_bars; bar++) {
      out.push(lanes.filter((l: any) => l.enter_bar <= bar && (l.exit_bar ?? block.length_bars + 1) > bar).map((l: any) => refs[l.stem_ref].source_name).sort());
    }
  }
  return out;
}
const maxTogether = (contract: any): number => Math.max(0, ...vocalsByBar(contract).map((b) => b.length));

/** A matrix (LLM path) that turns every layer on in a verse and a chorus: L01 kick … L06 voxharm2. */
const allOn = {
  sections: [
    { label: 'verse', scene: 'S1', bars: 8 },
    { label: 'chorus', scene: 'S1', bars: 8 },
  ],
  grid: Object.fromEntries(['L01', 'L02', 'L03', 'L04', 'L05', 'L06'].map((id) => [id, '1'.repeat(16)])),
};

describe('vocals stack (brain-0.22.0)', () => {
  it('"vocals" is no longer a slot family: the three lanes stay ungrouped; other slots still group', () => {
    expect([slotFamilyOf('vocals'), slotFamilyOf('vocal'), slotFamilyOf('bass')]).toEqual([null, null, 'bass']);
    const groups = implicitAlternatives(manifest()).scenes[0].stems.map((s) => [s.name, s.alt_group_id ?? null]);
    expect(groups).toEqual([['kick', null], ['snare', null], ['bass', null], ['voxlead', null], ['voxharm1', null], ['voxharm2', null]]);
    // Since brain-0.22.0 (S-313).
    expect(Number(BRAIN_VERSION.split('.')[1])).toBeGreaterThanOrEqual(22);
  });

  it('the matrix (LLM) path keeps what the arrangement asked for: all three, in the verse and the chorus, with no exclusivity repair', () => {
    const lowered = lowerMatrix(implicitAlternatives(manifest()), 'ab'.repeat(32), 7, allOn).contract as any;
    expect(maxTogether(lowered)).toBe(3);
    expect((lowered.plan?.repairs ?? []).filter((r: string) => r.startsWith('alt-group exclusivity:'))).toEqual([]);
  });

  it('procedural drafts (40 seeds): vocals play, and a lead and a harmony do sound together', () => {
    let together = 0;
    let withVocals = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const bars = vocalsByBar(buildContract(implicitAlternatives(manifest()), 'ab'.repeat(32), seed));
      if (bars.some((b) => b.length > 0)) withVocals++;
      if (bars.some((b) => b.length >= 2)) together++;
    }
    expect(withVocals).toBeGreaterThan(0);
    expect(together).toBeGreaterThan(0);
  });

  it('implicit alternatives off (`implicit_alts:false`) is unchanged: all three together', () => {
    expect(maxTogether(lowerMatrix(manifest(), 'ab'.repeat(32), 7, allOn).contract)).toBe(3);
  });
});

describe('the explicit alternative tag still rules', () => {
  it('two vocal takes the user tagged as alternatives alternate (one per bar); the untagged harmony sings with either', () => {
    const tagged = manifest({ voxlead: { alt_group_id: 'grp_takes', alt_group_order: 0 }, voxharm1: { alt_group_id: 'grp_takes', alt_group_order: 1 } });
    const lowered = lowerMatrix(implicitAlternatives(tagged), 'ab'.repeat(32), 7, allOn).contract as any;
    const bars = vocalsByBar(lowered);
    expect(bars.every((b) => b.filter((n) => n === 'voxlead' || n === 'voxharm1').length === 1)).toBe(true);
    expect(bars.every((b) => b.includes('voxharm2'))).toBe(true);
    expect((lowered.plan?.repairs ?? []).filter((r: string) => r.startsWith('alt-group exclusivity:'))).toHaveLength(2);
  });
});

describe('an older draft (made before 0.22.0): its implicit vocal groups go on remix / duel', () => {
  /** A draft as brain-0.21.0 wrote it: its vocal stem_refs carry `auto:sc_a:vocals`. */
  const olderDraft = (): any =>
    buildContract(
      manifest({
        voxlead: { alt_group_id: 'auto:sc_a:vocals', alt_group_order: 0 },
        voxharm1: { alt_group_id: 'auto:sc_a:vocals', alt_group_order: 1 },
        voxharm2: { alt_group_id: 'auto:sc_a:vocals', alt_group_order: 2 },
      }),
      'ab'.repeat(32),
      3
    );

  it("implicitAlternativesOnContract drops a retired family's implicit groups; explicit tags and live implicit families stay", () => {
    const parent = olderDraft();
    const refs0 = parent.stem_refs as Record<string, any>;
    expect(Object.values(refs0).filter((r) => r.alt_group_id === 'auto:sc_a:vocals')).toHaveLength(3);
    // Give it an explicit vocal group and an implicit bass group too.
    const bassRef = Object.keys(refs0).find((k) => refs0[k].source_name === 'bass')!;
    refs0[bassRef] = { ...refs0[bassRef], alt_group_id: 'auto:sc_a:bass', alt_group_order: 0 };
    const leadRef = Object.keys(refs0).find((k) => refs0[k].source_name === 'voxlead')!;
    refs0[leadRef] = { ...refs0[leadRef], alt_group_id: 'grp_takes', alt_group_order: 0 };

    const grouped = implicitAlternativesOnContract(parent) as any;
    const refs = grouped.stem_refs as Record<string, any>;
    const byName = (name: string) => Object.values(refs).find((r: any) => r.source_name === name) as any;
    expect([byName('voxharm1').alt_group_id, byName('voxharm1').alt_group_order]).toEqual([undefined, undefined]);
    expect(byName('voxharm2').alt_group_id).toBeUndefined();
    expect(byName('voxlead').alt_group_id).toBe('grp_takes'); // explicit: untouched
    expect(byName('bass').alt_group_id).toBe('auto:sc_a:bass'); // a family that still groups: untouched
    expect(JSON.stringify(grouped.blocks)).toBe(JSON.stringify(parent.blocks)); // blocks untouched
  });

  it('a rerolled section of the older draft can stack its vocals', () => {
    let stacked = false;
    for (let seed = 1; seed <= 30 && !stacked; seed++) {
      const parent = implicitAlternativesOnContract(
        buildContract(
          manifest({
            voxlead: { alt_group_id: 'auto:sc_a:vocals', alt_group_order: 0 },
            voxharm1: { alt_group_id: 'auto:sc_a:vocals', alt_group_order: 1 },
            voxharm2: { alt_group_id: 'auto:sc_a:vocals', alt_group_order: 2 },
          }),
          'ab'.repeat(32),
          seed
        )
      ) as any;
      const dispositions = Object.fromEntries(parent.blocks.filter((b: any) => b.kind === 'section').map((b: any) => [b.block_id, 'reroll']));
      stacked = maxTogether(remixContract(parent, 'p', dispositions)) >= 2;
    }
    expect(stacked).toBe(true);
  });
});
