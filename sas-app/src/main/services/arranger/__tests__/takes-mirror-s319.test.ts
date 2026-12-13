/**
 * @jest-environment node
 *
 * S-319 (contract 0.11.0, lyrics per verse Phase 2) — the app's mirror, over the real fixture DB:
 *  - the catalog carries each synth track's alternatives group (altGroupId / altOrder), project-scoped,
 *    absent when untagged;
 *  - readers of WHAT PLAYS follow the take each instance plays (effectiveLayerPlay): a section fade skips a
 *    resting take and sees the next section's take, the summary names each section's take (S-591C: the kick
 *    match cases went with the removed kick-match-service);
 *  - the arrangement remap (arrangement-remap.ts, run by the v1 -> core convert) carries an instance's picks
 *    (malformed ones dropped). S-591C: the .sas archive export/parse went with arrangement-archive.ts.
 */
import { randomUUID } from 'crypto';
import { orderedInstances, type ArrangementDoc, type Op, type SceneCatalog } from '@signalsandsorcery/arranger-contract';

import { remapArrangementDoc } from '../arrangement-remap';
import { duplicateInstance, sectionFade, summarizeArrangement } from '../arrangement-editing';
import { ArrangementWorkspace } from '../arrangement-workspace';
import { seedArrangerProject, type SeededArrangerProject } from './arranger-stem-fixtures';

let p: SeededArrangerProject;
let ws: ArrangementWorkspace;
let arrangementId: string;
/** A third Verse synth track (engine-bound). */
const A3 = 'trk-a3-s319';

beforeEach(async () => {
  p = await seedArrangerProject('s319');
  p.db
    .prepare(
      `INSERT INTO tracks (id, project_id, scene_id, display_name, engine_track_id, track_index,
         volume, pan, muted, midi_hash, preset_state, instrument_plugin_id, created_at, updated_at)
       VALUES (?, ?, ?, 'Harmony', '{ENG-A3-s319}', 2, 0.75, 0, 0, 'midi-a3', 'preset-a3', 'surge-xt', datetime('now'), datetime('now'))`
    )
    .run(A3, p.projectId, p.sceneA);
  ws = new ArrangementWorkspace({ db: p.db });
  arrangementId = ws.createArrangement(p.projectId, { name: 'Song', seed: true }).arrangementId;
});
afterEach(() => p.destroy());

function group(groupId: string, units: readonly string[][], projectId = p.projectId): void {
  const set = p.db.prepare('UPDATE tracks SET alt_group_id = ?, alt_group_order = ? WHERE id = ? AND project_id = ?');
  units.forEach((unit, order) => unit.forEach((id) => set.run(groupId, order, id, projectId)));
}
const doc = (): ArrangementDoc => ws.load(p.projectId, arrangementId) as ArrangementDoc;
const catalog = (): SceneCatalog => ws.catalog(p.projectId);
const edit = (ops: readonly Op[]): void => {
  ws.apply(p.projectId, arrangementId, ops, 'edit', 'test');
};
/** A linked copy of the first Verse right after it: Verse, Verse (linked), Hook. */
function linkedVerse(): void {
  const plan = duplicateInstance(doc(), catalog(), { index: 0 }, { linked: true, toIndex: 1 }, randomUUID);
  if (!plan.ok) throw new Error(plan.message);
  edit(plan.ops);
}
const verseIds = (): string[] =>
  orderedInstances(doc())
    .filter((i) => String(doc().variants[i.variantId]?.sceneId) === p.sceneA)
    .map((i) => String(i.id));

describe('the catalog carries the alternatives groups', () => {
  it('altGroupId / altOrder on grouped synth tracks; absent when untagged; another project is not seen', () => {
    group('g-vox', [[p.tracks.a1], [p.tracks.a2]]);
    group('g-vox', [['trk-x1-s319']], p.otherProjectId);
    const tracks = catalog().tracks;
    const by = (id: string): Record<string, unknown> => (tracks.find((t) => String(t.id) === id) ?? {}) as Record<string, unknown>;
    expect(by(p.tracks.a1)).toMatchObject({ altGroupId: 'g-vox', altOrder: 0 });
    expect(by(p.tracks.a2)).toMatchObject({ altGroupId: 'g-vox', altOrder: 1 });
    expect('altGroupId' in by(A3)).toBe(false);
    expect('altOrder' in by(p.tracks.loop)).toBe(false);
    expect(tracks.some((t) => String(t.id) === 'trk-x1-s319')).toBe(false);
  });
});

describe('a section fade reads what plays', () => {
  it('fades the take that ends here, skips the resting one, and sees the next section sing another take', () => {
    group('g-vox', [[p.tracks.a1], [p.tracks.a2]]);
    linkedVerse();
    const plan = sectionFade(doc(), catalog(), { index: 0 }, 'out', { bars: 1 });
    if (!plan.ok) throw new Error(plan.message);
    // Take 1 (a1) stops here: the next Verse sings take 2 → it gets the fade. Take 2 rests here → none.
    expect(plan.faded).toContain(p.tracks.a1);
    expect(plan.faded).not.toContain(p.tracks.a2);
  });
});

describe('the summary names each section\'s take', () => {
  it('by position, then a pick', () => {
    group('g-vox', [[p.tracks.a1], [p.tracks.a2]]);
    linkedVerse();
    const takes = (): Array<[number, number, boolean, string[]]> =>
      summarizeArrangement(doc(), catalog())
        .instances.filter((i) => i.sceneId === p.sceneA)
        .map((i) => {
          const t = i.takes?.[0];
          if (!t) throw new Error('no takes');
          return [t.take, t.of, t.picked, t.resting];
        });
    expect(takes()).toEqual([
      [1, 2, false, [p.tracks.a2]],
      [2, 2, false, [p.tracks.a1]],
    ]);
    edit([{ op: 'set_instance_alt_pick', instanceId: verseIds()[1], groupId: 'g-vox', order: 0 } as unknown as Op]);
    expect(takes()[1]).toEqual([1, 2, true, [p.tracks.a2]]);
    // Hook (no group): no takes field at all.
    expect(summarizeArrangement(doc(), catalog()).instances.find((i) => i.sceneId === p.sceneB)?.takes).toBeUndefined();
  });
});

describe('the remap carries the picks', () => {
  it('a pick rides the remap; malformed picks are dropped', () => {
    group('g-vox', [[p.tracks.a1], [p.tracks.a2]]);
    linkedVerse();
    const second = verseIds()[1];
    edit([{ op: 'set_instance_alt_pick', instanceId: second, groupId: 'g-vox', order: 1 } as unknown as Op]);
    const tampered = JSON.parse(JSON.stringify(doc())) as ArrangementDoc;
    const inst = tampered.instances[second as keyof ArrangementDoc['instances']] as unknown as { altPicks: Record<string, unknown> };
    expect(inst.altPicks).toEqual({ 'g-vox': 1 });
    inst.altPicks = { 'g-vox': 1, bad: -1, worse: 'x', huge: 5000, frac: 1.5 };
    const maps = { arrangementId: 'arr-new', projectId: 'proj-new', sceneIds: new Map<string, string>(), trackIds: new Map<string, string>() };
    const restored = remapArrangementDoc(tampered, maps);
    expect(restored.instances[second as keyof ArrangementDoc['instances']].altPicks).toEqual({ 'g-vox': 1 });
    // An instance whose picks are all malformed loses the key altogether.
    inst.altPicks = { bad: -1 };
    expect('altPicks' in remapArrangementDoc(tampered, maps).instances[second as keyof ArrangementDoc['instances']]).toBe(false);
  });
});
