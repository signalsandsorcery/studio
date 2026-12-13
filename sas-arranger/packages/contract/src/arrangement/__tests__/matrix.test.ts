/**
 * The legacy matrix ↔ document converter: cloud drafts import as local
 * arrangements (each section → an instance with its own variant, slices →
 * masks), and documents export as matrices. Round-trips on the golden
 * fixtures' real `plan.matrix` and on every literal scenario.
 */
import { describe, expect, it } from 'vitest';

import type { ArrangementContract } from '../../types';
import { applyOps } from '../apply';
import { lowerLiteral } from '../lower';
import {
  contractToDoc,
  docToMatrix,
  layerTableFromContract,
  matrixToDoc,
  type LegacyMatrix,
  type MatrixLayer,
} from '../matrix';
import { orderedInstances } from '../order';
import { asArrangementId, type SceneCatalog, type SceneId, type TrackId } from '../types';
import { audibleBars, readJson } from './helpers';
import { CATALOG, copies, guestRun, mixedMeters, paint, resize } from './scenarios';

interface Manifest {
  scenes: Array<{ scene_id: string; name: string; bars: number; time_signature: string }>;
}

function catalogOf(fixture: string): { contract: ArrangementContract; catalog: SceneCatalog } {
  const contract = readJson<ArrangementContract>(`${fixture}/contract.json`);
  const manifest = readJson<Manifest>(`${fixture}/manifest.json`);
  return {
    contract,
    catalog: {
      scenes: manifest.scenes.map((s) => ({ id: s.scene_id as SceneId, name: s.name, loopBars: s.bars, meter: s.time_signature })),
      tracks: Object.entries(contract.stem_refs)
        .filter(([, ref]) => !ref.asset_kind)
        .map(([key, ref]) => ({ id: ref.track_id as TrackId, homeSceneId: ref.scene_id as SceneId, role: ref.role, stemRef: key })),
    },
  };
}

const opts = { arrangementId: asArrangementId('imported'), projectId: 'p', name: 'Imported' };

describe('cloud draft → local arrangement → matrix', () => {
  it.each(['loop-cycle', 'rhythm-cycle'])('%s: plan.matrix round-trips exactly', (fixture) => {
    const { contract, catalog } = catalogOf(fixture);
    const matrix = (contract.plan as { matrix: LegacyMatrix }).matrix;
    const imported = contractToDoc(contract, opts)!;
    const instances = orderedInstances(imported.doc);
    expect(instances.map((i) => i.label)).toEqual(matrix.sections.map((s) => s.label));
    expect(instances.map((i) => imported.doc.variants[i.variantId].lengthBars)).toEqual(matrix.sections.map((s) => s.bars));
    // Every section got its OWN variant.
    expect(new Set(instances.map((i) => i.variantId)).size).toBe(instances.length);

    const { layers } = layerTableFromContract(contract);
    const back = docToMatrix(imported.doc, catalog, layers);
    expect(back.matrix.sections).toEqual(matrix.sections);
    expect(back.matrix.grid).toEqual(matrix.grid);
    // The brain's automatic treatments stay in the cloud draft (D15): nothing placed locally.
    expect(back.matrix.treatments).toBeUndefined();
    expect(Object.values(imported.doc.variants).some((v) => Object.values(v.layers).some((l) => l.treatments))).toBe(false);
    expect(back.matrix.fades).toBeUndefined();
    expect(back.matrix.gains).toBeUndefined();
    expect(imported.notes).toEqual([
      `${matrix.treatments!.length} automatic treatment(s) left in the cloud draft — local arranging places treatments by hand (D15)`,
    ]);

    // And the literal lowering of the import plays exactly the grid.
    const bars = audibleBars(lowerLiteral(imported.doc, catalog), catalog);
    for (const layer of layers) {
      expect(bars.get(layer.trackId)!.map((on) => (on ? '1' : '0')).join(''), layer.id).toBe(matrix.grid[layer.id]);
    }
  });

  it('layerTableFromContract numbers layer stems in manifest order and keys scenes S1…', () => {
    const { contract } = catalogOf('loop-cycle');
    const { layers, sceneKeys } = layerTableFromContract(contract);
    expect(layers.slice(0, 2)).toEqual([
      { id: 'L01', trackId: 't_kick', sceneId: 'sc_groove' },
      { id: 'L02', trackId: 't_hats', sceneId: 'sc_groove' },
    ]);
    expect(layers.at(-1)).toEqual({ id: 'L08', trackId: 't_lead', sceneId: 'sc_lift' });
    expect(sceneKeys).toEqual({ S1: 'sc_groove', S2: 'sc_lift' });
    const withAsset = {
      stem_refs: {
        a: { ...contract.stem_refs.s_sc_groove_0 },
        hit: { ...contract.stem_refs.s_sc_groove_1, asset_kind: 'hit' as const },
        b: { ...contract.stem_refs.s_sc_lift_0 },
      },
    };
    expect(layerTableFromContract(withAsset).layers.map((l) => l.id + ':' + l.trackId)).toEqual(['L01:t_kick', 'L02:t_kick2']);
  });

  it('a contract without plan.matrix does not import', () => {
    const { contract } = catalogOf('loop-cycle');
    expect(contractToDoc({ ...contract, plan: undefined }, opts)).toBeNull();
  });
});

describe('matrixToDoc details', () => {
  const layers: MatrixLayer[] = [
    { id: 'L01', trackId: 't_a_kick' as TrackId, sceneId: 'sc_a' as SceneId },
    { id: 'L02', trackId: 't_a_bass' as TrackId, sceneId: 'sc_a' as SceneId },
    { id: 'L03', trackId: 't_b_lead' as TrackId, sceneId: 'sc_b' as SceneId },
  ];
  const matrix: LegacyMatrix = {
    sections: [
      { label: 'verse', scene: 'S1', bars: 4 },
      { label: 'chorus', scene: 'S2', bars: 8 },
    ],
    grid: {
      L01: '111111111111', // a's kick: home in verse, a guest across the whole chorus
      L02: '001100000000', // bass: a mask in verse, silent in chorus
      L03: '00000000111', //  lead: short row → the rest reads silent
      L99: '1',
    },
    fades: [
      { layer: 'L02', section: 1, fade: 'in', beats: 2 },
      { layer: 'L01', section: 2, fade: 'out', beats: 4 },
      { layer: 'L07', section: 1, fade: 'in', beats: 2 },
    ],
    gains: { L01: -2, L05: 3 },
    treatments: [
      { layer: 'L03', section: 'chorus', bar: 8, type: 'fill_roll8' },
      { layer: 'hit1', section: 1, bar: 1, type: 'asset_hit' },
    ],
  };

  it('masks, guests, fades and gains land on the section variants; the rest is noted', () => {
    const { doc, notes } = matrixToDoc(matrix, layers, { ...opts, sceneKeys: { S1: 'sc_a' as SceneId, S2: 'sc_b' as SceneId } });
    const [verse, chorus] = orderedInstances(doc).map((i) => doc.variants[i.variantId]);
    expect(verse).toMatchObject({ sceneId: 'sc_a', lengthBars: 4, newLayers: 'on' });
    expect(verse.layers).toEqual({
      t_a_bass: { play: { mask: '0011' }, fadeInBeats: 2 },
      t_a_kick: { gainDb: -2 },
    });
    // a's kick is a guest across the chorus; the bass is silent there (a guest: no entry).
    expect(chorus.layers).toEqual({
      t_a_kick: { play: 'on', fadeOutBeats: 4, gainDb: -2 },
      t_b_lead: { play: { mask: '00001110' } },
    });
    expect(notes).toEqual([
      'grid row L99 names no layer — dropped',
      'fade on L07 in section 1 — unknown layer or section, dropped',
      'gain on L05 — unknown layer, dropped',
      '2 automatic treatment(s) left in the cloud draft — local arranging places treatments by hand (D15)',
    ]);
    const back = docToMatrix(doc, CATALOG, layers).matrix;
    expect(back.grid).toEqual({ L01: '111111111111', L02: '001100000000', L03: '000000001110' });
    expect(back.fades).toEqual([
      { layer: 'L02', section: 1, fade: 'in', beats: 2 },
      { layer: 'L01', section: 2, fade: 'out', beats: 4 },
    ]);
    expect(back.gains).toEqual({ L01: -2 });
    expect(back.treatments).toBeUndefined();
    // A treatment the user places exports with the matrix.
    const chorusVariant = orderedInstances(doc)[1].variantId;
    const placed = applyOps(doc, [
      { op: 'set_treatment', variantId: chorusVariant, trackId: 't_b_lead' as never, treatment: { id: 'u1', type: 'fill_roll8', bar: 8 } },
    ]).doc!;
    expect(docToMatrix(placed, CATALOG, layers).matrix.treatments).toEqual([{ layer: 'L03', section: 2, bar: 8, type: 'fill_roll8' }]);
    expect(back.sections.map((s) => [s.label, s.scene, s.scene_name, s.handle, s.bars])).toEqual([
      ['verse', 'sc_a', 'verse', 'A1', 4],
      ['chorus', 'sc_b', 'chorus', 'B1', 8],
    ]);
  });
});

describe('document → matrix → document', () => {
  it.each([paint, guestRun, copies, resize, mixedMeters].map((make) => [make().name, make] as const))(
    '%s: the export is stable and plays the same bars',
    (_, make) => {
      const scenario = make();
      const first = docToMatrix(scenario.doc, CATALOG);
      const again = matrixToDoc(first.matrix, first.layers, opts);
      const second = docToMatrix(again.doc, CATALOG, first.layers);
      expect(second.matrix).toEqual(first.matrix);
      expect(audibleBars(lowerLiteral(again.doc, CATALOG), CATALOG)).toEqual(
        audibleBars(lowerLiteral(scenario.doc, CATALOG), CATALOG)
      );
    }
  );

  it('says what the matrix cannot carry: links and phase overrides', () => {
    const linked = copies();
    const beforeUnique = matrixNotesFor(linked.doc);
    expect(beforeUnique).toEqual([]);
    expect(docToMatrix(guestRun().doc, CATALOG).notes).toEqual(['1 phase override(s) dropped (the matrix has no phase)']);
    const doc = {
      ...linked.doc,
      instances: {
        ...linked.doc.instances,
        ['extra' as never]: { id: 'extra', orderKey: 'a9', variantId: Object.values(linked.doc.instances)[0].variantId },
      },
    };
    expect(matrixNotesFor(doc)).toEqual(['1 linked variant(s) exported as independent sections']);
  });
});

function matrixNotesFor(doc: Parameters<typeof docToMatrix>[0]): string[] {
  return docToMatrix(doc, CATALOG).notes;
}
