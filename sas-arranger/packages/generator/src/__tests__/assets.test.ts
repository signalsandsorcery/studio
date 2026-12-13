/**
 * Mix-asset palette + placement (brain-0.11.0): palette build/dedupe, layer
 * exclusion everywhere, asset treatment normalization + per-kind exclusivity,
 * auto seam placement (real hit suppresses the synthesized dub stab; riser
 * end-anchored on the blend), deterministic rotation, gain staging, prompt
 * vocabulary, and the asset-free byte-identity guarantee.
 */
import { describe, expect, it } from 'vitest';

import type { BundleManifest } from '../manifest';
import { buildAssetPalette } from '../assets';
import { buildContract } from '../generate';
import {
  buildMatrixPrompt,
  lowerMatrix,
  type ArrangementMatrix,
  type MatrixTreatment,
} from '../matrix';
import { profileScene } from '../profile';
import { assignLayerHandles } from '../labels';

const sha = (name: string): string =>
  `${'0'.repeat(54)}${name.padEnd(10, 'x').slice(0, 10)}`;

function stem(name: string, role: string, lufs: number, extra?: Record<string, unknown>) {
  return {
    content_hash: sha(name),
    track_id: `t_${name}`,
    name,
    role,
    family: null,
    volume: 0.8,
    pan: 0,
    lufs_i: lufs,
    ...(extra ?? {}),
  };
}

/** Two scenes; scene A carries a hit + riser asset, scene B a rotated hit
 *  variant (different hash) plus a DUPLICATE of scene A's hit (same hash). */
function assetManifest(): BundleManifest {
  return {
    manifest_version: 'bundle/0',
    project: { title: 'T', bpm: 120, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_a',
        name: 'a',
        position: 0,
        bars: 8,
        time_signature: '4/4',
        key: 'C minor',
        genre: 'techno',
        stems: [
          stem('kick', 'kick', -12),
          stem('bass', 'bass', -13),
          stem('pads', 'pads', -19),
          stem('hitA', 'fx', -20, { asset_kind: 'hit', asset: { sample_name: 'impact-a.wav' } }),
          stem('riserA', 'fx', -22, { asset_kind: 'riser', asset: { sample_name: 'sweep-a.wav' } }),
        ],
      },
      {
        scene_id: 'sc_b',
        name: 'b',
        position: 1,
        bars: 8,
        time_signature: '4/4',
        key: 'C minor',
        genre: 'techno',
        stems: [
          stem('kick2', 'kick', -12),
          stem('keys', 'keys', -18),
          stem('hitB', 'fx', -20, { asset_kind: 'hit', asset: { sample_name: 'impact-b.wav' } }),
          // Rotation duplicate: scene B still carries scene A's hit sample.
          { ...stem('hitA', 'fx', -20, { asset_kind: 'hit' }), track_id: 't_hitA_b' },
        ],
      },
    ],
    performance_stack: [
      { position: 0, scene_id: 'sc_a', repeat_count: 1 },
      { position: 1, scene_id: 'sc_b', repeat_count: 1 },
    ],
  };
}

/** Same manifest with every asset stem removed (the pre-feature shape). */
function plainManifest(): BundleManifest {
  const m = assetManifest();
  for (const scene of m.scenes) {
    scene.stems = scene.stems.filter((s) => !(s as { asset_kind?: string }).asset_kind);
  }
  return m;
}

const baseMatrix = (treatments?: MatrixTreatment[]): ArrangementMatrix => ({
  sections: [
    { label: 'groove', scene: 'S1', bars: 8 },
    { label: 'peak', scene: 'S2', bars: 8 },
  ],
  grid: {
    L01: '1111111100000000',
    L02: '1111111100000000',
    L03: '0000111100000000',
    L04: '0000000011111111',
    L05: '0000000011111111',
  },
  ...(treatments ? { treatments } : {}),
});

describe('buildAssetPalette', () => {
  it('dedupes by content hash, numbers handles per kind in manifest order', () => {
    const palette = buildAssetPalette(assetManifest());
    expect(palette.variants.map((v) => v.handle)).toEqual(['hit1', 'riser1', 'hit2']);
    expect(palette.byKind.get('hit')!.map((v) => v.sampleName)).toEqual([
      'impact-a.wav',
      'impact-b.wav',
    ]);
    // 4 asset stems on disk, 3 distinct variants; all 4 refs excluded from lanes.
    expect(palette.assetRefIds.size).toBe(4);
    expect(palette.variants).toHaveLength(3);
  });

  it('is empty for asset-free manifests', () => {
    expect(buildAssetPalette(plainManifest()).isEmpty).toBe(true);
  });
});

describe('asset stems are not layers', () => {
  it('profileScene excludes them from stems/energy', () => {
    const withAssets = profileScene(assetManifest().scenes[0]);
    const without = profileScene(plainManifest().scenes[0]);
    expect(withAssets.stems).toHaveLength(3);
    expect(withAssets.energy).toBe(without.energy);
  });

  it('assignLayerHandles skips them (no fx-number absorption)', () => {
    const handles = assignLayerHandles(assetManifest());
    expect([...handles.values()]).not.toContain('fx1');
    expect(handles.has('s_sc_a_3')).toBe(false); // hitA
  });

  it('lowerMatrix gives them no grid row but keeps them in stem_refs with asset_kind', () => {
    const { contract } = lowerMatrix(assetManifest(), 'ab'.repeat(32), 5, baseMatrix());
    const stemRefs = contract.stem_refs as Record<string, { asset_kind?: string; name?: string }>;
    expect(stemRefs['s_sc_a_3'].asset_kind).toBe('hit');
    expect(stemRefs['s_sc_a_3'].name).toBe('hit1');
    expect(stemRefs['s_sc_a_4'].asset_kind).toBe('riser');
    // No lane in any block references an asset stem.
    for (const block of contract.blocks as Array<{ lanes: Array<{ stem_ref: string }> }>) {
      for (const lane of block.lanes) {
        expect(stemRefs[lane.stem_ref].asset_kind).toBeUndefined();
      }
    }
  });

  it('computeStemGains pins asset refs to 0 dB (no role-LUFS trim)', () => {
    const { contract } = lowerMatrix(assetManifest(), 'ab'.repeat(32), 5, baseMatrix());
    const gains = (contract.mix as { stem_gain_db: Record<string, number> }).stem_gain_db;
    expect(gains['s_sc_a_3']).toBe(0);
    expect(gains['s_sc_a_4']).toBe(0);
    // A real layer with lufs_i still gets its trim (kick: −12 vs target −13).
    expect(gains['s_sc_a_0']).not.toBe(0);
  });
});

describe('auto seam placement', () => {
  it('places a real asset hit at the arrival and suppresses the synthesized impact_hit', () => {
    const { contract } = lowerMatrix(assetManifest(), 'ab'.repeat(32), 5, baseMatrix());
    const blocks = contract.blocks as Array<Record<string, unknown>>;
    const arriving = blocks.find(
      (b) => b.kind === 'section' && b.scene_id === 'sc_b'
    ) as { treatments?: Array<{ type: string; bar: number; stem_ref: string }> };
    const types = (arriving.treatments ?? []).map((t) => t.type);
    expect(types).toContain('asset_hit');
    expect(types).not.toContain('impact_hit');
    const hit = (arriving.treatments ?? []).find((t) => t.type === 'asset_hit')!;
    expect(hit.bar).toBe(1);
  });

  it('end-anchors an asset riser on the blend block', () => {
    const { contract } = lowerMatrix(assetManifest(), 'ab'.repeat(32), 5, baseMatrix());
    const blend = (contract.blocks as Array<Record<string, unknown>>).find(
      (b) => b.kind === 'blend'
    ) as { length_bars: number; treatments?: Array<{ type: string; bar: number }> };
    const riser = (blend.treatments ?? []).find((t) => t.type === 'asset_riser');
    expect(riser).toBeDefined();
    expect(riser!.bar).toBe(blend.length_bars);
  });

  it('keeps the synthesized impact_hit when no hit assets exist', () => {
    const m = assetManifest();
    for (const scene of m.scenes) {
      scene.stems = scene.stems.filter(
        (s) => (s as { asset_kind?: string }).asset_kind !== 'hit'
      );
    }
    const { contract } = lowerMatrix(m, 'ab'.repeat(32), 5, baseMatrix());
    const arriving = (contract.blocks as Array<Record<string, unknown>>).find(
      (b) => b.kind === 'section' && b.scene_id === 'sc_b'
    ) as { treatments?: Array<{ type: string }> };
    // No cymbals/harmonic layer in sc_b grid? keys is harmonic → stab exists.
    expect((arriving.treatments ?? []).map((t) => t.type)).toContain('impact_hit');
  });

  it('assets:false disables placement but keeps assets off the lanes', () => {
    const { contract } = lowerMatrix(assetManifest(), 'ab'.repeat(32), 5, baseMatrix(), undefined, {
      assets: false,
    });
    const blocks = contract.blocks as Array<Record<string, unknown>>;
    for (const b of blocks) {
      const treatments = (b.treatments ?? []) as Array<{ type: string }>;
      expect(treatments.every((t) => !t.type.startsWith('asset_'))).toBe(true);
      for (const lane of (b.lanes ?? []) as Array<{ stem_ref: string }>) {
        expect(
          (contract.stem_refs as Record<string, { asset_kind?: string }>)[lane.stem_ref]
            .asset_kind
        ).toBeUndefined();
      }
    }
  });

  it('is deterministic: same seed → deep-equal contracts', () => {
    const a = lowerMatrix(assetManifest(), 'ab'.repeat(32), 5, baseMatrix()).contract;
    const b = lowerMatrix(assetManifest(), 'ab'.repeat(32), 5, baseMatrix()).contract;
    expect(a).toEqual(b);
  });

  it('the procedural path (buildContract) also places assets and suppresses the stab', () => {
    const contract = buildContract(assetManifest(), 'ab'.repeat(32), 7);
    const blocks = contract.blocks as Array<Record<string, unknown>>;
    const allTreatments = blocks.flatMap(
      (b) => (b.treatments ?? []) as Array<{ type: string }>
    );
    const types = allTreatments.map((t) => t.type);
    if (blocks.some((b) => b.kind === 'blend')) {
      expect(types).toContain('asset_hit');
      expect(types).not.toContain('impact_hit');
    }
  });
});

describe('authored asset treatments (normalizeTreatments)', () => {
  it('accepts palette handles, defaults riser bar to the section end', () => {
    const { contract, repairs } = lowerMatrix(assetManifest(), 'ab'.repeat(32), 5, baseMatrix([
      { layer: 'riser1', section: 1, type: 'asset_riser' },
      { layer: 'hit1', section: 2, bar: 1, type: 'asset_hit', params: { gain_db: -3 } },
    ]));
    const matrixSnapshot = (contract.plan as { matrix: { treatments: Array<Record<string, unknown>> } })
      .matrix.treatments;
    const riser = matrixSnapshot.find((t) => t.type === 'asset_riser')!;
    expect(riser.layer).toBe('riser1');
    expect(riser.bar).toBe(8);
    const hit = matrixSnapshot.find((t) => t.type === 'asset_hit' && t.layer === 'hit1')!;
    expect((hit.params as { gain_db: number }).gain_db).toBe(-3);
    expect(repairs.filter((r) => r.includes('asset'))).toHaveLength(0);
  });

  it('drops unknown asset handles and kind mismatches with notes', () => {
    const { repairs } = lowerMatrix(assetManifest(), 'ab'.repeat(32), 5, baseMatrix([
      { layer: 'hit9', section: 1, type: 'asset_hit' },
      { layer: 'riser1', section: 1, type: 'asset_hit' }, // riser used as a hit
    ]));
    expect(repairs.some((r) => r.includes('unknown asset'))).toBe(true);
    expect(repairs.some((r) => r.includes('is a riser'))).toBe(true);
  });

  it('enforces per-kind exclusivity: overlapping same-kind placements drop', () => {
    const { contract, repairs } = lowerMatrix(assetManifest(), 'ab'.repeat(32), 5, baseMatrix([
      { layer: 'hit1', section: 1, bar: 1, type: 'asset_hit', params: { hit_beats: 8 } },
      // Overlaps the first hit's 2-bar window → dropped.
      { layer: 'hit2', section: 1, bar: 2, type: 'asset_hit', params: { hit_beats: 4 } },
      // Far enough away → kept.
      { layer: 'hit2', section: 1, bar: 5, type: 'asset_hit', params: { hit_beats: 4 } },
      // A riser at the same spot is a DIFFERENT kind → kept.
      { layer: 'riser1', section: 1, bar: 2, type: 'asset_riser', params: { beats: 8 } },
    ]));
    const snapshot = (contract.plan as { matrix: { treatments: Array<Record<string, unknown>> } })
      .matrix.treatments;
    const hits = snapshot.filter((t) => t.type === 'asset_hit');
    expect(hits.map((t) => `${t.layer}@b${t.bar}`)).toEqual(['hit1@b1', 'hit2@b5']);
    expect(snapshot.some((t) => t.type === 'asset_riser')).toBe(true);
    expect(repairs.some((r) => r.includes('asset exclusivity'))).toBe(true);
  });

  it('an authored arrival hit suppresses the auto placement (no doubles)', () => {
    const { contract } = lowerMatrix(assetManifest(), 'ab'.repeat(32), 5, baseMatrix([
      { layer: 'hit2', section: 2, bar: 1, type: 'asset_hit' },
    ]));
    const arriving = (contract.blocks as Array<Record<string, unknown>>).find(
      (b) => b.kind === 'section' && b.scene_id === 'sc_b'
    ) as { treatments?: Array<{ type: string; bar: number }> };
    const arrivalHits = (arriving.treatments ?? []).filter(
      (t) => t.type === 'asset_hit' && t.bar === 1
    );
    expect(arrivalHits).toHaveLength(1);
  });
});

describe('prompt vocabulary', () => {
  it('lists the palette and asset treatment types when assets exist', () => {
    const { prompt, layers } = buildMatrixPrompt(assetManifest());
    expect(prompt).toContain('ONE-SHOT ASSETS');
    expect(prompt).toContain('hit1 "impact-a.wav"');
    expect(prompt).toContain('asset_riser');
    // Asset stems never appear as Lnn layers.
    expect(layers.map((l) => l.stemRef)).not.toContain('s_sc_a_3');
  });

  it('stays silent about assets for asset-free manifests', () => {
    const { prompt } = buildMatrixPrompt(plainManifest());
    expect(prompt).not.toContain('ONE-SHOT ASSETS');
    expect(prompt).not.toContain('asset_hit');
  });
});

describe('asset-free byte identity', () => {
  it('lowerMatrix output for a plain manifest is unchanged by the feature flags', () => {
    const a = lowerMatrix(plainManifest(), 'ab'.repeat(32), 5, baseMatrix()).contract;
    const b = lowerMatrix(plainManifest(), 'ab'.repeat(32), 5, baseMatrix(), undefined, {
      assets: false,
    }).contract;
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).not.toContain('asset');
  });

  it('buildContract output for a plain manifest carries no asset artifacts', () => {
    const contract = buildContract(plainManifest(), 'ab'.repeat(32), 7);
    expect(JSON.stringify(contract)).not.toContain('asset');
  });
});
