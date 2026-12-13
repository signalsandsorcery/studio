/**
 * brain-0.17.0 — Steve 2026-08-28: "peaking intensity should have an
 * instance of every layer" + "most tracks have the concept of alternatives".
 *
 * Pins:
 *  - implicit alternatives: same-role stems of a SLOT role in one scene
 *    become one group (one unit each); stackable roles, tagged stems, fills
 *    and assets are untouched; deterministic; the contract variant matches;
 *  - peak fill: a peak tile plays one member of EVERY slot from bar 1,
 *    partial members are left as authored, non-peak tiles and the rest of
 *    the grid are byte-identical, and peakFill:false is byte-identical to
 *    today;
 *  - peak lock on the procedural/remix path: a rerolled drop stays all_in
 *    and varies by unit when the scene has alternatives, and still rerolls
 *    audibly (entry mode) when it has none.
 */
import { describe, expect, it } from 'vitest';

import type { BundleManifest } from '../manifest';
import {
  implicitAlternatives,
  implicitAlternativesOnContract,
  isPeakLabel,
  slotFamilyOf,
} from '../alternatives';
import { buildContract } from '../generate';
import { buildMatrixPrompt, lowerMatrix } from '../matrix';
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

/** brostep-shaped: three basses, three arps, two leads, one keys, two pads, kit. */
function manifest(): BundleManifest {
  return {
    manifest_version: 'bundle/0',
    project: { title: 'B', bpm: 150, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_a', name: 'A', position: 0, bars: 8, time_signature: '4/4',
        key: 'F minor', genre: 'dubstep',
        stems: [
          stem('kick', 'kick'), stem('snare', 'snare-standard'), stem('hat', 'hat-closed'),
          stem('bass1', 'bass'), stem('bass2', 'bass'), stem('bass3', 'bass'),
          stem('arp1', 'arp'), stem('arp2', 'arp'), stem('arp3', 'arp'),
          stem('lead1', 'lead'), stem('lead2', 'lead'),
          stem('keys', 'keys'),
          stem('pad1', 'pads'), stem('pad2', 'pads'),
          stem('fillA', 'snare', { layer_kind: 'fill', alt_group_id: 'grp_fill', alt_group_order: 0 }),
          stem('fillB', 'snare', { layer_kind: 'fill', alt_group_id: 'grp_fill', alt_group_order: 1 }),
          stem('riser', 'fx', { asset_kind: 'riser' }),
        ],
      },
    ],
    performance_stack: [{ position: 0, scene_id: 'sc_a', repeat_count: 2 }],
  };
}

const groupsOf = (m: BundleManifest): Record<string, string | null | undefined> =>
  Object.fromEntries(m.scenes[0].stems.map((s) => [s.name, s.alt_group_id]));

describe('implicit alternatives', () => {
  it('groups same-role slot stems per scene, one unit each, and leaves everything else alone', () => {
    const m = implicitAlternatives(manifest());
    const g = groupsOf(m);
    expect(g.bass1).toBe('auto:sc_a:bass');
    expect(g.bass2).toBe('auto:sc_a:bass');
    expect(g.bass3).toBe('auto:sc_a:bass');
    expect(g.arp1).toBe('auto:sc_a:arp');
    expect(g.lead1).toBe('auto:sc_a:lead');
    expect(g.lead2).toBe('auto:sc_a:lead');
    // single member of a slot family: not a group
    expect(g.keys).toBeUndefined();
    // stackable roles never grouped
    expect(g.pad1).toBeUndefined();
    expect(g.kick).toBeUndefined();
    // explicit tags, fills and assets untouched
    expect(g.fillA).toBe('grp_fill');
    expect(g.riser).toBeUndefined();
    const orders = m.scenes[0].stems.filter((s) => s.alt_group_id === 'auto:sc_a:bass').map((s) => s.alt_group_order);
    expect(orders).toEqual([0, 1, 2]);
    // pure: the input is untouched, and the result is deterministic
    expect(groupsOf(manifest()).bass1).toBeUndefined();
    expect(JSON.stringify(implicitAlternatives(manifest()))).toBe(JSON.stringify(m));
  });

  it('applies the same grouping to a contract’s stem_refs (older drafts on remix/duel)', () => {
    const parent = buildContract(manifest(), 'ab'.repeat(32), 3) as any;
    const grouped = implicitAlternativesOnContract(parent);
    const refs = grouped.stem_refs as Record<string, any>;
    const basses = Object.values(refs).filter((r) => r.role === 'bass');
    expect(basses.every((r) => r.alt_group_id === 'auto:sc_a:bass')).toBe(true);
    expect(new Set(basses.map((r) => r.alt_group_order)).size).toBe(3);
    expect(Object.values(refs).find((r) => r.role === 'keys')!.alt_group_id).toBeUndefined();
    expect(Object.values(refs).find((r) => r.layer_kind === 'fill')!.alt_group_id).toBe('grp_fill');
    expect(JSON.stringify(parent.blocks)).toBe(JSON.stringify(grouped.blocks)); // blocks untouched
  });

  it('slot vocabulary + peak labels', () => {
    expect(slotFamilyOf('bass')).toBe('bass');
    expect(slotFamilyOf('snare-standard')).toBeNull();
    expect(slotFamilyOf('pads')).toBeNull();
    expect(isPeakLabel('Drop')).toBe(true);
    expect(isPeakLabel('groove')).toBe(false);
  });

  it('the prompt names the rivals and states the peak rule only when alternatives exist', () => {
    // The fixture's explicit fill group already counts as alternatives; strip it
    // to get a genuinely alternative-free project.
    const bare = manifest();
    bare.scenes[0].stems = bare.scenes[0].stems.filter((s) => !s.alt_group_id);
    const plain = buildMatrixPrompt(bare).prompt;
    expect(plain).not.toContain('Peaks (drop / chorus / swell) play EVERY part');
    const grouped = buildMatrixPrompt(implicitAlternatives(manifest())).prompt;
    expect(grouped).toContain('ALTERNATIVE to');
    expect(grouped).toContain('Peaks (drop / chorus / swell) play EVERY part');
  });
});

describe('peak fill (matrix path)', () => {
  const m = implicitAlternatives(manifest());
  // 17 stems minus the riser (asset) = 16 layers L01..L16; 3 tiles of 8 bars.
  const on = '1'.repeat(8);
  const off = '0'.repeat(8);
  const half = '0000' + '1111';
  const grid: Record<string, string> = {};
  for (let i = 1; i <= 16; i++) grid[`L${String(i).padStart(2, '0')}`] = off + off + off;
  // build: kit + bass1 + pad1 ; drop: kit + bass1 (partial) + arp2 ; outro: kit
  const set = (id: string, tile: number, cells: string): void => {
    const c = grid[id];
    grid[id] = c.slice(0, tile * 8) + cells + c.slice(tile * 8 + 8);
  };
  for (const id of ['L01', 'L02', 'L03']) { set(id, 0, on); set(id, 1, on); set(id, 2, on); }
  set('L04', 0, on); set('L13', 0, on);          // build: bass1, pad1
  set('L04', 1, half); set('L08', 1, on);         // drop: bass1 partial, arp2
  const matrix = {
    sections: [
      { label: 'build', scene: 'S1', bars: 8 },
      { label: 'drop', scene: 'S1', bars: 8 },
      { label: 'outro', scene: 'S1', bars: 8 },
    ],
    grid,
  };

  it('is byte-identical with peakFill off', () => {
    const a = lowerMatrix(m, 'ab'.repeat(32), 9, matrix).contract;
    const b = lowerMatrix(m, 'ab'.repeat(32), 9, matrix, undefined, { peakFill: false }).contract;
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('fills every empty slot of the drop from bar 1, keeps partial members, leaves other tiles alone', () => {
    const before = lowerMatrix(m, 'ab'.repeat(32), 9, matrix).contract as any;
    const after = lowerMatrix(m, 'ab'.repeat(32), 9, matrix, undefined, { peakFill: true }).contract as any;
    const sections = (c: any) => c.blocks.filter((b: any) => b.kind === 'section');
    const [build0, drop0, outro0] = sections(before);
    const [build1, drop1, outro1] = sections(after);
    expect(JSON.stringify(build1.lanes)).toBe(JSON.stringify(build0.lanes));
    expect(JSON.stringify(outro1.lanes)).toBe(JSON.stringify(outro0.lanes));
    const refs = after.stem_refs as Record<string, any>;
    const roleOf = (ref: string) => refs[ref].role;
    const laneRoles = (block: any) => block.lanes.map((l: any) => roleOf(l.stem_ref)).sort();
    // Before: drop had kit + bass + arp only.
    expect(laneRoles(drop0)).toEqual(['arp', 'bass', 'hat-closed', 'kick', 'snare-standard']);
    // After: every slot represented — lead, keys, both pads (stackable → each its own slot), a fill unit.
    const roles = new Set(laneRoles(drop1));
    for (const r of ['lead', 'keys', 'pads', 'arp', 'bass', 'kick', 'snare-standard', 'hat-closed', 'snare']) {
      expect(roles.has(r)).toBe(true);
    }
    // exactly ONE of each alternative group
    const count = (role: string) => drop1.lanes.filter((l: any) => roleOf(l.stem_ref) === role).length;
    expect(count('bass')).toBe(1);
    expect(count('arp')).toBe(1);
    expect(count('lead')).toBe(1);
    expect(count('pads')).toBe(2);
    // filled members enter at bar 1 for the whole tile; the partial bass stays partial
    const lead = drop1.lanes.find((l: any) => roleOf(l.stem_ref) === 'lead');
    expect(lead.enter_bar).toBe(1);
    expect(lead.exit_bar).toBeUndefined();
    const bass = drop1.lanes.find((l: any) => roleOf(l.stem_ref) === 'bass');
    expect(bass.enter_bar).toBe(5);
    expect(after.plan.repairs.some((r: string) => r.startsWith('peak fill:'))).toBe(true);
    // deterministic
    const again = lowerMatrix(m, 'ab'.repeat(32), 9, matrix, undefined, { peakFill: true }).contract;
    expect(JSON.stringify(again)).toBe(JSON.stringify(after));
  });
});

describe('peak lock (procedural / remix path)', () => {
  it('a rerolled drop stays all_in and varies by unit when the scene has alternatives', () => {
    const grouped = implicitAlternatives(manifest());
    let found = false;
    for (let seed = 1; seed <= 30 && !found; seed++) {
      const parent = buildContract(grouped, 'ab'.repeat(32), seed) as any;
      const drop = parent.blocks.find((b: any) => b.kind === 'section' && b.form_role === 'drop');
      if (!drop) continue;
      found = true;
      expect(drop.variation).toBe('all_in');
      const child = remixContract(parent, 'p', { [drop.block_id]: 'reroll' }, { peakAllIn: true }) as any;
      const rerolled = child.blocks.find((b: any) => b.block_id === drop.block_id);
      expect(rerolled.variation).toBe('all_in');
      expect(rerolled.lanes.every((l: any) => l.enter_bar === 1)).toBe(true);
      // the units may re-deal; whatever happened, the roster still holds one bass/arp/lead
      const refs = child.stem_refs as Record<string, any>;
      for (const role of ['bass', 'arp', 'lead']) {
        expect(rerolled.lanes.filter((l: any) => refs[l.stem_ref].role === role)).toHaveLength(1);
      }
    }
    expect(found).toBe(true);
  });

  it('without alternatives a rerolled drop still changes its entry mode (audible reroll)', () => {
    const plain = manifest();
    plain.scenes[0].stems = plain.scenes[0].stems.filter((s) => !s.alt_group_id && !s.asset_kind).slice(0, 6);
    let found = false;
    for (let seed = 1; seed <= 30 && !found; seed++) {
      const parent = buildContract(plain, 'ab'.repeat(32), seed) as any;
      const drop = parent.blocks.find((b: any) => b.kind === 'section' && b.form_role === 'drop');
      if (!drop) continue;
      found = true;
      const child = remixContract(parent, 'p', { [drop.block_id]: 'reroll' }, { peakAllIn: true }) as any;
      expect(child.blocks.find((b: any) => b.block_id === drop.block_id).variation).not.toBe('all_in');
    }
    expect(found).toBe(true);
  });
});
