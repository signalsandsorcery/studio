/**
 * Contract 0.7.0 clips (S-118, S-117 / D-054) in the local store: a lane's
 * `splits` — and 0.6.0's fade curves + gain envelope beside them — are keys
 * the layer columns don't map, so they ride `lane_json` (migration 092).
 * Through the real workspace ops: written, reloaded from SQLite, cleared,
 * undone and redone without loss; nothing else in the lane moves.
 */
import { asTrackId, orderedInstances, type ArrangementDoc, type VariantId } from '@signalsandsorcery/arranger-contract';

import { loadArrangement } from '../arrangement-store';
import { ArrangementWorkspace } from '../arrangement-workspace';
import { seedArrangerProject, type SeededArrangerProject } from './arranger-stem-fixtures';

let p: SeededArrangerProject;
let ws: ArrangementWorkspace;
let n: number;

beforeEach(async () => {
  p = await seedArrangerProject('clips');
  n = 0;
  ws = new ArrangementWorkspace({ db: p.db, newId: () => `id-${++n}` });
});
afterEach(() => p.destroy());

/** Straight from SQLite (a fresh read, not the workspace's cache). */
const reload = (id: string): ArrangementDoc => {
  const doc = loadArrangement(p.db, p.projectId, id);
  if (!doc) throw new Error('not loadable');
  return doc;
};
const laneJson = (id: string, trackId: string): string | null =>
  (
    p.db
      .prepare(`SELECT lane_json FROM arrangement_variant_layers WHERE project_id = ? AND arrangement_id = ? AND track_id = ?`)
      .get(p.projectId, id, trackId) as { lane_json: string | null } | undefined
  )?.lane_json ?? null;

function seeded(): { id: string; v1: VariantId } {
  const id = ws.getOrCreateProjectArrangement(p.projectId);
  const doc = reload(id);
  return { id, v1: orderedInstances(doc)[0].variantId };
}

it('a lane\'s splits (0.7.0) persist in lane_json: written, reloaded, cleared', () => {
  const { id, v1 } = seeded();
  const kick = asTrackId(p.tracks.a1);
  const res = ws.apply(p.projectId, id, [{ op: 'set_layer_splits', variantId: v1, trackId: kick, splits: [3] }], 'edit', 'Split Kick at bar 3');
  expect(res.applied).toHaveLength(1);
  expect(reload(id).variants[v1].layers[kick]).toMatchObject({ splits: [3] });
  expect(JSON.parse(laneJson(id, kick) ?? '{}')).toMatchObject({ splits: [3] });

  ws.apply(p.projectId, id, [{ op: 'set_layer_splits', variantId: v1, trackId: kick, splits: null }], 'edit', 'Join Kick clips');
  expect(reload(id).variants[v1].layers[kick]?.splits).toBeUndefined();
});

it('undo / redo round-trip the splits through the store', () => {
  const { id, v1 } = seeded();
  const kick = asTrackId(p.tracks.a1);
  ws.apply(p.projectId, id, [{ op: 'set_layer_splits', variantId: v1, trackId: kick, splits: [2, 4] }], 'edit', 'Split');
  ws.undo(p.projectId, id);
  expect(reload(id).variants[v1].layers[kick]?.splits).toBeUndefined();
  ws.redo(p.projectId, id);
  expect(reload(id).variants[v1].layers[kick]?.splits).toEqual([2, 4]);
});

it('beside 0.6.0\'s fade curves and gain envelope, and the mapped columns: nothing is lost or moved', () => {
  const { id, v1 } = seeded();
  const kick = asTrackId(p.tracks.a1);
  ws.apply(
    p.projectId,
    id,
    [
      { op: 'set_layer_fade', variantId: v1, trackId: kick, fadeInBeats: 4, fadeInCurve: 'sCurve', fadeOutBeats: 2, fadeOutCurve: 'linear' },
      { op: 'set_layer_gain', variantId: v1, trackId: kick, gainDb: -3 },
      { op: 'set_layer_gain_envelope', variantId: v1, trackId: kick, points: [{ beat: 0, db: -6 }, { beat: 8, db: 3 }] },
      { op: 'set_layer_splits', variantId: v1, trackId: kick, splits: [3] },
    ],
    'edit',
    'Shape the kick'
  );
  expect(reload(id).variants[v1].layers[kick]).toMatchObject({
    fadeInBeats: 4,
    fadeOutBeats: 2,
    fadeInCurve: 'sCurve',
    fadeOutCurve: 'linear',
    gainDb: -3,
    gainEnvelope: [{ beat: 0, db: -6 }, { beat: 8, db: 3 }],
    splits: [3],
  });
  // The columns stay authoritative for their own keys: only the new ones ride lane_json.
  expect(Object.keys(JSON.parse(laneJson(id, kick) ?? '{}')).sort()).toEqual(['fadeInCurve', 'fadeOutCurve', 'gainEnvelope', 'splits']);
});
