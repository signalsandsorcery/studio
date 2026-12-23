/**
 * Which take each section plays: the plan behind `arrangement_assign_takes` and the arranger's "Takes in order", on Desktop and
 * on Web (pure).
 *
 * Takes play by position (the k-th section of a scene plays take k). An instance's `altPicks` change that: this plan
 * pins one section's take, or clears the pins of its scope, and drops pins of a group that has fewer than 2 takes.
 */

import {
  altGroupUnits,
  orderedInstances,
  type ArrangementDoc,
  type Instance,
  type Op,
  type SceneCatalog,
} from '@signalsandsorcery/arranger-contract';
import type { AssignTakesGroup, AssignTakesInstance, AssignTakesOutcome, AssignTakesRequest } from '../types/assign-takes.types';
import { instanceTakes, summarizeArrangement } from '../../main/services/arranger/arrangement-editing';

export type AssignTakesPlan =
  | { ok: true; ops: Op[]; groups: AssignTakesGroup[]; pruned: number; label: string; summary: string }
  | { ok: false; error: 'missing_instance' | 'unknown_instance' | 'not_a_take' | 'several_groups' | 'take_out_of_range'; message: string };

const refuse = (error: Extract<AssignTakesPlan, { ok: false }>['error'], message: string): AssignTakesPlan => ({ ok: false, error, message });

function withPicks(instance: Instance, picks: Record<string, number>): Instance {
  const rest: Instance = { ...instance };
  delete rest.altPicks;
  return Object.keys(picks).length > 0 ? { ...rest, altPicks: picks } : rest;
}

export function planAssignTakes(doc: ArrangementDoc, catalog: SceneCatalog, req: Omit<AssignTakesRequest, 'apply'>): AssignTakesPlan {
  const units = altGroupUnits(catalog);
  const sceneOf = (i: Instance): string => String(doc.variants[i.variantId]?.sceneId ?? '');
  const covered = orderedInstances(doc).filter(
    (i) => (req.instanceId === undefined || String(i.id) === req.instanceId) && (req.sceneId === undefined || sceneOf(i) === req.sceneId)
  );
  if (req.instanceId !== undefined && covered.length === 0) return refuse('unknown_instance', 'The arrangement has no such section.');
  if (typeof req.take === 'number' && req.instanceId === undefined) return refuse('missing_instance', 'Name the section to pin a take for.');
  /** The scene's groups of 2 or more takes. */
  const liveGroups = (sceneId: string): string[] =>
    [...new Set(catalog.tracks.filter((t) => String(t.homeSceneId) === sceneId).flatMap((t) => (t.altGroupId ? [t.altGroupId] : [])))].filter(
      (g) => (units.get(g)?.length ?? 0) >= 2
    );
  const inScope = (sceneId: string): string[] => liveGroups(sceneId).filter((g) => req.groupId === undefined || g === req.groupId);

  let pin: { groupId: string; order: number } | null = null;
  if (typeof req.take === 'number') {
    const groups = covered.length > 0 ? inScope(sceneOf(covered[0])) : [];
    if (groups.length === 0) return refuse('not_a_take', 'This section has no takes to choose from.');
    if (groups.length > 1) return refuse('several_groups', 'This section has several groups of takes: name a layer of the one you mean (track).');
    const orders = units.get(groups[0]) ?? [];
    if (req.take < 1 || req.take > orders.length) return refuse('take_out_of_range', `This section has takes 1 to ${orders.length}; there is no take ${req.take}.`);
    pin = { groupId: groups[0], order: orders[req.take - 1] };
  }

  const ops: Op[] = [];
  let pruned = 0;
  const after = new Map<string, { picks: Record<string, number>; changed: Set<string> }>();
  for (const i of covered) {
    const live = liveGroups(sceneOf(i));
    const scope = inScope(sceneOf(i));
    const picks: Record<string, number> = { ...(i.altPicks ?? {}) };
    const changed = new Set<string>();
    const set = (groupId: string, order: number | null): void => {
      ops.push({ op: 'set_instance_alt_pick', instanceId: i.id, groupId, order });
      if (order === null) delete picks[groupId];
      else picks[groupId] = order;
      changed.add(groupId);
    };
    for (const groupId of Object.keys(picks)) {
      if (!live.includes(groupId)) {
        set(groupId, null);
        pruned += 1;
      } else if (!pin && scope.includes(groupId)) set(groupId, null);
    }
    if (pin && picks[pin.groupId] !== pin.order) set(pin.groupId, pin.order);
    after.set(String(i.id), { picks, changed });
  }

  // What every covered section plays then, scene by scene.
  const planned: ArrangementDoc = {
    ...doc,
    instances: Object.fromEntries(Object.entries(doc.instances).map(([id, i]) => [id, withPicks(i, after.get(id)?.picks ?? i.altPicks ?? {})])),
  };
  const labels = new Map(summarizeArrangement(planned, catalog).instances.map((s) => [s.instanceId, s.label]));
  const ordinals = new Map<string, number>();
  const groups = new Map<string, AssignTakesGroup>();
  for (const i of orderedInstances(planned)) {
    const sceneId = sceneOf(i);
    const ordinal = (ordinals.get(sceneId) ?? 0) + 1;
    ordinals.set(sceneId, ordinal);
    const mine = after.get(String(i.id));
    if (!mine) continue;
    for (const t of instanceTakes(catalog, i, ordinal, sceneId)) {
      if (!inScope(sceneId).includes(t.groupId)) continue;
      const key = `${sceneId}|${t.groupId}`;
      const group = groups.get(key) ?? {
        sceneId,
        sceneName: catalog.scenes.find((s) => String(s.id) === sceneId)?.name ?? sceneId,
        groupId: t.groupId,
        takes: t.of,
        instances: [] as AssignTakesInstance[],
      };
      group.instances.push({
        instanceId: String(i.id),
        label: labels.get(String(i.id)) ?? String(i.id),
        ordinal,
        take: t.take,
        picked: t.picked,
        changed: mine.changed.has(t.groupId),
      });
      groups.set(key, group);
    }
  }
  const list = [...groups.values()];
  const plays = list.map((g) => `${g.sceneName}: ${g.instances.length === 1 ? 'take' : 'takes'} ${g.instances.map((x) => `${x.take}${x.picked ? ' (pinned)' : ''}`).join(' · ')}`);
  return {
    ok: true,
    ops,
    groups: list,
    pruned,
    label: pin ? `Pin take ${req.take}` : req.instanceId !== undefined ? 'Take back to its position' : 'Takes in order',
    summary: plays.length > 0 ? `${plays.join('; ')}.` : 'No takes here.',
  };
}

/** What a run answers, before its ops are sent. */
export function plannedStatus(plan: Extract<AssignTakesPlan, { ok: true }>): Exclude<AssignTakesOutcome['status'], 'applied'> {
  if (plan.ops.length > 0) return 'planned';
  return plan.groups.length > 0 ? 'already-assigned' : 'nothing-to-assign';
}
