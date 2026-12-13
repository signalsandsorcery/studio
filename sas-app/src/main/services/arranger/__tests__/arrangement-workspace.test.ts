/**
 * @jest-environment node
 *
 * ArrangementWorkspace (S-055): the desktop's arrangement truth. Real migrated
 * SQLite (migration 088) and the REAL contract package's ops engine
 * (@signalsandsorcery/arranger-contract) — nothing is mocked.
 */
import {
  asInstanceId,
  asSceneId,
  asTrackId,
  asVariantId,
  keyBetween,
  orderedInstances,
  type ArrangementDoc,
  type Op,
} from '@signalsandsorcery/arranger-contract';

import { ArrangementWorkspace, contractVersion } from '../arrangement-workspace';
import { seedArrangerProject, type SeededArrangerProject } from './arranger-stem-fixtures';

let p: SeededArrangerProject;
let ws: ArrangementWorkspace;
let idCounter: number;

beforeEach(async () => {
  p = await seedArrangerProject('ws');
  idCounter = 0;
  ws = new ArrangementWorkspace({ db: p.db, newId: () => `id-${++idCounter}` });
});
afterEach(() => p.destroy());

function mustLoad(arrangementId: string): ArrangementDoc {
  const doc = ws.load(p.projectId, arrangementId);
  if (!doc) throw new Error(`arrangement ${arrangementId} not loadable`);
  return doc;
}

function seeded(): { id: string; doc: ArrangementDoc } {
  const res = ws.createArrangement(p.projectId, { name: 'Album mix', seed: true });
  if (!res.doc) throw new Error('seeding produced no doc');
  return { id: res.arrangementId, doc: res.doc };
}

function logRows(arrangementId: string): Array<{ seq: number; source: string; stack: string | null; ops_json: string; contract_version: string }> {
  return p.db
    .prepare(
      `SELECT seq, source, stack, ops_json, contract_version FROM arrangement_ops
       WHERE project_id = ? AND arrangement_id = ? ORDER BY seq`
    )
    .all(p.projectId, arrangementId) as Array<{ seq: number; source: string; stack: string | null; ops_json: string; contract_version: string }>;
}

describe('the scene catalog (built from the DB)', () => {
  it('lists the project scenes in scene-list order, and the layers of those scenes', () => {
    const catalog = ws.catalog(p.projectId);
    expect(catalog.scenes).toEqual([
      { id: p.sceneA, name: 'Verse', loopBars: 4, meter: '4/4' },
      { id: p.sceneB, name: 'Hook', loopBars: 2, meter: '6/8' },
    ]);
    expect(catalog.tracks.map((t) => t.id).sort()).toEqual(Object.values(p.tracks).sort());
    for (const t of catalog.tracks) expect([p.sceneA, p.sceneB]).toContain(t.homeSceneId);
    const loop = catalog.tracks.find((t) => t.id === p.tracks.loop);
    expect(loop).toMatchObject({ panelId: '@signalsandsorcery/loops', name: 'Drum Loop' });
    // Never another project's layers.
    expect(catalog.tracks.some((t) => t.id === 'trk-x1-ws')).toBe(false);
  });
});

describe('ArrangementWorkspace', () => {
  it('"Start arrangement" seeds one fresh all-on instance per scene, in scene-list order, with app-minted ids', () => {
    const { id, doc } = seeded();
    expect(id).toBe('id-1');
    const instances = orderedInstances(doc);
    expect(instances.map((i) => doc.variants[i.variantId].sceneId)).toEqual([p.sceneA, p.sceneB]);
    for (const i of instances) {
      expect(i.id).toMatch(/^id-\d+$/);
      const v = doc.variants[i.variantId];
      expect(v).toMatchObject({ newLayers: 'on', layers: {} });
    }
    expect(doc.variants[instances[0].variantId].lengthBars).toBe(4);
    expect(doc.variants[instances[1].variantId].lengthBars).toBe(2);
    // Persisted: the rows load back to the same document.
    expect(mustLoad(id)).toEqual(doc);
    expect(ws.list(p.projectId)).toEqual([
      expect.objectContaining({ id, name: 'Album mix', instanceCount: 2 }),
    ]);
  });

  it('seeds in the old performance-stack order when the project has one (repeats expanded)', () => {
    p.db.prepare(`INSERT INTO performance_stacks (id, project_id) VALUES ('stk', ?)`).run(p.projectId);
    const node = p.db.prepare(
      `INSERT INTO performance_nodes (id, stack_id, position, scene_id, repeat_count) VALUES (?, 'stk', ?, ?, ?)`
    );
    node.run('n1', 0, p.sceneB, 2);
    node.run('n2', 1, p.sceneA, 1);
    const { doc } = seeded();
    expect(orderedInstances(doc).map((i) => doc.variants[i.variantId].sceneId)).toEqual([
      p.sceneB, p.sceneB, p.sceneA,
    ]);
  });

  it('round-trips every document feature through the rows', () => {
    const { id, doc } = seeded();
    const [first, second] = orderedInstances(doc);
    const v1 = first.variantId;
    const ops: Op[] = [
      // A guest layer (scene B's lead under scene A's instance), masked in at bar 3.
      { op: 'set_layer_play', variantId: v1, trackId: asTrackId(p.tracks.b1), play: { mask: '0011' } },
      { op: 'set_layer_fade', variantId: v1, trackId: asTrackId(p.tracks.a2), fadeInBeats: 4, fadeOutBeats: 2 },
      { op: 'set_layer_gain', variantId: v1, trackId: asTrackId(p.tracks.a1), gainDb: -3.5 },
      { op: 'set_layer_phase', variantId: v1, trackId: asTrackId(p.tracks.loop), phase: 'run' },
      { op: 'set_layer_play', variantId: v1, trackId: asTrackId(p.tracks.a2), play: 'off' },
      { op: 'set_treatment', variantId: v1, trackId: asTrackId(p.tracks.a1),
        treatment: { id: 't1', type: 'stutter', bar: 2, params: { repeats: 16 } } },
      { op: 'set_instance_label', instanceId: first.id, label: 'Verse 1' },
      { op: 'set_instance_color', instanceId: second.id, color: '#ff8800' },
      { op: 'save_variant_to_library', variantId: second.variantId, name: 'Hook · full' },
      { op: 'set_variant_length', variantId: v1, lengthBars: 8 },
      // A linked copy and an independent copy of the verse.
      { op: 'duplicate_instance', sourceInstanceId: first.id, newInstanceId: asInstanceId('i-linked'),
        orderKey: keyBetween(second.orderKey, null), linked: true },
      { op: 'duplicate_instance', sourceInstanceId: first.id, newInstanceId: asInstanceId('i-copy'),
        orderKey: keyBetween(keyBetween(second.orderKey, null), null), linked: false,
        newVariantId: asVariantId('v-copy') },
    ];
    const res = ws.apply(p.projectId, id, ops);
    expect(res.dropped).toEqual([]);
    expect(res.doc).not.toBeNull();
    expect(mustLoad(id)).toEqual(res.doc);

    const loaded = mustLoad(id);
    expect(loaded.variants[v1].layers[asTrackId(p.tracks.b1)].play).toEqual({ mask: '00111111' }); // resize pads with the lane's last state
    expect(loaded.instances[asInstanceId('i-linked')].variantId).toBe(v1);
    expect(loaded.variants[asVariantId('v-copy')].layers).toEqual(loaded.variants[v1].layers);
    expect(loaded.variants[second.variantId]).toMatchObject({ inLibrary: true, name: 'Hook · full' });
  });

  it("keeps a lane's loop-phase offset through the rows (contract 0.4.0, migration 091); undo clears it", () => {
    const { id } = seeded();
    const v1 = orderedInstances(mustLoad(id))[0].variantId;
    const res = ws.apply(p.projectId, id, [
      { op: 'set_layer_phase', variantId: v1, trackId: asTrackId(p.tracks.a1), phase: null, offsetBeats: 8 },
      { op: 'set_layer_phase', variantId: v1, trackId: asTrackId(p.tracks.loop), phase: 'run', offsetBeats: 2.5 },
    ]);
    expect(res.dropped).toEqual([]);
    expect(mustLoad(id)).toEqual(res.doc);
    expect(mustLoad(id).variants[v1].layers[asTrackId(p.tracks.a1)]).toEqual({ phaseOffsetBeats: 8 });
    expect(mustLoad(id).variants[v1].layers[asTrackId(p.tracks.loop)]).toEqual({ phase: 'run', phaseOffsetBeats: 2.5 });
    const row = p.db
      .prepare(`SELECT phase_offset_beats FROM arrangement_variant_layers WHERE project_id = ? AND arrangement_id = ? AND track_id = ?`)
      .get(p.projectId, id, p.tracks.a1) as { phase_offset_beats: number | null };
    expect(row.phase_offset_beats).toBe(8);

    ws.undo(p.projectId, id);
    expect(mustLoad(id).variants[v1].layers[asTrackId(p.tracks.a1)]?.phaseOffsetBeats).toBeUndefined();
  });

  it('logs the NORMALIZED ops that applied (not the raw input) and returns what was dropped', () => {
    const { id, doc } = seeded();
    const v1 = orderedInstances(doc)[0].variantId;
    const res = ws.apply(p.projectId, id, [
      { op: 'set_layer_gain', variantId: v1, trackId: asTrackId(p.tracks.a1), gainDb: 40 },
      { op: 'move_instance', instanceId: asInstanceId('nope'), orderKey: 'a5' },
    ]);
    expect(res.dropped).toEqual([expect.objectContaining({ index: 1, reason: 'unknown_instance' })]);
    const last = logRows(id).pop();
    expect(last).toMatchObject({ source: 'edit', stack: 'undo', contract_version: contractVersion() });
    const logged = JSON.parse(last?.ops_json ?? '[]') as Op[];
    expect(logged).toEqual([expect.objectContaining({ op: 'set_layer_gain', gainDb: 24 })]); // clamped ±24

    // A batch where nothing applies logs nothing and changes nothing.
    const before = logRows(id).length;
    const noop = ws.apply(p.projectId, id, [{ op: 'delete_instance', instanceId: asInstanceId('nope') }]);
    expect(noop.seq).toBeNull();
    expect(logRows(id)).toHaveLength(before);
  });

  it('undo restores the previous document exactly; redo re-applies; a new edit ends the redo branch', () => {
    const { id, doc: d0 } = seeded();
    const [first, second] = orderedInstances(d0);
    ws.apply(p.projectId, id, [{ op: 'move_instance', instanceId: second.id, orderKey: keyBetween(null, first.orderKey) }]);
    const d1 = mustLoad(id);
    ws.apply(p.projectId, id, [
      { op: 'set_layer_play', variantId: first.variantId, trackId: asTrackId(p.tracks.a1), play: 'off' },
      { op: 'delete_instance', instanceId: second.id },
    ]);
    const d2 = mustLoad(id);
    expect(ws.undoState(p.projectId, id)).toMatchObject({ canUndo: true, canRedo: false });

    expect(ws.undo(p.projectId, id)?.doc).toEqual(d1);
    expect(mustLoad(id)).toEqual(d1);
    expect(ws.undo(p.projectId, id)?.doc).toEqual(d0);
    expect(mustLoad(id)).toEqual(d0);
    expect(ws.undoState(p.projectId, id)).toMatchObject({ canUndo: false, canRedo: true }); // S-105: the seed ("Start arrangement") is never undone

    expect(ws.redo(p.projectId, id)?.doc).toEqual(d1);
    expect(ws.redo(p.projectId, id)?.doc).toEqual(d2);
    expect(ws.redo(p.projectId, id)).toBeNull();

    ws.undo(p.projectId, id); // back to d1, d2 is redoable…
    ws.apply(p.projectId, id, [{ op: 'set_instance_label', instanceId: first.id, label: 'new branch' }]);
    expect(ws.undoState(p.projectId, id).canRedo).toBe(false); // …until a new edit
    expect(ws.redo(p.projectId, id)).toBeNull();

    // Every step is in the append-only log (the Phase 7 sync queue).
    expect(logRows(id).map((r) => r.source)).toEqual([
      'seed', 'edit', 'edit', 'undo', 'undo', 'redo', 'redo', 'undo', 'edit',
    ]);
  });

  it('undo labels ride the step: Undo/Redo name what they will do, and the label moves with the step (mig 089)', () => {
    const { id, doc: d0 } = seeded();
    expect(ws.undoState(p.projectId, id)).toEqual({ canUndo: false, canRedo: false, undoLabel: null, redoLabel: null }); // S-105: the seed isn't undoable
    const [first] = orderedInstances(d0);
    ws.apply(p.projectId, id, [{ op: 'set_instance_label', instanceId: first.id, label: 'Intro' }], 'edit', 'Rename Verse 1');
    expect(ws.undoState(p.projectId, id)).toMatchObject({ undoLabel: 'Rename Verse 1', redoLabel: null });
    ws.undo(p.projectId, id);
    expect(ws.undoState(p.projectId, id)).toEqual({ canUndo: false, canRedo: true, undoLabel: null, redoLabel: 'Rename Verse 1' });
    ws.redo(p.projectId, id);
    expect(ws.undoState(p.projectId, id)).toMatchObject({ undoLabel: 'Rename Verse 1', redoLabel: null });
    // An unlabelled edit is still undoable, just unnamed.
    ws.apply(p.projectId, id, [{ op: 'set_instance_label', instanceId: first.id, label: null }]);
    expect(ws.undoState(p.projectId, id)).toMatchObject({ canUndo: true, undoLabel: null });
  });

  it('S-105: the seed ("Start arrangement") is never undone — the project keeps its arrangement', () => {
    const { id, doc } = seeded();
    expect(ws.undo(p.projectId, id)).toBeNull();
    expect(mustLoad(id)).toEqual(doc);
    expect(ws.list(p.projectId).map((a) => a.id)).toEqual([id]);
    expect(ws.projectArrangementId(p.projectId)).toBe(id);
    expect(ws.getOrCreateProjectArrangement(p.projectId)).toBe(id); // never a second one
  });

  it('holds several arrangements per project, each with its own undo history; delete is undoable', () => {
    const album = seeded();
    const radio = ws.createArrangement(p.projectId, { name: 'Radio edit', seed: true });
    const empty = ws.createArrangement(p.projectId, { name: 'Sketch' });
    expect(ws.list(p.projectId).map((a) => a.name)).toEqual(['Album mix', 'Radio edit', 'Sketch']);
    expect(empty.doc).toMatchObject({ instances: {}, variants: {} });

    const radioDoc = radio.doc as ArrangementDoc;
    ws.apply(p.projectId, radio.arrangementId, [
      { op: 'delete_instance', instanceId: orderedInstances(radioDoc)[1].id },
    ]);
    // Undo in one arrangement never touches another (and never undoes a creation, S-105).
    expect(ws.undo(p.projectId, album.id)).toBeNull();
    expect(mustLoad(album.id)).toBeDefined();
    expect(Object.keys(mustLoad(radio.arrangementId).instances)).toHaveLength(1);

    ws.apply(p.projectId, radio.arrangementId, [{ op: 'rename_arrangement', arrangementId: radioDoc.id, name: 'Radio v2' }]);
    ws.apply(p.projectId, radio.arrangementId, [{ op: 'delete_arrangement', arrangementId: radioDoc.id }]);
    expect(ws.list(p.projectId).map((a) => a.name)).toEqual(['Album mix', 'Sketch']);
    const restored = ws.undo(p.projectId, radio.arrangementId);
    expect(restored?.doc?.name).toBe('Radio v2');
    expect(Object.keys(mustLoad(radio.arrangementId).instances)).toHaveLength(1);
  });

  it('is project-scoped: another project can neither see nor write an arrangement', () => {
    const { id, doc } = seeded();
    expect(ws.load(p.otherProjectId, id)).toBeNull();
    expect(ws.list(p.otherProjectId)).toEqual([]);
    const intrusion = ws.apply(p.otherProjectId, id, [
      { op: 'set_instance_label', instanceId: orderedInstances(doc)[0].id, label: 'hijack' },
    ]);
    expect(intrusion.applied).toEqual([]);
    expect(intrusion.dropped[0]).toMatchObject({ reason: 'no_arrangement' });
    // Reusing an arrangement id across projects is refused outright.
    expect(() =>
      ws.apply(p.otherProjectId, id, [{ op: 'create_arrangement', arrangementId: doc.id, projectId: p.otherProjectId, name: 'x' }])
    ).toThrow(/another project/);
    expect(mustLoad(id)).toEqual(doc);
  });

  it('a batch is one transaction: if the op log cannot be written, the rows do not change either', () => {
    const { id, doc } = seeded();
    p.db.exec(`CREATE TRIGGER no_log BEFORE INSERT ON arrangement_ops BEGIN SELECT RAISE(ABORT, 'log is down'); END`);
    expect(() =>
      ws.apply(p.projectId, id, [{ op: 'delete_instance', instanceId: orderedInstances(doc)[0].id }])
    ).toThrow(/log is down/);
    expect(mustLoad(id)).toEqual(doc);
  });

  it('composition changes never delete arranged data (scene/track deleted → kept, just missing)', () => {
    const { id, doc } = seeded();
    const v1 = orderedInstances(doc)[0].variantId;
    ws.apply(p.projectId, id, [
      { op: 'set_layer_play', variantId: v1, trackId: asTrackId(p.tracks.a2), play: 'off' },
    ]);
    p.db.prepare(`DELETE FROM tracks WHERE id = ? AND project_id = ?`).run(p.tracks.a2, p.projectId);
    p.db.prepare(`DELETE FROM tracks WHERE scene_id = ? AND project_id = ?`).run(p.sceneB, p.projectId);
    p.db.prepare(`DELETE FROM loop_sections WHERE id = ? AND project_id = ?`).run(p.sceneB, p.projectId);

    const after = mustLoad(id);
    expect(after.variants[v1].layers[asTrackId(p.tracks.a2)]).toEqual({ play: 'off' });
    expect(Object.values(after.variants).some((v) => v.sceneId === asSceneId(p.sceneB))).toBe(true);
    // …and new data for a deleted track is refused by the contract.
    const res = ws.apply(p.projectId, id, [
      { op: 'set_layer_gain', variantId: v1, trackId: asTrackId(p.tracks.a2), gainDb: -6 },
    ]);
    expect(res.dropped[0]).toMatchObject({ reason: 'unknown_track' });
  });
});
