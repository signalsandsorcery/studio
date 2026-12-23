import { applyOps, asArrangementId, asInstanceId, asSceneId, asTrackId, keyBetween, orderedInstances, seedDoc, type ArrangementDoc, type SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { planTakes, type TakesPlan } from '../assign-takes';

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
const plan = (...args: Parameters<typeof planTakes>): TakesPlan => {
  const made = planTakes(...args);
  if ('error' in made) throw Error(made.error);
  return made;
};
const takes = (p: TakesPlan): number[] => p.outcome.groups[0].instances.map(i => i.take);
const pick = (doc: ArrangementDoc, instanceId: string, groupId: string, order: number): ArrangementDoc =>
  applyOps(doc, [{ op: 'set_instance_alt_pick', instanceId: asInstanceId(instanceId), groupId, order }], { catalog }).doc!;

it('takes play by position, with nothing to change', () => {
  const p = plan(song().doc, catalog);
  expect(takes(p)).toEqual([1, 2, 3]);
  expect(p).toMatchObject({ ops: [], outcome: { status: 'already-assigned', summary: 'Takes play in order — Verse: takes 1 · 2 · 3.' } });
});

it('pins one section, and puts every section back in order', () => {
  const { doc, verses } = song();
  const pinned = plan(doc, catalog, { instanceId: verses[2], take: 1 });
  expect(pinned.outcome.groups[0].instances).toMatchObject([{ label: 'Verse (3)', take: 1, picked: true, changed: true }]);
  const after = applyOps(doc, pinned.ops, { catalog }).doc!;
  const back = plan(after, catalog);
  expect(back.outcome.status).toBe('planned');
  expect(takes(back)).toEqual([1, 2, 3]);
  expect(applyOps(after, back.ops, { catalog }).doc!.instances).toEqual(doc.instances);
  expect(plan(after, catalog, { instanceId: verses[0] }).ops).toEqual([]);
});

it('drops a pin whose takes are gone', () => {
  const { doc, verses } = song();
  const p = plan(pick(doc, verses[0], 'gone', 1), catalog);
  expect(p.outcome).toMatchObject({ status: 'planned', pruned: 1 });
  expect(p.ops).toEqual([{ op: 'set_instance_alt_pick', instanceId: verses[0], groupId: 'gone', order: null }]);
});

it('says why it cannot pin', () => {
  const { doc, verses } = song();
  const chorus = Object.keys(doc.instances).find(id => !verses.includes(id))!;
  expect(planTakes(doc, catalog, { instanceId: verses[0], take: 4 })).toEqual({ error: 'Verse has 3 takes; there is no take 4.' });
  expect(planTakes(doc, catalog, { take: 1 })).toEqual({ error: 'Name the section to pin a take for.' });
  expect(planTakes(doc, catalog, { instanceId: chorus, take: 1 })).toEqual({ error: 'This section has no takes to choose from.' });
  expect(planTakes(doc, catalog, { instanceId: 'nobody' })).toEqual({ error: 'The arrangement has no such section.' });
});
