/**
 * Section duels (brain-0.16.0): one challenger for ONE section, neighbours
 * held; apply splices winners into a child and keeps plan.matrix in sync.
 *
 * Pins: neighbour fixity (every non-target, non-adjacent block byte-equal to
 * the parent), determinism, the three knobs' contracts (entry changes the
 * mode and keeps the units; units swaps the unit and keeps the mode;
 * everything re-deals), escalation when a knob has no room, adjacent-blend
 * rebuild, and the matrix patch round-tripping through lowerMatrix's own
 * run-splitter.
 */
import { describe, expect, it } from 'vitest';

import type { BundleManifest } from '../manifest';
import { buildContract } from '../generate';
import { duelApply, duelChallenger, incumbentRecipe } from '../duel';
import { lowerMatrix, patchMatrixSection, layerTable } from '../matrix';

const stem = (name: string, role: string, family: 'neutral' | 'harmonic', lufs: number, extra: Record<string, unknown> = {}) => ({
  content_hash: `${'0'.repeat(54)}${name.padEnd(10, 'x').slice(0, 10)}`,
  track_id: `t_${name}`,
  name,
  role,
  family,
  volume: 0.8,
  pan: 0,
  lufs_i: lufs,
  ...extra,
});

/** Two scenes → the procedural brain emits sections AND blends between them. */
function twoSceneManifest(): BundleManifest {
  return {
    manifest_version: 'bundle/0',
    project: { title: 'T', bpm: 120, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_full', name: 'Full', position: 0, bars: 8, time_signature: '4/4',
        key: 'A minor', genre: 'melodic techno',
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
        scene_id: 'sc_sparse', name: 'Sparse', position: 1, bars: 8, time_signature: '4/4',
        key: 'C major', genre: 'melodic techno',
        stems: [stem('pad2', 'pads', 'harmonic', -21), stem('keys', 'keys', 'harmonic', -18)],
      },
    ],
    performance_stack: [
      { position: 0, scene_id: 'sc_full', repeat_count: 1 },
      { position: 1, scene_id: 'sc_sparse', repeat_count: 1 },
    ],
  };
}

/** One scene with TWO alternative leads (a unit group). */
function altManifest(): BundleManifest {
  return {
    manifest_version: 'bundle/0',
    project: { title: 'Alt', bpm: 120, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_a', name: 'groove', position: 0, bars: 8, time_signature: '4/4',
        key: 'C minor', genre: 'techno',
        stems: [
          stem('kick', 'kick', 'neutral', -12),
          stem('bass', 'bass', 'harmonic', -13),
          stem('leadA', 'lead', 'harmonic', -16, { alt_group_id: 'grp_lead', alt_group_order: 0 }),
          stem('leadB', 'lead', 'harmonic', -16, { alt_group_id: 'grp_lead', alt_group_order: 1 }),
        ],
      },
    ],
    performance_stack: [{ position: 0, scene_id: 'sc_a', repeat_count: 1 }],
  };
}

const refsOf = (block: any): string[] => (block.lanes as any[]).map((l) => l.stem_ref).sort();
const sectionsOf = (c: any): any[] => c.blocks.filter((b: any) => b.kind === 'section');

describe('duelChallenger', () => {
  const parent = buildContract(twoSceneManifest(), 'ab'.repeat(32), 7) as any;
  // The RICH scene's section (6 layers → a real space of distinct layouts;
  // the 2-layer sparse scene at one repeat has only a couple), preferring
  // one with a blend beside it so the rebuild paths are exercised.
  const hasBlendNeighbour = (s: any): boolean => {
    const i = parent.blocks.findIndex((b: any) => b.block_id === s.block_id);
    return parent.blocks[i - 1]?.kind === 'blend' || parent.blocks[i + 1]?.kind === 'blend';
  };
  const rich = sectionsOf(parent).filter((s: any) => s.scene_id === 'sc_full');
  const target = rich.find(hasBlendNeighbour) ?? rich[0];

  it('everything: re-deals the section, holds every other block, and is deterministic', () => {
    const a = duelChallenger(parent, { blockId: target.block_id, round: 1, vary: 'everything', side: 'b' });
    const b = duelChallenger(parent, { blockId: target.block_id, round: 1, vary: 'everything', side: 'b' });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(JSON.stringify(a.section.lanes)).not.toBe(JSON.stringify(target.lanes));
    expect(a.section.block_id).toBe(target.block_id);
    expect(a.provenance.vary_applied).toBe('everything');
    // Re-deals are path-keyed by (round, side): across a few of them the
    // layouts are not all the same (a both_bad's two fresh challengers can
    // coincide on a tiny section, but the salt is doing its job).
    const layouts = new Set<string>();
    for (const round of [1, 2, 3]) {
      for (const side of ['a', 'b'] as const) {
        const r = duelChallenger(parent, { blockId: target.block_id, round, vary: 'everything', side });
        layouts.add(JSON.stringify(r.section.lanes));
      }
    }
    expect(layouts.size).toBeGreaterThan(1);
  });

  it('entry: a different entry mode over the SAME layers', () => {
    const r = duelChallenger(parent, { blockId: target.block_id, round: 2, vary: 'entry', side: 'b' });
    expect(r.section.variation).not.toBe(target.variation);
    expect(refsOf(r.section)).toEqual(refsOf(target));
    expect(r.provenance.force_mode).toBe(r.section.variation);
  });

  it('units: swaps the alt unit and keeps the entry mode', () => {
    const alt = buildContract(altManifest(), 'cd'.repeat(32), 3) as any;
    const sec = sectionsOf(alt).find((s: any) => refsOf(s).some((r) => r.endsWith('_2') || r.endsWith('_3')))!;
    const r = duelChallenger(alt, { blockId: sec.block_id, round: 2, vary: 'units', side: 'b' });
    expect(r.provenance.vary_applied).toBe('units');
    expect(r.section.variation).toBe(sec.variation);
    const before = refsOf(sec).filter((x) => x.endsWith('_2') || x.endsWith('_3'));
    const after = refsOf(r.section).filter((x) => x.endsWith('_2') || x.endsWith('_3'));
    expect(after).not.toEqual(before);
    expect(after).toHaveLength(1); // still exactly one unit
  });

  it('escalates when the requested knob has no room (no alt units → units falls through)', () => {
    const r = duelChallenger(parent, { blockId: target.block_id, round: 3, vary: 'units', side: 'b' });
    expect(r.provenance.vary_requested).toBe('units');
    expect(r.provenance.vary_applied).not.toBe('units');
    expect(r.provenance.escalations).toBeGreaterThan(0);
    expect(JSON.stringify(r.section.lanes)).not.toBe(JSON.stringify(target.lanes));
  });

  it('rebuilds the adjacent blends for the new lanes and keeps their ids', () => {
    const idx = parent.blocks.findIndex((b: any) => b.block_id === target.block_id);
    const r = duelChallenger(parent, { blockId: target.block_id, round: 1, vary: 'everything', side: 'b' });
    const newBar1 = new Set((r.section.lanes as any[]).filter((l) => l.enter_bar === 1).map((l) => l.stem_ref));
    if (parent.blocks[idx + 1]?.kind === 'blend') {
      expect(r.next_blend?.block_id).toBe(parent.blocks[idx + 1].block_id);
      for (const lane of r.next_blend!.lanes as any[]) {
        if (lane.direction === 'hold' || lane.direction === 'out') {
          expect((r.section.lanes as any[]).some((l) => l.stem_ref === lane.stem_ref)).toBe(true);
        }
      }
    }
    if (parent.blocks[idx - 1]?.kind === 'blend') {
      expect(r.prev_blend?.block_id).toBe(parent.blocks[idx - 1].block_id);
      for (const lane of r.prev_blend!.lanes as any[]) {
        if (lane.direction === 'in') expect(newBar1.has(lane.stem_ref)).toBe(true);
      }
    }
    expect(r.neighbours.prev?.block_id ?? r.neighbours.next?.block_id).toBeTruthy();
  });

  it('chains from an incumbent recipe (the previous winner), not from the parent block', () => {
    const first = duelChallenger(parent, { blockId: target.block_id, round: 1, vary: 'everything', side: 'b' });
    const second = duelChallenger(parent, { blockId: target.block_id, round: 2, vary: 'entry', side: 'b', incumbent: first });
    expect(second.section.variation).not.toBe(first.section.variation);
    expect(refsOf(second.section)).toEqual(refsOf(first.section));
  });
});

describe('duelApply', () => {
  const parent = buildContract(twoSceneManifest(), 'ab'.repeat(32), 7) as any;
  const target = sectionsOf(parent)[0];

  it('splices the winner, holds every other block, and stamps provenance', () => {
    const recipe = duelChallenger(parent, { blockId: target.block_id, round: 1, vary: 'everything', side: 'b' });
    const child = duelApply(parent, 'parent-1', [{ block_id: target.block_id, duel_id: 'duel-1', round: 1, recipe }]) as any;
    const spliced = child.blocks.find((b: any) => b.block_id === target.block_id);
    expect(JSON.stringify(spliced.lanes)).toBe(JSON.stringify(recipe.section.lanes));
    const touched = new Set([target.block_id, recipe.prev_blend?.block_id, recipe.next_blend?.block_id].filter(Boolean));
    for (const block of child.blocks) {
      if (touched.has(block.block_id)) continue;
      const original = parent.blocks.find((b: any) => b.block_id === block.block_id);
      expect(JSON.stringify(block)).toBe(JSON.stringify(original));
    }
    expect(child.remix).toEqual({
      parent_draft_id: 'parent-1',
      epoch: 1,
      dispositions: Object.fromEntries(parent.blocks.map((b: any) => [b.block_id, b.block_id === target.block_id ? 'reroll' : 'keep'])),
    });
    expect(child.plan.duel.applied).toEqual([
      { block_id: target.block_id, section_handle: target.section_handle ?? null, duel_id: 'duel-1', round: 1, matrix_patched: false },
    ]);
    expect(child.generator.version).toBe('brain-0.23.0');
    expect(incumbentRecipe(child, target.block_id).section.variation).toBe(recipe.section.variation);
  });
});

describe('patchMatrixSection (matrix drafts keep the winner)', () => {
  const manifest = altManifest();
  const matrix = {
    sections: [
      { label: 'intro', scene: 'S1', bars: 8 },
      { label: 'drop', scene: 'S1', bars: 8 },
      { label: 'outro', scene: 'S1', bars: 8 },
    ],
    grid: { L01: '1'.repeat(24), L02: '1'.repeat(24), L03: '1'.repeat(24), L04: '0'.repeat(24) } as Record<string, string>,
  };
  const parent = lowerMatrix(manifest, 'ef'.repeat(32), 5, matrix).contract as any;

  it('round-trips a duel winner through lowerMatrix, leaving other tiles untouched', () => {
    const drop = sectionsOf(parent)[1];
    const recipe = duelChallenger(parent, { blockId: drop.block_id, round: 1, vary: 'entry', side: 'b' });
    const child = duelApply(parent, 'p', [{ block_id: drop.block_id, duel_id: 'd', round: 1, recipe }], manifest) as any;
    expect(child.plan.duel.applied[0].matrix_patched).toBe(true);
    // Other tiles' grid cells are byte-identical.
    for (const id of Object.keys(matrix.grid)) {
      expect(child.plan.matrix.grid[id].slice(0, 8)).toBe(matrix.grid[id].slice(0, 8));
      expect(child.plan.matrix.grid[id].slice(16)).toBe(matrix.grid[id].slice(16));
    }
    // Re-lowering the patched matrix reproduces the winner's lanes for that tile.
    const relowered = lowerMatrix(manifest, 'ef'.repeat(32), 5, child.plan.matrix).contract as any;
    const again = sectionsOf(relowered)[1];
    const norm = (lanes: any[]) => lanes.map((l) => [l.stem_ref, l.enter_bar, l.exit_bar ?? null]).sort();
    expect(norm(again.lanes)).toEqual(norm(recipe.section.lanes));
  });

  it('returns null rather than half-patching when a lane has no layer', () => {
    const { layers } = layerTable(manifest);
    const bogus = { scene_id: 'sc_a', length_bars: 8, lanes: [{ stem_ref: 's_nope_9', enter_bar: 1 }] };
    expect(patchMatrixSection(matrix as any, 1, bogus, layers)).toBeNull();
  });
});
