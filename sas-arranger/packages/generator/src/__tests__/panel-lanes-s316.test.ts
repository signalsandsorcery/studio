/**
 * Lanes of one panel are one unit (brain-0.24.0, S-316, rule B of Steve's D-125): what a multi-lane panel made for one
 * part plays together, and alternates with the other tracks of that role as one.
 */
import { describe, expect, it } from 'vitest';

import { implicitAlternatives, implicitAlternativesOnContract } from '../alternatives';
import { buildContract } from '../generate';
import type { BundleManifest } from '../manifest';
import { lowerMatrix } from '../matrix';
import { remixContract } from '../remix';

const SHA = 'ab'.repeat(32);
const stem = (name: string, role: string, extra: Record<string, unknown> = {}) => ({
  content_hash: `${'0'.repeat(54)}${name.padEnd(10, 'x').slice(0, 10)}`,
  track_id: `t_${name}`, name, role, family: null, volume: 0.8, pan: 0, lufs_i: -14, ...extra,
});

/** A kit, a bass, an arpeggiator panel's two lanes and (when asked for) another arp track beside them. */
function manifest({ rival = true, panel = 'p_arp' as string | null, extra = {} as Record<string, unknown> } = {}): BundleManifest {
  const lane = panel ? { panel_id: panel } : {};
  return {
    manifest_version: 'bundle/0',
    project: { title: 'P', bpm: 100, canonical_sample_rate: 48000 },
    files: [],
    scenes: [{
      scene_id: 'sc_a', name: 'A', position: 0, bars: 8, time_signature: '4/4', key: 'A minor', genre: 'pop',
      stems: [
        stem('kick', 'kick'), stem('bass', 'bass'),
        stem('arplow', 'arp', { ...lane, ...extra }),
        ...(rival ? [stem('arpsolo', 'arp')] : []),
        stem('arphigh', 'arp', lane),
      ],
    }],
    performance_stack: [{ position: 0, scene_id: 'sc_a', repeat_count: 4 }],
  };
}

const ARPS = ['arplow', 'arpsolo', 'arphigh'];
const tags = (m: BundleManifest) => m.scenes[0].stems.filter((s) => ARPS.includes(s.name!)).map((s) => [s.name, s.alt_group_id ?? null, s.alt_group_order ?? null]);

/** The arps that sound in each bar of every section, as "arphigh+arplow". */
function arpsByBar(contract: any): string[] {
  const out: string[] = [];
  for (const block of contract.blocks.filter((b: any) => b.kind === 'section')) {
    const lanes = block.lanes.filter((l: any) => ARPS.includes(contract.stem_refs[l.stem_ref]?.source_name));
    for (let bar = 1; bar <= block.length_bars; bar++) {
      const on = lanes.filter((l: any) => l.enter_bar <= bar && (l.exit_bar ?? block.length_bars + 1) > bar);
      if (on.length) out.push(on.map((l: any) => contract.stem_refs[l.stem_ref].source_name).sort().join('+'));
    }
  }
  return out;
}
const allOn = (layers: number) => ({
  sections: ['verse', 'chorus', 'verse', 'chorus'].map((label) => ({ label, scene: 'S1', bars: 8 })),
  grid: Object.fromEntries(Array.from({ length: layers }, (_, i) => [`L0${i + 1}`, '1'.repeat(32)])),
});

describe('lanes of one panel', () => {
  it('share one unit, and another track of that role is its own', () => {
    const group = 'auto:sc_a:arp';
    expect(tags(implicitAlternatives(manifest()))).toEqual([['arplow', group, 0], ['arpsolo', group, 1], ['arphigh', group, 0]]);
  });

  it('are no group when nothing competes with them: all of them play', () => {
    expect(tags(implicitAlternatives(manifest({ rival: false })))).toEqual([['arplow', null, null], ['arphigh', null, null]]);
    const lowered = lowerMatrix(implicitAlternatives(manifest({ rival: false })), SHA, 7, allOn(4)).contract;
    expect(new Set(arpsByBar(lowered))).toEqual(new Set(['arphigh+arplow']));
  });

  it('two panels of one role are two units', () => {
    const m = manifest();
    m.scenes[0].stems[3].panel_id = 'p_other';
    expect(tags(implicitAlternatives(m)).map(([, , order]) => order)).toEqual([0, 1, 0]);
  });

  it('a lane the user tagged as an alternative keeps that tag', () => {
    const tagged = implicitAlternatives(manifest({ extra: { alt_group_id: 'mine', alt_group_order: 3 } }));
    expect(tags(tagged)[0]).toEqual(['arplow', 'mine', 3]);
  });

  it.each([null, ''])('without a panel (%s) every track is its own unit, as before', (panel) => {
    const m = manifest({ panel: null });
    if (panel !== null) for (const s of m.scenes[0].stems) s.panel_id = panel;
    expect(tags(implicitAlternatives(m)).map(([, , order]) => order)).toEqual([0, 1, 2]);
  });
});

describe('what plays', () => {
  const UNITS = new Set(['arphigh+arplow', 'arpsolo']);

  it('a section asked to play everything plays one unit whole, and both units get their turn', () => {
    const heard = new Set<string>();
    for (let seed = 1; seed <= 10; seed++) for (const bar of arpsByBar(lowerMatrix(implicitAlternatives(manifest()), SHA, seed, allOn(5)).contract)) heard.add(bar);
    expect(heard).toEqual(UNITS);
  });

  it('a draft made without the language model never mixes the units', () => {
    const heard = new Set<string>();
    for (let seed = 1; seed <= 40; seed++) for (const bar of arpsByBar(buildContract(implicitAlternatives(manifest()), SHA, seed))) heard.add(bar);
    expect(heard.has('arphigh+arplow')).toBe(true);
    expect([...heard].filter((bar) => bar.includes('arpsolo') && bar !== 'arpsolo')).toEqual([]);
  });
});

describe('a draft remembers the panel', () => {
  it.each([
    ['the language model', () => lowerMatrix(implicitAlternatives(manifest({ rival: false })), SHA, 7, allOn(4)).contract],
    ['the seed', () => buildContract(implicitAlternatives(manifest({ rival: false })), SHA, 7)],
  ])('so a remix of one made by %s does not pull its lanes apart', (_label, make) => {
    const draft = make() as any;
    expect(Object.values(draft.stem_refs).filter((r: any) => r.panel_id === 'p_arp')).toHaveLength(2);
    const parent = implicitAlternativesOnContract(draft) as any;
    expect(Object.values(parent.stem_refs).some((r: any) => r.alt_group_id)).toBe(false);
  });

  it('and a draft whose layers were never grouped gets the same units', () => {
    const parent = implicitAlternativesOnContract(buildContract(manifest(), SHA, 3)) as any;
    const order = (name: string) => (Object.values(parent.stem_refs).find((r: any) => r.source_name === name) as any).alt_group_order;
    expect(order('arplow')).toBe(order('arphigh'));
    expect(order('arpsolo')).not.toBe(order('arplow'));
    const reroll = Object.fromEntries(parent.blocks.filter((b: any) => b.kind === 'section').map((b: any) => [b.block_id, 'reroll']));
    expect(arpsByBar(remixContract(parent, 'p', reroll)).filter((bar) => bar.includes('arpsolo') && bar !== 'arpsolo')).toEqual([]);
  });
});
