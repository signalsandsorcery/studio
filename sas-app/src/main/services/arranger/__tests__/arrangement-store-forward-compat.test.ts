/**
 * @jest-environment node
 *
 * Forward-compatible arrangement rows (S-098, migrations 092 / 093): a key the
 * store's columns don't map — a field a newer contract added to a lane
 * (S-098's `phaseSegments`, or anything later), a variant, an instance or the
 * arrangement itself — survives write → reload → lower, edits of the mapped
 * fields, edits elsewhere and undo; it rides `lane_json` / `extra_json` and
 * nothing else does. Contract 0.4.0's phaseOffsetBeats was
 * silently dropped by the fixed columns until migration 091 — never again.
 * Real migrated SQLite and the real contract package.
 */
import {
  asArrangementId,
  asTrackId,
  lowerLiteral,
  orderedInstances,
  type ArrangementDoc,
  type InstanceId,
  type LayerLane,
  type VariantId,
} from '@signalsandsorcery/arranger-contract';

import { loadArrangement, writeArrangement } from '../arrangement-store';
import { ArrangementWorkspace } from '../arrangement-workspace';
import { seedArrangerProject, type SeededArrangerProject } from './arranger-stem-fixtures';

let p: SeededArrangerProject;
let ws: ArrangementWorkspace;
let n: number;

beforeEach(async () => {
  p = await seedArrangerProject('fwd');
  n = 0;
  ws = new ArrangementWorkspace({ db: p.db, newId: () => `id-${++n}` });
});
afterEach(() => p.destroy());

const load = (id: string): ArrangementDoc => {
  const doc = loadArrangement(p.db, p.projectId, id);
  if (!doc) throw new Error('not loadable');
  return doc;
};
/** A copy of `doc` with lane (variant, track) replaced. */
function withLane(doc: ArrangementDoc, variantId: VariantId, trackId: string, lane: Record<string, unknown>): ArrangementDoc {
  const next = structuredClone(doc);
  next.variants[variantId].layers[asTrackId(trackId)] = lane as LayerLane;
  return next;
}
const laneRow = (id: string, trackId: string): { gain_db: number | null; lane_json: string | null } =>
  p.db
    .prepare(`SELECT gain_db, lane_json FROM arrangement_variant_layers WHERE project_id = ? AND arrangement_id = ? AND track_id = ?`)
    .get(p.projectId, id, trackId) as { gain_db: number | null; lane_json: string | null };

function seeded(): { id: string; doc: ArrangementDoc; v1: VariantId } {
  const res = ws.createArrangement(p.projectId, { name: 'Fwd', seed: true });
  if (!res.doc) throw new Error('no doc');
  return { id: res.arrangementId, doc: res.doc, v1: orderedInstances(res.doc)[0].variantId };
}

const FUTURE = {
  phaseSegments: [{ fromBar: 3, toBar: 4, offsetBeats: 0 }],
  futureField: { nested: [1, 'two', null], flag: true },
};

describe('lane keys the columns do not map (migration 092)', () => {
  it('survive write → reload → lower, beside the mapped fields; only they ride lane_json', () => {
    const { id, doc, v1 } = seeded();
    const after = withLane(
      withLane(doc, v1, p.tracks.a1, { gainDb: -2, phase: 'run', ...FUTURE }),
      v1,
      p.tracks.a2,
      { futureField: 'only an unknown key' } // a lane with no mapped field at all
    );
    writeArrangement(p.db, p.projectId, doc, after);

    const loaded = load(id);
    expect(loaded).toEqual(after);
    expect(loaded.variants[v1].layers[asTrackId(p.tracks.a1)]).toEqual({ gainDb: -2, phase: 'run', ...FUTURE });
    expect(loaded.variants[v1].layers[asTrackId(p.tracks.a2)]).toEqual({ futureField: 'only an unknown key' });

    const row = laneRow(id, p.tracks.a1);
    expect(row.gain_db).toBe(-2); // mapped fields stay in their columns…
    expect(JSON.parse(row.lane_json ?? 'null')).toEqual(FUTURE); // …and only the rest rides lane_json

    // Lowering reads the reloaded doc exactly as it reads the written one.
    const catalog = ws.catalog(p.projectId);
    expect(lowerLiteral(loaded, catalog)).toEqual(lowerLiteral(after, catalog));
  });

  it('survive an edit of the lane\'s mapped fields and workspace edits elsewhere; dropping the key clears lane_json', () => {
    const { id, doc, v1 } = seeded();
    const after = withLane(doc, v1, p.tracks.a1, { gainDb: -2, ...FUTURE });
    writeArrangement(p.db, p.projectId, doc, after);

    // The lane's mapped field changes; its unknown keys stay.
    const regained = withLane(after, v1, p.tracks.a1, { gainDb: -6, fadeInBeats: 4, ...FUTURE });
    writeArrangement(p.db, p.projectId, after, regained);
    expect(load(id)).toEqual(regained);

    // An edit through the workspace elsewhere (another lane, another instance) leaves it alone.
    const res = ws.apply(p.projectId, id, [
      { op: 'set_layer_gain', variantId: v1, trackId: asTrackId(p.tracks.a2), gainDb: -1 },
      { op: 'set_instance_label', instanceId: orderedInstances(regained)[1].id, label: 'Hook A' },
    ]);
    expect(res.dropped).toEqual([]);
    expect(load(id).variants[v1].layers[asTrackId(p.tracks.a1)]).toEqual({ gainDb: -6, fadeInBeats: 4, ...FUTURE });
    expect(load(id)).toEqual(res.doc);

    // Undo of those edits: the unknown keys are still there.
    ws.undo(p.projectId, id);
    expect(load(id).variants[v1].layers[asTrackId(p.tracks.a1)]).toEqual({ gainDb: -6, fadeInBeats: 4, ...FUTURE });

    // Without the unknown keys, lane_json goes back to NULL.
    const current = load(id);
    const plain = withLane(current, v1, p.tracks.a1, { gainDb: -6, fadeInBeats: 4 });
    writeArrangement(p.db, p.projectId, current, plain);
    expect(laneRow(id, p.tracks.a1).lane_json).toBeNull();
    expect(load(id)).toEqual(plain);
  });

  it('the columns stay authoritative: a mapped key found in lane_json is ignored, an unreadable lane_json reads as none', () => {
    const { id, doc, v1 } = seeded();
    writeArrangement(p.db, p.projectId, doc, withLane(doc, v1, p.tracks.a1, { gainDb: -2 }));
    const setJson = (json: string): void => {
      p.db
        .prepare(`UPDATE arrangement_variant_layers SET lane_json = ? WHERE project_id = ? AND arrangement_id = ? AND track_id = ?`)
        .run(json, p.projectId, id, p.tracks.a1);
    };
    setJson(JSON.stringify({ gainDb: 12, play: 'off', futureField: 1 }));
    expect(load(id).variants[v1].layers[asTrackId(p.tracks.a1)]).toEqual({ gainDb: -2, futureField: 1 });

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    setJson('{not json');
    expect(load(id).variants[v1].layers[asTrackId(p.tracks.a1)]).toEqual({ gainDb: -2 });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('existing lanes (written before migration 092, no unknown keys) read exactly as before', () => {
    const { id, doc } = seeded();
    const rows = p.db
      .prepare(`SELECT lane_json FROM arrangement_variant_layers WHERE project_id = ? AND arrangement_id = ?`)
      .all(p.projectId, id) as Array<{ lane_json: string | null }>;
    expect(rows.every((r) => r.lane_json === null)).toBe(true);
    expect(load(id)).toEqual(doc);
  });
});

describe('arrangement, instance and variant keys the columns do not map (migration 093)', () => {
  const DOC_EXTRA = { futureDocField: { tempoMap: [120, 128] } };
  const INSTANCE_EXTRA = { futureField: 'instance extra' };
  const VARIANT_EXTRA = { futureField: { swing: 0.12 } };

  /** `doc` with extra keys on the doc, its first instance and that instance's variant. */
  function withFuture(doc: ArrangementDoc): { next: ArrangementDoc; i1: InstanceId; v1: VariantId } {
    const next = structuredClone(doc) as ArrangementDoc & Record<string, unknown>;
    const first = orderedInstances(next)[0];
    Object.assign(next, DOC_EXTRA);
    Object.assign(next.instances[first.id], INSTANCE_EXTRA);
    Object.assign(next.variants[first.variantId], VARIANT_EXTRA);
    return { next, i1: first.id, v1: first.variantId };
  }
  const extraJson = (table: string, where: string, ...args: string[]): unknown => {
    const row = p.db.prepare(`SELECT extra_json FROM ${table} WHERE project_id = ? AND ${where}`).get(p.projectId, ...args) as { extra_json: string | null };
    return row.extra_json === null ? null : JSON.parse(row.extra_json);
  };

  it('survive write → reload → lower; only they ride extra_json', () => {
    const { id, doc } = seeded();
    const { next, i1, v1 } = withFuture(doc);
    writeArrangement(p.db, p.projectId, doc, next);

    const loaded = load(id) as ArrangementDoc & Record<string, unknown>;
    expect(loaded).toEqual(next);
    expect(loaded.futureDocField).toEqual(DOC_EXTRA.futureDocField);
    expect(extraJson('arrangements', 'id = ?', id)).toEqual(DOC_EXTRA);
    expect(extraJson('arrangement_instances', 'arrangement_id = ? AND id = ?', id, i1)).toEqual(INSTANCE_EXTRA);
    expect(extraJson('arrangement_variants', 'arrangement_id = ? AND id = ?', id, v1)).toEqual(VARIANT_EXTRA);

    const catalog = ws.catalog(p.projectId);
    expect(lowerLiteral(loaded, catalog)).toEqual(lowerLiteral(next, catalog));
  });

  it('survive edits of the mapped fields (store and workspace) and undo; a change in only an unknown key is written', () => {
    const { id, doc } = seeded();
    const { next, i1, v1 } = withFuture(doc);
    writeArrangement(p.db, p.projectId, doc, next);

    // Store-level edits of the same objects' mapped fields.
    const edited = structuredClone(next);
    edited.name = 'Renamed';
    edited.instances[i1].label = 'Verse A';
    edited.variants[v1].name = 'verse · sparse';
    writeArrangement(p.db, p.projectId, next, edited);
    expect(load(id)).toEqual(edited);

    // Workspace edits: the doc (rename), the same variant (length), another instance.
    const other = orderedInstances(edited)[1].id;
    const res = ws.apply(p.projectId, id, [
      { op: 'rename_arrangement', arrangementId: asArrangementId(id), name: 'Album mix' },
      { op: 'set_variant_length', variantId: v1, lengthBars: 8 },
      { op: 'set_instance_label', instanceId: other, label: 'Hook A' },
    ]);
    expect(res.dropped).toEqual([]);
    const afterEdits = load(id) as ArrangementDoc & Record<string, unknown>;
    expect(afterEdits).toEqual(res.doc);
    expect(afterEdits.futureDocField).toEqual(DOC_EXTRA.futureDocField);
    expect(afterEdits.instances[i1]).toMatchObject(INSTANCE_EXTRA);
    expect(afterEdits.variants[v1]).toMatchObject({ ...VARIANT_EXTRA, lengthBars: 8 });

    ws.undo(p.projectId, id);
    expect(load(id)).toEqual(edited);

    // Only an unknown key changes: still written (the diff sees it).
    const tweaked = structuredClone(edited);
    Object.assign(tweaked.variants[v1], { futureField: { swing: 0.2 } });
    Object.assign(tweaked.instances[i1], { futureField: 'changed' });
    writeArrangement(p.db, p.projectId, edited, tweaked);
    expect(load(id)).toEqual(tweaked);

    // Without them, extra_json goes back to NULL.
    const plain = structuredClone(tweaked) as ArrangementDoc & Record<string, unknown>;
    delete plain.futureDocField;
    delete (plain.instances[i1] as unknown as Record<string, unknown>).futureField;
    delete (plain.variants[v1] as unknown as Record<string, unknown>).futureField;
    writeArrangement(p.db, p.projectId, tweaked, plain);
    expect(extraJson('arrangements', 'id = ?', id)).toBeNull();
    expect(extraJson('arrangement_instances', 'arrangement_id = ? AND id = ?', id, i1)).toBeNull();
    expect(extraJson('arrangement_variants', 'arrangement_id = ? AND id = ?', id, v1)).toBeNull();
    expect(load(id)).toEqual(plain);
  });

  it('the columns stay authoritative over a stray mapped key; delete + undo restores the instance / variant keys', () => {
    const { id, doc } = seeded();
    const { next, i1 } = withFuture(doc);
    writeArrangement(p.db, p.projectId, doc, next);
    p.db
      .prepare(`UPDATE arrangement_instances SET extra_json = ? WHERE project_id = ? AND arrangement_id = ? AND id = ?`)
      .run(JSON.stringify({ label: 'not me', variantId: 'nope', futureField: 'kept' }), p.projectId, id, i1);
    expect(load(id).instances[i1]).toEqual({ ...next.instances[i1], futureField: 'kept' });

    // Delete (soft) then undo through the workspace: every row is rewritten from the contract's inverse.
    const before = load(id);
    expect(ws.apply(p.projectId, id, [{ op: 'delete_arrangement', arrangementId: asArrangementId(id) }]).dropped).toEqual([]);
    expect(loadArrangement(p.db, p.projectId, id)).toBeNull();
    ws.undo(p.projectId, id);
    // The instances and variants come back with their keys. (Doc-level unknown keys are the contract's
    // to restore: its delete_arrangement inverse rebuilds the doc from name / instances / variants.)
    expect(load(id).instances).toEqual(before.instances);
    expect(load(id).variants).toEqual(before.variants);
  });

  it('pre-093 rows (no unknown keys) read exactly as before', () => {
    const { id, doc } = seeded();
    for (const table of ['arrangements', 'arrangement_instances', 'arrangement_variants']) {
      const rows = p.db.prepare(`SELECT extra_json FROM ${table} WHERE project_id = ?`).all(p.projectId) as Array<{ extra_json: string | null }>;
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.extra_json === null)).toBe(true);
    }
    expect(load(id)).toEqual(doc);
  });
});

describe('contract 0.5.0 through the store (S-098)', () => {
  it('lane.phaseSegments (set by the real op) round-trips through lane_json with no store change, and lowers to its phase jump', () => {
    const { id, v1 } = seeded();
    const res = ws.apply(p.projectId, id, [
      { op: 'set_layer_phase', variantId: v1, trackId: asTrackId(p.tracks.a1), phase: null, segments: [{ fromBar: 3, offsetBeats: 0 }] },
    ]);
    expect(res.dropped).toEqual([]);
    const lane = load(id).variants[v1].layers[asTrackId(p.tracks.a1)];
    expect(lane).toEqual({ phaseSegments: [{ fromBar: 3, offsetBeats: 0 }] });
    expect(JSON.parse(laneRow(id, p.tracks.a1).lane_json ?? 'null')).toEqual({ phaseSegments: [{ fromBar: 3, offsetBeats: 0 }] });
    expect(load(id)).toEqual(res.doc);

    // The reloaded doc lowers like the applied one: the kick restarts its loop at bar 3 (a mid-instance jump).
    const catalog = ws.catalog(p.projectId);
    const lowered = lowerLiteral(load(id), catalog);
    expect(lowered).toEqual(lowerLiteral(res.doc as ArrangementDoc, catalog));
    const kick = lowered.blocks[0].lanes.filter((l) => lowered.stems[l.stem_ref]?.trackId === p.tracks.a1);
    expect(kick.map((l) => [l.enter_bar, l.exit_bar ?? null, l.source_offset_beats])).toEqual([
      [1, 3, 0],
      [3, null, 0],
    ]);
    expect(lowered.phaseJumps).toEqual([expect.objectContaining({ trackId: p.tracks.a1, beat: 8 })]);

    // Undo clears it (and lane_json with it).
    ws.undo(p.projectId, id);
    expect(load(id).variants[v1].layers[asTrackId(p.tracks.a1)]).toBeUndefined();
  });

  it("an instance's unknown keys come back when its delete is undone (insert_instance.extra)", () => {
    const { id, doc } = seeded();
    const first = orderedInstances(doc)[0];
    const next = structuredClone(doc);
    Object.assign(next.instances[first.id], { futureField: 'instance extra' });
    writeArrangement(p.db, p.projectId, doc, next);

    expect(ws.apply(p.projectId, id, [{ op: 'delete_instance', instanceId: first.id }]).dropped).toEqual([]);
    expect(load(id).instances[first.id]).toBeUndefined();
    ws.undo(p.projectId, id);
    expect(load(id).instances[first.id]).toEqual({ ...next.instances[first.id] });
  });
});
