/**
 * Which take each section of an arrangement plays (assign-takes.types.ts), as a plan and the edits that make it so. Pure:
 * the caller applies the edits as one undo step.
 */
import {
  altGroupUnits, chosenUnit, instanceOrdinals, orderedInstances, type ArrangementDoc, type Op, type SceneCatalog,
} from '@signalsandsorcery/arranger-contract';
import type { AssignTakesGroup, AssignTakesOutcome, AssignTakesRequest } from '../types/assign-takes.types';

export interface TakesPlan {
  /** As a dry run: 'planned' when `ops` holds an edit. */
  outcome: AssignTakesOutcome;
  ops: Op[];
}

/** The plan, or in words why there is none. */
export function planTakes(doc: ArrangementDoc, catalog: SceneCatalog, req: AssignTakesRequest = {}): TakesPlan | { error: string } {
  const ordinals = instanceOrdinals(doc);
  const units = altGroupUnits(catalog);
  const sections = orderedInstances(doc)
    .map(instance => ({ instance, sceneId: String(doc.variants[instance.variantId]?.sceneId ?? '') }))
    .filter(s => (!req.instanceId || s.instance.id === req.instanceId) && (!req.sceneId || s.sceneId === req.sceneId));
  if (req.instanceId && !sections.length) return { error: 'The arrangement has no such section.' };
  const pin = typeof req.take === 'number' ? req.take : undefined;
  if (pin !== undefined && !req.instanceId) return { error: 'Name the section to pin a take for.' };

  const ops: Op[] = [];
  const groups: AssignTakesGroup[] = [];
  let pruned = 0;
  for (const { instance } of sections) {
    for (const groupId of Object.keys(instance.altPicks ?? {})) {
      if ((units.get(groupId)?.length ?? 0) >= 2) continue;
      ops.push({ op: 'set_instance_alt_pick', instanceId: instance.id, groupId, order: null });
      pruned++;
    }
  }
  for (const scene of catalog.scenes) {
    const mine = sections.filter(s => s.sceneId === String(scene.id));
    const ids = new Set(catalog.tracks.filter(t => t.homeSceneId === scene.id && t.altGroupId).map(t => String(t.altGroupId)));
    for (const groupId of mine.length ? ids : []) {
      const orders = units.get(groupId) ?? [];
      if (orders.length < 2 || (req.groupId !== undefined && req.groupId !== groupId)) continue;
      if (pin !== undefined && orders[pin - 1] === undefined) return { error: `${scene.name} has ${orders.length} takes; there is no take ${pin}.` };
      groups.push({
        sceneId: String(scene.id), sceneName: scene.name, groupId, takes: orders.length,
        instances: mine.map(({ instance }) => {
          const ordinal = ordinals.get(instance.id) ?? 1;
          const was = instance.altPicks?.[groupId];
          const order = pin === undefined ? undefined : orders[pin - 1];
          if (was !== order) ops.push({ op: 'set_instance_alt_pick', instanceId: instance.id, groupId, order: order ?? null });
          return {
            instanceId: String(instance.id), label: instance.label ?? `${scene.name} (${ordinal})`, ordinal,
            take: orders.indexOf(chosenUnit(orders, order, ordinal)) + 1, picked: order !== undefined, changed: was !== order,
          };
        }),
      });
    }
  }
  if (pin !== undefined && !groups.length) return { error: 'This section has no takes to choose from.' };
  if (pin !== undefined && groups.length > 1) return { error: 'This section has several groups of takes. Name one.' };
  const status = ops.length ? 'planned' : groups.length ? 'already-assigned' : 'nothing-to-assign';
  const played = groups.map(g => `${g.sceneName}: takes ${g.instances.map(i => i.take).join(' · ')}`).join('; ');
  const how = pin !== undefined ? `Take ${pin} is pinned` : 'Takes play in order';
  return { ops, outcome: { status, groups, applied: 0, dropped: [], pruned, summary: played ? `${how} — ${played}.` : 'No scene has takes.' } };
}
