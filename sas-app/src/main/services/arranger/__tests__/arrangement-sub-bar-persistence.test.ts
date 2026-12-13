/**
 * @jest-environment node
 *
 * S-373 (contract 0.12.0) — beat-resolution regions need NO migration, and break no existing project:
 *   - a lane's `subBar` rides the store's `lane_json` catch-all (S-098, migration 092): written, loaded,
 *     undone, exactly;
 *   - the arrangement remap (arrangement-remap.ts, run by the v1 -> core convert) carries it: the original,
 *     re-keyed, sub-bar detail intact; one this app can't read is dropped with a warning (that lane then
 *     plays its covering whole bars, as an app before 0.12.0 plays it);
 *   - a pre-S-373 arrangement (rows written by an earlier app, a document written by one) loads, re-saves
 *     and remaps BYTE-identically: no new keys, no rewritten rows, no insets in its lowering.
 * S-591C: the .sas archive export/import (arrangement-archive.ts, no production caller) went; its remap parts stay.
 * Real migrated SQLite and the real contract package.
 */
import {
  ARRANGEMENT_SCHEMA,
  asTrackId,
  lowerLiteral,
  orderedInstances,
  type ArrangementDoc,
  type Op,
  type VariantId,
} from '@signalsandsorcery/arranger-contract';

import { loadArrangement, writeArrangement } from '../arrangement-store';
import { ArrangementWorkspace } from '../arrangement-workspace';
import { remapArrangementDoc } from '../arrangement-remap';
import { seedArrangerProject, type SeededArrangerProject } from './arranger-stem-fixtures';

let p: SeededArrangerProject;
let ws: ArrangementWorkspace;
let n: number;

beforeEach(async () => {
  p = await seedArrangerProject('sub-bar');
  n = 0;
  ws = new ArrangementWorkspace({ db: p.db, newId: () => `id-${++n}` });
});
afterEach(() => p.destroy());

const ARRANGER_TABLES = ['arrangements', 'arrangement_instances', 'arrangement_variants', 'arrangement_variant_layers'];
/** Every arranger row of every project, as text (rowid order). */
function snapshot(): string {
  return ARRANGER_TABLES.map((t) => `${t}:${JSON.stringify(p.db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all())}`).join('\n');
}
/** The layer rows of every arrangement, as text. */
const layerRows = (): string => JSON.stringify(p.db.prepare(`SELECT * FROM arrangement_variant_layers ORDER BY rowid`).all());
/** Key-order-independent JSON. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
const load = (projectId: string, id: string): ArrangementDoc => {
  const doc = loadArrangement(p.db, projectId, id);
  if (!doc) throw new Error('not loadable');
  return doc;
};
const laneJson = (id: string, trackId: string): string | null =>
  (p.db
    .prepare(`SELECT lane_json FROM arrangement_variant_layers WHERE project_id = ? AND arrangement_id = ? AND track_id = ?`)
    .get(p.projectId, id, trackId) as { lane_json: string | null } | undefined)?.lane_json ?? null;

/** A seeded arrangement with the pre-0.12.0 lane fields an album carries: a mask, fades, gains, splits, a phase segment. */
function classicArrangement(): { id: string; doc: ArrangementDoc; verse: VariantId } {
  const res = ws.createArrangement(p.projectId, { name: 'Album cut', seed: true });
  if (!res.doc) throw new Error('no doc');
  const verse = orderedInstances(res.doc)[0].variantId;
  const ops: Op[] = [
    { op: 'set_layer_play', variantId: verse, trackId: asTrackId(p.tracks.a1), play: { mask: '1101' } },
    { op: 'set_layer_fade', variantId: verse, trackId: asTrackId(p.tracks.a2), fadeInBeats: 4, fadeOutCurve: 'linear', fadeOutBeats: 2 },
    { op: 'set_layer_gain', variantId: verse, trackId: asTrackId(p.tracks.a2), gainDb: -3 },
    { op: 'set_layer_splits', variantId: verse, trackId: asTrackId(p.tracks.a2), splits: [3] },
  ] as Op[];
  const applied = ws.apply(p.projectId, res.arrangementId, ops, 'edit', 'classic');
  expect(applied?.dropped ?? []).toEqual([]);
  return { id: res.arrangementId, doc: load(p.projectId, res.arrangementId), verse };
}

/** The classic arrangement plus sub-bar detail on the kick (cut, a split and a phase change inside bars). */
function beatArrangement(): { id: string; doc: ArrangementDoc; verse: VariantId } {
  const base = classicArrangement();
  const applied = ws.apply(
    p.projectId,
    base.id,
    [{ op: 'set_layer_sub_bar', variantId: base.verse, trackId: asTrackId(p.tracks.a1), subBar: { play: { '2': '1100' }, splits: [{ bar: 4, atBeats: 1 }], phaseSegments: [{ fromBar: 4, atBeats: 2, offsetBeats: 1 }] } } as Op],
    'edit',
    'beats'
  );
  expect(applied?.dropped ?? []).toEqual([]);
  return { ...base, doc: load(p.projectId, base.id) };
}

describe('the store: subBar rides lane_json (no migration)', () => {
  it('written → loaded exactly; the lowering reads it (the kick stops inside bar 2); undo leaves the layer rows exactly as they were', () => {
    const { id, verse } = classicArrangement();
    const layersBefore = layerRows();
    const cut = ws.apply(p.projectId, id, [{ op: 'set_layer_sub_bar', variantId: verse, trackId: asTrackId(p.tracks.a1), subBar: { play: { '2': '1100' } } } as Op], 'edit', 'cut');
    expect(cut?.dropped ?? []).toEqual([]);
    expect(JSON.parse(laneJson(id, p.tracks.a1) as string)).toEqual({ subBar: { play: { '2': '1100' } } });
    const loaded = load(p.projectId, id);
    expect(loaded).toEqual(cut?.doc);
    expect(loaded.variants[verse].layers[asTrackId(p.tracks.a1)]).toEqual({ play: { mask: '1101' }, subBar: { play: { '2': '1100' } } });
    const lowered = lowerLiteral(loaded, ws.catalog(p.projectId));
    const kickLanes = lowered.blocks[0].kind === 'section' ? lowered.blocks[0].lanes.filter((l) => l.stem_ref === p.tracks.a1) : [];
    expect(kickLanes.map((l) => [l.enter_bar, l.exit_bar, l.exit_inset_beats])).toEqual([[1, 3, 2], [4, undefined, undefined]]);

    ws.undo(p.projectId, id);
    expect(layerRows()).toBe(layersBefore);
    expect(load(p.projectId, id).variants[verse].layers[asTrackId(p.tracks.a1)]).toEqual({ play: { mask: '1101' } });
  });

  it('every sub-bar field survives (play, splits, phase segments), canonical in lane_json', () => {
    const { id, doc, verse } = beatArrangement();
    expect(load(p.projectId, id)).toStrictEqual(doc);
    expect(JSON.parse(laneJson(id, p.tracks.a1) as string)).toEqual({
      subBar: { phaseSegments: [{ atBeats: 2, fromBar: 4, offsetBeats: 1 }], play: { '2': '1100' }, splits: [{ atBeats: 1, bar: 4 }] },
    });
    expect(doc.variants[verse].layers[asTrackId(p.tracks.a1)].subBar).toBeDefined();
  });
});

describe('the arrangement remap carries subBar', () => {
  const maps = (): Parameters<typeof remapArrangementDoc>[1] => ({
    arrangementId: 'restored-arr',
    projectId: p.otherProjectId,
    sceneIds: new Map([[p.sceneA, 'new-scene-a'], [p.sceneB, 'new-scene-b']]),
    trackIds: new Map([[p.tracks.a1, 'new-a1'], [p.tracks.a2, 'new-a2'], [p.tracks.b1, 'new-b1'], [p.tracks.loop, 'new-loop']]),
  });

  it('the original, re-keyed, sub-bar detail intact', () => {
    const { doc, verse } = beatArrangement();
    const back = remapArrangementDoc(JSON.parse(JSON.stringify(doc)) as ArrangementDoc, maps());
    expect(back.variants[verse].layers[asTrackId('new-a1')].subBar).toEqual({
      play: { '2': '1100' },
      splits: [{ bar: 4, atBeats: 1 }],
      phaseSegments: [{ fromBar: 4, atBeats: 2, offsetBeats: 1 }],
    });
  });

  it('a sub-bar detail this app can\'t read is dropped with a warning; the lane (and the rest) remap', () => {
    const { doc, verse } = beatArrangement();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const broken = structuredClone(doc);
    const kick = broken.variants[verse].layers[asTrackId(p.tracks.a1)] as unknown as Record<string, unknown>;
    for (const bad of [{ play: { '2': 'abc' } }, { play: { x: '10' } }, { splits: [{ bar: 0, atBeats: 1 }] }, { phaseSegments: [{ fromBar: 1, atBeats: 0, offsetBeats: 0 }] }, 'nope']) {
      kick.subBar = bad;
      const remapped = remapArrangementDoc(broken, maps());
      expect(remapped.variants[verse].layers[asTrackId('new-a1')]).toEqual({ play: { mask: '1101' } });
    }
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('a pre-S-373 arrangement is untouched', () => {
  it('rows written by an earlier app load, re-save as a no-op and lower with no insets', () => {
    const { id, doc } = classicArrangement();
    const rows = snapshot();
    expect(rows).not.toContain('subBar');
    const loaded = load(p.projectId, id);
    expect(loaded).toStrictEqual(doc);
    expect(JSON.stringify(loaded)).not.toMatch(/subBar|inset/);
    writeArrangement(p.db, p.projectId, loaded, loaded); // a re-save of what was loaded
    expect(snapshot()).toBe(rows);
    const lowered = JSON.stringify(lowerLiteral(loaded, ws.catalog(p.projectId)));
    expect(lowered).not.toMatch(/inset/);
  });

  it('a document written before 0.12.0 remaps byte-identically (identity maps)', () => {
    // The archive block exactly as a 0.11 app wrote it (S-230 format 1): no subBar anywhere.
    const legacy = {
      format: 1,
      contractVersion: '0.11.1',
      doc: {
        schema: ARRANGEMENT_SCHEMA,
        id: 'arr-old',
        projectId: 'proj-old',
        name: 'Old album cut',
        instances: {
          i1: { id: 'i1', orderKey: 'a0', variantId: 'v1', label: 'Intro' },
          i2: { id: 'i2', orderKey: 'a1', variantId: 'v2' },
        },
        variants: {
          v1: {
            id: 'v1', sceneId: p.sceneA, lengthBars: 4, newLayers: 'on',
            layers: {
              [p.tracks.a1]: { play: { mask: '0111' }, fadeInBeats: 2 },
              [p.tracks.a2]: { gainDb: -2, splits: [3], phaseSegments: [{ fromBar: 3, offsetBeats: 4 }] },
            },
          },
          v2: { id: 'v2', sceneId: p.sceneB, lengthBars: 2, newLayers: 'on', layers: {} },
        },
        trackStates: { [p.tracks.b1]: { muted: true } },
      },
    };
    const identity = { arrangementId: 'arr-old', projectId: p.otherProjectId, sceneIds: new Map<string, string>(), trackIds: new Map<string, string>() };
    const back = remapArrangementDoc(JSON.parse(JSON.stringify(legacy.doc)) as ArrangementDoc, identity);
    // The document that went in, byte for byte (keys in any order), in the importing project.
    expect(canonical(back)).toBe(canonical({ ...legacy.doc, projectId: p.otherProjectId }));
    expect(JSON.stringify(back)).not.toMatch(/subBar|inset/);
  });
});
