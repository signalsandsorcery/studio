import { applyOps, asArrangementId, asInstanceId, asSceneId, asTrackId, keyBetween, orderedInstances, seedDoc, type ArrangementDoc, type SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { planAssignTakes, plannedStatus, type AssignTakesPlan } from '../assign-takes';

type TakesPlan = Extract<AssignTakesPlan, { ok: true }>;

const verse = asSceneId('verse');
const catalog: SceneCatalog = {
  scenes: [{ id: verse, name: 'Verse', loopBars: 4, meter: '4/4' }, { id: asSceneId('chorus'), name: 'Chorus', loopBars: 4, meter: '4/4' }],
  tracks: [0, 1, 2].map(n => ({ id: asTrackId(`v${n}`), homeSceneId: verse, name: `Take ${n}`, altGroupId: 'vox', altOrder: n * 2 })),
};
/** Verse, Chorus, Verse, Verse. */
function song(): { doc: ArrangementDoc; verses: string[] } {
  let doc = seedDoc(catalog, null, { projectId: 'p', arrangementId: asArrangementId('a') });
  const first = Object.values(doc.instances).find(i => doc.variants[i.variantId].sceneId === verse)!;
  for (const n of [2, 3]) {
    doc = applyOps(doc, [{ op: 'insert_instance', instanceId: asInstanceId(`verse-${n}`), orderKey: keyBetween(orderedInstances(doc).at(-1)!.orderKey, null), variantId: first.variantId }], { catalog }).doc!;
  }
  return { doc, verses: [String(first.id), 'verse-2', 'verse-3'] };
}
const plan = (doc: ArrangementDoc, scenes: SceneCatalog, req: Parameters<typeof planAssignTakes>[2] = {}): TakesPlan => {
  const made = planAssignTakes(doc, scenes, req);
  if (!made.ok) throw Error(made.message);
  return made;
};
const takes = (p: TakesPlan): number[] => p.groups[0].instances.map(i => i.take);
const pick = (doc: ArrangementDoc, instanceId: string, groupId: string, order: number): ArrangementDoc =>
  applyOps(doc, [{ op: 'set_instance_alt_pick', instanceId: asInstanceId(instanceId), groupId, order }], { catalog }).doc!;

it('takes play by position, with nothing to change', () => {
  const p = plan(song().doc, catalog);
  expect(takes(p)).toEqual([1, 2, 3]);
  expect(p).toMatchObject({ ops: [], label: 'Takes in order', summary: 'Verse: takes 1 · 2 · 3.' });
  expect(plannedStatus(p)).toBe('already-assigned');
});

it('pins one section, and puts every section back in order', () => {
  const { doc, verses } = song();
  const pinned = plan(doc, catalog, { instanceId: verses[2], take: 1 });
  expect(pinned.groups[0].instances).toMatchObject([{ label: 'Verse (3)', take: 1, picked: true, changed: true }]);
  const after = applyOps(doc, pinned.ops, { catalog }).doc!;
  const back = plan(after, catalog);
  expect(plannedStatus(back)).toBe('planned');
  expect(takes(back)).toEqual([1, 2, 3]);
  expect(applyOps(after, back.ops, { catalog }).doc!.instances).toEqual(doc.instances);
  expect(plan(after, catalog, { instanceId: verses[0] }).ops).toEqual([]);
});

it('drops a pin whose takes are gone', () => {
  const { doc, verses } = song();
  const p = plan(pick(doc, verses[0], 'gone', 1), catalog);
  expect(p.pruned).toBe(1);
  expect(p.ops).toEqual([{ op: 'set_instance_alt_pick', instanceId: verses[0], groupId: 'gone', order: null }]);
});

it("drops a pin of another scene's takes, which this section never plays", () => {
  const { doc, verses } = song();
  const chorus = Object.keys(doc.instances).find(id => !verses.includes(id))!;
  expect(plan(pick(doc, chorus, 'vox', 2), catalog)).toMatchObject({ pruned: 1, ops: [{ instanceId: chorus, groupId: 'vox', order: null }] });
});

it('says why it cannot pin', () => {
  const { doc, verses } = song();
  const chorus = Object.keys(doc.instances).find(id => !verses.includes(id))!;
  expect(planAssignTakes(doc, catalog, { instanceId: verses[0], take: 4 })).toMatchObject({ error: 'take_out_of_range', message: 'This section has takes 1 to 3; there is no take 4.' });
  expect(planAssignTakes(doc, catalog, { take: 1 })).toMatchObject({ error: 'missing_instance' });
  expect(planAssignTakes(doc, catalog, { instanceId: chorus, take: 1 })).toMatchObject({ error: 'not_a_take' });
  expect(planAssignTakes(doc, catalog, { instanceId: 'nobody' })).toMatchObject({ error: 'unknown_instance' });
});
