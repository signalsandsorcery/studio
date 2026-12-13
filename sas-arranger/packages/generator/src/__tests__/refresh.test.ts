/**
 * Refresh (carry-forward onto a newer bundle): the assets-only case keeps
 * the arrangement byte-stable except for asset placements; layer add/remove
 * remaps by (scene_id, track_id) identity; procedural parents reproduce
 * their structure from the seed. Never a random new mix.
 */
import { describe, expect, it } from 'vitest';

import type { BundleManifest } from '../manifest';
import { buildContract } from '../generate';
import { lowerMatrix, type ArrangementMatrix } from '../matrix';
import { refreshContract, remapMatrix } from '../refresh';

const sha = (name: string): string =>
  `${'0'.repeat(54)}${name.padEnd(10, 'x').slice(0, 10)}`;

function stem(name: string, role: string, extra?: Record<string, unknown>) {
  return {
    content_hash: sha(name),
    track_id: `t_${name}`,
    name,
    role,
    family: null,
    volume: 0.8,
    pan: 0,
    lufs_i: -16,
    ...(extra ?? {}),
  };
}

/** The bundle BEFORE assets were added. */
function parentManifest(): BundleManifest {
  return {
    manifest_version: 'bundle/0',
    project: { title: 'T', bpm: 120, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_a', name: 'a', position: 0, bars: 8, time_signature: '4/4',
        key: 'C minor', genre: 'techno',
        stems: [stem('kick', 'kick'), stem('bass', 'bass'), stem('pads', 'pads')],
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

/** The re-pushed bundle: SAME layers + two new mix assets. */
function assetsAddedManifest(): BundleManifest {
  const m = parentManifest();
  m.scenes[0].stems.push(
    stem('hitA', 'fx', { asset_kind: 'hit', asset: { sample_name: 'impact-a.wav' } }),
    stem('riserA', 'fx', { asset_kind: 'riser', asset: { sample_name: 'sweep-a.wav' } }),
  );
  return m;
}

const parentMatrix = (): ArrangementMatrix => ({
  sections: [
    { label: 'groove', scene: 'sc_a', bars: 8 },
    { label: 'peak', scene: 'sc_b', bars: 8 },
  ],
  grid: {
    L01: '1111111100000000',
    L02: '1111111100000000',
    L03: '0000111100000000',
    L04: '0000000011111111',
    L05: '0000000011111111',
  },
  fades: [{ layer: 'L03', section: 1, fade: 'in', beats: 8 }],
  gains: { L02: -3 },
  treatments: [{ layer: 'L01', section: 1, bar: 8, type: 'fill_roll16' }],
});

function parentDraftContract(): Record<string, unknown> {
  return lowerMatrix(parentManifest(), 'aa'.repeat(32), 5, parentMatrix()).contract;
}

describe('refreshContract — assets-only re-push (the headline case)', () => {
  it('preserves sections, grid, fades, gains, and treatments verbatim', () => {
    const parent = parentDraftContract();
    const { contract } = refreshContract(
      assetsAddedManifest(), 'bb'.repeat(32), 5, parent, parentManifest(),
      { parentDraftId: 'draft-1' },
    );
    const parentSnap = (parent.plan as { matrix: ArrangementMatrix }).matrix;
    const childSnap = (contract.plan as { matrix: ArrangementMatrix }).matrix;
    expect(childSnap.sections).toEqual(parentSnap.sections);
    expect(childSnap.grid).toEqual(parentSnap.grid);
    expect(childSnap.fades).toEqual(parentSnap.fades);
    expect(childSnap.gains).toEqual(parentSnap.gains);
    // The parent's own treatments survive; asset placements are ADDITIONS.
    const childTypes = (childSnap.treatments ?? []).map((t) => t.type);
    expect(childTypes).toContain('fill_roll16');
  });

  it('adds asset placements at the existing seams', () => {
    const parent = parentDraftContract();
    const { contract } = refreshContract(
      assetsAddedManifest(), 'bb'.repeat(32), 5, parent, parentManifest(), {},
    );
    const blocks = contract.blocks as Array<Record<string, unknown>>;
    const allTypes = blocks.flatMap(
      (b) => ((b.treatments ?? []) as Array<{ type: string }>).map((t) => t.type)
    );
    expect(allTypes).toContain('asset_hit');
    expect(allTypes).toContain('asset_riser');
  });

  it('stamps refresh provenance and the new bundle hash, keeps the seed', () => {
    const parent = parentDraftContract();
    const { contract } = refreshContract(
      assetsAddedManifest(), 'bb'.repeat(32), 5, parent, parentManifest(),
      { parentDraftId: 'draft-1' },
    );
    expect(contract.bundle_hash).toBe('bb'.repeat(32));
    expect((contract.generator as { seed: number }).seed).toBe(5);
    expect((contract.plan as { refresh: { parent_draft_id: string } }).refresh.parent_draft_id)
      .toBe('draft-1');
  });

  it('is deterministic: refreshing twice yields deep-equal contracts', () => {
    const parent = parentDraftContract();
    const a = refreshContract(assetsAddedManifest(), 'bb'.repeat(32), 5, parent, parentManifest(), {});
    const b = refreshContract(assetsAddedManifest(), 'bb'.repeat(32), 5, parent, parentManifest(), {});
    expect(a.contract).toEqual(b.contract);
  });
});

describe('remapMatrix — layer drift', () => {
  it('remaps rows by (scene_id, track_id) when a new real layer shifts Lnn ids', () => {
    // New bundle inserts a real "sub" layer at the FRONT of sc_a: every
    // parent Lnn shifts by one; identity remap must follow track ids.
    const drifted = parentManifest();
    drifted.scenes[0].stems.unshift(stem('sub', 'bass'));
    const repairs: string[] = [];
    const remapped = remapMatrix(parentMatrix(), parentManifest(), drifted, repairs);
    // Parent L01 (kick, t_kick) is now the new manifest's L02.
    expect(remapped.grid.L02).toBe('1111111100000000');
    // The new sub layer has no row → silent, with an explanatory repair.
    expect(remapped.grid.L01).toBeUndefined();
    expect(repairs.some((r) => r.includes('new layer'))).toBe(true);
    // Fades/gains/treatments follow the remap.
    expect(remapped.fades?.[0].layer).toBe('L04'); // parent L03 (pads) shifted
    expect(Object.keys(remapped.gains ?? {})).toEqual(['L03']); // parent L02 (bass)
    expect(remapped.treatments?.[0].layer).toBe('L02');
  });

  it('drops rows/refs of layers that no longer exist, with repairs', () => {
    const shrunk = parentManifest();
    shrunk.scenes[0].stems = shrunk.scenes[0].stems.filter((s) => s.name !== 'pads');
    const repairs: string[] = [];
    const remapped = remapMatrix(parentMatrix(), parentManifest(), shrunk, repairs);
    expect(Object.keys(remapped.grid)).toHaveLength(4);
    expect(repairs.some((r) => r.includes('no longer exists'))).toBe(true);
    expect(repairs.some((r) => r.includes('fade on vanished layer'))).toBe(true);
  });

  it('passes asset handles through verbatim for the new palette to resolve', () => {
    const withAssetTreatment = parentMatrix();
    withAssetTreatment.treatments!.push({
      layer: 'hit1', section: 2, bar: 1, type: 'asset_hit',
    });
    const repairs: string[] = [];
    const remapped = remapMatrix(
      withAssetTreatment, parentManifest(), assetsAddedManifest(), repairs,
    );
    expect(remapped.treatments!.some((t) => t.layer === 'hit1')).toBe(true);
  });
});

describe('refreshContract — procedural parent (no matrix)', () => {
  it('reproduces the parent structure from its seed, with assets placed', () => {
    const proceduralParent = buildContract(parentManifest(), 'aa'.repeat(32), 7);
    const { contract, repairs } = refreshContract(
      assetsAddedManifest(), 'bb'.repeat(32), 7, proceduralParent, parentManifest(), {},
    );
    const parentSlots = (proceduralParent.plan as { slots: unknown[] }).slots;
    const childSlots = (contract.plan as { slots: unknown[] }).slots;
    expect(childSlots).toEqual(parentSlots); // same template/assignments
    expect(repairs.some((r) => r.includes('no matrix'))).toBe(true);
    const allTypes = (contract.blocks as Array<Record<string, unknown>>).flatMap(
      (b) => ((b.treatments ?? []) as Array<{ type: string }>).map((t) => t.type)
    );
    expect(allTypes).toContain('asset_hit');
  });
});
